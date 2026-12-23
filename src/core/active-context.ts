import { isDeepStrictEqual } from "node:util";
import type { ActiveContextSettings, MessageLike } from "../types.ts";
import { encodeHistoryData, isCheckOutput } from "./handoff.ts";

interface Projection {
  sourceEntry: { id: string; type: string };
  messages: readonly { role: string }[];
}

interface Observation {
  index: number;
  turn: number;
  entryId: string;
  callId: string;
  read: boolean;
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
  const sources = new Map<string, { entryId: string; result: MessageLike }>();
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
      sources.set(msg.toolCallId, { entryId: sourceEntry.id, result: msg });
    }
  }

  const rows: Observation[] = [];
  const seen = new Set<string>();
  const results = new Set<string>();
  const pending = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  let turn = 0;
  for (const [index, msg] of messages.entries()) {
    if (msg.role === "system") continue;
    if (msg.role !== "toolResult") pending.clear();
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const batch = msg.content.filter((part) => part?.type === "toolCall");
      if (batch.length) turn++;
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
    rows.push({ index, turn, callId: id, entryId: source.entryId, read, key: JSON.stringify([call.name, args]), text: part.text });
  }
  return { rows: rows.filter((row) => !excluded.has(row.callId)), turn };
};

type Replacement = { kind: "same" | "delta" | "masked"; text: string };

const replacements = (rows: Observation[], settings: ActiveContextSettings, cutoff = 0) => {
  const changes = new Map<Observation, Replacement>();
  const bases = new Map<string, Observation>();
  const shortened = new Map<string, Observation>();
  for (const row of rows) {
    const replace = (kind: Replacement["kind"], data: object) => {
      const text = encodeHistoryData({ type: "pi-compact", kind, entryId: row.entryId, recall: "pi_compact_recall", ...data });
      if (text.length > row.text.length * 0.65) return false;
      changes.set(row, { kind, text });
      return true;
    };
    // 遮蔽区不参与基准选择，绝不生成依赖已遮蔽原文或另一条差分的引用。
    if (row.turn <= cutoff) {
      replace("masked", { chars: row.text.length });
      continue;
    }
    const base = bases.get(row.key);
    const previous = shortened.get(row.key);
    // 紧接着请求相同内容时给出全文，避免模型重复读取却只能得到引用。
    const retry = previous && row.turn === previous.turn + 1 && row.text === previous.text;
    if (base && !retry) {
      const ref = { baseEntryId: base.entryId, baseCallId: base.callId };
      const same = base.text === row.text;
      const delta = settings.delta && row.read && Math.max(base.text.length, row.text.length) <= 100_000;
      if (same ? replace("same", ref) : delta && replace("delta", { ...ref, ...lineDelta(base.text, row.text) })) {
        shortened.set(row.key, row);
        continue;
      }
    }
    bases.set(row.key, row);
    shortened.delete(row.key);
  }
  return changes;
};

// 只在完整批次结束时计算预算，批内新增消息不改变已发前缀。按去重、差分后的大小决定是否遮蔽。
const maskBoundary = (rows: Observation[], changes: Map<Observation, Replacement>, turn: number, settings: ActiveContextSettings) => {
  const { batchSize, keepRecent, targetChars } = settings;
  const closed = Math.floor((turn - keepRecent) / batchSize) * batchSize;
  if (!settings.mask || closed < batchSize) return 0;
  const batches = new Map<number, number>();
  let excess = -targetChars;
  for (const row of rows) {
    if (row.turn > closed + keepRecent) break;
    const size = (changes.get(row)?.text ?? row.text).length;
    excess += size;
    if (row.turn > closed) continue;
    const end = Math.ceil(row.turn / batchSize) * batchSize;
    batches.set(end, (batches.get(end) ?? 0) + size);
  }
  // 软目标：指针和重新建立的全文基准也占空间，不以牺牲近期内容为代价硬截断。
  let cutoff = 0;
  for (const [end, size] of batches) {
    if (excess <= 0) break;
    cutoff = end;
    excess -= size;
  }
  return cutoff;
};

/** 只依赖本轮可见消息，不跨分支缓存快照。 */
export const projectActiveContext = <T extends { role: string }>(
  messages: T[], entries: readonly Projection[], settings: ActiveContextSettings,
) => {
  const stats = { same: 0, delta: 0, masked: 0, savedChars: 0 };
  if (!settings.enabled) return { messages, stats };
  const { rows, turn } = observations(messages as MessageLike[], entries, settings.minChars);
  let changes = replacements(rows, settings);
  const cutoff = maskBoundary(rows, changes, turn, settings);
  if (cutoff) changes = replacements(rows, settings, cutoff);
  if (!changes.size) return { messages, stats };
  const output = messages.slice();
  for (const [row, { kind, text }] of changes) {
    output[row.index] = { ...messages[row.index], content: [{ type: "text", text }] };
    stats[kind]++;
    stats.savedChars += row.text.length - text.length;
  }
  return { messages: output, stats };
};
