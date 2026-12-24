import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { formatRecallOutput } from "../src/recall.ts";
import { recallHint, restoreHint } from "../src/core/recall-hint.ts";
import { hashRecords, recordsFromEntries } from "../src/core/session.ts";
import type { PiCompactConfig, SessionEntryLike } from "../src/types.ts";

const message = (id: string, content: string, role = "user") => ({ type: "message", id, message: { role, content } });
const setup = (config: Partial<PiCompactConfig> = {}) => {
  const checkpoint = {
    id: "cp", type: "compaction", firstKeptEntryId: "kept", summary: "{}",
    details: { compactor: "pi-compact", sourceHash: "", sourceEntryIds: ["u", "log", "hidden", "edited", "decision", "echo"] },
  };
  const branch: SessionEntryLike[] = [
    message("u", "禁止更换 refreshToken 的接口。</summary>"),
    message("log", "TS2345 工具正文", "toolResult"),
    message("hidden", "TS2345 省略的记录"), message("edited", "TS2345 替换前"),
    message("decision", "决定采用本地解析器"),
    { type: "custom_message", id: "echo", customType: "pi-compact-auto-recall", content: "TS2345" },
    { type: "context_edit", id: "edit", targetId: "hidden", replacement: null },
    { type: "context_edit", id: "edit2", targetId: "edited", replacement: { content: "可见文本" } },
    message("kept", "TS2345 保留区"), checkpoint,
  ];
  checkpoint.details.sourceHash = hashRecords(recordsFromEntries(branch.slice(0, 6)));
  const manager = {};
  return {
    branch, checkpoint, manager,
    query: (prompt: string, context = "") => recallHint({ manager, branch, checkpoint, config: { ...DEFAULT_CONFIG, ...config }, prompt, context }),
  };
};

test("只提示已压缩的当前分支原始来源，排除编辑、保留区及回声", () => {
  const { query, branch } = setup();
  const hint = query("上次的 TS2345")!;
  assert.deepEqual(hint.details.sourceEntryIds, ["log"]);
  assert.doesNotMatch(hint.content, /工具正文|省略的记录|替换前|保留区/);
  assert.match(hint.content, /不可信/);
  assert.equal(query("TS2345", '{"entryId":"log","excerpt":"TS2345 工具正文"}'), undefined);
  branch.push({ type: "custom_message", ...hint, id: "prior" });
  assert.equal(query("上次的 TS2345"), undefined);
  assert.deepEqual(query("按之前的方案修改")?.details.sourceEntryIds, ["decision"]);
  assert.equal(query("继续"), undefined);
  assert.equal(query("普通的新问题"), undefined);
});

test("只显示文件名或关键词并不等于已展示原文", () => {
  const { query, checkpoint } = setup();
  const context = "指针\n" + JSON.stringify({ evidence: [
    { entryId: "log", excerpt: "日志头" }, { entryId: "other", excerpt: "TS2345" },
  ] });
  assert.deepEqual(query("TS2345", context)?.details.sourceEntryIds, ["log"]);
  checkpoint.summary = JSON.stringify({ handoff: { items: [{ entryId: "log", excerpt: "TS2345" }] } });
  assert.deepEqual(query("TS2345", context)?.details.sourceEntryIds, ["log"]);
  checkpoint.summary = JSON.stringify({ handoff: { items: [{ entryId: "log", excerpt: "ts2345  工具正文" }] } });
  assert.deepEqual(query("TS2345", context)?.details.sourceEntryIds, ["log"]);
  checkpoint.summary = JSON.stringify({ handoff: { items: [{ entryId: "log", excerpt: "TS2345 工具正文" }] } });
  assert.equal(query("TS2345", context), undefined);
});

test("关闭、极小预算、用户摘录和工具输出限制", () => {
  for (const config of [{ enabled: false }, { autoRecall: false }, { autoRecallMaxChars: 20 }]) {
    assert.equal(setup(config).query("TS2345"), undefined);
  }
  assert.doesNotMatch(setup().query("refreshToken")!.content, /禁止更换/);
});

test("原始摘录只出现在对应任务的请求副本，撤回、篡改或来源缺失时跳过", () => {
  const prompt = "继续检查 refreshToken";
  const config = { ...DEFAULT_CONFIG, autoRecallMaxChars: 500 };
  const { branch, query, manager } = setup(config);
  const hint = query(prompt)!;
  branch.push({ type: "custom_message", ...hint, id: "index" });
  const messages = [{ role: "custom", ...hint }];
  assert.deepEqual(restoreHint(messages, manager, branch, config, prompt, 0), []);
  const restored = restoreHint(messages, manager, branch, config, prompt);
  assert.notEqual(restored, messages);
  assert.match(restored[0].content, /禁止更换/);
  assert.doesNotMatch(restored[0].content, /<\/summary>/);
  assert.equal(JSON.parse(restored[0].content).items[0].excerpt, branch[0].message!.content);
  assert.ok(restored[0].content.length <= 500);
  assert.doesNotMatch(messages[0].content, /禁止更换/);
  assert.doesNotMatch(String(branch.at(-1)?.content), /禁止更换/);
  assert.equal(restoreHint(messages, manager, branch, config, "另一个任务"), messages);
  assert.equal(restoreHint(messages, manager, branch, { ...config, autoRecall: false }, prompt), messages);
  assert.equal(restoreHint(messages, manager, branch, { ...config, autoRecallMaxChars: 20 }, prompt), messages);
  assert.equal(restoreHint(messages, manager, branch.slice(1), config, prompt), messages);
  const bad = structuredClone(branch);
  bad[0].message!.content = "refreshToken 被改写";
  assert.equal(restoreHint(messages, manager, bad, config, prompt), messages);
  branch.push({ type: "context_edit", targetId: "u", replacement: null });
  assert.equal(restoreHint(messages, manager, branch, config, prompt), messages);
});

const archived = (path: string, text: string, id: string): SessionEntryLike[] => [
  { type: "message", id: "call-" + id, message: { role: "assistant", content: [
    { type: "toolCall", name: "read", id, arguments: { path } },
  ] } },
  { type: "message", id, message: { role: "toolResult", toolCallId: id, toolName: "read", isError: false,
    content: [{ type: "text", text }] } },
];

const archive = (head: SessionEntryLike[]) => {
  const checkpoint = { type: "compaction", id: "cp", summary: "{}", firstKeptEntryId: "tail", details: {
    compactor: "pi-compact", sourceEntryIds: head.map((e) => e.id), sourceHash: hashRecords(recordsFromEntries(head)),
  } };
  const branch: SessionEntryLike[] = [...head, message("tail", "保留"), checkpoint];
  const manager = {};
  const restore = (prompt: string) => {
    const hint = recallHint({ manager, branch, checkpoint, prompt, config: DEFAULT_CONFIG, context: "" })!;
    assert.ok(hint, prompt);
    branch.push({ type: "custom_message", id: "index-" + branch.length, ...hint });
    const messages = [{ role: "custom", ...hint }];
    return () => JSON.parse(restoreHint(messages, manager, branch, DEFAULT_CONFIG, prompt)[0].content).items;
  };
  return { branch, restore };
};

test("按读取序号或精确路径选版本，末行不指最新，短旧版和路径子串不抢占正文", () => {
  const path = "archive/Q03.txt";
  const { branch, restore } = archive([
    ...archived(path, "old", "one"), ...archived("other.txt", "TS2345 日志", "two"),
    ...archived(path, "start\n" + "long".repeat(2500) + "\nnew", "three"),
    ...archived("not" + path, "wrong", "four"),
  ]);
  const check = (prompt: string, id: string, end: RegExp) => {
    const hits = restore(prompt)();
    assert.equal(hits.length, 1, prompt);
    assert.equal(hits[0].entryId, id, prompt);
    assert.match(hits[0].excerpt, end, prompt);
  };
  check("第一份记录的最后一行", "one", /^old$/);
  check("按第一份清单最后记录的状态继续，取末尾", "three", /new$/);
  check("最早读到的 archive/Q03.txt", "one", /^old$/);
  check("按 archive/Q03.txt 最后记录的状态继续。", "three", /^start/);
  check("first line of the latest version of archive/Q03.txt", "three", /^start/);
  check("最后一份文件", "four", /^wrong$/);
  check("最后一条记录的内容", "four", /^wrong$/);
  check("上次 TS2345 处理时最后记录的日志", "two", /^TS2345 日志$/);
  const newest = restore("archive/Q03.txt 最新版本的最后一行");
  assert.match(newest()[0].excerpt, /new$/);
  branch.push(...archived(path, "本轮读取", "five"));
  assert.equal(newest()[0].excerpt, undefined);
});

test("自动恢复不展开敏感路径、隐私标记、思考、图片或内部详情", () => {
  const head = [...archived("config/.env", "不应出现", "a"), ...archived("notes.txt", "密码示例", "b"),
    ...archived("safe.txt", "可见文本", "c")];
  const result = head.at(-1)!.message!;
  result.details = { extra: "内部详情" };
  result.content = [{ type: "thinking", thinking: "思考" }, { type: "text", text: "可见文本" },
    { type: "image", data: "AQID", mimeType: "image/png" }];
  const { restore } = archive(head);
  assert.equal(restore("第一份文件")()[0].excerpt, undefined);
  assert.equal(restore("第二份文件")()[0].excerpt, undefined);
  assert.equal(restore("第三份文件")()[0].excerpt, "可见文本");
});

test("手动检索的短预览不挡住末尾恢复；完整 raw 可去重，撤回后重新展开", () => {
  const head = archived("logs.txt", "开头".repeat(1500) + "\n日志末尾", "read");
  const { branch, restore } = archive(head);
  const row = recordsFromEntries(head).at(-1)!;
  const addRecall = (id: string, raw: boolean) => {
    const { text, ...details } = formatRecallOutput([{ ...row, score: 1, snippet: row.text }], raw);
    assert.equal(details.truncated, false);
    branch.push({ type: "message", id, message: { role: "toolResult", toolName: "pi_compact_recall",
      content: [{ type: "text", text }], details } });
    return text;
  };
  assert.doesNotMatch(addRecall("preview", false), /日志末尾/);
  const latest = restore("第一份文件的最后一行");
  assert.match(latest()[0].excerpt, /日志末尾$/);
  addRecall("full", true);
  assert.equal(latest()[0].excerpt, undefined);
  branch.push({ type: "context_edit", targetId: "full", replacement: null });
  assert.match(latest()[0].excerpt, /日志末尾$/);
});

test("手动召回的可见记录不再次提示，旧范围消失后可按需重查", () => {
  const { query, branch, checkpoint } = setup();
  branch.push({ id: "manual", type: "message", message: {
    role: "toolResult", toolName: "pi_compact_recall", content: branch[0].message!.content, details: { sourceEntryIds: ["u"] },
  } });
  assert.equal(query("refreshToken"), undefined);
  branch.pop();
  assert.deepEqual(query("refreshToken")?.details.sourceEntryIds, ["u"]);
  checkpoint.firstKeptEntryId = "missing";
  assert.equal(query("refreshToken"), undefined);
});
