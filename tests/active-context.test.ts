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
