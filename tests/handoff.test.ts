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
