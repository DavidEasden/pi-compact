import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { recallHint, restoreHint } from "../src/core/recall-hint.ts";
import { hashRecords, recordsFromEntries } from "../src/core/session.ts";
import type { SessionEntryLike } from "../src/types.ts";

const user = (id: string, content: string): SessionEntryLike => ({ type: "message", id, message: { role: "user", content } });
const assistant = (id: string, content: string): SessionEntryLike => ({ type: "message", id, message: { role: "assistant", content } });

const makeArchive = (head: SessionEntryLike[], summary = "{}") => {
  const checkpoint: SessionEntryLike = { type: "compaction", id: "cp", summary, firstKeptEntryId: "tail", details: {
    compactor: "pi-compact", sourceEntryIds: head.map((entry) => entry.id), sourceHash: hashRecords(recordsFromEntries(head)),
  } };
  const branch: SessionEntryLike[] = [...head, user("tail", "已保留的后续消息"), checkpoint];
  const manager = {};
  const query = (prompt: string, config = DEFAULT_CONFIG) => recallHint({ manager, branch, checkpoint, prompt, config, context: "" });
  const restore = (prompt: string, hint = query(prompt)!) => {
    branch.push({ type: "custom_message", id: "index-" + branch.length, ...hint });
    const messages = [{ role: "custom", ...hint }];
    return { messages, result: () => restoreHint(messages, manager, branch, DEFAULT_CONFIG, prompt) };
  };
  return { branch, checkpoint, manager, query, restore };
};

const workHistory = (withTasks = true, withCheck = true): SessionEntryLike[] => {
  const rows: SessionEntryLike[] = [
    user("request", "请列出提高自动恢复准确率的阶段计划，先做依赖关系，再重建任务状态。"),
    assistant("plan", "实施方案\n阶段一：从用户目标连接助手计划与验证结果。\n阶段二：恢复最新任务状态，并检查是否仍有未完成工作。\n阶段三：对缺失证据明确标记，不推断任务已经完成。"),
  ];
  if (withTasks) rows.push({ type: "message", id: "todo", message: {
    role: "toolResult", toolName: "todo", isError: false,
    content: [{ type: "text", text: "任务快照已更新" }],
    details: { tasks: [
      { key: "context.graph", subject: "构造计划和证据依赖图", status: "completed" },
      { key: "context.verify", subject: "验证任务状态与测试结果", status: "in_progress" },
    ] },
  } });
  if (withCheck) rows.push(
    { type: "message", id: "test-call", message: { role: "assistant", content: [
      { type: "toolCall", name: "bash", id: "test-1", arguments: { command: "npm test" } },
    ] } },
    { type: "message", id: "test-result", message: { role: "toolResult", toolName: "bash", toolCallId: "test-1",
      isError: false, exitCode: 0, content: [{ type: "text", text: "# tests 238\n# pass 238\n# fail 0" }] } },
  );
  return rows;
};

test("计划进度查询按依赖关系恢复计划、todo 快照和关联验证结果", () => {
  const prompt = "之前列出的全部阶段计划完成了吗？";
  const { query, restore } = makeArchive(workHistory());
  const hint = query(prompt);
  assert.ok(hint);
  const manifest = JSON.parse(hint.content);
  assert.deepEqual(hint.details.sourceEntryIds, ["plan", "todo", "test-result", "request"]);
  assert.equal(manifest.completeness.evidenceComplete, true);
  assert.deepEqual(manifest.completeness.missing, []);
  assert.deepEqual(manifest.dependencies, [
    { from: "request", to: "plan", relation: "answers" },
    { from: "plan", to: "todo", relation: "tracks" },
    { from: "plan", to: "test-result", relation: "verifies" },
  ]);
  const restored = restore(prompt, hint).result();
  const restoredManifest = JSON.parse(restored[0].content);
  assert.match(restoredManifest.items.find((item: any) => item.entryId === "plan").excerpt, /阶段一/);
  assert.deepEqual(restoredManifest.items.find((item: any) => item.entryId === "todo").tasks.map((task: any) => task.status), ["completed", "in_progress"]);
  assert.ok(restoredManifest.items.find((item: any) => item.entryId === "todo").tasks.some((task: any) => task.status === "in_progress"));
  assert.match(restoredManifest.items.find((item: any) => item.entryId === "test-result").excerpt, /# pass 238/);
  assert.equal(restoredManifest.completeness.evidenceComplete, true);
});

test("缺少计划、任务快照或验证证据时显式标记不完整，不把未知解释为已完成", () => {
  const prompt = "之前列出的阶段计划全部完成了吗？";
  const planOnly = makeArchive(workHistory(false, false));
  const hint = planOnly.query(prompt);
  assert.ok(hint);
  const manifest = JSON.parse(hint.content);
  assert.deepEqual(manifest.completeness.missing, ["taskState", "validation"]);
  assert.equal(manifest.completeness.evidenceComplete, false);

  const noPlan = makeArchive([user("request", "请检查目前还有什么任务没有完成。")]);
  const missing = noPlan.query("当前阶段计划的进度和下一步是什么？");
  assert.ok(missing);
  const incomplete = JSON.parse(missing.content);
  assert.deepEqual(incomplete.items, []);
  assert.equal(incomplete.completeness.evidenceComplete, false);
  assert.ok(incomplete.completeness.missing.includes("plan"));
});

test("恢复前重新验证 todo 结构化来源；来源变更时丢弃旧状态并降级为不完整", () => {
  const prompt = "之前列出的全部阶段计划完成了吗？";
  const { branch, query, restore } = makeArchive(workHistory());
  const hint = query(prompt)!;
  const state = branch.find((entry) => entry.id === "todo")!;
  (state.message!.details as any).tasks[1].status = "completed";
  const messages = restore(prompt, hint).messages;
  const result = restoreHint(messages, {}, branch, DEFAULT_CONFIG, prompt);
  const manifest = JSON.parse(result[0].content);
  assert.equal(manifest.items.some((item: any) => item.entryId === "todo"), false);
  assert.equal(manifest.completeness.evidenceComplete, false);
  assert.ok(manifest.completeness.missing.includes("taskState"));
});

test("任务状态恢复也遮蔽敏感标题，但保留其 key 和状态", () => {
  const prompt = "当前阶段计划进度和下一步是什么？";
  const rows = workHistory();
  const todo = rows.find((entry) => entry.id === "todo")!;
  (todo.message!.details as any).tasks.push({
    key: "context.secret", subject: "处理 API token: very-secret-value", status: "pending",
  });
  const { query, restore } = makeArchive(rows);
  const hint = query(prompt)!;
  assert.doesNotMatch(hint.content, /very-secret-value/);
  const manifest = JSON.parse(restore(prompt, hint).result()[0].content);
  const task = manifest.items.find((item: any) => item.entryId === "todo").tasks.find((item: any) => item.key === "context.secret");
  assert.equal(task.subject, "[敏感任务标题已遮蔽]");
  assert.equal(task.status, "pending");
});

test("任务切换后不借用另一项工作的验证；点名恢复后只接受本任务结算的命令", () => {
  const rows = workHistory(true, false);
  rows[0] = user("request", "规划 AlphaSync 模块的实施计划");
  const checks = workHistory(false, true).slice(2);
  rows.push(user("switch", "改做 BetaJob 模块"), ...checks);
  const prompt = "AlphaSync 模块的阶段计划完成了吗？";
  const manifest = JSON.parse(makeArchive(rows).query(prompt)!.content);
  assert.deepEqual(manifest.completeness.missing, ["validation"]);
  assert.ok(!manifest.items.some((item: any) => item.entryId === "test-result"));
  assert.deepEqual(JSON.parse(makeArchive(rows).query("GammaTask 的计划进度")!.content).items, []);
  const resumed = [...rows.slice(0, -2), user("back", "回到 AlphaSync 模块"), ...checks];
  const restored = makeArchive(resumed).restore(prompt).result();
  assert.match(restored[0].content, /# pass 238/);
  const modified = [...resumed, { id: "edit", type: "message", message: { role: "toolResult", toolName: "edit", isError: false } }];
  assert.deepEqual(JSON.parse(makeArchive(modified).query(prompt)!.content).completeness.missing, ["validation"]);
  const late = [...rows.slice(0, -1), user("back", "回到 AlphaSync 模块"), checks[1]];
  assert.deepEqual(JSON.parse(makeArchive(late).query(prompt)!.content).completeness.missing, ["validation"]);
});

test("编辑或改换计划前已启动的检查，即使迟到也不算新版本的验证", () => {
  const prompt = "之前列出的全部阶段计划完成了吗？";
  const rows = workHistory();
  const edit = { id: "change", type: "message", message: { role: "toolResult", toolName: "edit", isError: false } };
  const revised = { ...rows[1], id: "revised-plan" };
  for (const boundary of [edit, revised]) {
    const archive = makeArchive([...rows.slice(0, -1), boundary, rows.at(-1)!]);
    assert.ok(JSON.parse(archive.query(prompt)!.content).completeness.missing.includes("validation"));
  }
});

test("输出旧测试日志或打印命令不算验证", () => {
  const prompt = "之前列出的全部阶段计划完成了吗？";
  for (const command of ["cat results.log", "echo npm test", "rg 'pytest' report.txt"]) {
    const rows = workHistory();
    (rows.at(-2)!.message!.content as any)[0].arguments.command = command;
    const manifest = JSON.parse(makeArchive(rows).query(prompt)!.content);
    assert.deepEqual(manifest.completeness.missing, ["validation"]);
  }
});

test("无 todo 时按模块定位原始请求，不把读取到的日志当成执行过的测试", () => {
  const rows: SessionEntryLike[] = [user("payments", "处理支付模块"), { id: "log", type: "message",
    message: { role: "toolResult", toolName: "read", content: "# pass 100", isError: false } },
    user("shipping", "处理运输模块"), ...workHistory(false, true).slice(2)];
  const archive = makeArchive(rows);
  const result = JSON.parse(archive.restore("继续支付模块的任务，下一步？").result()[0].content);
  assert.deepEqual(result.items.map((item: any) => item.entryId), ["payments"]);
  assert.deepEqual(result.completeness.missing, ["taskState", "validation"]);
  assert.equal(archive.query("下一步？", { ...DEFAULT_CONFIG, autoRecallMaxChars: 30 }), undefined);
});

test("敏感内容按行遮蔽，安全邻接行仍能按原始偏移自动恢复", () => {
  const body = "密码：\nvery-secret-value\n\nrefreshToken 的安全处理需要保留原接口。";
  const rows: SessionEntryLike[] = [
    { type: "message", id: "safe", message: { role: "toolResult", toolName: "read", isError: false,
      content: [{ type: "text", text: body }] } },
  ];
  const { query, restore } = makeArchive(rows);
  const prompt = "读取 refreshToken 的安全处理";
  const hint = query(prompt);
  assert.ok(hint);
  const manifest = JSON.parse(restore(prompt, hint).result()[0].content);
  const excerpt = manifest.items[0].excerpt;
  assert.match(excerpt, /refreshToken 的安全处理/);
  assert.doesNotMatch(excerpt, /very-secret-value|密码/);
  const offset = manifest.items[0].textOffset ?? 0;
  assert.equal(body.indexOf("refreshToken 的安全处理"), offset + excerpt.indexOf("refreshToken 的安全处理"));
});
