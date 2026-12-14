import assert from "node:assert/strict";
import test from "node:test";
import { matchSnippet, queryTerms } from "../src/core/content.ts";
import { buildHandoff } from "../src/core/handoff.ts";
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
