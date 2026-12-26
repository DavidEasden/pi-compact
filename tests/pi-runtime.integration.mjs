import { GLOBAL, storeDir } from "../src/core/paths.ts";
import { readJsonl } from "../src/core/jsonl.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createHarness, assistant, toolCall, user, usage, estimateTokens, SessionManager, untilEvent } from "./helpers/pi-session.mjs";

const sessionSummaryRows = (cwd) => {
  const dir = join(storeDir(cwd), "sessions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".jsonl")).flatMap((name) => (
    readJsonl(join(dir, name))
  ));
};

const rows = (cwd, name) => {
  const path = join(storeDir(cwd), `${name}.jsonl`);
  return readJsonl(path);
};

for (const metadata of ["usage", "model_change", "custom"]) {
  test(`Pi SDK：${metadata} 边界按默认预算丢弃旧的大回复`, async () => {
    const h = await createHarness({ compaction: { keepRecentTokens: 20000 } });
    try {
      h.sm.appendMessage(user("早期目标"));
      h.sm.appendMessage(assistant("旧".repeat(400000)));
      if (metadata === "usage") h.sm.appendUsage("cache_warm", "pi-compact-test", "local", usage(0));
      if (metadata === "model_change") h.sm.appendModelChange("pi-compact-test", "local");
      if (metadata === "custom") h.sm.appendCustomEntry("test-metadata", {});
      const boundary = h.sm.getLeafId();
      h.sm.appendMessage(user("新".repeat(60000)));
      h.sm.appendMessage(assistant("答".repeat(40000)));
      h.sync();
      const result = await h.session.compact();
      assert.equal(h.preparations[0].firstKeptEntryId, boundary);
      assert.equal(result.firstKeptEntryId, boundary);
      assert.ok(h.session.messages.reduce((n, message) => n + estimateTokens(message), 0) < 26000);
      assert.equal(JSON.stringify(h.session.messages).includes("旧".repeat(100)), false);
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  });
}

test("Pi SDK：元数据边界的 overflow retry 实际恢复", async () => {
  const h = await createHarness({ contextWindow: 1000, compaction: { enabled: true, keepRecentTokens: 50 } });
  try {
    h.sm.appendMessage(user("早期目标"));
    h.sm.appendMessage({ ...assistant("HISTORY".repeat(6000)), usage: usage(10) });
    h.sm.appendUsage("cache_warm", "pi-compact-test", "local", usage(0));
    h.sm.appendMessage(user("NEW".repeat(40)));
    h.sm.appendMessage({ ...assistant("DONE".repeat(40)), usage: usage(10) });
    h.sync();
    const sizes = [];
    const response = (ctx) => {
      const size = ctx.messages.reduce((n, message) => n + estimateTokens(message), 0);
      sizes.push(size);
      return size > 1000 ? assistant("", { stopReason: "error", errorMessage: "prompt is too long" }) : assistant("恢复成功");
    };
    h.queue(response, response);
    await h.session.prompt("继续任务");
    assert.equal(sizes.length, 2);
    assert.ok(sizes[0] > 1000 && sizes[1] < 1000);
    assert.equal(h.session.getLastAssistantText(), "恢复成功");
    const omissions = h.sm.getEntries().filter((entry) => entry.type === "context_edit" && entry.replacement === null);
    assert.ok(omissions.length > 0);
    assert.ok(omissions.every((edit) => h.sm.buildSessionProjection().entries
      .every((entry) => entry.sourceEntry.id !== edit.targetId || entry.messages.length === 0)));
    assert.deepEqual(h.session.messages, h.sm.buildSessionContext().messages);
    assert.ok(h.events.some((event) => event.type === "compaction_end" && event.reason === "overflow" && event.willRetry));
  } finally { h.close(); }
});

test("Pi SDK：手动重点、原文、独立验证与任务快照抵达 provider，指令不跨窗", async () => {
  const payloads = [];
  const h = await createHarness({
    persistent: true, systemPrompt: null, config: { sessionSummary: { maxEvidence: 9 } },
    after: (pi) => pi.on("before_provider_request", (event) => { payloads.push(structuredClone(event.payload)); }),
  });
  try {
    const goal = "需求说明。".repeat(75) + "独立预算标记" + "背景信息。".repeat(80);
    const goalId = h.sm.appendMessage(user(goal));
    const bash = (command, output, exitCode) => h.sm.appendMessage({ role: "bashExecution", command, output, exitCode,
      cancelled: false, truncated: false, timestamp: Date.now() });
    const hit = bash("node report.js", "进度".repeat(800) + "ZX-418：导入差异" + "进度".repeat(800), 0);
    const hidden = h.sm.appendMessage(user("ZX-418：被撤回的输入"));
    h.sm.appendContextEdit(hidden, null);
    const failure = bash("npm test", "FAIL parser.test.ts", 1);
    for (let i = 0; i < 32; i++) bash("echo " + i, "后台输出", 0);
    const lint = bash("npm run lint", "检查通过", 0);
    const tasks = [{ key: "import", subject: "复查导入差异", status: "in_progress" }];
    const result = (name, args, details) => {
      const call = toolCall(name, args);
      h.sm.appendMessage(assistant(call, { stopReason: "toolUse" }));
      return h.sm.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: name, isError: false,
        content: [{ type: "text", text: "已记录" }], details, timestamp: Date.now() });
    };
    const planId = result("todo", { tasks }, { version: 1, tasks });
    h.sm.appendMessage(user("继续")); h.sm.appendMessage(assistant("收到")); h.sync();
    const instruction = "重点保留 ZX-418，仅本次筛选";
    await h.session.compact(instruction);
    const first = h.compactions()[0];
    assert.ok(first.summary.length <= 3000);
    const { handoff } = JSON.parse(first.summary);
    const byId = (id) => handoff.items.find((item) => item.entryId === id);
    assert.equal(byId(goalId).excerpt, goal);
    assert.equal(byId(hit).focused, true);
    assert.match(byId(hit).excerpt, /ZX-418/);
    assert.equal(byId(failure).checkStatus, "failed");
    assert.equal(byId(lint).checkStatus, "passed");
    assert.deepEqual(byId(planId).tasks, tasks);
    const committed = sessionSummaryRows(h.cwd)[0];
    assert.deepEqual(committed.handoff, handoff);
    assert.ok(committed.selectedIds.includes(hit));
    assert.doesNotMatch(JSON.stringify([committed, rows(h.cwd, "memory"), first]), /仅本次筛选|被撤回的输入/);
    h.queue(async (context, options) => {
      await options.onPayload?.({ messages: context.messages, systemPrompt: context.systemPrompt }, options.model);
      return assistant("继续检查");
    });
    await h.session.prompt("继续");
    const received = JSON.stringify(payloads[0]);
    for (const marker of ["ZX-418", "独立预算标记", "复查导入差异", "FAIL parser.test.ts"]) {
      assert.equal(received.split(marker).length - 1, 1, marker);
    }
    assert.doesNotMatch(received, /仅本次筛选|被撤回的输入/);
    const modified = result("edit", { path: "src/parser.ts" }, {});
    const retry = bash("npm test", "1 passed", 0);
    h.sm.appendMessage(user("继续")); h.sm.appendMessage(assistant("重试结束")); h.sync();
    await h.session.compact();
    const second = h.compactions()[1];
    const items = JSON.parse(second.summary).handoff.items;
    assert.ok(!items.some((item) => item.focused || item.entryId === failure));
    assert.ok(items.some((item) => item.entryId === retry && item.checkStatus === "passed" && !item.needsRecheck));
    assert.ok(items.some((item) => item.entryId === lint && item.needsRecheck));
    assert.ok(items.some((item) => item.entryId === modified && item.modifiedBy === "edit"));
    assert.ok(items.some((item) => item.entryId === planId && item.tasks[0].key === "import"));
    assert.deepEqual(SessionManager.open(h.sm.getSessionFile()).buildSessionContext().messages, h.session.messages);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

for (const reason of ["overflow", "threshold"]) {
  test(`Pi SDK：${reason} 后首次请求和下一轮请求均携带一份可回查的交接包`, async () => {
    const payloads = [];
    let starts = 0;
    const h = await createHarness({
      contextWindow: 12000, systemPrompt: null, compaction: { enabled: true, keepRecentTokens: 200, reserveTokens: 4000 },
      observe: (pi) => pi.on("before_agent_start", () => { starts++; }),
      after: (pi) => pi.on("before_provider_request", (event) => { payloads.push(structuredClone(event.payload)); }),
      customTools: [{
        name: "testlog", label: "读取日志", description: "返回本地测试日志", parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "日志记录".repeat(12000) }], details: {} }; },
      }],
    });
    try {
      const goal = "为解析器恢复旧版清单读取能力";
      const correction = "范围更正：只改解析器，保留旧接口";
      const diagnostic = "FAIL parser.test.ts:73";
      const goalId = h.sm.appendMessage(user(goal));
      const correctionId = h.sm.appendMessage(user(correction));
      const resultId = h.sm.appendMessage({
        role: "bashExecution", command: "npm test", output: "进度日志\n".repeat(220) + diagnostic,
        exitCode: 1, cancelled: false, truncated: false, timestamp: Date.now(),
      });
      h.sm.appendMessage({ ...assistant("背景资料".repeat(6000)), usage: usage(10) });
      h.sm.appendMessage(user("请复核")); h.sm.appendMessage({ ...assistant("准备"), usage: usage(10) });
      h.sync();
      const capture = (response) => async (context, options) => {
        await options.onPayload?.({ messages: context.messages }, options.model);
        return response;
      };
      h.queue(
        capture(reason === "overflow" ? assistant("", { stopReason: "error", errorMessage: "prompt is too long" })
          : assistant(toolCall("testlog", {}, "threshold-log"), { stopReason: "toolUse" })),
        capture(assistant("收到")), capture(assistant("继续")),
      );
      await h.session.prompt("继续当前任务");
      assert.equal(starts, 1);
      assert.equal(payloads.length, 2);
      assert.ok(h.events.some((event) => event.type === "compaction_end" && event.reason === reason));
      await h.session.prompt("继续");
      assert.equal(payloads.length, 3);
      for (const { messages } of payloads.slice(1)) {
        const bodies = messages.filter((message) => message.role === "user")
          .flatMap((message) => Array.isArray(message.content) ? message.content.map((part) => part.text ?? "") : [message.content]);
        const json = bodies.find((body) => body.includes("<summary>"))?.split("<summary>")[1].split("</summary>")[0];
        assert.ok(json, "交接包必须出现在 provider 实际接收的 checkpoint");
        const { handoff } = JSON.parse(json);
        assert.deepEqual(handoff.items.filter((item) => item.entryId === goalId).map((item) => item.excerpt), [goal]);
        assert.ok(handoff.items.some((item) => item.entryId === correctionId && item.excerpt === correction));
        const observed = handoff.items.find((item) => item.entryId === resultId);
        assert.equal(observed.exitCode, 1);
        assert.equal(observed.command, "npm test");
        assert.ok(observed.excerpt.includes(diagnostic));
        for (const marker of [goal, correction, diagnostic]) assert.equal(JSON.stringify(messages).split(marker).length - 1, 1);
      }
      const first = h.compactions()[0];
      assert.deepEqual(sessionSummaryRows(h.cwd).find((row) => row.compactionEntryId === first.id).handoff, JSON.parse(first.summary).handoff);
      const recalled = await h.tool("pi_compact_recall").execute("check-id", { action: "read", entryIds: [resultId], raw: true }, new AbortController().signal);
      assert.ok(recalled.content[0].text.includes(diagnostic));
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  });
}

test("Pi 1.12.0：被省略的 toolResult 切点原样提交，恢复后无孤立工具调用", async () => {
  const h = await createHarness({ persistent: true });
  try {
    h.sm.appendMessage(user("执行读取"));
    h.sm.appendMessage(assistant(toolCall("read", { path: "src/a.ts" }, "call-1"), { stopReason: "toolUse" }));
    const resultId = h.sm.appendMessage({ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "读取完成" }], isError: false, timestamp: Date.now() });
    const attemptId = h.sm.appendMessage(assistant("", { stopReason: "error", errorMessage: "prompt is too long" }));
    h.sm.appendContextEdit(attemptId, null);
    h.sm.appendContextEdit(resultId, null);
    const rawResult = h.sm.getEntry(resultId);
    h.sync();
    const result = await h.session.compact();
    assert.equal(h.preparations[0].firstKeptEntryId, resultId);
    assert.equal(result.firstKeptEntryId, resultId);
    assert.equal(h.notifications.some((text) => text.includes("回退到更早")), false);
    assert.equal(h.session.messages.some((message) => message.role === "toolResult" || message.role === "assistant"), false);
    assert.deepEqual(h.sm.getEntry(resultId), rawResult);
    assert.equal(rows(h.cwd, "windows")[0].keptEntryId, resultId);
    h.queue(assistant("继续完成任务"));
    await h.session.prompt("继续任务");
    assert.equal(h.session.getLastAssistantText(), "继续完成任务");
    const restored = SessionManager.open(h.sm.getSessionFile());
    assert.deepEqual(restored.buildSessionContext().messages, h.session.messages);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

for (const replacement of [null, { content: "撤回工具调用" }]) {
  test(`Pi 1.12.0：${replacement === null ? "省略" : "替换"}调用后拒绝保留孤立结果，取消无写入`, async () => {
    const h = await createHarness();
    try {
      h.sm.appendMessage(user("旧任务"));
      h.sm.appendMessage(assistant("旧任务已完成"));
      h.sm.appendMessage(user("新的任务"));
      const callId = h.sm.appendMessage(assistant(toolCall("read", {}, "orphan-1"), { stopReason: "toolUse" }));
      h.sm.appendMessage({ role: "toolResult", toolCallId: "orphan-1", toolName: "read", content: [{ type: "text", text: "失去调用的结果" }], isError: false, timestamp: Date.now() });
      h.sm.appendContextEdit(callId, replacement);
      h.sync();
      await assert.rejects(h.session.compact(), /Compaction cancelled/);
      assert.equal(h.compactions().length, 0);
      assert.equal(rows(h.cwd, "windows").length, 0);
      assert.equal(rows(h.cwd, "memory").length, 0);
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  });
}

for (const mode of ["parallel", "sequential"]) {
  test(`Pi SDK：${mode} 同批工具完成落盘后只换窗一次并续跑`, { timeout: 10000 }, async () => {
    let completed = false, snapshotResults = [];
    const h = await createHarness({
      toolExecution: mode,
      observe: (pi) => pi.on("session_before_compact", (_event, ctx) => {
        snapshotResults = ctx.sessionManager.getBranch().filter((entry) => entry.message?.role === "toolResult");
        assert.equal(completed, true);
      }),
      customTools: [{
        name: "sibling_work", label: "本地探针", description: "验证同批工具完成", parameters: { type: "object", properties: {} },
        async execute(_id, _input, signal) {
          signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 20));
          signal.throwIfAborted();
          completed = true;
          return { content: [{ type: "text", text: "兄弟工作已完成" }], details: {} };
        },
      }],
    });
    try {
      h.queue(assistant([
        toolCall("pi_compact_new_context", {}, "window-1"),
        toolCall("sibling_work", {}, "sibling"),
        toolCall("pi_compact_new_context", {}, "window-2"),
      ], { stopReason: "toolUse" }), assistant("续跑完成"));
      const resumed = untilEvent(h, (event) => event.type === "agent_settled" && h.session.getLastAssistantText() === "续跑完成");
      await Promise.all([h.session.prompt("完成工作后换窗继续"), resumed]);
      assert.equal(snapshotResults.length, 3);
      assert.ok(snapshotResults.every((entry) => !entry.message.isError));
      assert.equal(h.compactions().length, 1);
      assert.equal(h.sm.getEntries().filter((entry) => entry.customType === "pi-compact-resume").length, 1);
      assert.equal(h.faux.getPendingResponseCount(), 0);
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  });
}

test("Pi SDK：换窗被取消时无窗口日志、派生记忆或自动续跑", async () => {
  const h = await createHarness({ after: (pi) => pi.on("session_before_compact", () => ({ cancel: true })) });
  try {
    h.sm.appendMessage({ role: "bashExecution", command: "npm test", output: "12 passed, 0 failed", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now() });
    h.sm.appendMessage(user("请检查 src/example.ts")); h.sm.appendMessage(assistant("准备")); h.sync();
    h.queue(assistant(toolCall("pi_compact_new_context", {}), { stopReason: "toolUse" }), assistant("不应执行"));
    const cancelled = untilEvent(h, (event) => event.type === "compaction_end");
    const [, end] = await Promise.all([h.session.prompt("换窗"), cancelled]);
    assert.equal(end.aborted, true);
    assert.equal(h.compactions().length, 0);
    assert.equal(rows(h.cwd, "windows").length, 0);
    assert.equal(rows(h.cwd, "memory").length, 0);
    assert.equal(h.faux.getPendingResponseCount(), 1);
    assert.equal(h.sm.getEntries().some((entry) => entry.customType === "pi-compact-resume"), false);
  } finally { h.close(); }
});

test("Pi SDK：用户中止工具批次后不触发换窗或续跑", async () => {
  let h;
  h = await createHarness({
    toolExecution: "sequential",
    customTools: [{
      name: "cancel_run", label: "中止探针", description: "模拟用户中止", parameters: { type: "object", properties: {} },
      async execute() {
        // 不等待 abort；它需要等当前工具返回才能完成。
        void h.session.abort();
        return { content: [{ type: "text", text: "用户已中止" }], details: {} };
      },
    }],
  });
  try {
    h.queue(assistant([toolCall("pi_compact_new_context", {}), toolCall("cancel_run", {})], { stopReason: "toolUse" }), assistant("不应继续"));
    await h.session.prompt("执行工作");
    assert.equal(h.events.some((event) => event.type === "compaction_start"), false);
    assert.equal(h.faux.getPendingResponseCount(), 1);
  } finally { h.close(); }
});

test("Pi SDK：成功后提交窗口，重复事件去重，摘要相同也绑定实际新窗口", async () => {
  let emitSaved, savedEvent;
  const h = await createHarness({
    persistent: true, config: { summaryMaxChars: 2 },
    after: (pi) => pi.on("session_compact", (event, ctx) => { savedEvent = event; emitSaved = ctx; }),
  });
  try {
    h.sm.appendMessage({ role: "bashExecution", command: "npm test", output: "12 passed, 0 failed", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now() });
    h.sync();
    h.queue(assistant("回复")); await h.session.prompt("本项目的代码注释必须使用中文。请检查 src/example.ts");
    await h.session.compact();
    h.sm.appendMessage(user("第二次请求")); h.sm.appendMessage(assistant("第二次回复")); h.sync();
    await h.session.compact();
    const windows = rows(h.cwd, "windows");
    assert.equal(windows.length, 2);
    assert.notEqual(windows[0].windowId, windows[1].windowId);
    assert.equal(windows[1].parentWindowId, windows[0].windowId);
    assert.equal(windows[1].previousHash, windows[0].hash);
    assert.ok(rows(h.cwd, "memory").length > 0);
    const derivedEvents = rows(h.cwd, "memory").filter((event) => event.author === "rule");
    assert.ok(derivedEvents.length > 0);
    assert.ok(derivedEvents.every((event) => event.payload.scope === "session" && event.sessionId === h.sm.getSessionId()));
    assert.ok(derivedEvents.some((event) => event.payload.kind === "constraint" && event.payload.content === "本项目的代码注释必须使用中文。" && event.payload.status === "provisional"));
    const summaries = sessionSummaryRows(h.cwd);
    assert.equal(summaries.length, 2);
    assert.equal(summaries[1].parentCompactionEntryId, summaries[0].compactionEntryId);
    assert.ok(summaries.some((item) => (item.evidenceAdded ?? item.evidence ?? []).some((evidence) => evidence.excerpt.includes("检查 src/example.ts"))));
    // 重放同一成功事件，验证事件去重不依赖内存中的一次性标记。
    await h.session._extensionRunner.emit(savedEvent);
    assert.equal(rows(h.cwd, "windows").length, 2);
    assert.equal(sessionSummaryRows(h.cwd).length, 2);
    const restored = SessionManager.open(h.sm.getSessionFile());
    assert.deepEqual(restored.buildSessionContext().messages, h.session.messages);
    assert.deepEqual(h.errors, []);
    assert.ok(emitSaved);
  } finally { h.close(); }
});

test("Pi SDK：同轮真实工具循环可去重，禁用回查或预算不足时保留正文", async () => {
  const text = "未改动的内容\n".repeat(400);
  for (const mode of ["active", "no-recall", "tiny", "disabled"]) {
    const h = await createHarness({
      config: { recallMaxChars: mode === "tiny" ? 100 : 16000, activeContext: { enabled: mode !== "disabled" } },
      customTools: [{ name: "read", label: "读取文件", description: "读取测试数据",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        async execute() { return { content: [{ type: "text", text }], details: {} }; },
      }],
    });
    try {
      if (mode === "no-recall") h.session.setActiveToolsByName(["read"]);
      const read = () => assistant(toolCall("read", { path: "src/parser.ts" }), { stopReason: "toolUse" });
      let sent;
      h.queue(read(), read(), async (context) => {
        sent = context.messages.filter((m) => m.role === "toolResult").map((m) => m.content[0].text);
        return assistant("已读");
      });
      await h.session.prompt("读取两次");
      assert.equal(sent.length, 2);
      assert.equal(sent[0], text);
      if (mode === "active") assert.equal(JSON.parse(sent[1]).kind, "same");
      else assert.equal(sent[1], text);
      assert.deepEqual(h.session.messages.filter((m) => m.role === "toolResult").map((m) => m.content[0].text), [text, text]);
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  }
});

test("Pi SDK：点名旧路径免回查，低回查预算时跳过高成本遮蔽", async () => {
  for (const recallMaxChars of [16000, 256]) {
    const h = await createHarness({ config: { recallMaxChars, activeContext: { targetChars: 1, keepRecent: 1, batchSize: 2 } } });
    try {
      const source = "归档资料\n".repeat(600);
      for (const id of ["Q01", "Q03", "Q09"]) {
        h.sm.appendMessage(assistant(toolCall("read", { path: "archive/" + id + ".txt" }, { id }), { stopReason: "toolUse" }));
        h.sm.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false,
          content: [{ type: "text", text: id + source }], timestamp: Date.now() });
      }
      h.sync();
      let results;
      h.queue(async (context) => {
        results = context.messages.filter((msg) => msg.role === "toolResult").map((msg) => msg.content[0].text);
        return assistant("已读");
      });
      await h.session.prompt("请按 archive/Q03.txt 实现分拣规则");
      if (recallMaxChars === 256) assert.equal(results[0], "Q01" + source);
      else assert.equal(JSON.parse(results[0]).kind, "masked");
      assert.equal(results[1], "Q03" + source);
      assert.equal(results[2], "Q09" + source);
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  }
});

test("Pi SDK：仅本次 provider 请求压缩工具正文，保留原文、编辑与窗口索引", async () => {
  const h = await createHarness({ persistent: true, config: { activeContext: { targetChars: 1, keepRecent: 2, batchSize: 2 } } });
  try {
    const text = "内容一行\n".repeat(500);
    h.sm.appendMessage(user("读取文件"));
    const addRead = (id, content) => {
      h.sm.appendMessage(assistant(toolCall("read", { path: "src/a.ts" }, { id }), { stopReason: "toolUse" }));
      return h.sm.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false,
        content: [{ type: "text", text: content }], timestamp: Date.now() });
    };
    // 首份资料与后文独立，遮蔽后确实能省下正文；仅搬移同一份全文的情形由单元测试覆盖。
    const firstText = "早期归档\n".repeat(500);
    const first = addRead("a", firstText);
    const edited = addRead("b", "要撤回的正文" + text);
    h.sm.appendContextEdit(edited, { content: "替换后" });
    const base = addRead("c", text);
    const last = addRead("d", text + "修改");
    h.sync();
    let received;
    h.queue(async (context) => { received = structuredClone(context.messages); return assistant("已读"); });
    await h.session.prompt("继续读取");
    const results = received.filter((message) => message.role === "toolResult");
    assert.deepEqual(results.map((m) => m.toolCallId), ["a", "b", "c", "d"]);
    assert.equal(JSON.parse(results[0].content[0].text).kind, "masked");
    assert.equal(results[1].content[0].text, "替换后");
    assert.equal(results[2].content[0].text, text);
    assert.equal(JSON.parse(results[3].content[0].text).baseEntryId, base);
    assert.ok(received.some((msg) => msg.role === "system"));
    assert.equal(h.sm.getEntry(last).message.content[0].text, text + "修改");
    assert.equal(SessionManager.open(h.sm.getSessionFile()).getEntry(first).message.content[0].text, firstText);
    await h.session.compact();
    const recall = async (input) => JSON.parse((await h.tool("pi_compact_recall").execute("q", input, new AbortController().signal)).content[0].text);
    const root = await recall({ action: "expand" });
    const leaf = await recall({ action: "expand", nodeId: root.items[0].nodeId, limit: 30 });
    assert.ok(leaf.items.some((item) => item.entryId === first));
    assert.ok(!leaf.items.some((item) => item.entryId === edited));
    assert.equal((await recall({ action: "read", entryIds: [first], raw: true })).message.content[0].text, firstText);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test("Pi SDK：before_provider_request 观察 provider payload，稳定前缀可跨请求比较", async () => {
  const payloads = [];
  const h = await createHarness({
    persistent: true,
    config: { debug: true },
    systemPrompt: null,
    after: (pi) => pi.on("before_provider_request", (event) => payloads.push(structuredClone(event.payload))),
  });
  try {
    h.sm.appendMessage(user("压缩前用户请求"));
    h.sm.appendMessage(assistant("压缩前助手回复"));
    h.sm.appendMessage(user("保留尾部"));
    h.sync();
    await h.session.compact();
    const respond = async (context, options) => {
      const payload = { messages: context.messages };
      await options.onPayload?.(payload, options.model);
      return assistant("本地 provider 回复");
    };
    h.queue(respond, respond);
    await h.session.prompt("第一轮请求");
    await h.session.prompt("第二轮请求");
    assert.equal(payloads.length, 2);
    const systemPrefix = (payload) => payload.messages.filter((message) => message.role === "system" || message.role === "developer");
    assert.deepEqual(systemPrefix(payloads[0]), systemPrefix(payloads[1]));
    assert.match(JSON.stringify(systemPrefix(payloads[0])), /pi-compact context pointer/);
    const systemSections = systemPrefix(payloads[0]).find((message) => message.role === "system")?.sections;
    assert.ok(systemSections?.pi_compact_context);
    assert.equal(Object.keys(systemSections).at(-1), "pi_compact_context", "扩展动态上下文应排在静态系统提示 sections 末尾");
    assert.notDeepEqual(payloads[0].messages, payloads[1].messages, "变化的对话正文不属于稳定前缀");
    const assistantResponses = h.events.filter((event) => event.type === "message_end" && event.message?.role === "assistant");
    assert.equal(assistantResponses.length, 2);
    assert.ok(assistantResponses[1].message.usage.cacheRead > 0, "记录 provider 报告的缓存读取量");
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

const middleQuestion = "只回答第一份记录中间单独一行的字母。";
const archivedRead = (h, mark) => {
  const body = "段落\r\n".repeat(1000) + "\r\n" + mark + "\n" + "尾行\r\n".repeat(1000) + "归档结束";
  h.sm.appendMessage(user("核对归档任务"));
  const call = h.sm.appendMessage(assistant(toolCall("read", { path: "archive/F1.txt" }, { id: "f1" }), { stopReason: "toolUse" }));
  const source = h.sm.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "f1", isError: false,
    content: [{ type: "text", text: body }], timestamp: Date.now() });
  h.sm.appendMessage(assistant("已查看"));
  h.sm.appendMessage(user("保留尾部"));
  h.sm.appendMessage(assistant("好的"));
  h.sync();
  return { body, call, source };
};

// 实际 provider 已将 custom 消息转为文本；不把摘要或仍可见的工具原文计作自动恢复。
const recovered = (context) => context.messages.flatMap((m) => {
  const text = m.content?.[0]?.text;
  if (!text?.startsWith('{"type":"pi-compact-auto-recall"')) return [];
  assert.ok(text.length <= 2400);
  return JSON.parse(text).items.filter((item) => item.excerpt);
});

test("Pi SDK：跨窗口按序号、行号和路径取原文，重开 session、切换分支与撤回不串读", async () => {
  const config = { sessionSummary: { maxEvidence: 2 }, recallMaxChars: 2048 };
  const h = await createHarness({ persistent: true, config });
  let reopened;
  try {
    const fork = h.sm.appendMessage(user("核对资料"));
    const a = archivedRead(h, "A");
    const original = JSON.stringify(h.sm.getEntry(a.source), null, 2);
    await h.session.compact();
    const requests = [];
    const respond = (context) => { requests.push(recovered(context)); return assistant("已读"); };
    h.queue(respond);
    await h.session.prompt(middleQuestion);
    assert.equal(requests[0].length, 1);
    assert.equal(requests[0][0].entryId, a.source);
    assert.match(requests[0][0].excerpt, /\nA\n/);
    await h.session.compact();
    assert.equal(h.compactions().length, 2);
    reopened = await createHarness({ persistent: true, cwd: h.cwd, config });
    reopened.sm.setSessionFile(h.sm.getSessionFile());
    reopened.sync();
    reopened.queue(respond, respond, respond, respond, respond, respond);
    await reopened.session.prompt("继续");
    assert.deepEqual(requests[1], requests[0]);
    await reopened.session.prompt("请取 archive/F1.txt 的末尾");
    await reopened.session.prompt("请取第一份文件第 1002 行");
    assert.match(requests[2][0].excerpt, /归档结束$/);
    assert.match(requests[3][0].excerpt, /\nA\n/);
    for (const hits of requests) {
      assert.equal(hits.length, 1);
      const { entryId, excerpt, textLength, textOffset } = hits[0];
      assert.equal(entryId, a.source);
      assert.equal(textLength, a.body.length);
      assert.equal(excerpt, a.body.slice(textOffset, textOffset + excerpt.length));
    }
    const stored = reopened.sm.getBranch().filter((e) => e.customType === "pi-compact-auto-recall");
    assert.ok(stored.length > 0 && stored.every((e) => !e.content.includes('"excerpt"')));
    let joined = "";
    let offset = 0;
    while (offset != null) {
      const result = await reopened.tool("pi_compact_recall").execute("q", {
        action: "read", entryIds: [a.source], raw: true, offset,
      }, new AbortController().signal);
      const page = JSON.parse(result.content[0].text);
      assert.equal(page.offset, joined.length);
      assert.ok(page.body.length && joined.length < original.length);
      joined += page.body;
      offset = page.nextOffset;
    }
    assert.equal(joined, original);
    reopened.sm.appendContextEdit(a.source, null);
    reopened.sync();
    await reopened.session.prompt(middleQuestion);
    assert.deepEqual(requests[4], []);
    reopened.sm.branch(fork);
    const b = archivedRead(reopened, "B");
    await reopened.session.compact();
    await reopened.session.prompt(middleQuestion);
    assert.deepEqual(requests[5].map((hit) => hit.entryId), [b.source]);
    assert.match(requests[5][0].excerpt, /\nB\n/);
    reopened.sm.appendContextEdit(b.call, { content: "已替换调用" });
    reopened.sync();
    await reopened.session.prompt(middleQuestion);
    assert.deepEqual(requests[6], []);
    assert.deepEqual([...h.errors, ...reopened.errors], []);
  } finally { reopened?.close(); h.close(); }
});

test("Pi SDK：并行分页逆序返回、跨两次压缩后只展开包含所问绝对行号的那一页", async () => {
  const h = await createHarness({ config: { sessionSummary: { maxEvidence: 2 } } });
  try {
    const call = (offset) => toolCall("read", { path: "/work/src/data.ts", offset, limit: 400 }, { id: "p" + offset });
    const result = (offset) => {
      const text = Array.from({ length: 400 }, (_, i) => `const row${i + offset} = ${i + offset};`).join("\r\n");
      const id = h.sm.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "p" + offset,
        isError: false, content: [{ type: "text", text }], timestamp: Date.now() });
      return { id, text };
    };
    const compact = async () => {
      h.sm.appendMessage(assistant("已读"));
      h.sm.appendMessage(user("检查进度"));
      h.sm.appendMessage(assistant("已记录"));
      h.sync();
      await h.session.compact();
    };
    h.sm.appendMessage(user("核对表格"));
    h.sm.appendMessage(assistant([call(1), call(401)], { stopReason: "toolUse" }));
    const mid = result(401);
    result(1);
    await compact();
    h.sm.appendMessage(user("接着读取下一页"));
    h.sm.appendMessage(assistant(call(801), { stopReason: "toolUse" }));
    result(801);
    await compact();
    assert.equal(h.compactions().length, 2);
    const requests = [];
    const respond = (context) => { requests.push(recovered(context)); return assistant("收到"); };
    h.queue(respond, respond, respond, respond);
    await h.session.prompt("查看 src/data.ts:615:10");
    await h.session.prompt("取 src/data.ts#L712");
    await h.session.prompt("查看 src/data.ts:1201");
    for (const [i, n] of [615, 712].entries()) {
      assert.deepEqual(requests[i].map((item) => item.entryId), [mid.id]);
      const { excerpt, textOffset } = requests[i][0];
      assert.ok(excerpt.includes(`const row${n} = ${n};`));
      assert.equal(excerpt, mid.text.slice(textOffset, textOffset + excerpt.length));
    }
    assert.deepEqual(requests[2], []);
    h.sm.appendContextEdit(mid.id, null);
    h.sync();
    await h.session.prompt("查看 src/data.ts:615:10");
    assert.deepEqual(requests[3], []);
    assert.equal(h.sm.getEntry(mid.id).message.content[0].text, mid.text);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test("Pi SDK：换窗工具续跑继承本轮任务，无需模型调用召回工具", async () => {
  const h = await createHarness({ config: { sessionSummary: { maxEvidence: 2 } } });
  try {
    const { source } = archivedRead(h, "A");
    let hits;
    h.queue(assistant(toolCall("pi_compact_new_context", {}, { id: "new-window" }), { stopReason: "toolUse" }),
      (context) => { hits = recovered(context); return assistant("续跑完成"); });
    const resumed = untilEvent(h, (event) => event.type === "agent_settled" && h.session.getLastAssistantText() === "续跑完成");
    await Promise.all([h.session.prompt(middleQuestion), resumed]);
    assert.deepEqual(hits.map((hit) => hit.entryId), [source]);
    assert.match(hits[0].excerpt, /\nA\n/);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test("Pi SDK：小窗口按本次请求的剩余空间恢复，不因展开原文二次溢出", async () => {
  for (const contextWindow of [1000, 1200]) {
    const h = await createHarness({ contextWindow, compaction: { enabled: true, keepRecentTokens: 50 },
      config: { sessionSummary: { maxEvidence: 2 } } });
    try {
      const { source } = archivedRead(h, "A");
      const requests = [];
      h.queue((context) => {
        const size = context.messages.reduce((n, message) => n + estimateTokens(message), 0);
        requests.push({ size, hits: recovered(context) });
        return assistant("成功");
      });
      await h.session.prompt(middleQuestion);
      assert.equal(requests.length, 1);
      const [{ size, hits }] = requests;
      assert.ok(size <= contextWindow, size + " > " + contextWindow);
      assert.equal(hits[0].entryId, source);
      assert.match(hits[0].excerpt, /\nA\n/);
      assert.deepEqual(h.errors, []);
    } finally { h.close(); }
  }
});

test("Pi SDK：溢出重试没有新用户轮次，也能临时恢复原文而不写入索引", async () => {
  const h = await createHarness({ contextWindow: 2500, compaction: { enabled: true, keepRecentTokens: 50 },
    config: { sessionSummary: { maxEvidence: 2 } } });
  try {
    const { source } = archivedRead(h, "B");
    const requests = [];
    const respond = (context) => {
      requests.push(recovered(context));
      const size = context.messages.reduce((n, message) => n + estimateTokens(message), 0);
      return size > 2500 ? assistant("", { stopReason: "error", errorMessage: "prompt is too long" }) : assistant("成功");
    };
    h.queue(respond, respond);
    await h.session.prompt(middleQuestion);
    assert.equal(h.session.getLastAssistantText(), "成功");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], []);
    assert.deepEqual(requests[1].map((hit) => hit.entryId), [source]);
    assert.match(requests[1][0].excerpt, /\nB\n/);
    assert.equal(h.sm.getBranch().some((e) => e.customType === "pi-compact-auto-recall"), false);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test("Pi SDK：自动恢复仅展开请求副本，重复提问不改前缀也不重复注入，换窗可再提示", async () => {
  const payloads = [];
  const h = await createHarness({ persistent: true, config: { sessionSummary: { maxEvidence: 2 } } });
  try {
    h.sm.appendMessage(user("起始任务"));
    const source = h.sm.appendMessage(assistant("TS2345 需要回查的历史来源"));
    h.sm.appendMessage(user("只检查现有设计"));
    h.sm.appendMessage(assistant("收到"));
    h.sm.appendMessage(user("保留尾部"));
    h.sync();
    await h.session.compact();
    const respond = (context) => {
      payloads.push(structuredClone(context.messages));
      return assistant("收到。");
    };
    h.queue(respond, respond, respond, respond);
    await h.session.prompt("继续");
    await h.session.prompt("上次 TS2345");
    await h.session.prompt("上次 TS2345");
    const hints = () => h.sm.getBranch().filter((e) => e.customType === "pi-compact-auto-recall");
    assert.equal(hints().length, 1);
    assert.deepEqual(hints()[0].details.sourceEntryIds, [source]);
    assert.deepEqual(payloads[1].slice(0, payloads[0].length), payloads[0]);
    assert.deepEqual(payloads[2].slice(0, payloads[1].length), payloads[1]);
    assert.ok(JSON.stringify(payloads[1].at(-1)).includes("pi-compact-auto-recall"));
    assert.equal(recovered({ messages: payloads[1] })[0].excerpt, "TS2345 需要回查的历史来源");
    assert.doesNotMatch(JSON.stringify(hints()), /需要回查的历史来源/);
    await h.session.compact();
    await h.session.prompt("之前的 TS2345");
    assert.equal(hints().length, 2);
    assert.ok(hints()[1].details.sourceEntryIds.includes(source));
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test("Pi SDK：纯对话记录项目原话，主题更正跨会话恢复，扩展输入和无关提问不注入", async () => {
  const a = await createHarness();
  let b;
  try {
    const prompts = ["这个项目以后都用 pnpm，不要使用 npm。", "这个项目以后都用 pnpm，不要使用 npm。", "更正：这个项目改用 yarn。"];
    for (const prompt of prompts) {
      a.queue(assistant("已收到"));
      await a.session.prompt(prompt);
    }
    a.queue(assistant("已收到"));
    await a.session.prompt("这个项目改用 bun。", { source: "extension" });
    const events = rows(a.cwd, "memory");
    assert.equal(events.length, 2);
    assert.equal(events[1].type, "supersede");
    assert.equal(events[1].payload.status, "provisional");
    assert.equal(events[1].payload.content, prompts[2]);
    const payloads = [];
    b = await createHarness({ cwd: a.cwd });
    for (const prompt of ["请帮我安装依赖", "请翻译这段话"]) {
      b.queue((context) => { payloads.push(JSON.stringify(context.messages)); return assistant("好的"); });
      await b.session.prompt(prompt);
    }
    assert.match(payloads[0], /pi-compact-observations/);
    assert.match(payloads[0], /项目改用 yarn/);
    assert.doesNotMatch(payloads[0], /都用 pnpm|改用 bun|pi_compact_authority/);
    assert.doesNotMatch(payloads[1], /pi-compact-observations/);
    assert.doesNotMatch(JSON.stringify(b.sm.getEntries()), /项目改用 yarn/);
    assert.deepEqual([...a.errors, ...b.errors], []);
  } finally { b?.close(); a.close(); }
});

test("Pi SDK：off 仍压缩并按原会话恢复目录，不创建扩展日志，切换后恢复工具", async () => {
  const h = await createHarness({ config: { memory: { mode: "off" } } });
  try {
    assert.equal(h.tool("pi_memory_read"), undefined);
    assert.ok(h.tool("pi_compact_new_context"));
    h.queue(assistant("收到"));
    await h.session.prompt("这个项目默认用 pnpm。");
    h.sm.appendMessage(user("后续步骤"));
    h.sync();
    const result = await h.session.compact();
    assert.equal(result.details.compactor, "pi-compact");
    const recall = (action) => h.tool("pi_compact_recall").execute("t", { action }, new AbortController().signal);
    assert.match((await recall("summary")).content[0].text, /pnpm/);
    assert.ok((await recall("expand")).details.count > 0);
    assert.ok(!existsSync(storeDir(h.cwd)));
    assert.ok(!existsSync(join(h.cwd, ".pi", "pi-compact")));
    writeFileSync(join(h.cwd, ".pi", "settings.json"), JSON.stringify({ piCompact: { memory: { mode: "project" } } }));
    h.queue(assistant("收到"));
    await h.session.prompt("这个项目默认用 yarn。");
    assert.ok(h.tool("pi_memory_read"));
    assert.deepEqual(rows(h.cwd, "memory").map((event) => event.payload.content), ["这个项目默认用 yarn。"]);
    assert.deepEqual(h.errors, []);
  } finally { h.close(); }
});

test("Pi SDK：用户级 global 共享通用偏好，不共享项目约定，项目可收窄为 project", async () => {
  const a = await createHarness();
  const old = process.env.PI_CODING_AGENT_DIR;
  let b;
  try {
    process.env.PI_CODING_AGENT_DIR = join(a.cwd, "agent");
    const settings = (mode) => JSON.stringify({ piCompact: { memory: { mode } } });
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), settings("global"));
    for (const prompt of ["我希望你以后所有回复都使用中文。", "这个项目默认用 pnpm。"]) {
      a.queue(assistant("收到"));
      await a.session.prompt(prompt);
    }
    assert.equal(rows(GLOBAL, "memory").length, 1);
    assert.equal(rows(a.cwd, "memory").length, 1);
    b = await createHarness();
    const payloads = [];
    const collect = (context) => { payloads.push(JSON.stringify(context.messages)); return assistant("收到"); };
    b.queue(collect, collect);
    await b.session.prompt("请安装依赖");
    assert.match(payloads[0], /回复都使用中文/);
    assert.doesNotMatch(payloads[0], /pnpm/);
    writeFileSync(join(b.cwd, ".pi", "settings.json"), settings("project"));
    await b.session.prompt("请安装依赖");
    assert.doesNotMatch(payloads[1], /回复都使用中文|pnpm/);
    assert.deepEqual([...a.errors, ...b.errors], []);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
    b?.close(); a.close();
  }
});

test("Pi SDK：旧库锁忙时不创建空白替代库，释放后自动导入且保留旧原件", async () => {
  const h = await createHarness();
  let upgraded;
  try {
    const proposed = await h.tool("pi_memory_propose").execute("t", { content: "旧项目规范" }, new AbortController().signal);
    const old = readFileSync(join(storeDir(h.cwd), "memory.jsonl"));
    const cwd = join(h.cwd, "upgrade");
    const legacy = join(cwd, ".pi", "pi-compact");
    mkdirSync(legacy, { recursive: true });
    const path = join(legacy, "memory.jsonl");
    writeFileSync(path, old);
    writeFileSync(path + ".lock", "busy");
    upgraded = await createHarness({ cwd });
    upgraded.queue(assistant("好的"), assistant("好的"));
    await upgraded.session.prompt("这个项目默认用 pnpm。");
    assert.ok(!existsSync(join(storeDir(cwd), "memory.jsonl")));
    rmSync(path + ".lock");
    await upgraded.session.prompt("这个项目默认用 pnpm。");
    const events = rows(cwd, "memory");
    assert.equal(events.length, 2);
    assert.equal(events[0].recordId, proposed.details.recordId);
    assert.equal(events[1].prevHash, events[0].hash);
    assert.deepEqual(readFileSync(path), old);
    assert.deepEqual(upgraded.errors, []);
  } finally { upgraded?.close(); h.close(); }
});

test("Pi SDK：workspace 记忆跨同 cwd session 共享，但不同 cwd 隔离", async () => {
  const workspaceA = await createHarness();
  let sessionB;
  let workspaceC;
  const call = (h, name, args) => h.tool(name).execute("workspace-test", args, new AbortController().signal);
  try {
    const created = await call(workspaceA, "pi_memory_propose", {
      content: "实际运行时工作区边界探针",
      scope: "workspace",
    });
    assert.equal(created.details.status, "provisional");

    sessionB = await createHarness({ cwd: workspaceA.cwd });
    const visible = await call(sessionB, "pi_memory_search", { query: "工作区边界探针" });
    assert.equal(visible.details.count, 1);
    assert.match(visible.content[0].text, new RegExp(created.details.recordId));

    workspaceC = await createHarness();
    assert.notEqual(workspaceC.cwd, workspaceA.cwd);
    const isolated = await call(workspaceC, "pi_memory_search", { query: "工作区边界探针" });
    assert.equal(isolated.details.count, 0);
    assert.match(isolated.content[0].text, /未找到匹配记忆/);
  } finally { workspaceC?.close(); sessionB?.close(); workspaceA.close(); }
});

test("Pi SDK：真实工具包装执行记忆隔离、预算、状态查询与禁用检查", async () => {
  const a = await createHarness();
  const call = (h, name, args) => h.tool(name).execute("test", args, new AbortController().signal);
  let b;
  try {
    const local = await call(a, "pi_memory_propose", { content: "会话私有", scope: "session" });
    const shared = await call(a, "pi_memory_propose", { content: "内容".repeat(4000) });
    b = await createHarness({ cwd: a.cwd });
    const hidden = await call(b, "pi_memory_read", { recordId: local.details.recordId });
    assert.equal(hidden.details.count, 0);
    const update = await call(b, "pi_memory_update", { recordId: local.details.recordId, action: "resolve" });
    assert.equal(update.details.count, 0);
    const large = await call(b, "pi_memory_read", { recordId: shared.details.recordId });
    assert.ok(large.content[0].text.length <= 16000);
    assert.equal(JSON.parse(large.content[0].text).nextOffset, 4000);
    await call(a, "pi_memory_update", { recordId: local.details.recordId, action: "resolve" });
    const resolved = await call(a, "pi_memory_search", { status: "resolved" });
    assert.equal(resolved.details.count, 1);
    writeFileSync(join(a.cwd, ".pi", "pi-compact.json"), JSON.stringify({ memory: { enabled: false } }));
    const before = rows(a.cwd, "memory").length;
    for (const name of ["pi_memory_read", "pi_memory_update"]) {
      const result = await call(a, name, { recordId: shared.details.recordId, ...(name.endsWith("update") ? { action: "resolve" } : {}) });
      assert.match(result.content[0].text, /记忆功能已关闭/);
    }
    assert.equal(rows(a.cwd, "memory").length, before);
  } finally { b?.close(); a.close(); }
});
