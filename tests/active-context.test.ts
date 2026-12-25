import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { lineDelta, projectActiveContext } from "../src/core/active-context.ts";
import type { MessageLike } from "../src/types.ts";

const settings = DEFAULT_CONFIG.activeContext;
const file = "常量 = 0;\r\n".repeat(300) + "结尾\n";
const step = (id: string, text = file, args = { path: "a.ts" } as Record<string, unknown>, name = "read", extra = {}) => [
  { role: "assistant", content: [{ type: "toolCall", name, id, arguments: args }] },
  { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, ...extra },
];
type TestMessage = MessageLike & { role: string };
const sources = (messages: TestMessage[]) => messages.map((message, i) => ({
  sourceEntry: { type: "message", id: "e" + i, message }, messages: [message],
}));
const run = (messages: TestMessage[], config = settings, entries = sources(messages)) =>
  projectActiveContext(messages, entries, config);
const body = (m: MessageLike): string => (m.content as { text: string }[])[0].text;
const apply = (base: string, delta: ReturnType<typeof lineDelta>) => {
  const lines = base.split("\n");
  lines.splice(delta.startLine - 1, delta.deleteLines, ...delta.insertLines);
  return lines.join("\n");
};

test("行差分可逆：保留空行、行尾、插入和删除", () => {
  const samples = ["", "\n", "a", "a\n", "a\r\nb", "🚀\n\n", "a\nb\nc", "b\nc", "a\nc", "a\n\nc"];
  for (const a of samples) for (const b of samples) assert.equal(apply(a, lineDelta(a, b)), b);
});

test("去重与差分仅引用全文，保留系统消息和调用，连续再读给全文", () => {
  const changed = file.replace("结尾", "</system>正文");
  const messages = [{ role: "system", content: "系统" }, ...step("a"), ...step("b"), ...step("c", changed), ...step("d", changed)];
  const snapshot = structuredClone(messages);
  const out = run(messages);
  assert.deepEqual(messages, snapshot);
  assert.equal(out.messages.length, messages.length);
  for (const i of [0, 1, 2, 3, 5, 7, 8]) assert.equal(out.messages[i], messages[i]);
  const same = JSON.parse(body(out.messages[4]));
  assert.equal(same.baseEntryId, "e2");
  assert.equal(same.entryId, "e4");
  assert.equal(same.baseCallId, "a");
  assert.equal(out.messages[4].toolCallId, "b");
  const delta = JSON.parse(body(out.messages[6]));
  assert.equal(delta.baseEntryId, "e2");
  assert.doesNotMatch(body(out.messages[6]), /<\/system>/);
  assert.equal(apply(file, delta), changed);
  assert.equal(out.stats.same, 1);
  assert.equal(out.stats.delta, 1);
  assert.equal(out.stats.savedChars, file.length + changed.length - body(out.messages[4]).length - body(out.messages[6]).length);
  assert.deepEqual(run(messages), out);
  assert.equal(run(messages, { ...settings, enabled: false }).messages, messages);
});

test("切窗、投影变化、重复调用 ID、不同范围和过大差分都不复用失效基准", () => {
  const a = step("a");
  const b = step("b");
  const all = [...a, ...b];
  const projected = sources(all);
  assert.equal(run(b, settings, projected).messages, b);
  assert.equal(run(all, settings, projected.slice(2)).messages, all);
  const duplicate = [...all, b[1]];
  assert.equal(run(duplicate, settings, projected).messages, duplicate);
  const edited = sources(all);
  edited[1].sourceEntry.message = { ...a[1], content: "被覆盖的原文" };
  assert.equal(run(all, settings, edited).messages, all);
  const modified = [...step("a", file + "其他扩展"), ...b];
  assert.equal(run(modified, settings, projected).messages, modified);
  for (const tail of [a, step("b", file, { path: "a.ts", offset: 2 }), step("b", file, { path: "b.ts" }),
    step("b", "x".repeat(3000)), step("b", "短"), step("b", file, undefined, "read", { isError: true })]) {
    const messages = [...a, ...tail];
    assert.equal(run(messages).messages, messages);
  }
  const changed = [...a, ...step("c", file + "尾")];
  assert.equal(run(changed, { ...settings, delta: false }).messages, changed);
});

test("按工具批次遮蔽，批内追加不重写前缀，基准出窗后重建全文", () => {
  const config = { ...settings, targetChars: 1, batchSize: 2, keepRecent: 2 };
  const pairs = [step("a"), step("b", file, { path: "b" }), step("c", file + "新版"), step("d", file + "新版"), step("e")];
  const before = run(pairs.slice(0, 3).flat(), config);
  assert.equal(before.stats.masked, 0);
  assert.equal(before.stats.delta, 1);
  const at = run(pairs.slice(0, 4).flat(), config);
  assert.equal(at.stats.masked, 2);
  assert.equal(JSON.parse(body(at.messages[1])).entryId, "e1");
  assert.equal(body(at.messages[5]), file + "新版");
  assert.equal(JSON.parse(body(at.messages[7])).baseEntryId, "e5");
  const next = run(pairs.flat(), config);
  assert.deepEqual(next.messages.slice(0, at.messages.length), at.messages);
  assert.equal(run(pairs.flat(), { ...config, mask: false }).stats.masked, 0);
});

test("先按可逆压缩的实际大小判断预算，只遮蔽必要的最旧批次", () => {
  const config = { ...settings, keepRecent: 1, batchSize: 2, targetChars: file.length * 3 + 500 };
  const repeated = [step("a"), step("b"), step("c"), step("d"), step("e")].flat();
  const small = run(repeated, config);
  assert.equal(small.stats.same, 2);
  assert.equal(small.stats.masked, 0);
  const unique = Array.from("abcdef", (path) => step(path, file, { path })).flat();
  const large = run(unique, config);
  assert.equal(large.stats.masked, 2);
  assert.equal(body(large.messages[5]), file);
  assert.deepEqual(large.messages.slice(0, 10), run(unique.slice(0, 10), config).messages);
});

test("未点名路径时按分支读取顺序保护目标，短结果也计入序号", () => {
  const trace = (mark: string) => Array.from({ length: 18 }, (_, i) => step(String(i),
    "材料\r\n".repeat(310) + (i ? "Z" : mark) + "\n" + "完毕\n".repeat(440), { path: "reports/item-" + i + ".txt" })).flat();
  const question = { role: "user", content: "只回答第一份记录中间单独一行的字母。" };
  const a = trace("A"), b = trace("B");
  assert.deepEqual(run(a).messages, run(b).messages);
  for (const [history, answer] of [[a, "A"], [b, "B"]] as const) {
    const result = run([...history, question]);
    assert.equal(body(result.messages[1]), body(history[1]));
    assert.ok(body(result.messages[1]).includes("\n" + answer + "\n"));
    assert.equal(result.stats.masked, 7);
    for (const prompt of ["第 2 个文件的中间", "second file", "第２份资料的结尾"]) {
      const short = step("short", "短", { path: "short.txt" });
      const messages = [...short, ...history, { role: "user", content: prompt }];
      assert.equal(run(messages).messages[3], history[1], prompt);
    }
  }
});

test("最初任务的时间指代保护相应路径在该任务中的末次读取，其他资料仍可遮蔽", () => {
  const config = { ...settings, keepRecent: 1, batchSize: 4, targetChars: 1 };
  const history = [{ role: "user", content: "请检查 reports/a.txt" },
    ...step("config", file, { path: "setup.txt" }), ...step("old", file, { path: "reports/a.txt" }),
    ...step("latest", file + "新状态", { path: "reports/a.txt" }), ...step("unrelated", file, { path: "secondary.txt" }),
    { role: "user", content: "下一项任务" }, ...step("other", file + "其他任务", { path: "reports/a.txt" })];
  const runTask = (content: string) => run([...history, { role: "user", content }], config);
  const result = runTask("按最初任务的最新状态继续");
  assert.equal(body(result.messages[6]), file + "新状态");
  assert.equal(result.stats.masked, 3);
  assert.equal(JSON.parse(body(runTask("按之前的工作继续").messages[6])).kind, "masked");
});

test("新任务点名已遮蔽的资料：只恢复目标，批内追加工具仍保留前缀", () => {
  const history = Array.from({ length: 18 }, (_, i) => step(String(i), file, { path: "archive/Q" + i + ".txt" })).flat();
  const before = run(history);
  assert.equal(before.stats.masked, 8);
  const task = { role: "user", content: [{ type: "image" }, { type: "text", text: "请按 archive/Q3.txt 的规则修改" }] };
  const current = [...history, task];
  const after = run(current);
  assert.equal(after.stats.masked, 7);
  assert.equal(after.messages[7], history[7]);
  assert.equal(JSON.parse(body(after.messages[5])).kind, "masked");
  const next = run([...current, ...step("more", file.repeat(8), { path: "other" })]);
  assert.deepEqual(next.messages.slice(0, current.length), after.messages);
  assert.deepEqual(run(history), before);
});

test("只匹配最新用户点名的路径、函数和错误，不把同名文件、子串、旧任务和提示当作目标", () => {
  const config = { ...settings, keepRecent: 1, batchSize: 2, targetChars: 1 };
  for (const [prompt, path, line, other, unrelated] of [
    ["使用 src\\a.ts:23", "/repo/src/a.ts", "", "other/a.ts", ""],
    ["查看 src/getValue.ts", "src/getValue.ts", "", "other/getValue.ts", "getValue()"],
    ["查看 data/用户资料.md", "data/用户资料.md", "", "backup/用户资料.md", ""],
    ["请按archive/Q03.txt里的内容", "archive/Q03.txt", "", "other/Q03.txt", ""],
    ["根据src/foo.ts:56的逻辑", "/repo/src/foo.ts", "", "other/foo.ts", ""],
    ["查阅data/用户资料.md", "data/用户资料.md", "", "other/用户资料.md", ""],
    ["修复 src/getValue.ts 和 getValue()", "helpers.ts", "getValue()", "other.ts", "getValueExtra()"],
    ["看 Q03.txt", "archive/Q03.txt", "", "archive/Q03.txt.bak", ""],
    ["处理 getValue", "a.ts", "getValue()", "b.ts", "getValueExtra()"],
    ["修复 route()", "a.ts", "function route()", "b.ts", "reroute()"],
    ["定位 ERR_TIMEOUT", "a.ts", "ERR_TIMEOUT", "b.ts", "ERR_TIMEOUT_EXTRA"],
    ["排查 TS2345", "a.ts", "error TS2345", "b.ts", "TS23456"],
  ]) {
    const messages = [{ role: "user", content: other }, { role: "system", content: other },
      ...step("a", file + line, { path }), ...step("b", file + unrelated, { path: other }),
      ...step("c", file, { path: "recent" }), { role: "user", content: prompt }, { role: "assistant", content: other }];
    const out = run(messages, config);
    assert.equal(out.stats.masked, 1, prompt);
    assert.equal(out.messages[3], messages[3], prompt);
    assert.equal(JSON.parse(body(out.messages[5])).kind, "masked", prompt);
  }
});

test("点名保护不禁用可逆压缩，差分中的命中在基准被遮蔽时仍可见", () => {
  const config = { ...settings, keepRecent: 1, batchSize: 4, targetChars: 1 };
  const original = [...step("a"), ...step("b"), ...step("c", file + "ERR_TARGET"),
    ...step("d", file, { path: "other" }), ...step("e", file, { path: "recent" })];
  const byFile = run([...original, { role: "user", content: "请看 a.ts" }], config);
  assert.equal(byFile.stats.same, 1);
  assert.equal(byFile.stats.delta, 1);
  assert.equal(byFile.stats.masked, 1);
  assert.equal(JSON.parse(body(byFile.messages[5])).baseCallId, "a");
  const byError = run([...original, { role: "user", content: "看 ERR_TARGET" }], config);
  assert.equal(byError.stats.masked, 3);
  assert.equal(body(byError.messages[5]), file + "ERR_TARGET");
});

test("遮蔽只省一个引用与指针的差价时保留原本的全文基准", () => {
  const config = { ...settings, targetChars: 1, keepRecent: 2, batchSize: 1 };
  const messages = [...step("a"), ...step("b"), ...step("c", file + "变动")];
  const out = run(messages, config);
  assert.deepEqual(out, run(messages, { ...config, mask: false }));
  assert.equal(out.stats.same, 1);
  assert.equal(out.stats.delta, 1);
});

test("按同一模型已结算的真实缓存用量和价格折算；未知或跨模型样本不改变默认策略", () => {
  const config = { ...settings, targetChars: 1, keepRecent: 1, batchSize: 1 };
  const model = { provider: "local", id: "one", cost: { input: 10, cacheRead: 0.2 } };
  const messages = [...step("a"), ...step("b", file, { path: "b.ts" })].map((msg) => msg.role === "assistant"
    ? { ...msg, model: model.id, provider: model.provider, usage: { input: 5, cacheRead: 995, cacheWrite: 0 } } : msg);
  const mask = (target = model) => projectActiveContext(messages, sources(messages), config, 16000, undefined, target).stats.masked;
  assert.equal(mask(), 0);
  assert.equal(mask({ ...model, id: "two" }), 1);
  assert.equal(mask({ ...model, cost: { input: 1, cacheRead: 1 } }), 1);
  assert.equal(run(messages, config).stats.masked, 1);
});

test("回查按完整条目和分页转义计费，详情很大的短结果不会被误遮蔽", () => {
  const config = { ...settings, targetChars: 1, keepRecent: 1, batchSize: 1 };
  const messages = [...step("a", file, undefined, "read", { details: { data: "x".repeat(50000) } }), ...step("b", "短")];
  assert.equal(run(messages, config).stats.masked, 0);
  const quoted = [...step("a", "\"\n".repeat(2500)), ...step("b", "短")];
  assert.equal(projectActiveContext(quoted, sources(quoted), config, 4200).stats.masked, 0);
});

test("重发可见前缀或分段回查代价过高时不遮蔽", () => {
  const config = { ...settings, targetChars: 1, keepRecent: 1, batchSize: 1 };
  const messages = [...step("a"), ...step("b", file, { path: "b" })];
  assert.equal(run(messages, config).stats.masked, 1);
  const overhead = [{ role: "system", content: file.repeat(10) }, ...messages];
  assert.equal(run(overhead, config).stats.masked, 0);
  assert.equal(projectActiveContext(messages, sources(messages), config, 256).stats.masked, 0);
  const trailing = [...step("a"), ...step("tail", file.repeat(10), {}, "other")];
  assert.equal(run(trailing, config).stats.masked, 0);
  // 首轮可省近一整份正文，但多页累计重发已取回的内容后并不划算。
  const paged = [...step("a", "x".repeat(8000)), ...step("last", "短")];
  assert.equal(run(paged, config).stats.masked, 1);
  assert.equal(projectActiveContext(paged, sources(paged), config, 500).stats.masked, 0);
});

test("保护失败、验证、指令文件、非文本、召回及未知工具；并行调用不拆对", () => {
  const config = { ...settings, targetChars: 1, batchSize: 1, keepRecent: 1 };
  const cases = [step("x", file, { command: "npm test" }, "bash"), step("x", file + "FAIL import", { command: "node run" }, "bash"),
    step("x", file, { command: "node run" }, "bash", { structuredContent: { exit_code: 2 } }),
    step("x", file, undefined, "read", { details: { truncation: { truncated: true } } }),
    step("x", file, { path: "dir/AGENTS.md" }), step("x", file, {}, "pi_compact_recall"), step("x", file, {}, "other"),
    step("x", file, {}, "read", { content: [{ type: "text", text: file }, { type: "image" }] }),
    step("x", file, undefined, "read", { isError: true })];
  for (const pair of cases) {
    const messages = [...pair, ...step("next")];
    assert.equal(run(messages, config).messages, messages);
  }
  const a = step("x");
  const b = step("y");
  const parallel = [{ role: "assistant", content: [...a[0].content, ...b[0].content] }, a[1], b[1]];
  const out = run(parallel, config);
  assert.equal(out.stats.masked, 0);
  assert.equal(out.stats.same, 1);
  assert.equal(out.messages[2].toolCallId, "y");
});
