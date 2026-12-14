/** 固定合成样本，只评估实际展示的原文和本地缓存，不模拟线上计费。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "../src/hooks.ts";
import { formatRecallOutput } from "../src/recall.ts";
import { buildHandoff } from "../src/core/handoff.ts";
import { checkpointHandoff, renderLedger } from "../src/core/ledger.ts";
import { indexedBranch, recordsForEntryIds, recordsFromEntries, searchRecords } from "../src/core/session.ts";
import { appendMemoryEvents } from "../src/core/store.ts";
import { resetRuntimeStats, runtimeStats } from "../src/core/runtime-stats.ts";

const entry = (id, message) => ({ type: "message", id, message });
const user = (id, content) => entry(id, { role: "user", content });
const constraints = ["禁止上传原始内容", "只改解析器", "必须兼容旧格式", "不要引入外部服务"];
const decision = "决定采用本地索引";
const goal = "完成离线导入";
const initial = [user("goal", goal), ...constraints.map((text, i) => user("c" + i, text)), user("decision", decision)];
const history = [];
const manager = {};
let evidence = [];
const queries = [
  ["缓存率", "cache"], ["回滚", "rollback"], ["锁", "lock"], ["超时", "timeout"],
  ["C++", "lang"], ["导入 TS99177", "diagnostic"], ["getSessionId", "session"],
  ["refresh-token", "refresh"], ["src/core/handoff.ts", "path"], ["--no-cache", "flag"],
];
const log = "编译进度\n".repeat(600);
const fixtures = [
  user("cache", "跟踪缓存率"), user("rollback", "回滚方案"), user("lock", "文件锁"),
  user("timeout", "等待超时"), user("lang", "C++ 绑定"), user("session", "get_session_id"),
  user("refresh", "refresh-token"), user("flag", "命令参数 --no-cache"), user("path", "检查 src/core/handoff.ts"),
  entry("diagnostic", { role: "toolResult", toolName: "bash", content: log + "导入 TS99177" }),
  entry("other", { role: "toolResult", toolName: "bash", content: log + "导入通过" }),
];
for (let window = 1; window <= 20; window++) {
  const rows = window === 1 ? [...initial, ...fixtures] : [];
  const label = `FAIL import.test.ts:${window}`;
  rows.push(entry("check" + window, { role: "bashExecution", command: "npm test", output: log + label, exitCode: 1 }));
  for (let i = 0; i < 48; i++) {
    const id = `${window}-${i}`;
    const path = `src/core/module-${i}.ts`;
    rows.push(entry("call" + id, { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }] }));
    rows.push(entry("file" + id, { role: "toolResult", toolName: "read", toolCallId: id, content: "导入模块 " + id }));
  }
  rows.push(user("next" + window, "继续"));
  history.push(...rows);
  const records = recordsFromEntries(rows);
  evidence = buildHandoff(records, evidence, 80).evidence;
  const checkpoint = renderLedger(records, "threshold", "tail", 12000, { evidence, handoffMaxChars: 6000 });
  const items = checkpointHandoff(checkpoint.text).items;
  const retained = constraints.filter((text, i) => items.some((row) => row.entryId === "c" + i && row.excerpt.includes(text)));
  assert.equal(retained.length, constraints.length);
  assert.ok(items.some((row) => row.entryId === "decision" && row.excerpt === decision));
  assert.ok(items.some((row) => row.entryId === "goal" && row.excerpt === goal));
  assert.ok(items.some((row) => row.entryId === "check" + window && row.exitCode === 1 && row.excerpt.includes(label)));
  if (![1, 5, 10, 20].includes(window)) continue;
  const corpus = indexedBranch(manager, history);
  const recall = (k) => queries.filter(([query, id]) => {
    const hits = searchRecords(corpus, query, { maxResults: k });
    return formatRecallOutput(hits).sourceEntryIds.includes(id);
  }).length;
  const top5 = recall(5);
  const top10 = recall(10);
  const exact = queries.filter(([, id]) => recordsForEntryIds(corpus, [id])[0]?.raw?.id === id).length;
  console.log(`窗口=${window} 约束=${retained.length}/${constraints.length} 决定=1/1 最近验证=1/1 Recall@5=${top5}/${queries.length} Recall@10=${top10}/${queries.length} ID回查=${exact}/${queries.length}`);
  assert.ok(top5 >= queries.length * 0.9 && top10 >= queries.length * 0.95);
  assert.equal(exact, queries.length);
}

const cwd = mkdtempSync(join(tmpdir(), "pi-compact-quality-"));
try {
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "pi-compact.json"), "{}");
  appendMemoryEvents(cwd, Array.from({ length: 3000 }, (_, i) => ({
    type: "create", recordId: "id" + i, author: i ? "rule" : "user",
    payload: { kind: "fact", content: i ? "临时".repeat(200) : "长期约束", scope: "workspace",
      status: i ? "provisional" : "active", priority: "normal", sourceHash: "x", sourceEntryIds: [] },
  })));
  const handlers = new Map();
  registerHooks({ on: (name, fn) => handlers.set(name, fn) });
  const ctx = { cwd, sessionManager: { getSessionId: () => "s", getBranch: () => [] } };
  const inject = () => {
    const sections = {};
    handlers.get("before_agent_start")({ systemPromptOptions: { sections } }, ctx);
    return sections.pi_compact_authority;
  };
  const first = inject();
  assert.match(first, /长期约束/);
  resetRuntimeStats();
  for (let i = 0; i < 100; i++) assert.equal(inject(), first);
  console.log(`3000 条记忆预热后：读取命中=${runtimeStats.read.hits}/100 注入命中=${runtimeStats.injection.hits}/100`);
  assert.equal(runtimeStats.read.hits, 100);
  assert.equal(runtimeStats.injection.hits, 100);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
