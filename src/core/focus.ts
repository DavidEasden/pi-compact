import { analyzeAutoRecallQuery } from "./auto-recall.ts";
import type { SessionEvidence } from "./handoff.ts";
import { normalizeText, normalizeWords, queryTerms } from "./language/text.ts";

/** 只从本次任务提取点名信号，不让工具正文或系统提示自荐。 */
export const activeTaskTerms = (text: string) => {
  if (!text) return [];
  const query = (text.length > 4096 ? text.slice(0, 2048) + "\n" + text.slice(-2048) : text)
    .normalize("NFKC").replaceAll("\\", "/").replace(/(\.[a-z]\w{0,7})#L\d+(?:-L?\d+)?\b/gi, "$1");
  const analysis = analyzeAutoRecallQuery(query);
  const strong = analysis.signals.some((signal) => signal !== "multi-term" && signal !== "cjk-topic");
  const terms = new Set(strong ? analysis.terms : []);
  // 小写函数名需明确调用；补充反引号路径及包含非拉丁字符的文件名。
  for (const hit of query.matchAll(/\b[A-Za-z]:\/(?:[\w.-]+\/)*[\w.-]+/g)) terms.add(hit[0].toLowerCase());
  for (const hit of query.matchAll(/\b([A-Za-z_]\w{1,79})\s*\(/g)) terms.add(hit[1].toLowerCase());
  for (const hit of query.matchAll(/\x60([^\x60\n]{2,160})\x60|[\p{L}\p{M}\p{N}_.~/-]{1,150}\.[A-Za-z][A-Za-z0-9]{0,7}\b/gu)) {
    // 中文与路径之间常没有空格；不要让「请按」覆盖已识别出的 archive/Q03.txt。
    const name = hit[1] ?? hit[0].replace(/^\p{Script=Han}+(?=[\w.~])/u, "");
    if (hit[1] ? /[./]/.test(name) : /[^\x00-\x7f]/.test(name)) terms.add(name.toLowerCase());
  }
  // 提取器会将 src/getValue.ts 同时识别为路径、文件名和函数名。只有另行点名才使用短名。
  let remaining = normalizeText(query);
  const names = [...terms].filter((term) => term.length <= 160).slice(0, 32)
    .map((term) => normalizeText(term).replace(/^\.\//, "").replace(/[.,;:!?。，；：！？`]+$/, "")).filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return names.filter((term) => {
    if (!remaining.includes(term)) return false;
    // 完整路径、命令、HTTP 状态或工单号中的短词，只有另行点名才可独立命中。
    if (/[./\s-]/.test(term)) remaining = remaining.replaceAll(term, " ");
    return true;
  }).slice(0, 16);
};

/** 活跃窗口和归档检索使用同一套标识符、错误码与文件边界。 */
export const taskPattern = (term: string) => {
  const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /[./]/.test(term) ? "(?<![\\w.$-])" + literal + "(?![\\w$-]|\\.\\w)" : "(?<![\\w$])" + literal + "(?![\\w$])";
};

export const activeTaskMatcher = (prompt: string) => {
  const patterns = activeTaskTerms(prompt).map(taskPattern);
  if (!patterns.length) return;
  const named = new RegExp(patterns.join("|"));
  const matches = (value: unknown) => typeof value === "string" && named.test(normalizeWords(value).replaceAll("\\", "/"));
  return (args: Record<string, unknown>, body: string) => matches(args.path) || matches(args.command)
    || matches(args.pattern) || matches(body);
};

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
