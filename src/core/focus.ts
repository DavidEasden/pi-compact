import { analyzeAutoRecallQuery } from "./auto-recall.ts";
import type { SessionEvidence } from "./handoff.ts";
import { normalizeText, queryTerms } from "./language/text.ts";

/** 仅在本次压缩中使用命中词，不将指令或检索词写进历史、提示词或记忆。 */
export const matchFocus = (items: SessionEvidence[], instructions: string, limit: number): Map<string, string[]> => {
  // 先去掉引导语，避免“重点保留缓存”仅剩引导词，或把整个短句当作不可拆的关键词。
  const query = instructions.trim().slice(0, 2048).normalize("NFKC")
    .replace(/^(?:请\s*)?(?:重点\s*)?(?:保留|关注|聚焦|记住)[:\s]*|^(?:please\s+)?(?:focus(?:\s+on)?|keep|preserve)[:\s]+/i, "");
  const analysis = analyzeAutoRecallQuery(query);
  // 显式指定重点允许单个关键词；有路径、错误码等强信号时不让泛词抢占位置。
  const words = (analysis.eligible ? analysis.terms : queryTerms(query))
    .filter((term) => term.length <= 120 && !/^(?:重点|保留|关注|请|focus|keep|preserve)$/i.test(term)).slice(0, 16);
  const terms = words.filter((term) => !words.some((other) => other !== term && !other.includes(" ") && other.includes(term)));
  const selected = new Map<string, string[]>();
  if (!terms.length) return selected;
  const candidates = [];
  for (const item of items) {
    const text = normalizeText([item.excerpt, item.command, ...item.files].join("\n"));
    const hits = terms.filter((term) => text.includes(term));
    if (!hits.length) continue;
    const failed = item.isError || (item.exitCode !== undefined && item.exitCode !== 0);
    candidates.push({ item, hits, weight: failed ? 3 : item.isCheck ? 2 : item.kind === "user" ? 1 : 0 });
  }
  // 优先覆盖不同重点；得分相同时选较近的来源，不从保留区或原始 session 补资料。
  const covered = new Set<string>();
  for (let i = 0; i < Math.min(3, limit); i++) {
    let best;
    let score = 0;
    for (const row of candidates) {
      if (selected.has(row.item.entryId)) continue;
      const value = row.hits.reduce((n, term) => n + (covered.has(term) ? 0 : 100) + Math.min(16, term.length), row.weight);
      if (value >= score) { best = row; score = value; }
    }
    if (!best) break;
    selected.set(best.item.entryId, best.hits);
    for (const term of best.hits) covered.add(term);
  }
  return selected;
};
