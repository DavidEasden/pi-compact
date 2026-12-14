import assert from "node:assert/strict";
import test from "node:test";
import { samples } from "../scripts/language-samples.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { analyzeAutoRecallQuery } from "../src/core/auto-recall.ts";
import { estimateTokensFromText, matchSnippet, queryTerms } from "../src/core/content.ts";
import { deriveFacts } from "../src/core/derive.ts";
import { checkpointHandoff, renderLedger } from "../src/core/ledger.ts";
import { recallHint } from "../src/core/recall-hint.ts";
import { buildHandoff, rankedEvidence } from "../src/core/handoff.ts";
import { formatMemorySearch } from "../src/core/memory-output.ts";
import { searchMemoryRecords } from "../src/core/memory-search.ts";
import { hashRecords, indexedBranch, recordsFromEntries, searchRecords } from "../src/core/session.ts";
import { searchSessionSummary } from "../src/core/summary.ts";
import type { MemoryRecord } from "../src/types.ts";

const user = (id: string, content: string) => ({ id, type: "message", message: { role: "user", content } });
const memory = (content: string, id = "source"): MemoryRecord => ({
  id, kind: "fact", content, status: "active", author: "user", scope: "workspace", priority: "normal",
  createdAt: "2026-01-01", updatedAt: "2026-01-01", version: 1, pinned: false, sourceHash: "h", sourceEntryIds: [],
});

const hints = (history: ReturnType<typeof user>[]) => {
  const checkpoint = { type: "compaction", id: "cp", firstKeptEntryId: "tail", summary: "{}",
    details: { compactor: "pi-compact", sourceEntryIds: history.map((row) => row.id) } };
  const branch = [...history, user("tail", "…"), checkpoint];
  const manager = {};
  return (prompt: string, context = "") => recallHint({
    config: { ...DEFAULT_CONFIG, autoRecallMode: "full" }, branch, manager, checkpoint, prompt, context,
  });
};

test("十语交接、已展示去重和历史意图；疑问、低信息续写不当成决定", () => {
  const noise = Array.from({ length: 90 }, (_, i) => user("n" + i, "build " + i));
  for (const [lang, limit, choice, term, prompt, control] of samples) {
    const rows = [user("goal", "v1"), user("c", limit), user("d", choice), user("q", choice + "?")];
    const prior = buildHandoff(recordsFromEntries(rows), [], 80);
    const next = recordsFromEntries([...noise, user("end", control)]);
    const { evidence } = buildHandoff(next, prior.evidence, 80);
    const items = checkpointHandoff(renderLedger(next, "manual", "tail", 12000, { evidence }).text)!.items;
    assert.equal(items.find((row) => row.entryId === "c")?.slot, "constraint", lang);
    assert.equal(items.find((row) => row.entryId === "d")?.slot, "decision", lang);
    assert.notEqual(items.find((row) => row.entryId === "q")?.slot, "decision", lang);
    assert.ok(searchRecords(recordsFromEntries([...rows, ...noise]), term, { maxResults: 5 }).some((row) => row.entryId === "d"), lang);
    const hint = hints(rows);
    assert.deepEqual(hint(prompt)?.details.sourceEntryIds, ["d"], lang);
    assert.equal(hint(prompt, JSON.stringify({ entryId: "d", excerpt: choice })), undefined, lang);
    assert.equal(hint(control), undefined, lang);
    assert.equal(analyzeAutoRecallQuery(control).eligible, false, lang);
    assert.equal(analyzeAutoRecallQuery(control.normalize("NFKC")).eligible, false, lang);
  }
});

test("跨语询问可找明确决定，否定、隐私标记、全角技术词与提示预算", () => {
  const ask = hints([user("no", "We have not decided."), user("yes", "决定采用本地索引。")]);
  assert.deepEqual(ask("Use the previous decision.")?.details.sourceEntryIds, ["yes"]);
  for (const marker of ["密码", "password", "パスワード", "비밀번호", "contraseña", "mot de passe", "Passwort", "пароль", "كلمة المرور", "รหัสผ่าน"]) {
    const row = user("p", "En este proyecto decidimos usar TS2345 " + marker + " ejemplo");
    const result = hints([row])("ＴＳ２３４５");
    assert.deepEqual(result?.details.sourceEntryIds, ["p"], marker);
    assert.doesNotMatch(result!.content, /ejemplo/);
    assert.equal(deriveFacts(recordsFromEntries([row]), "h", "s").length, 0);
  }
  const large = hints(Array.from({ length: 5 }, (_, i) => user("u" + i, "TS2345 " + "ภาษาไทย".repeat(40) + i)))("TS2345")!;
  assert.ok(large.details.estimatedTokens <= 1000 && large.content.length <= DEFAULT_CONFIG.autoRecallMaxChars);
  assert.equal(large.details.estimatedTokens, estimateTokensFromText(large.content));
  assert.ok(estimateTokensFromText("ภาษาไทย") > 2 && estimateTokensFromText("индекс") > 2 && estimateTokensFromText("فهرس") > 1);
});

test("明确且持续的多语言候选限于当前会话，不提升为权威记忆", () => {
  const rows = recordsFromEntries([
    user("p", "En este proyecto prefiero TypeScript."), user("c", "In diesem Projekt niemals hochladen."),
    user("d", "В этом проекте мы решили использовать SQLite."), user("temp", "Prefiero SQLite."),
    user("q", "En este proyecto decidimos usar SQLite?"),
  ]);
  const drafts = deriveFacts(rows, "h", "s").map((d) => d.payload);
  assert.deepEqual(drafts.map((d) => d.kind), ["preference", "constraint", "decision"]);
  assert.ok(drafts.every((d) => d.scope === "session" && d.status === "provisional"));
});

test("三类检索对等价文本、连写、助词和变格采用相同回退", () => {
  for (const [text, query] of [
    ["ログインしました", "ログインできない"], ["캐시가 비어 있습니다", "캐시를"], ["키 설정", "키"],
    ["локальный индекс", "индекса"], ["cafe\u0301", "café"], ["café", "cafe"], ["index", "indexes"],
    ["فِهْرِس", "فهرس"], ["ดัชนี", "ดัชนีในเครื่อง"], ["Ｆｏｏ　Ｂａｒ", "foo bar"],
  ]) {
    const rows = recordsFromEntries([user("source", text)]);
    assert.equal(searchRecords(rows, query)[0]?.entryId, "source", query);
    assert.equal(searchSessionSummary(buildHandoff(rows, [], 80), query)[0]?.entryId, "source", query);
    assert.equal(searchMemoryRecords([memory(text)], query)[0]?.id, "source", query);
  }
});

test("规范化命中映射回原始片段，不改动来源和哈希", () => {
  const content = "ﬃ  \t".repeat(1500) + "Cafe\u0301 —— Fin";
  const entries = [user("doc", content)];
  const hash = hashRecords(recordsFromEntries(entries));
  const records = indexedBranch({}, entries);
  for (const query of ["CAFÉ", "cafe"]) {
    assert.ok(searchRecords(records, query)[0]?.snippet.includes("Cafe\u0301"));
    assert.ok(formatMemorySearch([memory(content)], { query }).text.includes("Cafe\u0301"));
  }
  assert.ok(matchSnippet("Ａ".repeat(600) + "ＡＢＣＤＥＦ", ["abcdef"], 32).includes("ＡＢＣＤＥＦ"));
  assert.equal(hashRecords(records), hash);
  assert.equal(records[0].text, content);
});

test("单词与短语交替查询，冷、热索引均命中日志末尾，换分支不复用旧词形", () => {
  const owner = {};
  const prefix = "parseConfig path ".repeat(9000);
  const content = prefix + "\nＬＯＣＡＬ \t\n　index";
  const branch = [user("old", prefix), user("hit", content)];
  const check = (rows: ReturnType<typeof recordsFromEntries>) => {
    assert.equal(searchRecords(rows, "local")[0]?.entryId, "hit");
    const phrase = searchRecords(rows, "local index", { terms: ["local index"] });
    assert.equal(phrase[0]?.entryId, "hit");
    assert.ok(phrase[0].snippet.includes("ＬＯＣＡＬ"));
    const weak = searchRecords(rows, "indexes");
    assert.deepEqual(weak.map((hit) => hit.entryId), ["hit"]);
    assert.ok(weak[0].snippet.includes("index"));
  };
  check(recordsFromEntries(branch));
  check(indexedBranch(owner, branch));
  check(indexedBranch(owner, branch));
  const added = indexedBranch(owner, [...branch, user("new", "new index")]);
  assert.deepEqual(searchRecords(added, "indexes").map((hit) => hit.entryId), ["new", "hit"]);
  const sibling = indexedBranch(owner, [branch[0], user("hit", "another task")]);
  assert.deepEqual(searchRecords(sibling, "indexes"), []);
  assert.deepEqual(searchRecords(sibling, "local index"), []);
});

test("分类缓存只复用同一摘录，不覆盖旧版重放规则", () => {
  const rows = recordsFromEntries([user("first", "v1"), user("edit", "Decidimos usar SQLite."), user("last", "下一步")]);
  const { evidence } = buildHandoff(rows, [], 80);
  const slot = (version: 4 | 5) => rankedEvidence(evidence, version).find(({ item }) => item.entryId === "edit")?.slot;
  assert.equal(slot(5), "decision");
  assert.equal(slot(4), "recent");
  evidence[1].excerpt = "No uses SQLite.";
  assert.equal(slot(5), "constraint");
  evidence[1].excerpt = "Continúa";
  assert.equal(slot(5), "recent");
});

test("模糊命中排在精确命中后面，不用于自动提示或错误码", () => {
  const entries = [user("related", "индекс"), user("exact", "файл ".repeat(300) + "индекса")];
  const owner = {};
  for (const records of [recordsFromEntries(entries), indexedBranch(owner, entries)]) {
    assert.deepEqual(searchRecords(records, "индекса").map((r) => r.entryId), ["exact", "related"]);
    assert.deepEqual(searchRecords(records, "индекса", { terms: ["индекса"] }).map((r) => r.entryId), ["exact"]);
  }
  assert.equal(searchMemoryRecords([memory("индекс"), memory("индекса", "exact")], "индекса")[0]?.id, "exact");
  for (const [q, other] of [["TS2345", "TS2346"], ["ENOENT", "ENOENX"], ["refreshToken", "refreshing"]]) {
    assert.equal(searchRecords(recordsFromEntries([user("x", other)]), q, { terms: [q] }).length, 0);
  }
  assert.equal(searchRecords(recordsFromEntries([user("x", "TS2346")]), "TS2345").length, 0);
  assert.ok(queryTerms("ข".repeat(3000)).length <= 64);
});
