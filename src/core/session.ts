import { createHash } from "node:crypto";
import { HISTORY_TOOL } from "./handoff.ts";
import { hashText } from "./jsonl.ts";
import { normalizeText, normalizeWords } from "./language/text.ts";
import { weakMatcher } from "./language/fuzzy.ts";
import { runtimeStats } from "./runtime-stats.ts";
import type { HistoryRecord, MessageLike, SearchHit, SessionEntryLike, SourceClass } from "../types.ts";
import { messageFiles, messageKinds, messageText, queryTerms, matchSnippet, thinkingOf, toolCallIds } from "./content.ts";

const DERIVED_CUSTOM_TYPES = new Set([
  "compaction",
  "branch_summary",
  "pi-compact-recall",
  "pi-compact-auto-recall",
  "pi-compact-memory-hint",
  "pi-compact-resume",
]);

const entryMessage = (entry: SessionEntryLike): MessageLike | undefined => {
  if (entry.type === "message" && entry.message) {
    const message = entry.message as MessageLike;
    // Pi 0.86+ 把当前 prompt 与工具声明持久化为 role=system 的 message entry，
    // 它不是对话历史；记录它只会产生 text 为空、files 误抓 sections.cwd 的噪音命中。
    if (message.role === "system") return undefined;
    return message;
  }
  if (entry.type === "custom_message") {
    return { role: "custom", customType: String(entry.customType ?? "custom"), content: entry.content };
  }
  if (entry.type === "branch_summary" && typeof entry.summary === "string") {
    return { role: "custom", customType: "branch_summary", content: entry.summary };
  }
  if (entry.type === "compaction" && typeof entry.summary === "string") {
    return { role: "custom", customType: "compaction", content: entry.summary };
  }
  return undefined;
};

export const classifySource = (entry: SessionEntryLike, message?: MessageLike): SourceClass => {
  if (entry.type === "compaction" || entry.type === "branch_summary") return "derived";
  const customType = String(entry.customType ?? message?.customType ?? "");
  if (DERIVED_CUSTOM_TYPES.has(customType)) return "derived";
  if (message?.role === "toolResult" && HISTORY_TOOL.test(message.toolName ?? "")) return "derived";
  if (message?.role === "assistant" && Array.isArray(message.content)) {
    const calls = message.content.filter((part) => part?.type === "toolCall");
    if (calls.length && calls.every((part) => HISTORY_TOOL.test(part.name))) return "derived";
  }
  return "primary";
};

type IdentifiedSessionEntry = SessionEntryLike & { id: string };

const recordFromMessage = (entry: IdentifiedSessionEntry, message: MessageLike, sourceOrdinal: number): HistoryRecord => {
  const customType = typeof message.customType === "string"
    ? message.customType
    : typeof entry.customType === "string" ? entry.customType : undefined;
  const thinkingText = thinkingOf(message.content);
  // 混合批次仍保留普通工具，查询参数和模型提议只允许显式回放。
  const visible = message.role === "assistant" && Array.isArray(message.content)
    ? { ...message, content: message.content.filter((part) => part?.type !== "toolCall" || !HISTORY_TOOL.test(part.name)) }
    : message;
  return {
    entryId: entry.id,
    parentId: entry.parentId,
    timestamp: entry.timestamp,
    kinds: messageKinds(message) as HistoryRecord["kinds"],
    text: messageText(visible),
    files: messageFiles(visible),
    toolCallIds: toolCallIds(message),
    sourceOrdinal,
    raw: entry,
    message,
    sourceClass: classifySource(entry, message),
    customType,
    thinkingText: thinkingText || undefined,
  };
};

export const entryToRecord = (entry: SessionEntryLike, sourceOrdinal: number): HistoryRecord | undefined => {
  if (!entry.id) return undefined;
  const message = entryMessage(entry);
  return message ? recordFromMessage(entry as IdentifiedSessionEntry, message, sourceOrdinal) : undefined;
};

export const recordsFromProjectedEntries = (entries: Array<{ sourceEntry: unknown; messages: unknown[] }>): HistoryRecord[] => {
  const result: HistoryRecord[] = [];
  let ordinal = 0;
  for (const projected of entries) {
    const sourceEntry = projected.sourceEntry as SessionEntryLike;
    const message = projected.messages.find((candidate: any) => candidate?.role !== "system") as MessageLike | undefined;
    if (!message || !sourceEntry.id) continue;
    // Pi 替换工具正文时保留原 details；不能从它恢复被替换的任务内容。
    const editedPlan = message.role === "toolResult" && message.toolName === "todo"
      && sourceEntry.message && sourceEntry.message.content !== message.content;
    result.push(recordFromMessage(sourceEntry as IdentifiedSessionEntry, editedPlan ? { ...message, details: undefined } : message, ordinal));
    ordinal++;
  }
  return result;
};

export const recordsFromEntries = (entries: SessionEntryLike[], allowedIds?: Set<string>): HistoryRecord[] => {
  const result: HistoryRecord[] = [];
  let ordinal = 0;
  for (const entry of entries) {
    // 先按 active lineage 过滤，避免为兄弟分支构造 text/files/kinds。
    if (allowedIds && (typeof entry.id !== "string" || !allowedIds.has(entry.id))) continue;
    const record = entryToRecord(entry, ordinal);
    if (!record) continue;
    ordinal++;
    result.push(record);
  }
  return result;
};

interface BranchIndex {
  entries: SessionEntryLike[];
  records: HistoryRecord[];
  pending: Map<string, { name: string; files: string[]; fileRead?: HistoryRecord["fileRead"]; fileChange?: string }>;
  // 稀疏倒排表只为实际查询过的词构建，每次只扫描新增记录。
  terms: Map<string, { length: number; ids: Set<string> }>;
  weak: Map<string, WeakMap<HistoryRecord, string>>;
}

const branches = new WeakMap<object, BranchIndex>();
const byCorpus = new WeakMap<HistoryRecord[], BranchIndex>();

/** Pi 分支是不可变条目的浅拷贝。切换分支、重载或替换同 ID 对象均丢弃旧索引。 */
export const indexedBranch = (manager: object, entries: SessionEntryLike[]): HistoryRecord[] => {
  let index = branches.get(manager);
  if (!index || index.entries.length > entries.length || index.entries.some((entry, i) => entry !== entries[i])) {
    index = { entries: [], records: [], pending: new Map(), terms: new Map(), weak: new Map() };
    branches.set(manager, index);
    byCorpus.set(index.records, index);
  }
  runtimeStats.recall.reused += index.records.length;
  for (let i = index.entries.length; i < entries.length; i++) {
    const entry = entries[i];
    const record = entryToRecord(entry, index.records.length);
    index.entries.push(entry);
    if (!record) continue;
    const message = record.message;
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type !== "toolCall" || typeof part.id !== "string" || typeof part.name !== "string") continue;
        const { path, offset, limit } = part.arguments ?? {};
        const fileRead = part.name === "read" && typeof path === "string" && path.length > 0 && path.length < 1000
          && (offset == null || (Number.isSafeInteger(offset) && offset > 0))
          && (limit == null || (Number.isSafeInteger(limit) && limit > 0))
          ? { path, offset: offset ?? 1, limit: limit ?? undefined } : undefined;
        const fileChange = (part.name === "edit" || part.name === "write") && typeof path === "string" ? path : undefined;
        index.pending.set(part.id, { name: part.name, files: messageFiles({ content: [part] }), fileRead, fileChange });
      }
    }
    if (message?.role === "toolResult" && message.toolCallId) {
      const call = index.pending.get(message.toolCallId);
      index.pending.delete(message.toolCallId);
      if (call && (!message.toolName || call.name === message.toolName)) {
        record.files = [...new Set([...call.files, ...record.files])];
        if (call.fileRead) record.fileRead = call.fileRead;
        if (call.fileChange && message.isError === false) record.fileChange = call.fileChange;
        if (HISTORY_TOOL.test(call.name)) record.sourceClass = "derived";
      }
    }
    index.records.push(record);
    runtimeStats.recall.indexed++;
  }
  return index.records;
};

const searchText = (record: HistoryRecord) => record.files.length ? `${record.text}\n${record.files.join(" ")}` : record.text;
const postings = (records: HistoryRecord[], terms: string[], normalize: typeof normalizeText) => {
  const index = byCorpus.get(records);
  // 大历史退回逐条匹配，限制常驻命中集合；不缓存正文副本。
  if (!index || records.length > 20000 || terms.length > 24) return undefined;
  const pending = terms.map((term) => {
    const row = index.terms.get(term) ?? { length: 0, ids: new Set<string>() };
    index.terms.delete(term);
    index.terms.set(term, row);
    if (index.terms.size > 24) index.terms.delete(index.terms.keys().next().value!);
    return { term, row };
  });
  const start = Math.min(records.length, ...pending.map(({ row }) => row.length));
  for (let i = start; i < records.length; i++) {
    const text = normalize(searchText(records[i]));
    for (const { term, row } of pending) {
      if (i >= row.length && text.includes(term)) row.ids.add(records[i].entryId);
    }
  }
  for (const { row } of pending) row.length = records.length;
  return index.terms;
};

const isEcho = (record: HistoryRecord): boolean => record.sourceClass === "derived"
  && (record.customType === "pi-compact-auto-recall" || record.customType === "pi-compact-recall"
    || record.kinds.includes("tool_result") || record.kinds.includes("tool_call"));

export const activeEntryIds = (sessionManager: any): Set<string> => {
  try {
    const branch = sessionManager.getBranch?.();
    if (!Array.isArray(branch)) return new Set<string>();
    return new Set<string>(branch.map((entry: any) => entry.id).filter((id: unknown): id is string => typeof id === "string"));
  } catch {
    // 查询 active lineage 失败时宁可不召回，也不扩大到兄弟分支。
    return new Set<string>();
  }
};

const stableEntryProjection = (record: HistoryRecord) => ({
  id: record.entryId,
  parentId: record.parentId ?? null,
  timestamp: record.timestamp ?? null,
  raw: record.raw,
});

export const hashRecords = (records: HistoryRecord[]): string => createHash("sha256").update(JSON.stringify(records.map(stableEntryProjection))).digest("hex");

export const searchRecords = (records: HistoryRecord[], query: string, options: {
  file?: string;
  kind?: string;
  maxResults?: number;
  page?: number;
  cursor?: number;
  sourceClass?: SourceClass | "all";
  /** 自动提示的投影过滤必须先于排名、去重及分页。 */
  accept?: (record: HistoryRecord) => boolean;
  /** 已规范化的检索词；提供时跳过 queryTerms，供自动召回高置信门控使用。手动检索不要传此字段。 */
  terms?: string[];
  /** 自动恢复在倒排命中后、计算词频及截取结果前复核词边界和最低覆盖度。 */
  refine?: (record: HistoryRecord, matched: string[]) => string[];
  /** 可选本地余弦排名，从 1 开始；只在手动检索时传入。 */
  semantic?: ReadonlyMap<string, number>;
} = {}): SearchHit[] => {
  const terms = options.terms?.length
    ? [...new Set(options.terms.map(normalizeText).filter((term) => term.length > 0))]
    : queryTerms(query);
  if (terms.length === 0 && !options.file) return [];
  // 单词不含空格时，合并空白不会改变任何命中。
  const normalize = terms.some((term) => term.includes(" ")) ? normalizeText : normalizeWords;
  const index = postings(records, terms, normalize);
  const phrase = options.terms ? "" : normalizeText(query);
  const weak = options.terms ? undefined : weakMatcher(query);
  // 仅记住当前分支最近四次自然语言查询的命中词或空串；不缓存正文。
  const cache = weak && index ? byCorpus.get(records)?.weak : undefined;
  const matches = cache?.get(phrase) ?? new WeakMap<HistoryRecord, string>();
  if (cache) {
    cache.delete(phrase);
    cache.set(phrase, matches);
    if (cache.size > 4) cache.delete(cache.keys().next().value!);
  }
  const candidates = records.filter((record) => {
    if (options.accept && !options.accept(record)) return false;
    if (!options.sourceClass && isEcho(record)) return false;
    if (options.sourceClass && options.sourceClass !== "all" && record.sourceClass !== options.sourceClass) return false;
    return true;
  });
  // df 只需要统计 query term 是否出现在记录中，与下面的 matched 共用一次 includes；
  // 不能对每条记录的全文重新分词，否则长历史或大 toolResult 会让搜索退化为秒级。
  const documentFrequency = new Map<string, number>();
  const matchedByRecord = new Map<string, string[]>();
  for (const record of candidates) {
    const lower = index ? "" : normalize(searchText(record));
    const found = terms.filter((term) => index ? index.get(term)!.ids.has(record.entryId) : lower.includes(term));
    const matched = found.length && options.refine ? options.refine(record, found) : found;
    matchedByRecord.set(record.entryId, matched);
    for (const term of matched) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }
  const hits: SearchHit[] = [];
  const weight = (term: string) => 1 + 4 / (documentFrequency.get(term) ?? 1)
    + (term === phrase ? 5 : 0) + (/[a-z]+\d{2,}|[._/\\-]/i.test(term) ? 2 : 0);
  candidates.forEach((record) => {
    if (options.file && !record.files.some((file) => file.includes(options.file!))) return;
    if (options.kind && !record.kinds.includes(options.kind as any)) return;
    const matched = matchedByRecord.get(record.entryId) ?? [];
    if (terms.length > 0 && matched.length === 0) {
      if (!weak) return;
      const focus = matches.get(record) ?? weak(normalizeWords(record.text)) ?? "";
      matches.set(record, focus);
      if (focus) hits.push({ ...record, score: record.sourceClass === "derived" ? 0.01 : 0.05, snippet: "", focus });
      return;
    }
    const fileBoost = options.file || record.files.some((file) => terms.some((term) => normalizeText(file).includes(term))) ? 8 : 0;
    const lengthNorm = 1 / Math.log10(10 + record.text.length);
    const derivedWeight = record.sourceClass === "derived" ? 0.2 : 1;
    const score = (matched.reduce((total, term) => total + weight(term), 0) + fileBoost) * lengthNorm * derivedWeight;
    // snippet 只为最终分页结果生成，避免为所有命中记录各复制 700 字符。
    hits.push({ ...record, score, snippet: "" });
  });
  const page = Math.max(1, options.page ?? 1);
  const size = Math.max(1, options.maxResults ?? 8);
  // 技术词同时命中的长日志不能被只含一个词的短消息挤出候选页。手动搜索仍用原排名。
  const coverage = (hit: SearchHit) => options.refine ? matchedByRecord.get(hit.entryId)!.length : 0;
  const ranked = hits.sort((a, b) => Number(!!a.focus) - Number(!!b.focus) || coverage(b) - coverage(a)
    || b.score - a.score || b.sourceOrdinal - a.sourceOrdinal);
  const semantic = options.semantic;
  if (semantic?.size) {
    // 先分别排名，再用倒数排名融合。双路命中只有一个来源，完整短语优先。
    const lexical = new Set<string>();
    for (const [i, hit] of ranked.entries()) {
      lexical.add(hit.entryId);
      hit.score = (hit.focus ? 0.4 : 1) / (20 + i + 1);
      if (phrase && matchedByRecord.get(hit.entryId)?.includes(phrase)) hit.score += 1;
    }
    for (const row of candidates) {
      if (!semantic.has(row.entryId) || lexical.has(row.entryId) || row.sourceClass !== "primary"
        || row.message?.role !== "user" || (options.kind && options.kind !== "user")
        || (options.file && !row.files.some((file) => file.includes(options.file!)))) continue;
      ranked.push({ ...row, score: 0, snippet: "" });
    }
    for (const hit of ranked) {
      const rank = semantic.get(hit.entryId);
      if (rank) hit.score += 0.95 / (20 + rank);
    }
    ranked.sort((a, b) => b.score - a.score || b.sourceOrdinal - a.sourceOrdinal);
  }
  const seenIds = new Set<string>();
  const seenText = new Set<string>();
  const unique: SearchHit[] = [];
  // 只需要凑够当前分页所需的唯一结果，不必为全部命中记录生成去重文本。
  const start = options.cursor ?? (page - 1) * size;
  const pageLimit = start + size;
  for (const hit of ranked) {
    if (unique.length >= pageLimit) break;
    const textKey = createHash("sha256").update(hit.text).update(JSON.stringify([
      hit.kinds, hit.files, hit.message?.exitCode, hit.message?.isError, hit.sourceClass,
    ])).digest("hex");
    if (seenIds.has(hit.entryId)) continue;
    if (textKey && seenText.has(textKey)) continue;
    seenIds.add(hit.entryId);
    if (textKey) seenText.add(textKey);
    unique.push(hit);
  }
  return unique.slice(start, pageLimit).map((hit) => {
    const matched = matchedByRecord.get(hit.entryId) ?? [];
    const focus = matched.length ? [...matched].sort((a, b) => weight(b) - weight(a)) : [hit.focus ?? options.file ?? ""];
    if (options.refine) return { ...hit, matchedTerms: focus };
    return { ...hit, focus: focus[0], snippet: matchSnippet(`${hit.text}\n${hit.files.join(" ")}`, focus) };
  });
};

export const listRecords = (records: HistoryRecord[], options: {
  page?: number;
  cursor?: number;
  maxResults?: number;
  kind?: string;
  sourceClass?: SourceClass | "all";
} = {}): HistoryRecord[] => {
  const filtered = records.filter((record) => {
    if (!options.sourceClass && isEcho(record)) return false;
    if (options.sourceClass && options.sourceClass !== "all" && record.sourceClass !== options.sourceClass) return false;
    if (options.kind && !record.kinds.includes(options.kind as any)) return false;
    return true;
  });
  const page = Math.max(1, options.page ?? 1);
  const size = Math.max(1, options.maxResults ?? 8);
  const start = options.cursor ?? (page - 1) * size;
  return [...filtered].sort((left, right) => right.sourceOrdinal - left.sourceOrdinal).slice(start, start + size);
};

export const recordsForEntryIds = (records: HistoryRecord[], ids: string[]): HistoryRecord[] => {
  const wanted = new Set(ids);
  return records.filter((record) => wanted.has(record.entryId));
};

/** 分段偏移量指向相同的完整 JSON 字符串，而非二次转义后的传输文本。 */
export const rawSegment = (entryId: string, full: string, offset: number, limit: number, rawHash = hashText(full)) => {
  const body = full.slice(offset, offset + limit);
  const end = offset + body.length;
  return {
    entryId, offset, limit: body.length, totalChars: full.length, rawHash,
    truncated: offset > 0 || end < full.length,
    nextOffset: body.length && end < full.length ? end : undefined, body,
  };
};

export const rawEntryText = (record: HistoryRecord, options?: { offset?: number; limit?: number }): string => {
  const full = JSON.stringify(record.raw, null, 2);
  if (options?.offset == null && options?.limit == null) return full;
  return JSON.stringify(rawSegment(record.entryId, full, Math.max(0, options.offset ?? 0), Math.max(0, options.limit ?? full.length)));
};
