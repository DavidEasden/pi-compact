import type { CompactionDetails, CompactReason, HistoryRecord } from "../types.ts";
import { estimateTokensFromChars } from "./content.ts";
import { hashRecords } from "./session.ts";
import { encodeHistoryData, evidenceExcerpt, isHandoffManifest, HANDOFF_TRUST, rankedEvidence } from "./handoff.ts";
import type { HandoffItem, HandoffManifest, SessionEvidence } from "./handoff.ts";

const HANDOFF_LIMIT = 3000;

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

const renderHandoff = (pointer: Record<string, unknown>, evidence: SessionEvidence[], budget: number): string | undefined => {
  const ranked = rankedEvidence(evidence).filter(({ slot }) => slot !== "recent");
  const order = new Map(evidence.map((item, index) => [item.entryId, index]));
  const encode = (count: number, width: number): string => {
    // 优先级决定哪些项入选，呈现顺序沿分支时间线，避免旧约束被误读成最新更正。
    const selected = ranked.slice(0, count).sort((a, b) => order.get(a.item.entryId)! - order.get(b.item.entryId)!);
    const items = selected.map(({ item, slot }): HandoffItem => {
      const files = item.files.filter((file) => file.length <= Math.min(width, 240)).slice(0, 2);
      return {
        slot, kind: item.kind, entryId: item.entryId,
        excerpt: slot === "file" ? "" : evidenceExcerpt(item.excerpt, width, item.kind, item.isCheck),
        ...(files.length ? { files } : {}),
        ...(item.command && width ? { command: evidenceExcerpt(item.command, width, "command") } : {}),
        ...(item.callEntryId ? { callEntryId: item.callEntryId } : {}),
        ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
        ...(item.isError !== undefined ? { isError: item.isError } : {}),
      };
    });
    return encodeHistoryData({ ...pointer, handoff: { version: 1, trust: HANDOFF_TRUST, items } });
  };
  // 优先让目标、更正和最近验证都有可读摘录。极小预算下保留其来源 ID。
  for (let count = ranked.length; count > 0; count--) {
    for (const width of [360, 180, 90, ...(count <= 3 ? [48, 0] : [])]) {
      const text = encode(count, width);
      if (text.length <= budget) return text;
    }
  }
  return undefined;
};

/** 预算按最终转义文本计算，只接纳完整条目。 */
export const renderLedger = (
  records: HistoryRecord[],
  _reason: CompactReason,
  keptEntryId: string,
  maxChars: number,
  options?: { extraHeaderLines?: string[]; windowId?: string; evidence?: SessionEvidence[]; handoffMaxChars?: number },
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
    if (text.length < budget) text = renderHandoff(payload, options.evidence, budget) ?? text;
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
