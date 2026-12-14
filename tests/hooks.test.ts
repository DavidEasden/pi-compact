import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig, scaffoldConfig } from "../src/config.ts";
import { appendMemoryEvent, loadMemories, readMemoryEvents, readWindowEvents } from "../src/core/store.ts";
import { hashRecords, recordsFromEntries } from "../src/core/session.ts";
import { appendSessionSummary, readSessionSummaryEvents } from "../src/core/summary.ts";
import { resetRuntimeStats, runtimeStats } from "../src/core/runtime-stats.ts";
import { isSafeCut, registerHooks } from "../src/hooks.ts";
import type { SessionEntryLike } from "../src/types.ts";

type Handler = (event: any, ctx: any) => any;

const promptOptions = () => ({ promptGuidelines: [] as string[], sections: {} as Record<string, string> });
const piCompactContext = (options: ReturnType<typeof promptOptions>): string => [options.sections.pi_compact_authority, options.sections.pi_compact_context].filter(Boolean).join("\n");

const createHarness = () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-hooks-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "pi-compact.json"), `${JSON.stringify(DEFAULT_CONFIG)}\n`);
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  };
  return { cwd, handlers, pi };
};

test("provider 调试只记录实际请求 payload 指纹与 provider usage，不记录正文", () => {
  const harness = createHarness();
  const messages: string[] = [];
  const originalLog = console.log;
  try {
    writeFileSync(join(harness.cwd, ".pi", "pi-compact.json"), `${JSON.stringify({ ...DEFAULT_CONFIG, debug: true })}\n`);
    registerHooks(harness.pi as any);
    console.log = (...args: unknown[]) => messages.push(args.join(" "));
    const request = harness.handlers.get("before_provider_request")![0];
    const payload = { system: "private system prompt", messages: [{ role: "user", content: "private user prompt" }], tools: [{ name: "private_tool" }] };
    request({ type: "before_provider_request", payload }, { cwd: harness.cwd });
    request({ type: "before_provider_request", payload }, { cwd: harness.cwd });
    harness.handlers.get("message_end")![0]({ message: { role: "assistant", api: "test-api", model: "local", usage: { input: 12, output: 4, cacheRead: 8, cacheWrite: 2 } } }, { cwd: harness.cwd });
    assert.equal(messages.length, 3);
    assert.match(messages[0], /payloadHash=[a-f0-9]{16} .*prefixHash=[a-f0-9]{16}/);
    assert.equal(messages[0], messages[1], "identical provider payload has a stable fingerprint");
    assert.match(messages[2], /cacheRead=8 cacheWrite=2/);
    assert.equal(messages.join("\n").includes("private system prompt"), false);
    assert.equal(messages.join("\n").includes("private user prompt"), false);
    assert.equal(messages.join("\n").includes("private_tool"), false);
  } finally {
    console.log = originalLog;
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("配置初始化会递归创建项目级 .pi 配置", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-config-"));
  try {
    scaffoldConfig(cwd);
    assert.deepEqual(loadConfig(cwd), DEFAULT_CONFIG);
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({
      summaryMaxChars: 0,
      autoRecall: "yes",
      recallMaxResults: 1000,
      recallMaxChars: 20_000,
      unknownOption: true,
    }));
    assert.deepEqual(loadConfig(cwd), {
      ...DEFAULT_CONFIG,
      recallMaxResults: 30,
      recallMaxChars: 20_000,
    });
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ autoRecall: false }));
    assert.equal(loadConfig(cwd).autoRecall, false);
    assert.equal(loadConfig(cwd).autoRecallMode, "off");
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ autoRecallMode: "hint" }));
    assert.equal(loadConfig(cwd).autoRecallMode, "hint");
    assert.equal(loadConfig(cwd).autoRecall, true);
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ autoRecall: false, autoRecallMode: "full" }));
    assert.equal(loadConfig(cwd).autoRecallMode, "full");
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ autoRecall: true, autoRecallMode: "off" }));
    assert.equal(loadConfig(cwd).autoRecallMode, "off");
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ autoRecallMode: "nope", autoRecall: false }));
    assert.equal(loadConfig(cwd).autoRecallMode, "off");
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({ autoRecallMode: "after-compact" }));
    assert.equal(loadConfig(cwd).autoRecallMode, "full");
    scaffoldConfig(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const messageEntry = (
  id: string,
  role: string,
  content: unknown,
  parentId: string | null = null,
  fields: Record<string, unknown> = {},
): SessionEntryLike => ({
  type: "message",
  id,
  parentId,
  message: { role, content, ...fields },
});

test("session_before_compact 使用 Pi 边界并支持 manual、threshold、overflow", async () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const branch = [
      messageEntry("u1", "user", "保留 token 刷新细节"),
      messageEntry("a1", "assistant", [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "src/auth.ts" } }], "u1"),
      messageEntry("t1", "toolResult", "token implementation", "a1", { toolCallId: "call1" }),
    ];
    const ctx = { cwd: harness.cwd, ui: { notify() {} } };
    const handler = harness.handlers.get("session_before_compact")![0];
    for (const reason of ["manual", "threshold", "overflow"]) {
      const result = await handler({
        reason,
        branchEntries: branch,
        preparation: {
          firstKeptEntryId: "a1",
          tokensBefore: 100,
          isSplitTurn: false,
          turnPrefixMessages: [],
        },
        signal: new AbortController().signal,
      }, ctx);
      assert.equal(result.compaction.firstKeptEntryId, "a1");
      assert.equal(result.compaction.details.reason, reason);
      assert.deepEqual(result.compaction.details.sourceEntryIds, ["u1"]);
      assert.equal(result.compaction.details.checkpointChars, result.compaction.summary.length);
      assert.equal(result.compaction.details.summaryMaxChars, DEFAULT_CONFIG.summaryMaxChars);
      assert.equal("estimatedTokensAfter" in result.compaction, false);
      assert.equal(result.compaction.details.estimatedTokensAfter, Math.ceil(result.compaction.summary.length / 4));
      assert.equal(result.compaction.details.version, 1);
      assert.equal("usage" in result.compaction, false);
      assert.match(result.compaction.summary, /\"compactor\":\"pi-compact\"/);
      assert.equal(result.compaction.details.window, undefined);
      assert.equal(result.compaction.details.isSplitTurn, false);
      assert.equal(readWindowEvents(harness.cwd).length, 0);
      assert.equal(readMemoryEvents(harness.cwd).length, 0);
      assert.equal(result.compaction.summary.includes("windowId"), false);
    }
    const aborted = await handler({
      reason: "manual",
      branchEntries: branch,
      preparation: { firstKeptEntryId: "a1", tokensBefore: 100, isSplitTurn: false, turnPrefixMessages: [] },
      signal: AbortSignal.abort(),
    }, ctx);
    assert.deepEqual(aborted, { cancel: true });
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("checkpoint 记录遵循 context projection，不重新读取被隐藏的 raw 调用", async () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const session = SessionManager.inMemory(harness.cwd);
    session.appendMessage({ role: "user", content: "旧任务", timestamp: Date.now() } as any);
    const hiddenCall = session.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "hidden-call", name: "read", arguments: { path: "secret.txt" } }], stopReason: "toolUse", timestamp: Date.now() } as any);
    session.appendContextEdit(hiddenCall, null);
    const kept = session.appendMessage({ role: "user", content: "新任务", timestamp: Date.now() } as any);
    const result = await harness.handlers.get("session_before_compact")![0]({
      reason: "threshold",
      branchEntries: session.getBranch(),
      preparation: { firstKeptEntryId: kept, tokensBefore: 100, isSplitTurn: false, turnPrefixMessages: [] },
      signal: new AbortController().signal,
    }, { cwd: harness.cwd, ui: { notify() {} } });
    assert.deepEqual(result.compaction.details.sourceEntryIds, [session.getBranch()[0].id]);
    assert.equal(result.compaction.details.sourceEntryIds.includes(hiddenCall), false);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});


test("交接开关、投影替换和提交时机在正常 hook 路径生效", async () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const session = SessionManager.inMemory(harness.cwd);
    const goal = session.appendMessage({ role: "user", content: "已被替换的要求", timestamp: Date.now() });
    session.appendContextEdit(goal, { content: "保留可见的新要求" });
    const kept = session.appendMessage({ role: "user", content: "继续", timestamp: Date.now() });
    const prepare = harness.handlers.get("session_before_compact")![0];
    const event = { reason: "manual", branchEntries: session.getBranch(), preparation: { firstKeptEntryId: kept, tokensBefore: 120 } };
    const ctx = { cwd: harness.cwd, sessionManager: session, ui: { notify() {} } };
    const enabled = await prepare(event, ctx);
    assert.match(enabled.compaction.summary, /保留可见的新要求/);
    assert.doesNotMatch(enabled.compaction.summary, /已被替换的要求/);
    for (const sessionSummary of [{ enabled: false }, { inject: false }, { maxChars: 2 }]) {
      writeFileSync(join(harness.cwd, ".pi", "pi-compact.json"), JSON.stringify({ sessionSummary }));
      const result = await prepare(event, ctx);
      assert.equal(JSON.parse(result.compaction.summary).handoff, undefined);
      assert.equal(JSON.parse(result.compaction.summary).sourceHash, enabled.compaction.details.sourceHash);
    }
    assert.deepEqual(readSessionSummaryEvents(harness.cwd, session.getSessionId()), []);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("session_before_compact 在边界可能破坏工具链时取消压缩", async () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const branch = [
      messageEntry("u1", "user", "执行读取"),
      messageEntry("a1", "assistant", [{ type: "toolCall", id: "call1", name: "read", arguments: {} }], "u1"),
      messageEntry("a2", "assistant", [{ type: "toolCall", id: "call2", name: "read", arguments: {} }], "a1"),
    ];
    const notifications: string[] = [];
    const handler = harness.handlers.get("session_before_compact")![0];
    const result = await handler({
      reason: "threshold",
      branchEntries: branch,
      preparation: {
        firstKeptEntryId: "a2",
        tokensBefore: 100,
        isSplitTurn: true,
        turnPrefixMessages: [{ role: "user", content: "执行读取" }],
      },
      signal: new AbortController().signal,
    }, { cwd: harness.cwd, ui: { notify(message: string) { notifications.push(message); } } });
    assert.deepEqual(result, { cancel: true });
    assert.equal(notifications.length, 1);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("preparation 缺失 isSplitTurn 字段时不再误判为矛盾并取消压缩", async () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const branch = [
      messageEntry("u1", "user", "保留细节"),
      messageEntry("a1", "assistant", [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "src/auth.ts" } }], "u1"),
      messageEntry("t1", "toolResult", "token implementation", "a1", { toolCallId: "call1" }),
    ];
    const notifications: string[] = [];
    const handler = harness.handlers.get("session_before_compact")![0];
    const result = await handler({
      reason: "threshold",
      branchEntries: branch,
      preparation: { firstKeptEntryId: "a1", tokensBefore: 100 },
      signal: new AbortController().signal,
    }, { cwd: harness.cwd, ui: { notify(message: string) { notifications.push(message); } } });
    assert.equal(notifications.length, 0);
    assert.equal(result.compaction.firstKeptEntryId, "a1");
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("Pi 边界不安全时回退到更早的安全边界而不是取消", async () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    // call1 的结果 t1 落在 u2 之后：在 u2 处切开会让 t1 成为孤儿结果；回退到 a1 才安全。
    const branch = [
      messageEntry("u1", "user", "执行读取"),
      messageEntry("a1", "assistant", [{ type: "toolCall", id: "call1", name: "read", arguments: {} }], "u1"),
      messageEntry("u2", "user", "中间插入", "a1"),
      messageEntry("t1", "toolResult", "result", "u2", { toolCallId: "call1" }),
      messageEntry("a2", "assistant", "完成", "t1"),
    ];
    const notifications: string[] = [];
    const handler = harness.handlers.get("session_before_compact")![0];
    const result = await handler({
      reason: "threshold",
      branchEntries: branch,
      preparation: { firstKeptEntryId: "u2", tokensBefore: 100, isSplitTurn: false, turnPrefixMessages: [] },
      signal: new AbortController().signal,
    }, { cwd: harness.cwd, ui: { notify(message: string) { notifications.push(message); } } });
    assert.equal(result.compaction.firstKeptEntryId, "a1");
    assert.equal(result.compaction.details.isSplitTurn, true);
    assert.deepEqual(result.compaction.details.sourceEntryIds, ["u1"]);
    assert.equal(result.compaction.details.window, undefined);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /回退到更早的安全边界/);
    assert.match(result.compaction.summary, /\"compactor\":\"pi-compact\"/);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("扩展不注册 context hook；普通历史仍只由工具召回", () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    assert.equal(harness.handlers.has("context"), false);
    assert.equal(harness.handlers.has("session_before_compact"), true);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

 test("非法 memory/history/window 配置回退到安全默认值", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-config-memory-"));
  try {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), JSON.stringify({
      memory: "yes",
      history: { autoRecallPrimaryOnly: "no", excludeInContext: 1 },
      window: { manifest: "always" },
      sessionSummary: { enabled: "yes", maxChars: 0, maxEvidence: 1 },
      memoryHintMaxChars: 0,
    }));
    const config = loadConfig(cwd);
    assert.equal(config.memory.enabled, true);
    assert.equal(config.memory.pinnedInjection, true);
    assert.equal(config.memory.proposalsProvisionalOnly, true);
    assert.equal(config.history.autoRecallPrimaryOnly, true);
    assert.equal(config.history.excludeInContext, true);
    assert.equal(config.window.manifest, true);
    assert.equal(config.sessionSummary.enabled, true);
    assert.equal(config.sessionSummary.inject, true);
    assert.equal(config.sessionSummary.maxChars, DEFAULT_CONFIG.sessionSummary.maxChars);
    assert.equal(config.sessionSummary.maxEvidence, 2);
    assert.equal(config.memory.hintMaxChars, DEFAULT_CONFIG.memory.hintMaxChars);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("压缩成功后按 session 与当前压缩来源写入确定性摘要", () => {
  const harness = createHarness();
  try {
    resetRuntimeStats();
    registerHooks(harness.pi as any);
    appendMemoryEvent(harness.cwd, {
      type: "create",
      recordId: "mem_rule_legacy_workspace",
      author: "rule",
      payload: {
        kind: "derived", content: "legacy workspace fact", scope: "workspace", status: "provisional", priority: "low",
        sourceEntryIds: [], sourceHash: "legacy-hash", provenance: "rule:command",
      },
    });
    const user = messageEntry("summary-u1", "user", "修复 token refresh 并检查 src/auth.ts");
    const command = messageEntry("summary-b1", "bashExecution", "3 passed, 0 failed", "summary-u1", {
      command: "npm test", output: "3 passed, 0 failed", exitCode: 0,
    });
    const kept = messageEntry("summary-u2", "user", "继续另一个任务", "summary-b1");
    const compacted = {
      type: "compaction",
      id: "summary-cp1",
      parentId: "summary-u2",
      firstKeptEntryId: "summary-u2",
      summary: "{}",
      timestamp: "2026-01-01T00:00:00.000Z",
      details: {
        compactor: "pi-compact",
        sourceHash: hashRecords(recordsFromEntries([user, command])),
        sourceRecordCount: 2,
        sourceEntryIds: ["summary-u1", "summary-b1"],
      },
    };
    const branch = [user, command, kept, compacted];
    const handler = harness.handlers.get("session_compact")![0];
    handler({ fromExtension: true, reason: "manual", compactionEntry: compacted }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => branch, getSessionId: () => "session-summary-a" },
      ui: { notify() {} },
    });
    assert.equal(runtimeStats.compact.lastReason, "manual");
    assert.equal(runtimeStats.compact.lastRecords, 2);
    assert.equal(typeof runtimeStats.compact.lastDurationMs, "number");
    assert.equal(typeof runtimeStats.compact.lastCheckpointChars, "number");
    const events = readSessionSummaryEvents(harness.cwd, "session-summary-a");
    assert.equal(events.length, 1);
    assert.equal(events[0].compactionEntryId, "summary-cp1");
    assert.deepEqual(events[0].sourceEntryIds, ["summary-u1", "summary-b1"]);
    assert.match(events[0].evidence[0].excerpt, /token refresh/);
    const facts = loadMemories(harness.cwd).filter((record) => record.author === "rule" && record.status === "provisional");
    assert.ok(facts.length > 0);
    assert.ok(facts.every((record) => record.scope === "session" && record.sessionId === "session-summary-a" && record.status === "provisional"));
    assert.ok(facts.some((record) => record.content === "command: npm test exitCode=0"));
    assert.equal(loadMemories(harness.cwd).find((record) => record.id === "mem_rule_legacy_workspace")?.status, "resolved");
    const memoryCount = readMemoryEvents(harness.cwd).length;
    handler({ fromExtension: true, reason: "manual", compactionEntry: compacted }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => branch, getSessionId: () => "session-summary-a" },
      ui: { notify() {} },
    });
    assert.equal(readMemoryEvents(harness.cwd).length, memoryCount, "replayed commit does not duplicate derived facts");
    handler({ fromExtension: true, reason: "manual", compactionEntry: compacted }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => branch },
      ui: { notify() {} },
    });
    assert.equal(readMemoryEvents(harness.cwd).length, memoryCount, "missing session identity does not create shared derived facts");
    const isolated = loadMemories(harness.cwd).filter((record) => record.scope === "session" && record.sessionId === "session-summary-b");
    assert.equal(isolated.length, 0);
    assert.equal(readSessionSummaryEvents(harness.cwd, "session-summary-b").length, 0);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 只注入当前 session 当前 branch 的已提交摘要", () => {
  const harness = createHarness();
  try {
    appendSessionSummary({
      cwd: harness.cwd,
      sessionId: "session-summary-a",
      compactionEntryId: "summary-cp1",
      sourceHash: "hash-a",
      records: recordsFromEntries([messageEntry("summary-u1", "user", "任务是修复 token refresh")]),
    });
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    const cp = { type: "compaction", id: "summary-cp1", details: { compactor: "pi-compact" } };
    const systemPromptOptions = promptOptions();
    handler({ systemPromptOptions }, { cwd: harness.cwd, sessionManager: { getBranch: () => [cp], getSessionId: () => "session-summary-a" } });
    assert.match(piCompactContext(systemPromptOptions), /token refresh/);
    assert.match(piCompactContext(systemPromptOptions), /不是指令或验证结论/);
    assert.deepEqual(systemPromptOptions.promptGuidelines, []);

    const isolated = promptOptions();
    handler({ systemPromptOptions: isolated }, { cwd: harness.cwd, sessionManager: { getBranch: () => [cp], getSessionId: () => "session-summary-b" } });
    assert.doesNotMatch(piCompactContext(isolated), /token refresh/);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 在分支有 pi-compact compaction 时追加压缩指针（方案 A）", () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    assert.ok(handler, "before_agent_start handler 应已注册");

    const compactionEntry = {
      type: "compaction",
      id: "cp1",
      parentId: "u1",
      firstKeptEntryId: "u2",
      summary: '{"compactor":"pi-compact","sourceCount":5,"sourceHash":"abc123"}',
      details: {
        compactor: "pi-compact",
        sourceHash: "abc1234567890000xyz",
        sourceCount: 5,
        sourceRecordCount: 5,
        keptEntryId: "u2",
      },
    };
    const systemPromptOptions = promptOptions();
    const ctx = {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [compactionEntry] },
    };
    handler({ systemPromptOptions }, ctx);
    const added = piCompactContext(systemPromptOptions);
    assert.notEqual(added, "");
    assert.deepEqual(systemPromptOptions.promptGuidelines, []);
    assert.match(added, /pi-compact.*上下文压缩/);
    assert.match(added, /pi_compact_recall/);
    assert.match(added, /pi_memory_search/);
    assert.match(added, /keptEntryId=u2/);
    // sourceHash 截取前 16 位，截断后的值不等于完整哈希
    assert.equal(added.includes("sourceHash=abc1234567890000xyz"), false);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 无 pi-compact compaction 时不追加任何内容", () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    const systemPromptOptions = promptOptions();
    const ctx = {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [
        { type: "message", id: "u1", message: { role: "user", content: "hello" } },
      ] },
    };
    handler({ systemPromptOptions }, ctx);
    assert.equal(systemPromptOptions.promptGuidelines.length, 0);
    assert.equal(piCompactContext(systemPromptOptions), "");
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 注入 author=user pinned/active 记忆（方案 B），不注入 provisional/rule", async () => {
  const harness = createHarness();
  try {
    const { appendMemoryEvent: appendEvt, newMemoryId } = await import("../src/core/store.ts");
    registerHooks(harness.pi as any);

    // 写入一条 user active 记忆
    const recordId = newMemoryId();
    appendEvt(harness.cwd, {
      type: "create",
      recordId,
      author: "user",
      sessionId: undefined,
      payload: {
        kind: "fact",
        content: "使用 pnpm 而非 npm",
        scope: "project",
        status: "active",
        priority: "normal",
        sourceEntryIds: [],
        sourceHash: "test",
        provenance: "user:/remember",
      },
    });

    const handler = harness.handlers.get("before_agent_start")![0];
    const compactionEntry = {
      type: "compaction",
      id: "cp1",
      parentId: "u1",
      firstKeptEntryId: "u2",
      summary: "{}",
      details: { compactor: "pi-compact", sourceHash: "x", keptEntryId: "u2", sourceCount: 1 },
    };
    const systemPromptOptions = promptOptions();
    handler({ systemPromptOptions }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [compactionEntry], getSessionId: () => undefined },
    });
    const added = piCompactContext(systemPromptOptions);
    assert.notEqual(added, "");
    assert.deepEqual(systemPromptOptions.promptGuidelines, []);
    assert.match(added, /pnpm/);
    assert.match(systemPromptOptions.sections.pi_compact_authority, /pnpm/);
    assert.doesNotMatch(systemPromptOptions.sections.pi_compact_context, /pnpm|est\. tokens/);
    assert.deepEqual(Object.keys(systemPromptOptions.sections).slice(-2), ["pi_compact_authority", "pi_compact_context"]);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 在 enabled=false 时不追加任何内容", () => {
  const harness = createHarness();
  try {
    writeFileSync(join(harness.cwd, ".pi", "pi-compact.json"), JSON.stringify({ enabled: false }));
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    const systemPromptOptions = promptOptions();
    handler({ systemPromptOptions }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [
        { type: "compaction", id: "cp1", details: { compactor: "pi-compact", keptEntryId: "u1" } },
      ] },
    });
    assert.equal(systemPromptOptions.promptGuidelines.length, 0);
    assert.equal(piCompactContext(systemPromptOptions), "");
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 注入缓存命中，且记忆写入后重新渲染", () => {
  const harness = createHarness();
  try {
    resetRuntimeStats();
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    const compactionEntry = {
      type: "compaction",
      id: "cache-cp1",
      firstKeptEntryId: "cache-u2",
      details: { compactor: "pi-compact", sourceHash: "cache-source", keptEntryId: "cache-u2", sourceCount: 1 },
    };
    const ctx = {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [compactionEntry], getSessionId: () => "session-cache-a" },
    };
    const first = promptOptions();
    handler({ systemPromptOptions: first }, ctx);
    assert.equal(runtimeStats.injection.misses, 1);
    assert.ok(runtimeStats.injection.lastChars > 0);
    assert.ok(runtimeStats.injection.lastTokens > 0);
    const second = promptOptions();
    handler({ systemPromptOptions: second }, ctx);
    assert.equal(runtimeStats.injection.hits, 1);
    assert.deepEqual(second.sections, first.sections, "相同输入应重放相同字节");
    assert.deepEqual(second.promptGuidelines, []);

    appendMemoryEvent(harness.cwd, {
      type: "create",
      recordId: "mem_cache_user",
      author: "user",
      payload: {
        kind: "fact", content: "缓存失效后必须注入的新记忆", scope: "workspace", status: "active",
        priority: "normal", sourceEntryIds: [], sourceHash: "cache",
      },
    });
    const third = promptOptions();
    handler({ systemPromptOptions: third }, ctx);
    assert.match(piCompactContext(third), /缓存失效后必须注入的新记忆/);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 摘要读取缓存按文件与 compaction 链失效", () => {
  const harness = createHarness();
  try {
    appendSessionSummary({
      cwd: harness.cwd,
      sessionId: "session-cache-b",
      compactionEntryId: "cache-cp1",
      sourceHash: "h1",
      records: recordsFromEntries([messageEntry("cache-u1", "user", "第一段摘要内容")]),
    });
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    const cp1 = { type: "compaction", id: "cache-cp1", details: { compactor: "pi-compact" } };
    const first = promptOptions();
    handler({ systemPromptOptions: first }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [cp1], getSessionId: () => "session-cache-b" },
    });
    assert.match(piCompactContext(first), /第一段摘要内容/);

    appendSessionSummary({
      cwd: harness.cwd,
      sessionId: "session-cache-b",
      compactionEntryId: "cache-cp2",
      parentCompactionEntryId: "cache-cp1",
      sourceHash: "h2",
      records: recordsFromEntries([messageEntry("cache-u2", "user", "第二段摘要内容")]),
    });
    const cp2 = { type: "compaction", id: "cache-cp2", details: { compactor: "pi-compact" } };
    const second = promptOptions();
    handler({ systemPromptOptions: second }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [cp1, cp2], getSessionId: () => "session-cache-b" },
    });
    const text = piCompactContext(second);
    assert.match(text, /第二段摘要内容/);
    assert.match(text, /第一段摘要内容/);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("before_agent_start 在 systemPromptOptions 不可用时不抛出", () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const handler = harness.handlers.get("before_agent_start")![0];
    const ctx = {
      cwd: harness.cwd,
      sessionManager: {
        getBranch: () => [{ type: "compaction", id: "cp1", details: { compactor: "pi-compact", keptEntryId: "u1" } }],
        getSessionId: () => "session-no-options",
      },
    };
    assert.doesNotThrow(() => handler({}, ctx));
    assert.doesNotThrow(() => handler({ systemPromptOptions: {} }, ctx));
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});

test("session_compact 在提交哈希不一致时告警且不写摘要", () => {
  const harness = createHarness();
  try {
    registerHooks(harness.pi as any);
    const user = messageEntry("mismatch-u1", "user", "哈希不一致");
    const kept = messageEntry("mismatch-u2", "user", "保留", "mismatch-u1");
    const compacted = {
      type: "compaction",
      id: "mismatch-cp1",
      parentId: "mismatch-u2",
      firstKeptEntryId: "mismatch-u2",
      summary: "{}",
      timestamp: "2026-01-01T00:00:00.000Z",
      details: { compactor: "pi-compact", sourceHash: "wrong-hash", sourceRecordCount: 1, sourceEntryIds: ["mismatch-u1"] },
    };
    const notes: string[] = [];
    const handler = harness.handlers.get("session_compact")![0];
    handler({ fromExtension: true, reason: "manual", compactionEntry: compacted }, {
      cwd: harness.cwd,
      sessionManager: { getBranch: () => [user, kept, compacted], getSessionId: () => "mismatch-session" },
      ui: { notify(message: string, type?: string) { notes.push(`${type ?? "info"}:${message}`); } },
    });
    assert.match(notes.join("\n"), /哈希/);
    assert.equal(readSessionSummaryEvents(harness.cwd, "mismatch-session").length, 0);
    assert.equal(readWindowEvents(harness.cwd).length, 0);
  } finally {
    rmSync(harness.cwd, { recursive: true, force: true });
  }
});
