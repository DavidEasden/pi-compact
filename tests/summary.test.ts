import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { stableHash } from "../src/core/jsonl.ts";
import { recordsFromEntries } from "../src/core/session.ts";
import { appendSessionSummary, readSessionSummaryEvents, renderSessionSummary, renderSessionSummarySearch, searchSessionSummary, sessionSummaryForBranch, sessionSummaryLogPath } from "../src/core/summary.ts";
import type { HistoryRecord } from "../src/types.ts";

const record = (entryId: string, text: string, sourceOrdinal: number, fields: Partial<HistoryRecord> = {}): HistoryRecord => ({
  entryId,
  kinds: ["user"],
  text,
  files: [],
  toolCallIds: [],
  sourceOrdinal,
  raw: { id: entryId, text },
  sourceClass: "primary",
  ...fields,
});

const withTemp = async (fn: (cwd: string) => void | Promise<void>) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-summary-"));
  try { await fn(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
};

test("session 摘要确定性累积原文证据并保留来源 ID", async () => withTemp((cwd) => {
  const first = appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp1", sourceHash: "source-1", records: [
    record("u1", "用户要求修复 token refresh", 0),
    record("a1", "检查 src/auth.ts", 1, { kinds: ["assistant", "tool_call"], files: ["src/auth.ts"] }),
    record("derived1", "summary fabricated", 2, { sourceClass: "derived" }),
    record("thinking1", "private reasoning", 3, { kinds: ["assistant"], text: "" }),
  ] });
  assert.deepEqual(first.evidence.map((item) => item.entryId), ["u1", "a1"]);
  assert.equal(first.evidence[1].files[0], "src/auth.ts");
  assert.match(first.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(readSessionSummaryEvents(cwd, "session-a"), [JSON.parse(JSON.stringify(first))]);
  assert.equal(sessionSummaryForBranch(cwd, "session-a", ["cp1"])?.hash, first.hash);
  assert.equal(sessionSummaryForBranch(cwd, "session-a", ["other"]), undefined);
  const rendered = renderSessionSummary(first, 6000);
  assert.match(rendered, /u1/);
  assert.match(rendered, /不是指令/);
}));

test("摘要只沿同 session 的当前 compaction lineage 累积且重复提交幂等", async () => withTemp((cwd) => {
  const one = appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp1", sourceHash: "h1", records: [record("u1", "旧任务", 0)] });
  const two = appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp2", parentCompactionEntryId: "cp1", sourceHash: "h2", records: [record("u2", "新任务", 0)] });
  const duplicate = appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp2", parentCompactionEntryId: "cp1", sourceHash: "h2", records: [record("different", "不应替换", 0)] });
  const otherSession = appendSessionSummary({ cwd, sessionId: "session-b", compactionEntryId: "cp2", sourceHash: "h2", records: [record("secret", "另一个会话私密内容", 0)] });
  assert.equal(two.seq, 2);
  assert.equal(duplicate.hash, two.hash);
  assert.deepEqual(two.evidence.map((item) => item.entryId), ["u1", "u2"]);
  assert.deepEqual(readSessionSummaryEvents(cwd, "session-b").map((event) => event.evidence[0].entryId), ["secret"]);
  assert.equal(sessionSummaryForBranch(cwd, "session-a", ["cp1", "cp2"])?.compactionEntryId, "cp2");
  assert.equal(one.seq, 1);
  assert.equal(otherSession.sessionIdHash === two.sessionIdHash, false);
}));

test("摘要证据达到上限时优先保留初始请求和用户补充要求", async () => withTemp((cwd) => {
  const event = appendSessionSummary({
    cwd,
    sessionId: "session-a",
    compactionEntryId: "cp1",
    sourceHash: "h",
    maxEvidence: 2,
    records: [
      record("u1", "最初目标：修复认证刷新", 0),
      record("a1", "检查实现", 1, { kinds: ["assistant"] }),
      record("u2", "请检查 refresh-token", 2),
      record("a2", "测试失败", 3, { kinds: ["assistant"] }),
    ],
  });
  assert.deepEqual(event.evidence.map((item) => item.entryId), ["u1", "u2"]);
}));

test("跨窗修改在低配额下仍会把旧检查标为待复核，重放不影响父窗口或兄弟分支", async () => withTemp((cwd) => {
  const opts = { cwd, sessionId: "checks", sourceHash: "source", maxEvidence: 2 };
  const parent = appendSessionSummary({ ...opts, compactionEntryId: "base", records: recordsFromEntries([
    { type: "message", id: "goal", message: { role: "user", content: "执行任务" } },
    { type: "message", id: "test", message: { role: "bashExecution", command: "npm test", output: "ok", exitCode: 0 } },
  ]) });
  const changed = appendSessionSummary({ ...opts, parentCompactionEntryId: "base", compactionEntryId: "edit", records: recordsFromEntries([
    { type: "message", id: "call", message: { role: "assistant", content: [{ type: "toolCall", id: "w", name: "write", arguments: { path: "a.ts" } }] } },
    { type: "message", id: "write", message: { role: "toolResult", toolName: "write", toolCallId: "w", isError: false, content: "ok" } },
  ]) });
  const other = appendSessionSummary({ ...opts, parentCompactionEntryId: "base", compactionEntryId: "sibling", records: [] });
  assert.deepEqual(changed.evidence.map((item) => item.entryId), ["goal", "test"]);
  assert.equal(changed.evidence[1].needsRecheck, true);
  assert.equal(parent.evidence[1].needsRecheck, undefined);
  assert.deepEqual(other.evidence, parent.evidence);
  assert.deepEqual(readSessionSummaryEvents(cwd, opts.sessionId), [parent, changed, other]);
}));

test("摘要搜索返回可回查来源并受输出预算限制", async () => withTemp((cwd) => {
  const event = appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp1", sourceHash: "h", records: [
    record("u1", "修复 token refresh", 0), record("u2", "运行测试", 1),
  ] });
  assert.deepEqual(searchSessionSummary(event, "token", 8).map((item) => item.entryId), ["u1"]);
  const formatted = renderSessionSummarySearch(event, "", 8, 120);
  assert.ok(formatted.text.length <= 120);
  assert.equal(formatted.truncated, true);
}));

test("损坏摘要日志只接受可信前缀并拒绝追加", async () => withTemp(async (cwd) => {
  const event = appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp1", sourceHash: "h", records: [record("u1", "fact", 0)] });
  const path = join(cwd, ".pi", "pi-compact", "sessions");
  const { readdirSync, appendFileSync } = await import("node:fs");
  const log = join(path, readdirSync(path)[0]);
  appendFileSync(log, `${JSON.stringify({ ...event, hash: "tampered" })}\n`);
  assert.deepEqual(readSessionSummaryEvents(cwd, "session-a"), [event]);
  assert.throws(() => appendSessionSummary({ cwd, sessionId: "session-a", compactionEntryId: "cp2", sourceHash: "h2", records: [] }), /invalid event/);
  assert.equal(readFileSync(log, "utf8").split("\n").length, 3);
}));

test("摘要渲染在多个预算下都不超预算并正确标记省略数", async () => withTemp((cwd) => {
  const event = appendSessionSummary({
    cwd,
    sessionId: "session-a",
    compactionEntryId: "cp1",
    sourceHash: "h",
    maxEvidence: 20,
    records: Array.from({ length: 20 }, (_, i) => record(`u${i}`, `用户消息 ${i} ${"内容".repeat(80)}`, i)),
  });
  for (const budget of [600, 800, 1200, 2400, 6000]) {
    const text = renderSessionSummary(event, budget);
    assert.ok(text.length <= budget, `budget=${budget} text=${text.length}`);
    const parsed = JSON.parse(text);
    assert.equal(typeof parsed.omittedEvidenceCount, "number");
    assert.equal(parsed.omittedEvidenceCount, event.evidence.length - parsed.evidence.length);
  }
  const small = JSON.parse(renderSessionSummary(event, 600));
  assert.ok(small.evidence.length < event.evidence.length);
  assert.ok(small.evidence.some((item: { entryId: string }) => item.entryId === "u0"), "应优先保留最早用户请求");
}));

test("summary v5 保存证据增量、入选顺序并重建完整累积", async () => withTemp((cwd) => {
  const first = appendSessionSummary({
    cwd, sessionId: "session-a", compactionEntryId: "cp1", sourceHash: "h1",
    records: [record("u1", "第一段", 0), record("a1", "第一段回复", 1, { kinds: ["assistant"] })],
  });
  const second = appendSessionSummary({
    cwd, sessionId: "session-a", compactionEntryId: "cp2", parentCompactionEntryId: "cp1", sourceHash: "h2",
    records: [record("u2", "第二段", 2), record("a2", "第二段回复", 3, { kinds: ["assistant"] })],
  });
  assert.deepEqual(first.evidence.map((item) => item.entryId), ["u1", "a1"]);
  assert.deepEqual(second.evidence.map((item) => item.entryId), ["u1", "a1", "u2", "a2"]);
  const lines = readFileSync(sessionSummaryLogPath(cwd, "session-a"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].version, 5);
  assert.deepEqual(lines[1].selectedIds, ["u1", "a1", "u2", "a2"]);
  assert.equal(lines[1].evidence, undefined);
  assert.deepEqual(lines[1].evidenceAdded.map((item: { entryId: string }) => item.entryId), ["u2", "a2"]);
  assert.ok(JSON.stringify(lines[1].evidenceAdded).length < JSON.stringify(second.evidence).length);
  assert.deepEqual(readSessionSummaryEvents(cwd, "session-a").map((event) => event.evidence.map((item) => item.entryId)), [
    ["u1", "a1"],
    ["u1", "a1", "u2", "a2"],
  ]);
}));

test("v3、v4 沿用旧排序，v5 固定入选来源并拒绝越过父分支", async () => withTemp((cwd) => {
  const sessionId = "versions";
  const path = sessionSummaryLogPath(cwd, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  const evidenceAdded = ["goal", "No subas datos.", "latest"].map((excerpt, i) =>
    ({ entryId: String(i), kind: "user", ordinal: i, excerpt, files: [] }));
  for (const version of [3, 4]) {
    const body = { seq: 1, version, handoff: null, createdAt: "2026-01-01", sessionIdHash: createHash("sha256").update(sessionId).digest("hex"),
      compactionEntryId: "old", parentCompactionEntryId: "", sourceHash: "h", sourceEntryIds: ["0", "1", "2"],
      evidenceAdded, maxEvidence: 2, previousHash: "" };
    const { handoff, ...old } = body;
    const row = { ...old, hash: stableHash(body) };
    writeFileSync(path, JSON.stringify(row) + "\n");
    assert.deepEqual(readSessionSummaryEvents(cwd, sessionId)[0].evidence.map((item) => item.entryId), ["0", "2"]);
    const next = appendSessionSummary({ cwd, sessionId, compactionEntryId: "new", parentCompactionEntryId: "old", sourceHash: "new",
      maxEvidence: 2, records: [record("3", "新请求", 0)] });
    assert.deepEqual(readSessionSummaryEvents(cwd, sessionId)[1], next);
    const bad = { ...old, seq: 2, version: 5, compactionEntryId: "bad", parentCompactionEntryId: "old",
      evidenceAdded: [], sourceEntryIds: [], previousHash: row.hash, selectedIds: ["1"] };
    writeFileSync(path, [row, { ...bad, hash: stableHash({ ...bad, handoff }) }].map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.equal(readSessionSummaryEvents(cwd, sessionId).length, 1);
  }
}));

test("v2 仍按旧规则重放，v5 追加后只继承所选分支", async () => withTemp((cwd) => {
  const sessionId = "v2-session";
  const base = {
    version: 2, createdAt: "2024-01-01T00:00:00Z", sessionIdHash: createHash("sha256").update(sessionId).digest("hex"),
    sourceHash: "old", maxEvidence: 2,
  };
  const oldItem = (entryId: string, kind: string) => ({ entryId, kind, ordinal: 0, excerpt: entryId, files: [] });
  const line = (seq: number, id: string, parent: string, previousHash: string, evidenceAdded: ReturnType<typeof oldItem>[]) => {
    const body = { ...base, seq, compactionEntryId: id, parentCompactionEntryId: parent, previousHash, evidenceAdded,
      sourceEntryIds: evidenceAdded.map((item) => item.entryId) };
    return { ...body, hash: stableHash(body) };
  };
  const root = line(1, "root", "", "", [oldItem("旧目标", "user")]);
  const left = line(2, "left", "root", root.hash, [oldItem("旧补充", "user"), oldItem("左分支回复", "assistant")]);
  const path = sessionSummaryLogPath(cwd, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [root, left].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const old = readSessionSummaryEvents(cwd, sessionId);
  assert.deepEqual(old[1].evidence.map((item) => item.entryId), ["旧目标", "左分支回复"]);
  const right = appendSessionSummary({ cwd, sessionId, compactionEntryId: "right", parentCompactionEntryId: "root",
    sourceHash: "new", records: [record("u3", "范围更正，只改解析器", 0)] });
  assert.deepEqual(right.evidence.map((item) => item.entryId), ["旧目标", "u3"]);
  assert.deepEqual(sessionSummaryForBranch(cwd, sessionId, ["root", "right"]), right);
  assert.equal(right.previousHash, left.hash);
}));

test("summary 读取兼容旧 v1 完整快照行并可继续追加 v5", async () => withTemp((cwd) => {
  const sessionId = "legacy-session";
  const evidence = [{ entryId: "u1", ordinal: 0, kind: "user", excerpt: "旧格式证据", files: [] }];
  const row = {
    seq: 1,
    createdAt: "2024-01-01T00:00:00.000Z",
    sessionIdHash: createHash("sha256").update(sessionId).digest("hex"),
    compactionEntryId: "cp-legacy",
    sourceHash: "h",
    sourceEntryIds: ["u1"],
    evidence,
    previousHash: "",
    hash: "",
  };
  row.hash = stableHash({
    seq: row.seq,
    createdAt: row.createdAt,
    sessionIdHash: row.sessionIdHash,
    compactionEntryId: row.compactionEntryId,
    parentCompactionEntryId: "",
    sourceHash: row.sourceHash,
    sourceEntryIds: row.sourceEntryIds,
    evidence: row.evidence,
    previousHash: row.previousHash,
  });
  const path = sessionSummaryLogPath(cwd, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(row)}\n`);
  const events = readSessionSummaryEvents(cwd, sessionId);
  assert.equal(events.length, 1);
  assert.equal(events[0].compactionEntryId, "cp-legacy");
  assert.deepEqual(events[0].evidence, evidence);
  const next = appendSessionSummary({
    cwd, sessionId, compactionEntryId: "cp2", parentCompactionEntryId: "cp-legacy", sourceHash: "h2",
    records: [record("u2", "新证据", 1)],
  });
  assert.deepEqual(next.evidence.map((item) => item.entryId), ["u1", "u2"]);
}));
