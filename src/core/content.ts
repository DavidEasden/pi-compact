import type { MessageLike } from "../types.ts";
import { normalizeText, originalPosition } from "./language/text.ts";
export { queryTerms, tokenize } from "./language/text.ts";

export const thinkingOf = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "thinking")
    .map((part: any) => String(part.thinking ?? ""))
    .filter(Boolean)
    .join("\n");
};

export const textOf = (content: unknown, options?: { includeThinking?: boolean }): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: any) => {
    if (part?.type === "text") return String(part.text ?? "");
    if (part?.type === "thinking") {
      if (!options?.includeThinking) return "";
      return `[thinking]\n${String(part.thinking ?? "")}`;
    }
    if (part?.type === "toolCall") return `${String(part.name ?? "tool")}(${JSON.stringify(part.arguments ?? {})})`;
    if (part?.type === "image") return `[image:${String(part.mimeType ?? "unknown")}]`;
    return `[${String(part?.type ?? "content")}]`;
  }).filter(Boolean).join("\n");
};

export const messageText = (message: MessageLike): string => {
  if (message.role === "bashExecution") return `$ ${message.command ?? ""}\n${message.output ?? ""}`;
  if (message.role === "toolResult") return `[${message.toolName ?? "tool"}]\n${textOf(message.content)}`;
  if (message.role === "custom") return `[${message.customType ?? "custom"}]\n${textOf(message.content)}`;
  return textOf(message.content);
};

const FILE_KEYS = new Set(["path", "file", "filePath", "filename"]);
// 工具输出可能是嵌套很深的 JSON，甚至每条记录都带路径；必须限制遍历规模。
const MAX_FILES = 128;
const MAX_NODES = 2000;
const MAX_DEPTH = 8;

const collectFiles = (
  value: unknown,
  output: Set<string>,
  state: { nodes: number },
  depth: number,
  key?: string,
): void => {
  if (output.size >= MAX_FILES || state.nodes >= MAX_NODES) return;
  state.nodes += 1;
  if (typeof value === "string") {
    if (key && FILE_KEYS.has(key) && value.length > 0 && value.length < 1000) output.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (output.size >= MAX_FILES || state.nodes >= MAX_NODES) break;
      collectFiles(item, output, state, depth + 1);
    }
    return;
  }
  if (!value || typeof value !== "object" || depth >= MAX_DEPTH) return;
  for (const [name, item] of Object.entries(value)) {
    if (output.size >= MAX_FILES || state.nodes >= MAX_NODES) break;
    collectFiles(item, output, state, depth + 1, name);
  }
};

export const messageFiles = (message: MessageLike): string[] => {
  const output = new Set<string>();
  collectFiles(message, output, { nodes: 0 }, 0);
  if (message.role === "bashExecution") {
    const commandPaths = String(message.command ?? "").match(/(?:^|\s)([\w./-]+\.[A-Za-z0-9_-]+)(?=\s|$)/g) ?? [];
    for (const path of commandPaths) {
      if (output.size >= MAX_FILES) break;
      output.add(path.trim());
    }
  }
  return [...output].filter((file) => file !== "." && file !== ".." && !file.startsWith("http"));
};

export const toolCallIds = (message: MessageLike): string[] => {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter((part: any) => part?.type === "toolCall" && typeof part.id === "string").map((part: any) => part.id);
};

export const messageKinds = (message: MessageLike): string[] => {
  if (message.role === "user") return ["user"];
  if (message.role === "assistant") return ["assistant", ...(Array.isArray(message.content) && message.content.some((part: any) => part?.type === "toolCall") ? ["tool_call"] : [])];
  if (message.role === "toolResult") return ["tool_result"];
  if (message.role === "bashExecution") return ["bash"];
  return ["custom"];
};

/** Pi estimateTokens 启发式：字符数 / 4 向上取整。这不是 provider usage。 */
export const estimateTokensFromChars = (charCount: number): number => Math.ceil(Math.max(0, charCount) / 4);

const DENSE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Devanagari}]/gu;
const MEDIUM_CHAR = /[\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Hebrew}\p{Script=Greek}]/gu;

/** 仅用于本地预算的保守近似，按文字系统估算，不代替 provider usage。 */
export const estimateTokensFromText = (text: string): number => {
  const dense = (text.match(DENSE_CHAR) ?? []).length;
  const medium = (text.match(MEDIUM_CHAR) ?? []).length;
  return Math.ceil((text.length + 3 * dense + medium) / 4);
};

export const clip = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 48))}\n[…已省略 ${text.length - maxChars} 个字符；可用 entry ID 召回原文]`;
};

/** 按行或句边界截取片段，避免从词中间切开。 */
export const clipToBoundary = (text: string, start: number, maxChars: number): string => {
  if (maxChars <= 0 || text.length === 0) return "";
  let from = Math.max(0, Math.min(start, text.length));
  if (from > 0) {
    const lineStart = text.lastIndexOf("\n", from - 1) + 1;
    if (from - lineStart <= 120) from = lineStart;
  }
  let to = Math.min(text.length, from + maxChars);
  if (to < text.length) {
    const segment = text.slice(from, to);
    const lineCut = segment.lastIndexOf("\n");
    const sentenceCut = Math.max(segment.lastIndexOf("。"), segment.lastIndexOf("！"), segment.lastIndexOf("？"), segment.lastIndexOf(". "), segment.lastIndexOf("! "), segment.lastIndexOf("? "));
    const cut = Math.max(lineCut, sentenceCut);
    if (cut >= 24) {
      const ch = segment[cut];
      to = from + cut + (ch === "。" || ch === "！" || ch === "？" ? 1 : ch === "\n" ? 0 : 2);
    }
  }
  return text.slice(from, Math.min(text.length, to));
};

export const snippetAround = (text: string, term: string, maxChars: number): string => {
  if (!text) return "";
  const needle = normalizeText(term);
  const position = originalPosition(text, needle);
  const pos = position < 0 ? 0 : position;
  const lineStart = text.lastIndexOf("\n", Math.max(0, pos)) + 1;
  // 优先从命中行的行首开始，避免跨到上一行。
  const rawStart = pos - lineStart <= Math.max(40, Math.floor(maxChars / 2))
    ? lineStart
    : Math.max(lineStart, pos - Math.min(180, Math.floor(Math.max(0, maxChars) / 4)));
  const clipped = clipToBoundary(text, rawStart, maxChars);
  if (position < 0 || !needle || normalizeText(clipped).includes(needle)) return clipped;
  // 句界可能落在命中词前；窗口很小时优先保留命中词，而非行首。
  const left = Math.max(0, Math.min(Math.floor(maxChars / 4), maxChars - term.length));
  const start = Math.max(lineStart, pos - left);
  return text.slice(start, start + Math.max(0, maxChars));
};

/** 单条结果按稀有度排序后的命中词取景；相距较远时同时保留两个位置。 */
export const matchSnippet = (text: string, terms: string[], budget = 600): string => {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  const first = terms[0] ?? "";
  const focus = snippetAround(text, first, budget);
  const lower = normalizeText(focus);
  const second = terms.find((term) => !lower.includes(term));
  if (!second || budget < 96) return focus;
  const width = Math.floor((budget - 3) / 2);
  return snippetAround(text, first, width) + "\n…\n" + snippetAround(text, second, width);
};
