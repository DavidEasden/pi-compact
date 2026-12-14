import { createHash } from "node:crypto";
import type { HistoryRecord } from "../types.ts";
import { analyzeAutoRecallQuery } from "./auto-recall.ts";
import { controlOnly, isSensitive } from "./language/intent.ts";
import { queryTerms } from "./language/text.ts";

const MAX_ROWS = 96;
const MAX_DIMENSIONS = 4096;
const MAX_CACHE = 256;
const caches = new WeakMap<object, { scope: string; vectors: Map<string, Float32Array> }>();

/** 仅由用户的进程环境开启。工作区配置、工具参数都不能指定模型或改写服务地址。 */
export const embeddingModel = (query: string): string | undefined => {
  const model = process.env.PI_COMPACT_EMBED_MODEL?.trim();
  if (!model || !/^[\w.-]+(?::[\w.-]+)?$/.test(model) || /(?:^|[-:])cloud$/i.test(model)) return;
  if (query.length > 512 || query.trim().length < 2 || controlOnly.test(query.trim()) || isSensitive(query)) return;
  if (!queryTerms(query).length || analyzeAutoRecallQuery(query).signals.some((s) => s !== "cjk-topic" && s !== "multi-term")) return;
  return model;
};

const keyOf = (text: string) => createHash("sha256").update(text).digest("hex");

const unitVector = (value: unknown): Float32Array | undefined => {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_DIMENSIONS || !value.every(Number.isFinite)) return;
  const norm = Math.hypot(...value);
  if (!Number.isFinite(norm) || !norm) return;
  return Float32Array.from(value, (x) => x / norm);
};

/** 仅提交去重后的缺失向量。失败时整批丢弃，不能将不同模型或维度的结果混用。 */
const embed = async (model: string, input: string[], signal?: AbortSignal) => {
  const timeout = AbortSignal.timeout(4000);
  const result = await fetch("http://127.0.0.1:11434/api/embed", {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    body: JSON.stringify({ model, input }),
  });
  if (!result.ok) return;
  const data = await result.json() as { embeddings?: unknown[] };
  if (!Array.isArray(data?.embeddings) || data.embeddings.length !== input.length) return;
  const vectors: Float32Array[] = [];
  for (const row of data.embeddings) {
    const vector = unitVector(row);
    if (!vector || (vectors.length && vector.length !== vectors[0].length)) return;
    vectors.push(vector);
  }
  return vectors;
};

interface SemanticQuery {
  manager: object;
  cwd: string;
  sessionId: string;
  model: string;
  query: string;
  records: HistoryRecord[];
  hidden: Set<string>;
  signal?: AbortSignal;
}

/** 缓存只存内容哈希与单位向量；每次都从当前分支重新取得候选，绝不从缓存枚举来源。 */
export const semanticRanks = async ({ manager, cwd, sessionId, model, query, records, hidden, signal }: SemanticQuery) => {
  if (signal?.aborted) return;
  const candidates: { id: string; key: string }[] = [];
  const queryKey = keyOf(query);
  const inputs = new Map([[queryKey, query]]);
  for (let i = records.length - 1; i >= 0 && candidates.length < MAX_ROWS; i--) {
    const row = records[i];
    if (row.sourceClass !== "primary" || row.message?.role !== "user" || row.message.excludeFromContext
      || hidden.has(row.entryId) || !row.text.trim() || row.text.length > 2048
      || isSensitive(row.text) || controlOnly.test(row.text.trim())) continue;
    const key = keyOf(row.text);
    candidates.push({ id: row.entryId, key });
    inputs.set(key, row.text);
  }
  if (!candidates.length) return;
  const scope = JSON.stringify([cwd, sessionId, model]);
  let cache = caches.get(manager);
  if (!cache || cache.scope !== scope) {
    cache = { scope, vectors: new Map() };
    caches.set(manager, cache);
  }
  const vectors = new Map<string, Float32Array>();
  const missing: string[] = [];
  for (const key of inputs.keys()) {
    const hit = cache.vectors.get(key);
    if (hit) vectors.set(key, hit);
    else missing.push(key);
  }
  if (missing.length) {
    const fresh = await embed(model, missing.map((key) => inputs.get(key)!), signal);
    if (!fresh || signal?.aborted) return;
    missing.forEach((key, i) => vectors.set(key, fresh[i]));
  }
  const target = vectors.get(queryKey)!;
  for (const [key, vector] of vectors) {
    if (vector.length !== target.length) {
      cache.vectors.clear();
      return;
    }
    cache.vectors.delete(key);
    cache.vectors.set(key, vector);
    if (cache.vectors.size > MAX_CACHE) cache.vectors.delete(cache.vectors.keys().next().value!);
  }
  const ranked = candidates.map(({ id, key }) => ({
    id, cosine: vectors.get(key)!.reduce((sum, x, i) => sum + x * target[i], 0),
  })).filter((item) => item.cosine >= 0.65).sort((a, b) => b.cosine - a.cosine);
  return new Map(ranked.map(({ id }, i) => [id, i + 1]));
};
