import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unpackLog } from "../src/core/segments.ts";
import { indexedBranch, recordsForEntryIds, searchRecords } from "../src/core/session.ts";
import { appendMemoryEvents, loadMemories, memoryLogPath, memoryReader } from "../src/core/store.ts";
import { appendSessionSummary, readSessionSummaryEvents, sessionSummaryLogPath, summaryReader } from "../src/core/summary.ts";
import { resetRuntimeStats, runtimeStats } from "../src/core/runtime-stats.ts";
import { clearInjectionReadCaches, registerHooks } from "../src/hooks.ts";
import type { SessionEntryLike } from "../src/types.ts";

const message = (id: string, content: string): SessionEntryLike => ({ type: "message", id, message: { role: "user", content } });

test("历史索引复用只追加前缀，分叉和同 ID 重载不串线", () => {
  const owner = {};
  const root = message("root", "目标");
  const left = message("l", "缓存命中");
  const right = message("r", "其他任务");
  resetRuntimeStats();
  const search = (entries: SessionEntryLike[]) => searchRecords(indexedBranch(owner, entries), "缓存").map((row) => row.entryId);
  assert.deepEqual(search([root]), []);
  assert.deepEqual(search([root, left]), ["l"]);
  assert.deepEqual(search([root, left, message("l2", "缓存策略")]), ["l2", "l"]);
  assert.equal(runtimeStats.recall.indexed, 3);
  assert.equal(runtimeStats.recall.reused, 3);
  assert.deepEqual(search([root, right]), []);
  assert.deepEqual(search([root, message("r", "缓存配置")]), ["r"]);
  assert.deepEqual(search([root]), []);
});

test("分批工具调用关联路径，召回回声不参与默认竞争，按 ID 保留原文", () => {
  const owner = {};
  const entries: SessionEntryLike[] = [
    message("source", "缓存命中"),
    { type: "message", id: "a", message: { role: "assistant", content: [
      { type: "toolCall", name: "read", id: "p", arguments: { path: "src/a.ts" } },
      { type: "toolCall", name: "pi_compact_recall", id: "q", arguments: { query: "缓存" } },
    ] } },
  ];
  indexedBranch(owner, entries);
  entries.push(
    { type: "message", id: "echo", message: { role: "toolResult", toolCallId: "q", toolName: "pi_compact_recall", content: "缓存" } },
    { type: "message", id: "file", message: { role: "toolResult", toolCallId: "p", toolName: "read", content: "源文件" } },
    { type: "custom_message", id: "auto", customType: "pi-compact-auto-recall", content: "缓存" },
  );
  const records = indexedBranch(owner, entries);
  assert.deepEqual(searchRecords(records, "缓存").map((r) => r.entryId), ["source"]);
  assert.equal(searchRecords(records, "", { file: "src/a.ts", kind: "tool_result" })[0].entryId, "file");
  assert.equal(recordsForEntryIds(records, ["echo"])[0].raw, entries[2]);
  assert.equal(searchRecords(records, "缓存", { sourceClass: "derived" }).length, 2);
});

test("大日志热路径不重放；合法增量与全量一致，改写前缀或断链时丢弃旧状态", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-hot-"));
  try {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), "{}");
    clearInjectionReadCaches();
    resetRuntimeStats();
    appendMemoryEvents(cwd, Array.from({ length: 1001 }, (_, i) => ({
      type: "create", recordId: "m" + i, author: i ? "rule" : "user",
      payload: { content: i ? "临时".repeat(200) : "有效记录", status: i ? "provisional" : "active", priority: "normal", kind: "fact", scope: "workspace", sourceHash: "x", sourceEntryIds: [] },
    })));
    const hooks = new Map<string, any>();
    registerHooks({ on: (key: string, cb: any) => hooks.set(key, cb) } as any);
    const inject = () => {
      const sections: Record<string, string> = {};
      hooks.get("before_agent_start")({ systemPromptOptions: { sections } }, { cwd, sessionManager: { getSessionId: () => "s", getBranch: () => [] } });
      return sections.pi_compact_authority;
    };
    const first = inject();
    assert.match(first, /有效记录/);
    assert.doesNotMatch(first, /临时/);
    for (let i = 0; i < 10; i++) assert.equal(inject(), first);
    assert.equal(runtimeStats.read.hits, 10);
    assert.equal(runtimeStats.read.misses, 1);
    appendMemoryEvents(cwd, [{ type: "resolve", recordId: "m0", author: "user", payload: {} }]);
    assert.equal(inject(), undefined);
    assert.equal(runtimeStats.read.incremental, 1);
    const path = memoryLogPath(cwd);
    assert.deepEqual(memoryReader.read(path).state.records, loadMemories(cwd));
    writeFileSync(path, unpackLog(readFileSync(path)).toString("utf8").replace("有效记录", "已改写的记录") + "{}\n");
    const checked = memoryReader.read(path);
    assert.equal(checked.incremental, false);
    assert.deepEqual(checked.state.records, []);
    assert.throws(() => appendMemoryEvents(cwd, [{ type: "pin", author: "user", recordId: "m0", payload: {} }]));
  } finally { clearInjectionReadCaches(); rmSync(cwd, { recursive: true, force: true }); }
});

test("大量权威记忆只缓存预算内的投影，命中时不再次重放与渲染", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-authority-"));
  try {
    clearInjectionReadCaches();
    resetRuntimeStats();
    appendMemoryEvents(cwd, Array.from({ length: 600 }, (_, i) => ({
      type: "create", recordId: "m" + i, author: "user",
      payload: { content: "用户约束".repeat(120), status: "active", priority: "normal", kind: "fact", scope: "workspace", sourceHash: "x", sourceEntryIds: [] },
    })));
    const hooks = new Map<string, any>();
    registerHooks({ on: (key: string, cb: any) => hooks.set(key, cb) } as any);
    for (let i = 0; i < 3; i++) {
      const sections: Record<string, string> = {};
      hooks.get("before_agent_start")({ systemPromptOptions: { sections } }, { cwd });
      assert.match(sections.pi_compact_authority, /用户约束/);
      assert.ok(sections.pi_compact_authority.length <= 4000);
    }
    assert.equal(runtimeStats.read.hits, 2);
    assert.equal(runtimeStats.read.rejected, 0);
  } finally { clearInjectionReadCaches(); rmSync(cwd, { recursive: true, force: true }); }
});

test("摘要增量按父窗口重放，不能继承另一个分支", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-summary-replay-"));
  try {
    const path = sessionSummaryLogPath(cwd, "s");
    for (const compactionEntryId of ["root", "left", "right"]) {
      appendSessionSummary({
        cwd, sessionId: "s", compactionEntryId, sourceHash: "hash", parentCompactionEntryId: compactionEntryId === "root" ? undefined : "root",
        records: indexedBranch({}, [message(compactionEntryId, compactionEntryId)]),
      });
      const result = summaryReader.read(path);
      assert.equal(result.incremental, compactionEntryId !== "root");
      assert.deepEqual(result.state, readSessionSummaryEvents(cwd, "s"));
    }
    assert.deepEqual(summaryReader.read(path).state.at(-1)?.evidence.map((item) => item.entryId), ["root", "right"]);
  } finally { clearInjectionReadCaches(); rmSync(cwd, { recursive: true, force: true }); }
});
