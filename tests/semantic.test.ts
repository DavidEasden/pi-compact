import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerRecall } from "../src/recall.ts";
import type { SessionEntryLike } from "../src/types.ts";

const user = (id: string, content: string): SessionEntryLike => ({ type: "message", id, message: { role: "user", content } });
const query = "local index";
const original = "决定采用本地索引。";
const setup = (t: test.TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-semantic-"));
  const previous = process.env.PI_COMPACT_EMBED_MODEL;
  delete process.env.PI_COMPACT_EMBED_MODEL;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_COMPACT_EMBED_MODEL;
    else process.env.PI_COMPACT_EMBED_MODEL = previous;
    rmSync(cwd, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ embeddingModel: "ignored" }));
  const state = { branch: [user("zh", original)], session: "s", fail: false };
  const calls: { url: string; input: string[]; model: string; redirect?: string }[] = [];
  const manager = {
    getBranch: () => state.branch.slice(), getSessionId: () => state.session,
    getEntries: () => [...state.branch, user("other", "兄弟分支")],
  };
  const mock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { input, model } = JSON.parse(String(init.body)) as { input: string[]; model: string };
    calls.push({ url, input, model, redirect: init.redirect });
    if (state.fail) throw new Error("本地服务不可用");
    return Response.json({ embeddings: input.map((text) => text === original || text === query ? [1, 0] : [0, 1]) });
  });
  let tool: any;
  let command: any;
  registerRecall({ registerTool(definition: any) { tool = definition; },
    registerCommand(_name: string, definition: any) { command = definition; } } as any);
  const ctx = { cwd, sessionManager: manager, ui: { notify() {} } };
  const run = async (options = {}, signal = new AbortController().signal) =>
    tool.execute("test", { query, ...options }, signal, undefined, ctx);
  return { state, calls, mock, run, ui: (args: string) => command.handler(args, ctx) };
};

test("语义搜索须由进程开启；显式回放、宽范围与技术查询不调用服务", async (t) => {
  const { run, calls, ui } = setup(t);
  assert.deepEqual((await run()).details.sourceEntryIds, []);
  process.env.PI_COMPACT_EMBED_MODEL = "fake:cloud";
  await run();
  process.env.PI_COMPACT_EMBED_MODEL = "fake";
  for (const input of [{ action: "list" }, { entryIds: ["zh"] }, { raw: true }, { file: "index" },
    { sourceClass: "derived" }, { kind: "assistant" }, { action: "summary_search" },
    { query: "TS2345" }, { query: "refreshToken" }, { query: "src/test.ts" }, { query: "パスワード" }]) await run(input);
  await ui("scope:all local index");
  assert.equal(calls.length, 0);
});

test("只向本机发送可用的不同用户文本；按哈希复用并隔离模型、会话、分支与编辑", async (t) => {
  const { state, calls, run } = setup(t);
  process.env.PI_COMPACT_EMBED_MODEL = "fake";
  state.branch.push(
    user("duplicate", original), user("hidden", "不可见"), user("edit", "替换前"),
    { type: "context_edit", targetId: "hidden", replacement: null },
    { type: "context_edit", targetId: "edit", replacement: { content: "替换后" } },
    { id: "excluded", type: "message", message: { role: "user", content: "隐藏", excludeFromContext: true } },
    { id: "tool", type: "message", message: { role: "toolResult", content: "工具输出" } },
    { id: "asst", type: "message", message: { role: "assistant", content: "自述" } },
    user("private", "пароль: 示例"), user("long", "文".repeat(2049)), user("control", "继续"),
  );
  const one = await run();
  assert.deepEqual(one.details.sourceEntryIds, ["duplicate"]);
  assert.match(one.content[0].text, /决定采用本地索引/);
  assert.deepEqual(calls, [{ url: "http://127.0.0.1:11434/api/embed", input: [query, original], model: "fake", redirect: "error" }]);
  await run();
  assert.equal(calls.length, 1);
  state.branch.push(user("new", "新的需求"));
  await run();
  assert.deepEqual(calls[1].input, ["新的需求"]);
  state.branch = [user("right", "新的需求")];
  assert.deepEqual((await run()).details.sourceEntryIds, []);
  assert.equal(calls.length, 2);
  state.session = "second";
  await run();
  process.env.PI_COMPACT_EMBED_MODEL = "changed";
  await run();
  assert.deepEqual(calls.slice(2).map((c) => c.input), [[query, "新的需求"], [query, "新的需求"]]);
});

test("先融合再分页，短语优先；失败、无效向量、取消、异步切换时不混入旧来源", async (t) => {
  const { state, run, mock } = setup(t);
  state.branch.push(user("en", "a local index exists"));
  process.env.PI_COMPACT_EMBED_MODEL = "fake";
  state.fail = true;
  assert.deepEqual((await run()).details.sourceEntryIds, ["en"]);
  state.fail = false;
  for (const embeddings of [[], [[0, 0], [1, 0], [1, 0]], [[1, 0], [0, 1, 0], [1, 0]]]) {
    mock.mock.mockImplementationOnce(async () => Response.json({ embeddings }));
    assert.deepEqual((await run()).details.sourceEntryIds, ["en"]);
  }
  assert.deepEqual((await run({ limit: 1 })).details.sourceEntryIds, ["en"]);
  assert.deepEqual((await run({ limit: 1, page: 2 })).details.sourceEntryIds, ["zh"]);
  assert.deepEqual((await run({ cursor: 1 })).details.sourceEntryIds, ["zh"]);
  assert.deepEqual((await run({}, AbortSignal.abort())).details.sourceEntryIds, []);
  process.env.PI_COMPACT_EMBED_MODEL = "new-model";
  mock.mock.mockImplementationOnce(async () => {
    state.branch = [user("sibling", "另一个任务")];
    return Response.json({ embeddings: [[1, 0], [0, 1], [1, 0]] });
  });
  assert.deepEqual((await run()).details.sourceEntryIds, []);
});
