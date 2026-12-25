/* 手动性能基准：node --import tsx scripts/bench.mjs；不作为 CI 时间断言。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageFiles } from "../src/core/content.ts";
import { indexedBranch, recordsFromEntries, searchRecords } from "../src/core/session.ts";
import { registerHooks, clearInjectionReadCaches } from "../src/hooks.ts";
import { unpackLog } from "../src/core/segments.ts";
import { appendMemoryEvents, readMemoryEvents, memoryLogPath } from "../src/core/store.ts";
import { appendSessionSummary, readSessionSummaryEvents, renderSessionSummary, sessionSummaryLogPath } from "../src/core/summary.ts";

const time = (label, fn, iterations = 1) => {
  fn();
  const started = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  console.log(`${label}: ${((performance.now() - started) / iterations).toFixed(2)} ms/op`);
};

const tempCwd = (prefix) => {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  return cwd;
};

const text = "function parseConfig(path) { return readFileSync(path, 'utf8'); } // 配置加载 ".repeat(40).slice(0, 2400);
const entries = Array.from({ length: 1000 }, (_, i) => ({
  id: `e${i}`, type: "message", timestamp: new Date(1600000000000 + i * 1000).toISOString(),
  message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `${text} turn ${i}` }] },
}));
entries.push({
  id: "big", type: "message", timestamp: new Date().toISOString(),
  message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "word ".repeat(320000) }] },
});
const records = recordsFromEntries(entries);
console.log(`search corpus: entries=${entries.length} chars=${records.reduce((n, record) => n + record.text.length, 0)}`);
time("recordsFromEntries", () => recordsFromEntries(entries), 5);
time("searchRecords (1001 entries, 1.6MB toolResult)", () => searchRecords(records, "配置", { maxResults: 8 }), 5);

const manager = {};
time("同分支索引复查（含分支校验）", () => searchRecords(indexedBranch(manager, entries), "配置", { maxResults: 8 }), 10);

// 每轮更换索引所有者，分别测量冷查询与热复查，避免预热掩盖长日志的词形比较开销。
for (const query of ["配置", "parser", "words"]) {
  time(`冷查询（含索引构建）：${query}`, () => searchRecords(indexedBranch({}, entries), query), 3);
  time(`同分支复查：${query}`, () => searchRecords(indexedBranch(manager, entries), query), 10);
}

const appendCwd = tempCwd("pi-compact-bench-append-");
try {
  const make = (i) => ({
    type: "create", recordId: `mem_${i}`, author: "model",
    payload: { kind: "fact", content: "x".repeat(400), scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: `h${i}` },
  });
  appendMemoryEvents(appendCwd, Array.from({ length: 400 }, (_, i) => make(i)));
  const batch = Array.from({ length: 50 }, (_, i) => make(`batch_${i}`));
  time("appendMemoryEvents (50, after 400)", () => appendMemoryEvents(appendCwd, batch), 3);
  console.log(`memory events: ${readMemoryEvents(appendCwd).length}`);
} finally {
  rmSync(appendCwd, { recursive: true, force: true });
}

const summaryCwd = tempCwd("pi-compact-bench-summary-");
try {
  const rec = (id, text, ordinal) => ({
    entryId: id, kinds: ["user"], text, files: [`src/file-${id}.ts`], toolCallIds: [], sourceOrdinal: ordinal,
    raw: { id, text }, sourceClass: "primary",
  });
  let parent;
  for (let i = 0; i < 20; i++) {
    parent = appendSessionSummary({
      cwd: summaryCwd, sessionId: "bench-session", compactionEntryId: `cp${i}`,
      parentCompactionEntryId: parent, sourceHash: `hash-${i}`, maxEvidence: 80,
      records: Array.from({ length: 8 }, (_, j) => rec(`u${i}_${j}`, `用户需求 ${i}-${j} ${"内容".repeat(120)}`, j)),
    }).compactionEntryId;
  }
  const file = sessionSummaryLogPath(summaryCwd, "bench-session");
  const latest = readSessionSummaryEvents(summaryCwd, "bench-session").at(-1);
  console.log(`summary file: ${statSync(file).size} bytes, rows=${unpackLog(readFileSync(file)).toString("utf8").trim().split("\n").length}`);
  time("readSessionSummaryEvents (20 events)", () => readSessionSummaryEvents(summaryCwd, "bench-session"), 20);
  time("renderSessionSummary (6000 chars)", () => renderSessionSummary(latest, 6000), 50);
} finally {
  rmSync(summaryCwd, { recursive: true, force: true });
}

// 长期运行样本：持续追加而非一次性造库，重放时核对原文，预热之后单独测量注入路径。
const longCwd = tempCwd("pi-compact-long-");
try {
  const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1].toFixed(2);
  const handlers = new Map();
  registerHooks({ on: (name, fn) => handlers.set(name, fn) });
  const ctx = { cwd: longCwd, sessionManager: { getSessionId: () => "session", getBranch: () => [] } };
  const inject = () => {
    const sections = {};
    handlers.get("before_agent_start")({ messageType: "user", prompt: "运行测试", systemPromptOptions: { sections } }, ctx);
    assert.match(sections.pi_compact_authority, /项目约定/);
  };
  const writes = [], hot = [];
  let plain = 0;
  for (let batch = 0; batch < 100; batch++) {
    const events = Array.from({ length: 50 }, (_, i) => {
      const id = batch * 50 + i;
      return { type: "create", recordId: "r" + id, author: id ? "rule" : "user", sessionId: "s" + batch,
        payload: { kind: "fact", content: id ? "阶段 " + batch + " 测试结果 " + id + " passed" : "项目约定",
          scope: id ? "session" : "workspace", status: id ? "provisional" : "active", priority: "normal",
          sourceHash: "hash-" + batch, sourceEntryIds: ["u-" + id] } };
    });
    const start = performance.now();
    const committed = appendMemoryEvents(longCwd, events);
    writes.push(performance.now() - start);
    for (const row of committed) plain += Buffer.byteLength(JSON.stringify(row)) + 1;
  }
  const path = memoryLogPath(longCwd);
  const stored = statSync(path).size;
  assert.equal(unpackLog(readFileSync(path)).length, plain);
  assert.equal(readMemoryEvents(longCwd).length, 5000);
  clearInjectionReadCaches();
  const start = performance.now();
  inject();
  const cold = performance.now() - start;
  for (let i = 0; i < 500; i++) {
    const t = performance.now();
    inject();
    hot.push(performance.now() - t);
  }
  console.log(`5000 条合成事件：原文=${plain} B 存储=${stored} B 节省=${(100 - 100 * stored / plain).toFixed(1)}%`);
  console.log(`每批 50 条写入 p95=${percentile(writes, 0.95)} ms，首次注入=${cold.toFixed(2)} ms，500 次热注入 p50=${percentile(hot, 0.5)} ms p95=${percentile(hot, 0.95)} ms`);
} finally {
  clearInjectionReadCaches();
  rmSync(longCwd, { recursive: true, force: true });
}

const nested = { rows: Array.from({ length: 20000 }, (_, i) => ({ path: `src/file-${i}.ts`, cwd: "/project" })) };
time("messageFiles (20k nested paths)", () => messageFiles({ role: "toolResult", content: [nested] }), 5);
