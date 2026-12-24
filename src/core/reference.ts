import type { HistoryRecord, MessageLike, SessionEntryLike } from "../types.ts";
import { controlOnly } from "./language/intent.ts";
import { normalizeText, originalPosition } from "./language/text.ts";

export const textContent = (message?: Pick<MessageLike, "content">): string => {
  const content = message?.content;
  return typeof content === "string" ? content : Array.isArray(content)
    ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "";
};

// 续跑只继承最近的实质用户任务；被删除或替换的请求是边界，不能越过它捡回旧任务。
export const taskPrompt = (prompt: string, branch: readonly SessionEntryLike[]): string => {
  const continuing = (text: string) => (controlOnly.test(text.trim()) && /继续|接着|continue|go on/i.test(text))
    || /^(?:请)?继续当前任务[。.!！]*$/.test(text.trim());
  if (!continuing(prompt)) return prompt;
  const edited = new Set<unknown>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "context_edit") edited.add(entry.targetId);
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    if (edited.has(entry.id) || entry.message.excludeFromContext) break;
    const text = textContent(entry.message);
    if (!continuing(text)) return text;
  }
  return "";
};

const numberOf = (value: string) => {
  if (/^\d+$/.test(value)) return Number(value);
  const digit = (s: string) => "零一二三四五六七八九".indexOf(s);
  const [tens, units] = value.split("十");
  return units === undefined ? digit(value) : (tens ? digit(tens) : 1) * 10 + digit(units);
};

/** 文件序号按分支上的 read 结果计数，而不是只数够长、尚未被遮蔽或仍在摘要中的文件。 */
export const readOrdinal = (prompt: string): number | undefined => {
  const text = prompt.normalize("NFKC");
  // “最后记录的状态”中“记录”是动词，不能据此选中无关的末次读取。
  const zh = /(?:第\s*(\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])|(?:最后|最早)(?!\s*(?:一次\s*)?记录\s*[的了下在为过])一?)\s*(?:个|份|条|次)?\s*(?:读(?:取)?(?:到|过)?的?|查看的?|的)?\s*(?:文件|记录|资料|文档|清单|报告|读取结果|read\b)/i.exec(text);
  if (zh) return zh[1] ? numberOf(zh[1]) : zh[0].startsWith("最后") ? -1 : 1;
  const en = /\b(first|second|third|last|latest|(\d+)(?:st|nd|rd|th))\s+(?:file|document|record|manifest|report|read result)\b/i.exec(text);
  if (en) return en[2] ? Number(en[2]) : ({ first: 1, second: 2, third: 3 } as Record<string, number>)[en[1].toLowerCase()] ?? -1;
};

const latestRead = /最新|最后(?:一次)?(?:记录|读取|版本)|\b(?:latest|most recent|last recorded)\b/i;

export const readAt = (entries: readonly SessionEntryLike[], ordinal: number, prompt: string) => {
  if (!ordinal) return;
  // 只有明确要求最新版本时才沿相同路径向后找；“第一份记录的最后一行”仍指原来的那份。
  const latest = ordinal > 0 && latestRead.test(prompt);
  const paths = new Map<string, string>();
  const edited = latest ? new Set(entries.filter((e) => e.type === "context_edit").map((e) => e.targetId)) : undefined;
  let n = 0;
  let path: string | undefined;
  let found: string | undefined;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[ordinal > 0 ? i : entries.length - 1 - i];
    const msg = entry.message;
    if (entry.type !== "message" || !msg) continue;
    if (latest && msg.role === "assistant" && Array.isArray(msg.content) && !edited?.has(entry.id)) {
      for (const call of msg.content) {
        if (call?.type === "toolCall" && call.name === "read" && typeof call.arguments?.path === "string") {
          paths.set(call.id, call.arguments.path);
        }
      }
    }
    if (msg.role !== "toolResult" || msg.toolName !== "read") continue;
    const current = msg.toolCallId && paths.get(msg.toolCallId);
    if (++n === Math.abs(ordinal)) {
      if (!latest || !current || edited?.has(entry.id)) return entry.id;
      path = current;
    }
    if (path && current === path) found = entry.id;
  }
  return found;
};

// 路径明确时以读取顺序区分同一文件的版本，避免短旧版或同名子串因词频排名靠前。
export const namedReads = (corpus: HistoryRecord[], terms: string[], prompt: string) => {
  if (terms.length !== 1 || !/[./]/.test(terms[0])) return;
  const rows = corpus.filter((row) => row.message?.role === "toolResult" && row.message.toolName === "read"
    && row.files.some((path) => normalizeText(path).replaceAll("\\", "/").replace(/^\.\//, "") === terms[0]));
  if (!rows.length) return;
  const first = /最早|最初|原始版本|第一(?:次|版)|\b(?:first (?:read|version)|original|earliest)\b/i.test(prompt);
  const last = latestRead.test(prompt) || /上一次|上次|最后一次|\blast (?:read|version)\b/i.test(prompt);
  const ordinal = readOrdinal(prompt);
  if (ordinal != null && !last) {
    const row = rows.at(ordinal > 0 ? ordinal - 1 : -1);
    return row ? [row] : [];
  }
  if (first !== last) return first ? rows.slice(0, 1) : rows.slice(-1);
  return rows.reverse();
};

/** 返回原文中的锚点，位置请求优先于路径等只在元数据中出现的词。 */
export const passageAnchor = (body: string, prompt: string, terms: string[]) => {
  prompt = prompt.normalize("NFKC");
  const line = /(?:第\s*(\d+)\s*行|\bline\s+(\d+)\b)/i.exec(prompt);
  if (line) {
    const target = Number(line[1] ?? line[2]);
    let start = 0;
    for (let n = 1; n < target; n++) {
      start = body.indexOf("\n", start) + 1;
      if (!start) return body.length;
    }
    return start;
  }
  if (/末尾|结尾|最后一行|\b(?:end|last line|tail)\b/i.test(prompt)) return body.length;
  if (/中间|中部|正中|\b(?:middle|center|centre)\b/i.test(prompt)) return Math.floor(body.length / 2);
  if (/开头|开篇|第一行|\b(?:start|first line|beginning)\b/i.test(prompt)) return 0;
  for (const term of terms) {
    const pos = originalPosition(body, term);
    if (pos >= 0) return pos;
  }
  return 0;
};
