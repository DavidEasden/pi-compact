import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { formatRecallOutput } from "../src/recall.ts";
import { recallHint, restoreHint } from "../src/core/recall-hint.ts";
import { taskPrompt } from "../src/core/reference.ts";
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

const archived = (path: string, text: string, id: string, range: { offset?: number; limit?: number } = {}): SessionEntryLike[] => [
  { type: "message", id: "call-" + id, message: { role: "assistant", content: [
    { type: "toolCall", name: "read", id, arguments: { path, ...range } },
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
  const query = (prompt: string) => recallHint({ manager, branch, checkpoint, prompt, config: DEFAULT_CONFIG, context: "" });
  const restore = (prompt: string) => {
    const hint = query(prompt);
    assert.ok(hint, prompt);
    branch.push({ type: "custom_message", id: "index-" + branch.length, ...hint });
    const messages = [{ role: "custom", ...hint }];
    return () => JSON.parse(restoreHint(messages, manager, branch, DEFAULT_CONFIG, prompt)[0].content).items;
  };
  return { branch, query, restore };
};

test("技术词先复核边界再分页，同时命中时不拿部分命中填满预算，锚点也不能落在前缀上", () => {
  const body = "refreshToken() TS23456\r\n" + "编译中\n".repeat(2500) + "ＴＳ２３４５ at refreshToken()";
  const { query, restore } = archive([
    ...archived("build.log", body, "error"),
    ...Array.from({ length: 45 }, (_, i) => message("prefix" + i, "TS23456 refreshTokenExtra " + i)),
    ...Array.from({ length: 45 }, (_, i) => message("part" + i, "refreshToken " + i)),
    message("wrong", "HTTP 503 AB-1234"), message("pass", "npm test 成功"),
  ]);
  for (const term of ["TS234", "refreshTo", "HTTP 500", "AB-123"]) assert.equal(query(term), undefined, term);
  assert.deepEqual(query("上次 npm test。")?.details.sourceEntryIds, ["pass"]);
  const hits = restore("查看 refreshToken 的 TS2345")();
  assert.deepEqual(hits.map((item: any) => item.entryId), ["error"]);
  assert.match(hits[0].excerpt, /ＴＳ２３４５ at refreshToken/);
  assert.equal(hits[0].excerpt, body.slice(hits[0].textOffset));
});

test("分页读取按文件绝对行号选来源，拒绝同名、越界、分页提示和已经过时的索引", () => {
  const path = "/repo/src/table.ts";
  const page = Array.from({ length: 400 }, (_, i) => `第 ${i + 401} 行的内容`).join("\r\n");
  const { query, restore, branch } = archive([
    ...archived(path, "第一行", "start"), ...archived(path, page, "mid", { offset: 401, limit: 400 }),
    ...archived(path, "页尾\n\n[Showing lines 801-801 of 1050. Use offset=802 to continue.]", "end", { offset: 801 }),
    ...archived("/other/table.ts", "不同目录", "other"), ...archived("src/table.ts.bak", "备份", "bak"),
    message("ref", "src/missing.ts:1"),
  ]);
  for (const prompt of ["src/table.ts:0", "src/table.ts:400", "src/table.ts:802", "src/table.ts:803", "table.ts:1", "src/missing.ts:1"]) {
    assert.equal(query(prompt), undefined, prompt);
  }
  for (const prompt of ["src/table.ts#L705", "src/table.ts:705:4", "line 705 of /repo/src/table.ts", "第二份文件第 705 行"]) {
    const [hit] = restore(prompt)();
    assert.equal(hit.entryId, "mid", prompt);
    assert.match(hit.excerpt, /第 705 行的内容/);
    assert.equal(hit.excerpt, page.slice(hit.textOffset, hit.textOffset + hit.excerpt.length));
  }
  const cached = restore("请取 src/table.ts 第 401 行");
  assert.match(cached()[0].excerpt, /^第 401 行/);
  branch.push(...archived(path, "更新了这一行", "later", { offset: 401 }));
  assert.equal(cached()[0].excerpt, undefined);
});

test("明确限定历史决定的主题时，不返回无关的新决定、普通讨论或同名文件正文", () => {
  const { query, restore } = archive([
    message("topic", "关于日志轮转，我们决定采用按天切分。"),
    message("en", "We decided to use SQLite for offline import."),
    message("path", "关于 src/queue.ts，决定保留同步接口。"),
    message("other", "决定采用日志轮转器以外的实现。"), message("ask", "日志轮转决定采用什么？"),
    message("new", "决定使用新界面。"), message("mention", "SQLite is installed."),
    ...archived("src/queue.ts", "export function start() {}", "code"),
  ]);
  assert.equal(query("按上次关于订单同步的决定继续"), undefined);
  assert.deepEqual(query("Recall the previous decision on offline import")?.details.sourceEntryIds, ["en"]);
  assert.deepEqual(query("按之前关于 SQLite 的决定继续")?.details.sourceEntryIds, ["en"]);
  assert.deepEqual(query("上次关于 src/queue.ts 的决定")?.details.sourceEntryIds, ["path"]);
  assert.match(restore("按之前关于日志轮转的决定继续")()[0].excerpt, /按天切分/);
});

test("最初任务只追踪该任务中的明确路径；礼貌回复不打断续跑，编辑、歧义及其他任务不串读", () => {
  const prompt = "按最初讨论过的那项工作最后记录的状态继续";
  const { restore, branch } = archive([message("goal", "核对 src/report.ts"), ...archived("setup.ts", "初始化", "a"),
    ...archived("src/report.ts", "第一版", "b"), ...archived("src/report.ts", "第二版", "c"),
    message("other", "新任务"), ...archived("src/report.ts", "另一任务的版本", "d")]);
  const selected = restore(prompt);
  assert.equal(selected()[0].excerpt, "第二版");
  branch.push(message("prior", prompt), message("ok", "好的"), message("go", "继续"));
  assert.equal(taskPrompt("继续", branch), prompt);
  branch.push({ type: "context_edit", targetId: "prior", replacement: null });
  assert.equal(taskPrompt("继续", branch), "");
  branch.push({ type: "context_edit", targetId: "goal", replacement: null });
  assert.equal(selected()[0].excerpt, undefined);
  const ambiguous = archive([message("goal", "核对报表"), ...archived("a.ts", "A", "a"), ...archived("b.ts", "B", "b")]);
  assert.equal(ambiguous.query(prompt), undefined);
});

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

test("局部窗口优先恢复同处一段的标识符；按需补齐前后发言，不跨用户请求", () => {
  const text = "readOrder()\n" + "noise\n".repeat(800) + "TS4321 at readOrder()\n" + "done\n".repeat(900);
  const { restore, branch } = archive([message("goal", "排查编译失败"), ...archived("errors.log", text, "result"),
    message("explain", "定位到返回类型不匹配。", "assistant"), message("other", "另一项工作")]);
  const expand = restore("回查 readOrder 的 TS4321 前后发生了什么");
  const items = expand();
  assert.match(items[0].excerpt, /TS4321 at readOrder/);
  assert.deepEqual(items.slice(1).map((item: any) => [item.entryId, item.position]), [["goal", "before"], ["explain", "after"]]);
  branch.push({ type: "context_edit", targetId: "result", replacement: null });
  assert.ok(expand().every((item: any) => item.excerpt === undefined));
});

test("默认只取同区间最新读取，成功改写后不再展开旧正文，仍能明确追溯原始版本", () => {
  const path = "src/module.ts";
  const { restore, branch, query } = archive([...archived(path, "old", "old"), ...archived(path, "new", "new")]);
  const get = restore("检查 src/module.ts");
  assert.deepEqual(get().map((item: any) => item.excerpt), ["new"]);
  branch.push({ type: "message", id: "write", message: { role: "assistant", content: [
    { type: "toolCall", name: "write", id: "write-id", arguments: { path } },
  ] } }, { type: "message", id: "done", message: { role: "toolResult", toolName: "write", toolCallId: "write-id", isError: false } });
  assert.equal(get()[0].excerpt, undefined);
  assert.equal(query("最新的 src/module.ts"), undefined);
  assert.equal(restore("src/module.ts 原始版本")()[0].excerpt, "old");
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
