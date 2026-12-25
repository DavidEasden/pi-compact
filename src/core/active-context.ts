import { isDeepStrictEqual } from "node:util";
import { DEFAULT_CONFIG } from "../config.ts";
import type { ActiveContextSettings, MessageLike, SessionEntryLike } from "../types.ts";
import { messageText } from "./content.ts";
import { rawSegment } from "./session.ts";
import { activeTaskMatcher } from "./focus.ts";
import { initialTaskReads, readAt, readOrdinal, taskPrompt, textContent } from "./reference.ts";
import { encodeHistoryData, isCheckOutput } from "./handoff.ts";

interface Projection {
  sourceEntry: { id: string; type: string };
  messages: readonly { role: string }[];
}

interface Observation {
  index: number;
  turn: number;
  entryId: string;
  source: Projection["sourceEntry"];
  callId: string;
  read: boolean;
  args: Record<string, unknown>;
  key: string;
  text: string;
}

const TOOLS = new Set(["read", "bash", "grep", "find", "ls", "glob"]);
const INSTRUCTIONS = /(?:^|[\\/])(?:agents|claude|skill|gemini)\.md$/i;

/** 相对工具返回文本的行号。保留行尾的 CR 和末尾空行；单区间差分避免二次方开销。 */
export const lineDelta = (before: string, after: string) => {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  let end = 0;
  const common = Math.min(a.length, b.length);
  while (start < common && a[start] === b[start]) start++;
  while (end < common - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
  return { startLine: start + 1, deleteLines: a.length - start - end, insertLines: b.slice(start, b.length - end) };
};

// 当前请求与宿主投影必须能一一对应。其他扩展删改过的消息不能借原始 ID 还原。
const observations = (messages: readonly MessageLike[], entries: readonly Projection[], minChars: number) => {
  const sources = new Map<string, { entry: Projection["sourceEntry"]; result: MessageLike }>();
  const calls = new Map<string, unknown>();
  const excluded = new Set<string>();
  for (const { sourceEntry, messages: projected } of entries) {
    if (sourceEntry.type !== "message") continue;
    const raw = (sourceEntry as { message?: MessageLike }).message;
    const msg = projected[0] as MessageLike | undefined;
    if (!msg || !raw || !sourceEntry.id) continue;
    const edited = !isDeepStrictEqual(raw.content, msg.content);
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const call of msg.content) {
        if (call?.type !== "toolCall") continue;
        if (edited || calls.has(call.id)) excluded.add(call.id);
        calls.set(call.id, call);
      }
    } else if (msg.role === "toolResult" && msg.toolCallId) {
      if (edited || sources.has(msg.toolCallId)) excluded.add(msg.toolCallId);
      sources.set(msg.toolCallId, { entry: sourceEntry, result: msg });
    }
  }

  const rows: Observation[] = [];
  const seen = new Set<string>();
  const results = new Set<string>();
  const pending = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  const turnStarts: number[] = [];
  for (const [index, msg] of messages.entries()) {
    if (msg.role === "system") continue;
    if (msg.role !== "toolResult") pending.clear();
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const batch = msg.content.filter((part) => part?.type === "toolCall");
      if (batch.length) turnStarts.push(index);
      for (const call of batch) {
        if (seen.has(call.id)) excluded.add(call.id);
        seen.add(call.id);
        if (isDeepStrictEqual(calls.get(call.id), call)) pending.set(call.id, call);
      }
      continue;
    }
    const id = msg.toolCallId;
    if (msg.role !== "toolResult" || !id) continue;
    if (results.has(id)) excluded.add(id);
    results.add(id);
    const call = pending.get(id);
    const source = sources.get(id);
    if (!call || !source || excluded.has(id) || call.name !== msg.toolName || !TOOLS.has(call.name)) continue;
    pending.delete(id);
    const status = msg.structuredContent as { exit_code?: number; truncated?: boolean } | undefined;
    const details = msg.details as { truncation?: { truncated?: boolean } } | undefined;
    if (msg.isError !== false || msg.cancelled || msg.excludeFromContext || msg.truncated || status?.truncated
      || details?.truncation?.truncated
      || (msg.exitCode ?? 0) !== 0 || (status?.exit_code ?? 0) !== 0
      || !isDeepStrictEqual(source.result, msg) || !Array.isArray(msg.content) || msg.content.length !== 1) continue;
    const part = msg.content[0];
    if (part?.type !== "text" || typeof part.text !== "string" || part.text.length < minChars) continue;
    const args = call.arguments;
    if (!args || typeof args !== "object") continue;
    const read = call.name === "read";
    if (read && (typeof args.path !== "string" || !args.path || INSTRUCTIONS.test(args.path))) continue;
    if (call.name === "bash" && (typeof args.command !== "string" || isCheckOutput(args.command, part.text))) continue;
    // 参数含路径、offset、limit；即便同一文件，也不能把不同区间当成同一快照。
    rows.push({ index, turn: turnStarts.length, callId: id, entryId: source.entry.id, source: source.entry, read, args,
      key: JSON.stringify([call.name, args]), text: part.text });
  }
  return { rows: rows.filter((row) => !excluded.has(row.callId)), turnStarts };
};

type Replacement = { kind: "same" | "delta" | "masked"; text: string };

const replacement = (row: Observation, kind: Replacement["kind"], data: object): Replacement | undefined => {
  const text = encodeHistoryData({ type: "pi-compact", kind, entryId: row.entryId, recall: "pi_compact_recall", ...data });
  return text.length <= row.text.length * 0.65 ? { kind, text } : undefined;
};

const replacements = (rows: Observation[], settings: ActiveContextSettings, masked?: Map<Observation, Replacement>) => {
  const changes = new Map(masked);
  const bases = new Map<string, Observation>();
  const shortened = new Map<string, Observation>();
  for (const row of rows) {
    // 遮蔽区不参与基准选择，绝不生成依赖已遮蔽原文或另一条差分的引用。
    if (masked?.has(row)) continue;
    const base = bases.get(row.key);
    const previous = shortened.get(row.key);
    // 紧接着请求相同内容时给出全文，避免模型重复读取却只能得到引用。
    const retry = previous && row.turn === previous.turn + 1 && row.text === previous.text;
    if (base && !retry) {
      const ref = { baseEntryId: base.entryId, baseCallId: base.callId };
      const same = base.text === row.text;
      const delta = settings.delta && row.read && Math.max(base.text.length, row.text.length) <= 100_000;
      const change = same ? replacement(row, "same", ref)
        : delta && replacement(row, "delta", { ...ref, ...lineDelta(base.text, row.text) });
      if (change) {
        changes.set(row, change);
        shortened.set(row.key, row);
        continue;
      }
    }
    bases.set(row.key, row);
    shortened.delete(row.key);
  }
  return changes;
};

// 用字符估算一次原文回查和重发，按八次请求分摊。只看已结算前缀，批内追加工具不改变旧决策。
const REPLAY_HORIZON = 8;

interface CacheModel {
  provider: string;
  id: string;
  cost?: { input: number; cacheRead: number };
}

// 从已结算前缀取最近四个同模型样本。无完整计数或少于两次请求时不假设缓存收益。
const cacheBenefit = (messages: readonly MessageLike[], end: number, model?: CacheModel) => {
  if (!model) return 0;
  let read = 0, total = 0, samples = 0;
  for (let i = end - 1; i >= 0 && samples < 4; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    if (msg.provider !== model.provider || msg.model !== model.id) break;
    const usage = msg.usage as { input: number; cacheRead: number; cacheWrite: number } | undefined;
    if (!usage) continue;
    const { input, cacheRead, cacheWrite } = usage;
    if (![input, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0) || !(input + cacheRead + cacheWrite)) continue;
    total += input + cacheRead + cacheWrite;
    read += cacheRead;
    samples++;
  }
  if (samples < 2 || !read) return 0;
  const price = model.cost;
  // 价格未知时只把未命中部分当作确定收益；不把估算解释为账单。
  const ratio = price && price.input > 0 && price.cacheRead >= 0 ? Math.min(1, price.cacheRead / price.input) : 0;
  return (read / total) * (1 - ratio);
};

// 只缓存不可变来源的长度，不复制正文。完整 raw 包含 entry 外壳、详情和 JSON 转义，
// 分段时还要对 body 二次转义，并给每一页留足哈希、偏移及跨页代理对的空间。
const rawSizes = new WeakMap<object, { full: number; escaped: number }>();
const replayCost = (row: Observation, budget: number, prefix: number) => {
  let size = rawSizes.get(row.source);
  if (!size || (size.full > budget && !size.escaped)) {
    try {
      const text = JSON.stringify(row.source, null, 2);
      size = { full: text.length, escaped: text.length > budget ? JSON.stringify(text).length - 2 : 0 };
      rawSizes.set(row.source, size);
    } catch { return Infinity; }
  }
  if (size.full <= budget) return prefix + size.full;
  const max = size.full;
  const header = JSON.stringify({ ...rawSegment(row.entryId, "", max, 0, "0".repeat(64)),
    totalChars: max, nextOffset: max, limit: max }).length + 12;
  if (header >= budget) return Infinity;
  const pages = Math.ceil(size.escaped / (budget - header));
  return pages * (prefix + header) + size.escaped + budget * pages * (pages - 1) / 2;
};

const planMasking = (messages: readonly MessageLike[], rows: Observation[], turnStarts: number[],
  settings: ActiveContextSettings, baseline: Map<Observation, Replacement>, recallMaxChars: number,
  entries: readonly Projection[], branch?: readonly SessionEntryLike[], model?: CacheModel) => {
  const { batchSize, keepRecent, targetChars } = settings;
  const closed = Math.floor((turnStarts.length - keepRecent) / batchSize) * batchSize;
  if (!settings.mask || closed < batchSize) return baseline;
  const settled = rows.filter((row) => row.turn <= closed + keepRecent);
  const size = (row: Observation, changes: Map<Observation, Replacement>) => (changes.get(row)?.text ?? row.text).length;
  const total = settled.reduce((sum, row) => sum + size(row, baseline), 0);
  if (total <= targetChars) return baseline;

  const latest = messages.filter((msg) => msg.role === "user").at(-1);
  const prompt = taskPrompt(textContent(latest), branch ?? []);
  const matches = activeTaskMatcher(prompt);
  const ordinal = readOrdinal(prompt);
  const lineage = branch ?? entries.map((item) => item.sourceEntry);
  // 任务指代有歧义时只保护最早线索的末次读取，不把它当作跨窗口展开的唯一答案。
  const referenced = ordinal != null ? readAt(lineage, ordinal, prompt)
    : !matches ? initialTaskReads(lineage, prompt)?.[0] : undefined;
  const masked = new Map<Observation, Replacement>();
  let end = 0;
  let projected = total;
  for (const row of settled) {
    if (row.turn > closed || (row.turn > end && projected <= targetChars)) break;
    if (row.entryId === referenced || matches?.(row.args, row.text)) continue;
    const pointer = replacement(row, "masked", { chars: row.text.length });
    if (!pointer) continue;
    end = Math.ceil(row.turn / batchSize) * batchSize;
    masked.set(row, pointer);
    projected -= size(row, baseline) - pointer.text.length;
  }
  if (!masked.size) return baseline;

  // 遮蔽基准后，后续引用可能变成全文。只比较重建后的净节省，不把原本的去重、差分收益算进来。
  const candidate = replacements(rows, settings, masked);
  const remaining = settled.reduce((sum, row) => sum + size(row, candidate), 0);
  const gain = total - remaining;
  if (gain <= 0) return baseline;

  // 重发还包括未参与压缩的可见正文。回查不预支缓存折扣，避免低估前缀变更成本。
  let replay = remaining;
  let index = 0;
  for (const row of settled) {
    while (index < row.index) replay += messageText(messages[index++]).length;
    index = row.index + 1;
  }
  const settledEnd = turnStarts[closed + keepRecent] ?? messages.length;
  while (index < settledEnd) replay += messageText(messages[index++]).length;
  const benefit = gain * REPLAY_HORIZON * (1 - cacheBenefit(messages, settledEnd, model));
  for (const row of masked.keys()) {
    if (benefit <= replayCost(row, recallMaxChars, replay)) return baseline;
  }
  return candidate;
};

/** 只依赖本轮可见消息，不跨分支缓存快照。 */
export const projectActiveContext = <T extends { role: string }>(
  messages: T[], entries: readonly Projection[], settings: ActiveContextSettings,
  recallMaxChars = DEFAULT_CONFIG.recallMaxChars, branch?: readonly SessionEntryLike[], model?: CacheModel,
) => {
  const stats = { same: 0, delta: 0, masked: 0, savedChars: 0 };
  if (!settings.enabled) return { messages, stats };
  const { rows, turnStarts } = observations(messages as MessageLike[], entries, settings.minChars);
  const baseline = replacements(rows, settings);
  const changes = planMasking(messages, rows, turnStarts, settings, baseline, recallMaxChars, entries, branch, model);
  if (!changes.size) return { messages, stats };
  const output = messages.slice();
  for (const [row, { kind, text }] of changes) {
    output[row.index] = { ...messages[row.index], content: [{ type: "text", text }] };
    stats[kind]++;
    stats.savedChars += row.text.length - text.length;
  }
  return { messages: output, stats };
};
