/** 检索副本才做兼容归一化；原文、证据及审计哈希不经过这里。 */
export const normalizeWords = (text: string): string => text.normalize("NFKC").toLowerCase();

// 对孤立的普通空格不做替换，避免为大日志中的每个单词分配新片段。
export const normalizeText = (text: string): string => normalizeWords(text).trim().replace(/ \s+|[^\S ]\s*/g, " ");

const segmenters = new Map<string, Intl.Segmenter>();
const localeOf = (text: string) => {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Thai}/u.test(text)) return "th";
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  if (/\p{Script=Han}/u.test(text)) return "zh";
  return "und";
};

export function* wordSegments(text: string): Generator<string> {
  if (typeof Intl.Segmenter !== "function") {
    for (const part of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) yield part[0];
    return;
  }
  const locale = localeOf(text);
  let segmenter = segmenters.get(locale);
  if (!segmenter) {
    segmenter = new Intl.Segmenter(locale, { granularity: "word" });
    segmenters.set(locale, segmenter);
  }
  for (const part of segmenter.segment(text)) if (part.isWordLike) yield part.segment;
}

const STOP_WORDS = new Set(["this", "that", "with", "from", "the", "and", "之前", "这个", "那个", "然后", "需要"]);
const UNBROKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export const tokenize = (text: string): string[] => {
  const source = text.trim().slice(0, 2048).normalize("NFKC");
  const words = new Set<string>();
  const add = (word: string) => {
    if (word.length >= 2 || (word === source && /^[^\x00-\x7f]$/u.test(word))) words.add(word.toLowerCase());
  };
  // 保留代码标识符，组合符号跟随其基字符，不把泰文、南亚文字拆成残片。
  for (const match of source.matchAll(/[\p{L}\p{M}\p{N}_./\\-]+(?:\+\+|#)?/gu)) {
    const word = match[0];
    if (!/[\p{L}\p{N}]/u.test(word)) continue;
    add(word);
    for (const part of word.split(/[_.\/\\-]+|(?<=[a-z0-9])(?=[A-Z])/)) add(part);
    if (UNBROKEN.test(word) || /\p{Script=Hangul}/u.test(word)) {
      for (const part of wordSegments(word)) add(part);
      for (const run of word.matchAll(/\p{Script=Han}+|[A-Za-z][A-Za-z0-9]+/gu)) {
        add(run[0]);
        if (!/^\p{Script=Han}/u.test(run[0])) continue;
        const chars = Array.from(run[0]);
        for (let i = 1; i < chars.length; i++) add(chars[i - 1] + chars[i]);
      }
    }
  }
  return [...words];
};

export const queryTerms = (query: string): string[] => {
  const terms = tokenize(query).filter((term) => !STOP_WORDS.has(term));
  if (!terms.length) return [];
  const phrase = normalizeText(query);
  if (phrase.length <= 256 && !terms.includes(phrase)) terms.unshift(phrase);
  return terms.slice(0, 64);
};

/** 命中定位先走原文快路径。只对最终可见的变长匹配做前缀二分，不建立逐字符偏移表。 */
export const originalPosition = (text: string, term: string, pattern?: RegExp): number => {
  const needle = normalizeText(term);
  if (!needle) return 0;
  const lower = text.toLowerCase();
  if (!pattern && lower.length === text.length) {
    const at = lower.indexOf(needle);
    if (at >= 0) return at;
  }
  const normalized = normalizeText(text);
  const at = pattern ? normalized.replaceAll("\\", "/").search(pattern) : normalized.indexOf(needle);
  if (at < 0) return -1;
  if (lower.length === text.length && normalized === lower) return at;
  let left = 0;
  let right = text.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (normalizeText(text.slice(0, mid)).length <= at) left = mid + 1;
    else right = mid;
  }
  return Math.max(0, left - 1);
};
