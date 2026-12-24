/** 固定合成样本，只评估实际展示的原文和本地缓存，不模拟线上计费。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { projectActiveContext } from "../src/core/active-context.ts";
import { estimateTokensFromText } from "../src/core/content.ts";
import { registerHooks } from "../src/hooks.ts";
import { checkRecovery } from "./recovery-quality.mjs";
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

checkRecovery();

// 同一套离线规则从可见的构建清单决定下一步：定位阻塞位置或运行对应测试。
// 逐轮比较实际参数；回查时计入新增调用、结果及再次发送的完整上下文，不模拟缓存折扣。
const decide = (text) => {
  const { ready, source, line, suite } = JSON.parse(text);
  return ready ? { name: "bash", arguments: { command: "npm test -- " + suite + " --no-cache" } }
    : { name: "read", arguments: { path: source, offset: line, limit: 40 } };
};
const trace = [user("task", "按清单定位阻塞行，通过后用 --no-cache 验证指定测试。")];
const tokens = (messages) => estimateTokensFromText(JSON.stringify(messages));
let baseline = 0, projected = 0, replay = 0, direct = 0, matched = 0, samples = 0;
const probe = (path) => {
  const messages = trace.map((row) => row.message);
  const entries = trace.map((sourceEntry) => ({ sourceEntry, messages: [sourceEntry.message] }));
  const out = projectActiveContext(messages, entries, DEFAULT_CONFIG.activeContext);
  const original = (id) => {
    const hit = recordsForEntryIds(indexedBranch(trace, trace), [id]);
    const raw = formatRecallOutput(hit, true, DEFAULT_CONFIG.recallMaxChars, false);
    assert.equal(raw.truncated, false);
    return raw.text;
  };
  const result = (context, id) => context.find((m) => m.toolCallId === id).content[0].text;
  const id = messages.findLast((m) => m.role === "assistant" && m.content[0].arguments.path === path).content[0].id;
  const expected = decide(result(messages, id));
  let text = result(out.messages, id);
  const marker = JSON.parse(text);
  const needsRecall = marker.kind === "masked";
  if (needsRecall) {
    const call = { type: "toolCall", name: "pi_compact_recall", id: "recall", arguments: { action: "read", entryIds: [marker.entryId], raw: true } };
    const raw = original(marker.entryId);
    replay += tokens([...out.messages, { role: "assistant", content: [call] },
      { role: "toolResult", toolName: call.name, toolCallId: call.id, content: [{ type: "text", text: raw }], isError: false }]);
    text = JSON.parse(raw).message.content[0].text;
  } else if (marker.kind === "same" || marker.kind === "delta") {
    const lines = result(out.messages, marker.baseCallId).split("\n");
    if (marker.kind === "delta") lines.splice(marker.startLine - 1, marker.deleteLines, ...marker.insertLines);
    text = lines.join("\n");
  }
  const actual = decide(text);
  samples++;
  if (isDeepStrictEqual(actual, expected)) {
    matched++;
    if (!needsRecall) direct++;
  }
  assert.equal(text, result(messages, id));
  baseline += tokens(messages);
  projected += tokens(out.messages);
  return { out, original, needsRecall };
};
for (let i = 0; i < 10; i++) {
  const path = "reports/module-" + i + ".json";
  const modules = Array.from({ length: 125 }, (_, n) => "src/module-" + i + "/part-" + n + ".ts");
  for (const ready of [false, false, true]) {
    const id = "r" + trace.length;
    const text = JSON.stringify({ source: modules[i], line: 37 + i, ready, suite: "tests/module-" + i + ".test.ts", modules }, null, 2);
    trace.push(entry("call-" + id, { role: "assistant", content: [{ type: "toolCall", name: "read", id, arguments: { path } }] }),
      entry("result-" + id, { role: "toolResult", toolName: "read", toolCallId: id, isError: false, content: [{ type: "text", text }] }));
    probe(path);
  }
}
// 保持原有 33 次提问不变，区分精确路径、序号和最初任务的时间线索。
trace.push(user("older", "按 reports/module-0.json 最后记录的状态继续。"));
const named = probe("reports/module-0.json");
assert.equal(named.needsRecall, false);
trace.pop();
trace.push(user("unnamed", "按第一份清单最后记录的状态继续。"));
const referenced = probe("reports/module-0.json");
assert.equal(referenced.needsRecall, false);
trace.pop();
trace.push(user("indirect", "按最初讨论过的那项工作最后记录的状态继续。"));
const checkOriginals = ({ out, original }) => {
  let restored = 0;
  for (const [i, message] of out.messages.entries()) {
    if (message === trace[i].message) continue;
    const { entryId } = JSON.parse(message.content[0].text);
    assert.deepEqual(JSON.parse(original(entryId)), trace[i]);
    restored++;
  }
  const { same, delta, masked } = out.stats;
  assert.equal(restored, same + delta + masked);
  return `${restored}/${same + delta + masked}（去重=${same} 差分=${delta} 遮蔽=${masked}）`;
};
const indirect = probe("reports/module-0.json");
assert.equal(indirect.needsRecall, false);
console.log(`合成清单（规则代理）：首次动作一致=${direct}/${samples} 允许回查后=${matched}/${samples} 末轮原文恢复=${checkOriginals(indirect)}`);
console.log(`累计输入估算 token：原始=${baseline} 压缩=${projected} 回查及重发=${replay} 净降幅=${((1 - (projected + replay) / baseline) * 100).toFixed(1)}%`);
assert.equal(direct, samples);
assert.equal(matched, samples);
assert.ok(projected + replay < baseline);

// 另测没有时间、文件或序号线索的提问，不能靠放弃遮蔽提高首次命中率。
trace.pop();
trace.push(user("unspecified", "按讨论过的那项工作最后记录的状态继续。"));
const beforeReplay = replay;
const control = probe("reports/module-0.json");
assert.equal(control.needsRecall, true);
const { same, delta, masked } = control.out.stats;
assert.ok(same && delta && masked && replay > beforeReplay);
assert.equal(matched, samples);
assert.ok(projected + replay < baseline);
console.log(`额外无定位线索对照：回查后动作一致，原文恢复=${checkOriginals(control)} 回查及重发估算 token=${replay - beforeReplay}`);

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
