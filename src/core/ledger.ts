import type { CompactionDetails, CompactReason, HistoryRecord } from "../types.ts";
import { estimateTokensFromChars } from "./content.ts";
import { hashRecords } from "./session.ts";
import { encodeHistoryData, focusedExcerpt, isHandoffManifest, HANDOFF_LIMIT, HANDOFF_TRUST, rankedEvidence } from "./handoff.ts";
import type { HandoffItem, HandoffManifest, SessionEvidence } from "./handoff.ts";
import { checkStatus } from "./work-state.ts";

type Candidate = ReturnType<typeof rankedEvidence>[number] & { terms?: string[] };

/** 只从已提交的有限 checkpoint 取回实际送达的交接项，兼容旧指针与小预算降级。 */
export const checkpointHandoff = (summary: unknown): HandoffManifest | undefined => {
  if (typeof summary !== "string" || summary.length > HANDOFF_LIMIT) return undefined;
  try {
    const data = JSON.parse(summary);
    const handoff = data?.handoff;
    if (data?.compactor === "pi-compact" && isHandoffManifest(handoff)) {
      return handoff;
    }
  } catch { /* 老 checkpoint 可以是非 JSON 文本。 */ }
  return undefined;
};

const renderItem = ({ item, slot, terms }: Candidate, width: number): HandoffItem => {
  const paths = item.modifiedBy ? item.files.slice(0, 1) : item.files;
  const files = paths.filter((file) => file.length <= Math.min(width, 240)).slice(0, 2);
  // 任务按完整条目裁剪，优先交接进行中和下一项；仍按原计划顺序呈现。
  const tasks = item.tasks;
  const taskOrder = { in_progress: 0, pending: 1, completed: 2 };
  const visible = tasks && new Set([...tasks].sort((a, b) => taskOrder[a.status] - taskOrder[b.status]).slice(0, Math.ceil(width / 100)));
  return {
    slot, kind: item.kind, entryId: item.entryId,
    excerpt: slot === "file" && !terms ? "" : focusedExcerpt(item.excerpt, terms, width, item.kind, item.isCheck),
    ...(terms ? { focused: true } : {}),
    ...(item.isCheck ? { checkStatus: checkStatus(item), ...(item.needsRecheck ? { needsRecheck: true } : {}) } : {}),
    ...(item.supersededBy ? { supersededBy: item.supersededBy } : {}),
    ...(item.modifiedBy ? { modifiedBy: item.modifiedBy } : {}),
    ...(tasks && visible ? {
      tasks: tasks.filter((task) => visible.has(task)),
      ...(tasks.length > visible.size ? { omittedTasks: tasks.length - visible.size } : {}),
    } : {}),
    ...(files.length ? { files } : {}),
    ...(item.command && width ? { command: focusedExcerpt(item.command, terms, width, "command") } : {}),
    ...(item.callEntryId ? { callEntryId: item.callEntryId } : {}),
    ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
    ...(item.isError !== undefined ? { isError: item.isError } : {}),
  };
};

// 每项单独计入转义和分隔符开销；只重排当前项，避免反复编码整份交接包。
const cost = (item: HandoffItem) => encodeHistoryData(item).length + 1;
const fitItems = (rows: Candidate[], budget: number) => {
  const items: HandoffItem[] = [];
  let used = 0;
  let reserved = 0;
  // 普通压缩优先保住头两个来源；指定重点时先让首个命中有可读摘录。
  const anchors = rows.slice(0, rows[0]?.terms ? 1 : 2);
  const minimum = [90, 48, 0].find((width) => anchors.reduce((n, row) => n + cost(renderItem(row, width)), 0) <= budget) ?? 0;
  for (const row of rows) {
    const item = renderItem(row, items.length < 2 ? minimum : 90);
    const size = cost(item);
    if (used + size > budget) break;
    // 大量短消息不能在扩展前耗尽用户额度，给最新实质请求或指定的原文留出空间。
    if (items.length >= 2 && row.item.kind === "user" && used + size + reserved > budget) break;
    if (!items.length && row.item.kind === "user") {
      reserved = Math.max(0, Math.min(Math.floor(budget * 0.65), cost(renderItem(row, budget))) - size);
    }
    items.push(item);
    used += size;
  }
  // 按实际剩余空间连续扩展，而不是把所有原文提前截断在固定档位。
  for (let i = 0; i < items.length && used < budget; i++) {
    const row = rows[i];
    let lo = i < 2 ? minimum : 90;
    let hi = Math.min(HANDOFF_LIMIT, Math.max(row.item.excerpt.length, row.item.command?.length ?? 0,
      (row.item.tasks?.length ?? 0) * 100, ...row.item.files.map((f) => f.length)));
    const base = used - cost(items[i]);
    while (lo < hi) {
      const width = Math.ceil((lo + hi) / 2);
      const candidate = renderItem(row, width);
      const size = base + cost(candidate);
      if (size <= budget) {
        items[i] = candidate;
        used = size;
        lo = width;
      } else hi = width - 1;
    }
  }
  return { items, used };
};

const renderHandoff = (
  pointer: Record<string, unknown>, evidence: SessionEvidence[], budget: number, focus = new Map<string, string[]>(),
): string | undefined => {
  const encode = (items: HandoffItem[]) => encodeHistoryData({ ...pointer, handoff: { version: 1, trust: HANDOFF_TRUST, items } });
  const available = budget - encode([]).length + 1;
  if (available <= 0) return undefined;
  const order = new Map(evidence.map((item, index) => [item.entryId, index]));
  const priority = [...focus.keys()];
  const ranked: Candidate[] = [];
  for (const { item, slot } of rankedEvidence(evidence)) {
    const terms = focus.get(item.entryId);
    if (slot === "recent" && !terms) continue;
    ranked.push({ item, terms, slot: slot !== "recent" ? slot : item.kind === "user" ? "userEvidence" : "observation" });
  }
  const users = ranked.filter(({ item }) => item.kind === "user");
  // 最近实质性要求可能同时是约束或决定，不能被“继续”取代。
  const latest = users.filter(({ slot }) => slot !== "userEvidence").sort((a, b) => order.get(b.item.entryId)! - order.get(a.item.entryId)!)[0];
  const rank = (row: Candidate) => row.terms ? priority.indexOf(row.item.entryId) : row === latest ? priority.length : priority.length + 1;
  users.sort((a, b) => rank(a) - rank(b));
  const observations = ranked.filter(({ item }) => item.kind !== "user").sort((a, b) => rank(a) - rank(b));
  // 用户原文独享一半净预算。任一侧用不完的额度由另一侧借用，总上限不变。
  const reserve = Math.floor(available / 2);
  let user = fitItems(users, reserve);
  const other = fitItems(observations, available - user.used);
  if (available - other.used > reserve) user = fitItems(users, available - other.used);
  // 呈现仍按分支时间线，避免把旧约束误读成最新更正。
  const items = [...user.items, ...other.items].sort((a, b) => order.get(a.entryId)! - order.get(b.entryId)!);
  return items.length ? encode(items) : undefined;
};

/** 预算按最终转义文本计算，只接纳完整条目。 */
export const renderLedger = (
  records: HistoryRecord[],
  _reason: CompactReason,
  keptEntryId: string,
  maxChars: number,
  options?: { extraHeaderLines?: string[]; windowId?: string; evidence?: SessionEvidence[]; focus?: Map<string, string[]>; handoffMaxChars?: number },
): { text: string; omitted: number; sourceHash: string } => {
  const omitted = new Set(records.map((record) => record.entryId)).size;
  const sourceHash = hashRecords(records);
  // 审计指针对无交接数据和小预算同样可用。
  const payload: Record<string, unknown> = {
    compactor: "pi-compact",
    sourceCount: omitted,
    sourceHash,
    keptEntryId,
  };
  if (options?.windowId) payload.windowId = options.windowId;
  let text = encodeHistoryData(payload);
  if (options?.evidence?.length) {
    const budget = Math.min(maxChars, HANDOFF_LIMIT, options.handoffMaxChars ?? HANDOFF_LIMIT);
    if (text.length < budget) text = renderHandoff(payload, options.evidence, budget, options.focus) ?? text;
  }
  return { text: text.length <= maxChars ? text : maxChars >= 2 ? "{}" : "", omitted, sourceHash };
};

export const buildDetails = (
  records: HistoryRecord[],
  reason: CompactReason,
  keptEntryId: string,
  omittedRecordCount: number,
  checkpointChars: number,
  summaryMaxChars: number,
  window?: CompactionDetails["window"],
  /** 已由 renderLedger 算出的 sourceHash；传入时不再对同一批 records 重复哈希。 */
  sourceHash?: string,
): CompactionDetails => ({
  compactor: "pi-compact",
  version: 1,
  reason,
  sourceEntryIds: [...new Set(records.map((record) => record.entryId))],
  sourceHash: sourceHash ?? hashRecords(records),
  sourceRecordCount: records.length,
  keptEntryId,
  omittedRecordCount,
  checkpointChars,
  summaryMaxChars,
  estimatedTokensAfter: estimateTokensFromChars(checkpointChars),
  ...(window ? { window } : {}),
});
