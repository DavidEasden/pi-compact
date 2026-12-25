import type { HistoryRecord, MessageLike, SessionEntryLike } from "../types.ts";
import { activeTaskTerms, taskPattern } from "./focus.ts";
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
    if (text.trim() && !continuing(text) && !controlOnly.test(text.trim())) return text;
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

const pathKey = (path: string) => normalizeText(path).replaceAll("\\", "/").replace(/^\.\//, "");
const pathTerm = (term: string) => /[./]/.test(term) && !term.includes(" ");
const refersTo = (path: string, name: string) => path === name || (!name.startsWith("/") && path.endsWith("/" + name));

/** 仅在明确问最初任务的最近状态时定位。按路径首次出现排序，每个路径只留该任务的末次读取。 */
export const initialTaskReads = (entries: readonly SessionEntryLike[], prompt: string) => {
  const query = normalizeText(prompt);
  if (!/(?:最初|最早|第一项|第一个)(?:讨论过?|提到过?|开始)?(?:的)?(?:那项|那个)?(?:工作|任务)|\b(?:original|initial|first) (?:task|assignment)\b/.test(query)
    || !/(?:最新|最后(?:一次)?(?:记录)?的?)(?:状态|进度|结果|版本)|\b(?:latest|last recorded|most recent) (?:state|status|progress|result|version)\b/.test(query)) return;
  const hidden = new Set(entries.filter((e) => e.type === "context_edit").map((e) => e.targetId));
  const calls = new Map<string, string>();
  const latest = new Map<string, string>();
  let names: string[] | undefined;
  for (const entry of entries) {
    const msg = entry.message;
    if (entry.type !== "message" || !msg) continue;
    if (msg.role === "user") {
      if (hidden.has(entry.id) || msg.excludeFromContext) return [];
      const text = textContent(msg).trim();
      if (!text || controlOnly.test(text)) continue;
      if (names) break;
      names = activeTaskTerms(text).filter(pathTerm);
    }
    if (!names) continue;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const call of msg.content) {
        if (call?.type !== "toolCall" || call.name !== "read" || typeof call.arguments?.path !== "string") continue;
        if (hidden.has(entry.id) || msg.excludeFromContext) return [];
        calls.set(call.id, pathKey(call.arguments.path));
      }
    }
    if (msg.role !== "toolResult" || msg.toolName !== "read" || !msg.toolCallId || !entry.id) continue;
    const path = calls.get(msg.toolCallId);
    calls.delete(msg.toolCallId);
    if (!path || (names.length && !names.some((name) => refersTo(path, name)))) continue;
    if (hidden.has(entry.id) || msg.excludeFromContext) return [];
    latest.set(path, entry.id);
  }
  return [...latest.values()];
};

const requestedLine = (prompt: string) => {
  const match = /第\s*(\d+)\s*行|\bline\s+(\d+)\b|\.[a-z]\w{0,7}(?::|#L)(\d+)\b/i.exec(prompt.normalize("NFKC"));
  return match && Number(match[1] ?? match[2] ?? match[3]);
};

// read 的 offset 和请求中的行号都从 1 起算，分页提示不属于文件正文。
const lineStart = (body: string, target: number, read?: HistoryRecord["fileRead"]) => {
  const relative = target - (read?.offset ?? 1);
  if (!Number.isSafeInteger(relative) || relative < 0 || relative >= (read?.limit ?? Infinity)) return -1;
  let start = 0;
  for (let n = 0; n < relative; n++) {
    start = body.indexOf("\n", start) + 1;
    if (!start || start >= body.length) return -1;
  }
  if (read && /^(?:\n)?\[(?:Showing lines |\d+ more lines in file\.|Line \d+ is .+exceeds )/.test(body.slice(start, start + 180))) return -1;
  return start;
};

// 精确路径优先。相对路径可匹配唯一的目录后缀；同名文件不能靠读取时间猜测。
export const namedReads = (corpus: HistoryRecord[], terms: string[], prompt: string) => {
  const paths = terms.filter(pathTerm);
  if (paths.length !== 1) return;
  const [name] = paths;
  const files = new Map<string, HistoryRecord[]>();
  for (const row of corpus) {
    if (!row.fileRead || row.message?.toolName !== "read") continue;
    const path = pathKey(row.fileRead.path);
    if (!refersTo(path, name)) continue;
    if (!files.has(path)) files.set(path, []);
    files.get(path)!.push(row);
  }
  const line = requestedLine(prompt);
  // 文件行号必须有真实的读取结果，不能退回到提过该路径的用户消息。
  if (!files.size) return line == null ? undefined : [];
  const rows = files.get(name) ?? (files.size === 1 ? [...files.values()][0] : []);
  if (!rows.length) return [];
  const first = /最早|最初|原始版本|第一(?:次|版)|\b(?:first (?:read|version)|original|earliest)\b/i.test(prompt);
  const last = latestRead.test(prompt) || /上一次|上次|最后一次|\blast (?:read|version)\b/i.test(prompt);
  const ordinal = readOrdinal(prompt);
  let versions: HistoryRecord[];
  if (ordinal != null && !last) {
    const row = rows.at(ordinal > 0 ? ordinal - 1 : -1);
    versions = row ? [row] : [];
  } else if (first && !last) {
    versions = rows.slice(0, 1);
  } else {
    // 只在明确询问旧版本时跨越已成功的改写。相同分页区间只保留最后一份，不用旧正文补位。
    const path = pathKey(rows[0].fileRead!.path);
    let changedAt = -1;
    for (let i = corpus.length - 1; i >= 0; i--) {
      const row = corpus[i];
      if (!row.fileChange) continue;
      const key = pathKey(row.fileChange);
      if (refersTo(path, key) || refersTo(key, path)) { changedAt = row.sourceOrdinal; break; }
    }
    const seen = new Set<number>();
    versions = rows.reverse().filter((row) => {
      const offset = row.fileRead!.offset;
      if (seen.has(offset) || row.sourceOrdinal < changedAt) return false;
      seen.add(offset);
      return !row.message?.isError;
    });
    if (last && line == null) return versions.slice(0, 1);
  }
  if (line == null) return versions;
  const page = versions.find((row) => !row.message?.isError && lineStart(textContent(row.message), line, row.fileRead) >= 0);
  return page ? [page] : [];
};

/** 返回原文中的锚点，位置请求优先于路径等只在元数据中出现的词。 */
export const passageAnchor = (body: string, prompt: string, terms: string[], read?: HistoryRecord["fileRead"]) => {
  prompt = prompt.normalize("NFKC");
  const line = requestedLine(prompt);
  if (line != null) return lineStart(body, line, read);
  if (/末尾|结尾|最后一行|\b(?:end|last line|tail)\b/i.test(prompt)) return body.length;
  if (/中间|中部|正中|\b(?:middle|center|centre)\b/i.test(prompt)) return Math.floor(body.length / 2);
  if (/开头|开篇|第一行|\b(?:start|first line|beginning)\b/i.test(prompt)) return 0;
  // 在最终候选上按重叠局部窗口查多词共现，不为整份日志持久化分块或偏移表。
  if (body.length > 1024 && terms.length > 1) {
    const patterns = terms.map((term) => new RegExp(taskPattern(term)));
    let best = 1;
    let anchor = -1;
    for (let end = body.length; end > 0; end -= 256) {
      const start = Math.max(0, end - 512);
      const part = body.slice(start, end);
      const normalized = normalizeText(part).replaceAll("\\", "/");
      const hits = patterns.filter((pattern) => pattern.test(normalized));
      if (hits.length > best) {
        const offsets = hits.map((pattern) => originalPosition(part, terms[patterns.indexOf(pattern)], pattern));
        anchor = start + Math.floor((Math.min(...offsets) + Math.max(...offsets)) / 2);
        best = hits.length;
        if (best === terms.length) break;
      }
      if (!start) break;
    }
    if (anchor >= 0) return anchor;
  }
  for (const term of terms) {
    const pos = originalPosition(body, term, new RegExp(taskPattern(term)));
    if (pos >= 0) return pos;
  }
  return 0;
};
