import { normalizeText } from "./text.ts";

// 拉丁重音及阿拉伯可选读音符号仅用于弱匹配，不移除其他文字的构字标记。
const fold = (text: string) => text.normalize("NFD")
  .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
  .replace(/[\u064b-\u0652\u0670]/gu, "").normalize("NFC");

const grams = (value: string, n: number) => {
  const chars = Array.from(value);
  const result = new Set<string>();
  for (let i = 0; i + n <= chars.length; i++) result.add(chars.slice(i, i + n).join(""));
  return result;
};

export type WeakMatch = (normalized: string) => string | undefined;

/** 只为短自然语言查询生成有限候选。比较同一单词的片段，避免把整份日志的零散重叠相加。 */
export const weakMatcher = (query: string): WeakMatch | undefined => {
  const source = query.trim().normalize("NFKC");
  if (!source || source.length > 128 || /[^\p{L}\p{M}\s]|[a-z][A-Z]|\b[A-Z]{3,}\b/u.test(source)) return;
  const specs = normalizeText(source).split(" ").slice(0, 4).flatMap((term) => {
    if (term.length > 40 || /\p{Script=Han}/u.test(term)) return [];
    const east = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term);
    const latin = /^[\p{Script=Latin}\p{M}]+$/u.test(term);
    const arabic = /\p{Script=Arabic}/u.test(term);
    if (!east && !latin && !arabic && !/\p{Script=Cyrillic}/u.test(term)) return [];
    const word = fold(term);
    if (word.length < (east ? 3 : 4)) return [];
    const width = east ? 2 : 3;
    return [{ word, width, parts: grams(word, width), east, latin, arabic }];
  });
  if (!specs.length) return;
  return (text) => {
    let best: string | undefined;
    let score = 0;
    // 先按共同前缀过滤；无候选的大日志不分词。
    if (!specs.some(({ word, latin, arabic }) => text.includes(word.slice(0, 2))
      || (latin && /[\u00c0-\u024f]/u.test(text)) || (arabic && /[\u064b-\u0652\u0670]/u.test(text)))) return;
    for (const [raw] of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
      if (raw.length < 2 || raw.length > 48 || /[\p{N}_]/u.test(raw)) continue;
      for (const { word, width, parts, east } of specs) {
        if (Math.abs(raw.length - word.length) > 4 && !/\p{M}/u.test(raw)) continue;
        const other = fold(raw);
        if (word === other) return raw;
        if (other.slice(0, 2) !== word.slice(0, 2) || Math.abs(other.length - word.length) > 3) continue;
        const adjacent = grams(other, width);
        let common = 0;
        for (const token of adjacent) if (parts.has(token)) common++;
        const similarity = 2 * common / (parts.size + adjacent.size);
        if (common >= (east ? 1 : 3) && similarity >= (east ? 0.5 : 0.7) && similarity > score) {
          best = raw;
          score = similarity;
        }
      }
    }
    return best;
  };
};
