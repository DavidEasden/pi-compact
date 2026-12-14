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
  // 每项都有固定 JSON 开销，最多按预算可容纳的项数尝试，避免大量约束导致平方级试排。
  const ranked = rankedEvidence(evidence).filter(({ slot }) => slot !== "recent").slice(0, Math.ceil(budget / 50));
  const order = new Map(evidence.map((item, index) => [item.entryId, index]));
  const encode = (widths: number[]): string => {
    // 优先级决定哪些项入选，呈现顺序沿分支时间线，避免旧约束被误读成最新更正。
    const selected = ranked.slice(0, widths.length).map((row, i) => ({ ...row, width: widths[i] })).sort((a, b) => order.get(a.item.entryId)! - order.get(b.item.entryId)!);
    const items = selected.map(({ item, slot, width }): HandoffItem => {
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
  // 基础摘录优先覆盖多个位置，再按重要性逐条扩展，短条目的余量可借给长条目。
  for (let count = ranked.length; count > 0; count--) {
    for (const minimum of count <= 3 ? [90, 48, 0] : [90]) {
      const widths = Array<number>(count).fill(minimum);
      let best = encode(widths);
      if (best.length > budget) continue;
      for (let i = 0; i < count; i++) {
        for (const width of [360, 240, 180, 120, 90, 48]) {
          if (width <= minimum) break;
          widths[i] = width;
          const text = encode(widths);
          if (text.length <= budget) {
            best = text;
            break;
          }
          widths[i] = minimum;
        }
      }
      return best;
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
