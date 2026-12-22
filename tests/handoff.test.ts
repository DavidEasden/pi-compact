import assert from "node:assert/strict";
import test from "node:test";
import { buildHandoff, supplementalEvidence } from "../src/core/handoff.ts";
import { checkpointHandoff, renderLedger } from "../src/core/ledger.ts";
import { recordsFromEntries, recordsFromProjectedEntries } from "../src/core/session.ts";
import type { MessageLike, SessionEntryLike } from "../src/types.ts";

const entry = (id: string, message: MessageLike): SessionEntryLike => ({ type: "message", id, message });
const user = (id: string, content: string) => entry(id, { role: "user", content });
const readPair = (i: number) => [
  entry(`a${i}`, { role: "assistant", content: [{ type: "toolCall", name: "read", id: `call${i}`, arguments: { path: `src/${i}.ts` } }] }),
  entry(`r${i}`, { role: "toolResult", toolName: "read", toolCallId: `call${i}`, content: "文件代码".repeat(200) }),
];

test("连续压缩时，用户更正、决定和最近的实际验证跨过大量文件读取", () => {
  const first = recordsFromEntries([
    user("goal", "修复解析器"), user("decision", "决定采用现有的解析库"), user("correction", "更正范围，只改解析器"),
    entry("plan", { role: "assistant", content: "我决定全部重写，测试会通过" }),
    entry("check", { role: "bashExecution", command: "npm test", exitCode: 1,
      output: "日志\n".repeat(200) + "FAIL parser.test.ts:73\n" + "后续日志\n".repeat(200) + "末尾统计" }),
  ]);
  const parent = buildHandoff(first, [], 6);
  const next = recordsFromEntries(Array.from({ length: 48 }, (_, i) => readPair(i)).flat().concat(user("continue", "继续")));
  const { evidence } = buildHandoff(next, parent.evidence, 6);
  const text = renderLedger(next, "threshold", "tail", 12000, { evidence }).text;
  const items = checkpointHandoff(text)!.items;
  for (const id of ["goal", "decision", "correction", "check"]) assert.ok(items.some((item) => item.entryId === id), id);
  assert.equal(items.find((item) => item.slot === "decision")?.entryId, "decision");
  const check = items.find((item) => item.entryId === "check")!;
  assert.equal(check.exitCode, 1);
  assert.match(check.excerpt, /FAIL parser.test.ts:73/);
  assert.match(check.excerpt, /末尾统计/);
  assert.ok(items.some((item) => item.files?.includes("src/47.ts")));
  assert.doesNotMatch(text, /文件代码|我决定全部重写/);
  const passed = recordsFromEntries([entry("pass", { role: "bashExecution", command: "npm test", exitCode: 0, output: "3 passed" })]);
  const after = buildHandoff(passed, evidence, 6);
  const latest = checkpointHandoff(renderLedger(passed, "manual", "tail", 12000, after).text)!;
  assert.equal(latest.items.find((item) => item.slot === "observation")?.entryId, "pass");
});

test("跨窗保留多条限制、决定和验证，不让读取占位填满证据", () => {
  const start = recordsFromEntries([
    user("goal", "完成导入"), user("c1", "禁止上传原始内容"), user("c2", "必须兼容旧格式"), user("c3", "只改解析器"),
    user("d", "决定采用现有库"), entry("test", { role: "bashExecution", command: "npm test", exitCode: 1, output: "FAIL loader" }),
  ]);
  let { evidence } = buildHandoff(start, [], 80);
  for (let i = 0; i < 20; i++) {
    const noise = recordsFromEntries(Array.from({ length: 48 }, (_, j) => readPair(i * 48 + j)).flat().concat(user("go" + i, "继续")));
    evidence = buildHandoff(noise, evidence, 80).evidence;
    const items = checkpointHandoff(renderLedger(noise, "threshold", "tail", 12000, { evidence }).text)!.items;
    for (const { entryId } of start) assert.ok(items.some((row) => row.entryId === entryId), entryId);
    assert.ok(evidence.filter((item) => item.excerpt === "[read]" || item.excerpt === "read").length <= 10);
  }
});

test("未知语言以中性原文跨时间保留，重复干扰不吞掉不同版本和否定", () => {
  const rows = Array.from({ length: 240 }, (_, i) => user("n" + i, "tarkista vaihe " + i));
  const important = [[2, "Käytä versiota v2.0"], [3, "Älä käytä versiota v2.1"], [90, "Διατήρησε το τοπικό αρχείο"], [160, "שמור את המקור במחשב"]] as const;
  for (const [i, text] of important) rows[i] = user("u" + i, text);
  const records = recordsFromEntries(rows);
  const { evidence } = buildHandoff(records, [], 80);
  assert.equal(evidence.length, 80);
  const selected = checkpointHandoff(renderLedger(records, "manual", "tail", 12000, { evidence }).text)!.items;
  for (const [i, text] of important) {
    const item = selected.find((x) => x.entryId === "u" + i);
    assert.equal(item?.slot, "userEvidence");
    assert.equal(item.excerpt, text);
  }
  const repeats = recordsFromEntries(Array.from({ length: 150 }, (_, i) => user("more" + i, "sama viesti")));
  const next = buildHandoff(repeats, evidence, 80);
  for (const [i] of important) assert.ok(next.evidence.some((item) => item.entryId === "u" + i));
});

test("长消息提取多个限制，已展示来源只补充缺失区间", () => {
  const text = "必须支持离线。" + "背景。".repeat(210) + "禁止上传原始内容。" + "描述。".repeat(180) + "保留旧接口。";
  const records = recordsFromEntries([user("goal", text)]);
  const { evidence } = buildHandoff(records, [], 80);
  for (const marker of ["必须支持离线", "禁止上传原始内容", "保留旧接口"]) assert.ok(evidence[0].excerpt.includes(marker));
  const full = checkpointHandoff(renderLedger(records, "manual", "tail", 12000, { evidence }).text)!;
  assert.deepEqual(supplementalEvidence(evidence, full), []);
  full.items[0].excerpt = "必须支持离线。\n…\n保留旧接口。";
  const rest = supplementalEvidence(evidence, full);
  assert.match(rest[0].excerpt, /禁止上传原始内容/);
  assert.doesNotMatch(rest[0].excerpt, /支持离线|旧接口/);
  full.items[0].excerpt = "";
  assert.equal(supplementalEvidence(evidence, full)[0].excerpt, evidence[0].excerpt);
});

test("交接只采用投影消息，并按同批工具调用配对命令和状态", () => {
  const args = { role: "assistant", content: [
    { type: "toolCall", name: "bash", id: "test", arguments: { command: "npm test" } },
    { type: "toolCall", name: "read", id: "file", arguments: { path: "public.ts" } },
  ] };
  const projected = [
    { sourceEntry: entry("args", { role: "assistant", content: "替换前参数" }), messages: [args] },
    { sourceEntry: entry("file", {}), messages: [{ role: "toolResult", toolName: "read", toolCallId: "file", content: "文件正文" }] },
    { sourceEntry: entry("result", { role: "toolResult", content: "替换前结果" }), messages: [{ role: "toolResult", toolName: "bash", toolCallId: "test", content: "FAIL new.test.ts:8", isError: true }] },
    { sourceEntry: user("hidden", "隐藏要求"), messages: [] },
    { sourceEntry: entry("ignored", {}), messages: [{ role: "bashExecution", command: "npm test", output: "隐私输出", excludeFromContext: true }] },
    { sourceEntry: entry("recall", {}), messages: [{ role: "toolResult", toolName: "pi_compact_recall", content: "召回旧窗口的正文" }] },
  ];
  const records = recordsFromProjectedEntries(projected);
  const { evidence } = buildHandoff(records, [], 80);
  assert.deepEqual(evidence.map((item) => item.entryId), ["args", "file", "result"]);
  const result = evidence[2];
  assert.equal(result.command, "npm test");
  assert.equal(result.callEntryId, "args");
  assert.equal(result.isError, true);
  assert.equal(result.exitCode, undefined);
  assert.equal(evidence[1].command, undefined);
  assert.deepEqual(evidence[1].files, ["public.ts"]);
  assert.doesNotMatch(JSON.stringify(evidence), /替换前|文件正文|隐藏要求|隐私输出|召回旧窗口/);
});

test("交接包在最终转义之后遵守两层预算，允许按来源 ID 降级", () => {
  const marker = "</summary> & <source>";
  const records = recordsFromEntries([user("goal", marker.repeat(22)), user("correction", "更正 " + marker.repeat(12))]);
  const { evidence } = buildHandoff(records, [], 80);
  const render = (outer: number, inner: number) => renderLedger(records, "manual", "tail", outer, { evidence, handoffMaxChars: inner }).text;
  const full = render(12000, 6000);
  assert.ok(full.length <= 3000);
  assert.match(checkpointHandoff(full)!.items[0].excerpt, /<\/summary>/);
  assert.equal(full.includes("</summary>"), false);
  assert.equal(full, render(12000, 6000));
  for (const budget of [1, 2, 90, 250, 550, 700, 1300, 3000]) {
    const text = render(budget, budget);
    assert.ok(text.length <= budget);
    if (budget >= 2) assert.doesNotThrow(() => JSON.parse(text));
    const inner = render(12000, budget);
    if (checkpointHandoff(inner)) assert.ok(inner.length <= budget);
    else assert.equal(JSON.parse(inner).sourceCount, 2);
  }
  assert.deepEqual(checkpointHandoff(render(650, 650))!.items.map((item) => item.entryId), ["goal", "correction"]);
});

const check = (id: string, command: string, exitCode?: number, output = "日志") =>
  entry(id, { role: "bashExecution", command, output, exitCode });
const plan = (id: string, tasks: unknown[], isError = false) =>
  entry(id, { role: "toolResult", toolName: "todo", isError, content: "任务列表", details: { tasks } });

test("手动重点在证据条数和单条截断之前选取，只交接投影可见的原文", () => {
  const logs = "进度".repeat(600);
  const records = recordsFromEntries([
    user("first", "检查导入"), check("hit", "node importer.js", 0, logs + "定位 ZX-418：旧输入" + logs),
    ...Array.from({ length: 90 }, (_, i) => check("n" + i, "echo " + i, 0)),
    ...readPair(3), user("last", "整理报告"),
    entry("recall", { role: "toolResult", toolName: "pi_compact_recall", content: "ZX-418 派生回声" }),
    entry("private", { role: "bashExecution", command: "echo ZX-418", output: "私有输出", excludeFromContext: true }),
    entry("hidden", { role: "assistant", content: [{ type: "thinking", thinking: "ZX-418 隐藏内容" }] }),
  ]);
  const render = (instructions?: string) => renderLedger(records, "manual", "tail", 12000,
    buildHandoff(records, [], 7, undefined, instructions)).text;
  const ordinary = render();
  assert.equal(render(" "), ordinary);
  assert.equal(render("无匹配 KQ-999"), ordinary);
  assert.doesNotMatch(ordinary, /ZX-418/);
  const focused = render("重点保留 ＺＸ-４１８ 和 src/3.ts，不要记录本句");
  const items = checkpointHandoff(focused)!.items;
  assert.ok(items.some((item) => item.focused && item.entryId === "hit" && item.excerpt.includes("ZX-418") && item.command === "node importer.js"));
  assert.ok(items.some((item) => item.focused && item.files?.includes("src/3.ts")));
  assert.doesNotMatch(focused, /不要记录本句|隐藏内容|私有输出|派生回声|文件代码/);
  const committed = buildHandoff(records, [], 7, undefined, checkpointHandoff(focused));
  assert.ok(committed.evidence.find((row) => row.entryId === "hit")?.excerpt.includes("ZX-418"));
  assert.equal(buildHandoff([], committed.evidence, 7).focus.size, 0);
});

test("指定中文短关键词可找回旧诊断，已重试的失败不会重新成为当前状态", () => {
  const rows = recordsFromEntries([
    check("old", "npm test", 1, "FAIL 缓存失效"), check("retry", "npm test", 0, "ok"),
    check("lint", "npm run lint", 1, "FAIL lint"),
  ]);
  for (const instructions of ["请关注缓存", "重点保留缓存"]) {
    const summary = buildHandoff(rows, [], 10, undefined, instructions);
    const manifest = checkpointHandoff(renderLedger(rows, "manual", "tail", 3000, summary).text)!;
    const old = manifest.items.find((item) => item.focused);
    assert.equal(old?.entryId, "old");
    assert.equal(old.supersededBy, "retry");
    assert.deepEqual(manifest.items.filter((item) => item.checkStatus && !item.supersededBy)
      .map((item) => [item.entryId, item.checkStatus]), [["retry", "passed"], ["lint", "failed"]]);
    const committed = buildHandoff(rows, [], 10, undefined, manifest);
    assert.deepEqual(buildHandoff([], committed.evidence, 10).evidence.map((item) => item.entryId), ["retry", "lint"]);
  }
});

test("用户原文独立预留、优先最近实质请求，并借用未消耗的工具预算", () => {
  const latest = "  " + "上下文".repeat(125) + "独立中段" + "输入".repeat(160) + "  ";
  const history = [user("initial", "启动项目"), user("latest", latest), user("go", "  继续  ")];
  const noise = Array.from({ length: 100 }, (_, i) => check("test" + i, "npm test -- " + i, 1, "FAIL long.log " + "内容".repeat(500)));
  const older = Array.from({ length: 110 }, (_, i) => user("older" + i, "较早的要求" + i));
  for (const extra of [[], noise]) {
    const rows = recordsFromEntries([...older, ...history, ...extra]);
    const summary = buildHandoff(rows, [], 20);
    const text = renderLedger(rows, "threshold", "tail", 12000, summary).text;
    assert.ok(text.length <= 3000);
    const delivered = checkpointHandoff(text)!;
    assert.equal(delivered.items.find((item) => item.entryId === "latest")?.excerpt, latest);
    assert.ok(!supplementalEvidence(summary.evidence, delivered).some((row) => row.entryId === "latest"));
    const next = buildHandoff([], summary.evidence, 20);
    assert.equal(checkpointHandoff(renderLedger([], "manual", "tail", 12000, next).text)!.items
      .find((item) => item.entryId === "latest")?.excerpt, latest);
  }
  const long = recordsFromEntries([user("long", "原".repeat(2100))]);
  const summary = buildHandoff(long, [], 10);
  const size = (limit: number) => checkpointHandoff(renderLedger(long, "manual", "tail", limit, summary).text)!.items[0].excerpt.length;
  assert.equal(size(3000), 2100);
  assert.ok(size(1500) > size(900) && size(900) > 360);
});

test("检查按完整命令和参数区分，成功重试只消除对应失败，未完成的重试不能清除失败", () => {
  const prefix = "npm test -- " + "a".repeat(120);
  const suffix = "z".repeat(240);
  const command = prefix + "left" + suffix;
  const first = buildHandoff(recordsFromEntries([
    check("left", command, 1), check("right", prefix + "right" + suffix, 0), check("lint", "npm run lint", 0),
    entry("cancel", { role: "bashExecution", command, cancelled: true }), check("unknown", "npm run build"),
    entry("claim", { role: "assistant", content: "检查已全部完成" }),
  ]), [], 10);
  const snapshot = (summary: typeof first) => checkpointHandoff(renderLedger([], "manual", "tail", 12000, summary).text)!.items;
  const checks = snapshot(first).filter((row) => row.checkStatus);
  assert.deepEqual(checks.map((item) => [item.entryId, item.checkStatus]), [
    ["left", "failed"], ["right", "passed"], ["lint", "passed"], ["cancel", "cancelled"], ["unknown", "unknown"],
  ]);
  assert.equal(checks[0].command, checks[1].command);
  const second = buildHandoff(recordsFromEntries([check("retry", command, 0)]), first.evidence, 10);
  assert.deepEqual(snapshot(second).filter((item) => item.checkStatus).map((item) => item.entryId), ["right", "lint", "unknown", "retry"]);
});

test("只按工具实际结果交接改动和任务快照；失败、替换、清空及计划裁剪均不伪造状态", () => {
  const tasks = ["completed", "in_progress", "pending"].map((status, i) => ({ key: "task-" + i, subject: "工作" + i, status }));
  const call = entry("call", { role: "assistant", content: [
    { type: "toolCall", id: "edit", name: "edit", arguments: { path: "src/a.ts", edits: ["不可交接的参数"] } },
    { type: "toolCall", id: "write", name: "write", arguments: { path: "src/b.ts" } },
    { type: "toolCall", id: "check", name: "bash", arguments: { command: "npm run lint" } },
  ] });
  const rows = recordsFromEntries([
    user("goal", "按计划修改"), check("passed", "npm test", 0), call,
    entry("edit", { role: "toolResult", toolCallId: "edit", toolName: "edit", isError: false, content: "修改完成" }),
    entry("write", { role: "toolResult", toolCallId: "write", toolName: "write", isError: true, content: "写入失败" }),
    entry("lint", { role: "toolResult", toolCallId: "check", toolName: "bash", isError: false, structuredContent: { exit_code: 0 }, content: "完成" }),
    plan("old", []), plan("current", tasks), plan("failed", [], true), plan("malformed", [{ ...tasks[0], status: "ignored" }]),
    entry("claim", { role: "assistant", content: "已经完成所有工作" }),
  ]);
  const snapshot = buildHandoff(rows, [], 80);
  const render = (summary: typeof snapshot, limit = 3000) => checkpointHandoff(renderLedger([], "threshold", "tail", limit, summary).text)!.items;
  const items = render(snapshot);
  assert.deepEqual(items.filter((item) => item.tasks).map((item) => [item.entryId, item.tasks]), [["current", tasks]]);
  assert.deepEqual(items.filter((item) => item.modifiedBy).map((item) => item.files), [["src/a.ts"]]);
  assert.deepEqual(items.filter((item) => item.checkStatus).map((item) => [item.entryId, item.exitCode, item.needsRecheck]),
    [["passed", 0, true], ["lint", 0, undefined]]);
  assert.doesNotMatch(JSON.stringify(items), /不可交接的参数|已经完成所有工作/);
  const cleared = buildHandoff(recordsFromEntries([plan("cleared", [])]), snapshot.evidence, 80);
  assert.deepEqual(render(cleared).filter((item) => item.tasks).map((item) => item.tasks), [[]]);
  const edited = plan("edited", tasks);
  const projected = recordsFromProjectedEntries([{ sourceEntry: edited, messages: [{ ...edited.message, content: "替换后的内容" }] }]);
  assert.doesNotMatch(JSON.stringify(buildHandoff(projected, [], 10).evidence), /工作0/);
  const many = Array.from({ length: 48 }, (_, i) => ({ key: "t" + i, subject: "剩余任务" + i, status: i === 47 ? "in_progress" : "pending" }));
  const [limited] = render(buildHandoff(recordsFromEntries([plan("many", many)]), [], 10), 800);
  assert.ok(limited.tasks?.some((item) => item.key === "t47"));
  assert.equal(limited.omittedTasks, 48 - limited.tasks!.length);
});
