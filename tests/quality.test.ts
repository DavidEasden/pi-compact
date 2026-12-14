import assert from "node:assert/strict";
import test from "node:test";
import { buildHandoff } from "../src/core/handoff.ts";
import { searchMemoryRecords } from "../src/core/memory-search.ts";
import { recordsFromEntries, searchRecords } from "../src/core/session.ts";
import { searchSessionSummary } from "../src/core/summary.ts";
import { formatRecallOutput } from "../src/recall.ts";
import type { MemoryRecord } from "../src/types.ts";

const user = (id: string, content: string) => ({ id, type: "message", message: { role: "user", content } });
const result = (id: string, content: string) => ({ id, type: "message", message: { role: "toolResult", toolName: "bash", content } });

test("手动查询在原文、摘要、记忆均保留完整中文、单字及技术词", () => {
  for (const word of ["缓存率", "缓存", "重试", "上传", "回滚", "锁", "C++", "C#", "--no-cache", "src/core/cache.ts", "getSessionId"]) {
    const content = "方案 " + word;
    const records = recordsFromEntries([user("match", content)]);
    const summary = buildHandoff(records, [], 80);
    const memory = { id: "match", kind: "fact", status: "active", author: "user", priority: "normal", content } as MemoryRecord;
    assert.equal(searchRecords(records, word)[0]?.entryId, "match", word);
    assert.equal(searchSessionSummary(summary, word)[0]?.entryId, "match", word);
    assert.equal(searchMemoryRecords([memory], word)[0]?.id, "match", word);
  }
  const mixed = recordsFromEntries([user("match", "使用 get_session_id"), user("partial", "get")]);
  assert.equal(searchRecords(mixed, "getSessionId")[0].entryId, "match");
  assert.equal(searchRecords(recordsFromEntries([user("m", "缓存机制")]), "本地缓存率")[0].entryId, "m");
});

test("同头异尾的验证日志不能相互吞掉，优先展示远端错误码", () => {
  const text = "导入\n" + "进度".repeat(6000);
  const records = recordsFromEntries([result("fail", text + "\nFAIL importer TS99177"), result("pass", text + "\nPASS importer")]);
  const hits = searchRecords(records, "importer");
  assert.equal(hits.length, 2);
  assert.match(formatRecallOutput(searchRecords(records, "导入 TS99177")).text, /TS99177/);
});

test("默认预算中分页结果全都能看到来源和命中片段", () => {
  const records = recordsFromEntries(Array.from({ length: 10 }, (_, i) => result("id" + i, "进度".repeat(2000) + "\nTS2345 " + i)));
  const seen = new Set<string>();
  for (const page of [1, 2]) {
    const hits = searchRecords(records, "TS2345", { page });
    const { text } = formatRecallOutput(hits);
    assert.ok(text.length <= 16000);
    for (const hit of hits) {
      assert.ok(text.includes("[entry " + hit.entryId + "]"));
      seen.add(hit.entryId);
    }
    assert.equal(text.match(/TS2345/g)?.length, hits.length);
  }
  assert.equal(seen.size, 10);
});
