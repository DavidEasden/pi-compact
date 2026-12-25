import type { HistoryRecord, MemoryCreatePayload, MemoryRecord, SessionEntryLike } from "../types.ts";
import { contentHash } from "./store.ts";
import type { MemoryEventInput } from "./store.ts";
import { durableKind, isSensitive } from "./language/intent.ts";

export interface DerivedDraft {
  recordId: string;
  payload: MemoryCreatePayload;
}

const testSummary = (output: string): string | undefined => {
  const passed = output.match(/\b(\d+)\s+(?:passed|passing)\b/i);
  const failed = output.match(/\b(\d+)\s+(?:failed|failing)\b/i);
  if (!passed && !failed) return undefined;
  return `tests: ${passed ? `${passed[1]} passed` : "unknown passed"}, ${failed ? `${failed[1]} failed` : "unknown failed"}`;
};

const CANDIDATE_RULES: Array<{ kind: "preference" | "constraint" | "decision"; durable: RegExp; explicit: RegExp }> = [
  { kind: "preference", durable: /(?:我(?:更)?(?:喜欢|偏好|习惯)|以后|今后|始终|默认|always|from now on|by default|every time)/i, explicit: /(?:我(?:更)?(?:喜欢|偏好|习惯|希望)|请(?:始终|优先|默认)|I (?:prefer|always|usually)|please always)/i },
  { kind: "constraint", durable: /(?:以后|今后|始终|任何情况下|本项目|这个项目|项目中|always|never|for this project|in this project|from now on)/i, explicit: /(?:必须|不得|禁止|不允许|不要|不能|只能|must(?: not| always)?|never|do not|don't|only use|avoid)/i },
  { kind: "decision", durable: /(?:本项目|这个项目|项目中|长期|默认|将继续|for this project|in this project|going forward|by default)/i, explicit: /(?:决定|采用|选用|选择|使用|decided to use|we will use|adopted)/i },
];
export const durableCandidates = (text: string): Array<{ kind: "preference" | "constraint" | "decision"; content: string }> => {
  const sentences = text.split(/(?<=[。！？；;؟])\s*|(?<=[.!?])\s+(?=\p{Lu})|\n+/u).map((part) => part.trim()).filter(Boolean);
  const candidates: Array<{ kind: "preference" | "constraint" | "decision"; content: string }> = [];
  for (const sentence of sentences) {
    if (sentence.length > 240 || /[?？؟]/u.test(sentence) || isSensitive(sentence)) continue;
    const rule = CANDIDATE_RULES.find(({ durable, explicit }) => durable.test(sentence) && explicit.test(sentence));
    const kind = rule?.kind ?? durableKind(sentence);
    if (kind) candidates.push({ kind, content: sentence });
  }
  return candidates;
};

/** 派生 files 记录最多保留的文件数/字符数；超出时标记省略，避免单条记忆无限膨胀。 */
const MAX_DERIVED_FILES = 12;
const MAX_DERIVED_FILES_CHARS = 1200;
const MAX_DERIVED_SOURCE_IDS = 64;

export const derivedFactKey = (content: string): string => content.normalize("NFKC").replace(/\s+/g, " ").trim();

/** 仅从原文直接提取操作事实和带持续性标记的用户规则；所有候选均为 session provisional。 */
export const deriveFacts = (records: HistoryRecord[], windowSourceHash: string, sessionId: string): DerivedDraft[] => {
  const drafts: DerivedDraft[] = [];
  const seen = new Set<string>();
  const push = (
    content: string,
    sourceEntryIds: string[],
    memoryKind: "derived" | "preference" | "constraint" | "decision",
    ruleKind: string,
  ) => {
    if (isSensitive(content)) return;
    const canonicalContent = derivedFactKey(content);
    const key = `${memoryKind}\n${canonicalContent}`;
    if (seen.has(key)) return;
    seen.add(key);
    const recordId = `mem_rule_${contentHash(`${sessionId}\n${key}`).slice(0, 16)}`;
    drafts.push({
      recordId,
      payload: {
        kind: memoryKind,
        content: canonicalContent,
        scope: "session",
        status: "provisional",
        priority: "low",
        sourceEntryIds: [...new Set(sourceEntryIds)].slice(0, MAX_DERIVED_SOURCE_IDS),
        sourceHash: windowSourceHash,
        provenance: `rule:${ruleKind}`,
      },
    });
  };

  // 文件路径按当前窗口聚合为一条记录，避免每个路径各写一条 provisional 记忆。
  const fileSources = new Map<string, string>();
  for (const record of records) {
    if (record.sourceClass === "derived") continue;
    for (const file of record.files) {
      const path = file.trim();
      if (path && !fileSources.has(path)) fileSources.set(path, record.entryId);
    }
  }
  if (fileSources.size > 0) {
    const included: string[] = [];
    let content = "files:";
    for (const file of fileSources.keys()) {
      if (included.length >= MAX_DERIVED_FILES) break;
      const next = `${content} ${file}`;
      if (included.length > 0 && next.length > MAX_DERIVED_FILES_CHARS) break;
      content = next;
      included.push(file);
    }
    const omitted = fileSources.size - included.length;
    if (omitted > 0) content += ` (+${omitted} more)`;
    push(content, included.map((file) => fileSources.get(file)!), "derived", "files");
  }

  for (const record of records) {
    if (record.sourceClass === "derived") continue;
    if (record.kinds.includes("user")) {
      for (const candidate of durableCandidates(record.text)) {
        push(candidate.content, [record.entryId], candidate.kind, candidate.kind);
      }
    }
    if (!record.kinds.includes("bash") && !record.kinds.includes("tool_result")) continue;
    const raw = record.raw as SessionEntryLike;
    const command = raw?.message?.command;
    const exitCode = raw?.message?.exitCode;
    if (typeof command === "string" && command.trim()) {
      const exit = typeof exitCode === "number" ? ` exitCode=${exitCode}` : "";
      push(`command: ${command}${exit}`, [record.entryId], "derived", "command");
    }
    const output = String(raw?.message?.output ?? record.text);
    const tests = testSummary(output);
    if (tests) push(tests, [record.entryId], "derived", "tests");
  }
  return drafts.slice(0, 50);
};

export interface DerivedPlan {
  events: MemoryEventInput[];
  createdCount: number;
}

/**
 * 基于当前日志投影规划本次派生写入：
 * - 同一 session 内相同事实内容（含历史上已终结的记录）只派生一次；
 * - 新的聚合 files 记录创建时，同 session 仍 live 的旧 rule:file/rule:files provisional 记录会被 resolve；
 * - 不修改任何用户写入的记忆。
 */
export const planDerivedEvents = (existingRecords: MemoryRecord[], drafts: DerivedDraft[], sessionId: string): DerivedPlan => {
  const events: MemoryEventInput[] = [];
  const existing = new Set(existingRecords.map((record) => record.id));
  const existingFacts = new Set(existingRecords
    .filter((record) => record.author === "rule" && record.scope === "session" && record.sessionId === sessionId)
    .map((record) => derivedFactKey(record.content)));
  // 旧的逐文件派生记录（rule:file）与上一窗口的聚合 files 记录，在新聚合记录创建时一并 resolve。
  // 默认列表始终只保留一条当前 live 的文件集合记录，历史记录仍留在日志里可回查。
  const liveFileRules = existingRecords.filter((record) => (
    record.author === "rule" && record.scope === "session" && record.sessionId === sessionId
    && record.status === "provisional"
    && (record.provenance === "rule:files" || record.provenance === "rule:file")
  ));
  let createdCount = 0;
  for (const draft of drafts) {
    const factKey = derivedFactKey(draft.payload.content);
    if (existing.has(draft.recordId) || existingFacts.has(factKey)) continue;
    if (draft.payload.provenance === "rule:files") {
      for (const record of liveFileRules) {
        events.push({ type: "resolve", recordId: record.id, author: "rule", sessionId, payload: { reason: "rule:files-replaced" } });
      }
    }
    events.push({ type: "create", recordId: draft.recordId, author: "rule", sessionId, payload: draft.payload });
    existing.add(draft.recordId);
    existingFacts.add(factKey);
    createdCount += 1;
  }
  return { events, createdCount };
};
