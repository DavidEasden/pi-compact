import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { deriveFacts, planDerivedEvents } from "../src/core/derive.ts";
import { collectMemoryGarbage } from "../src/core/memory-gc.ts";
import { MEMORY_TOOL_MAX_CHARS } from "../src/core/memory-output.ts";
import { boundSourceEntryIds, MEMORY_MAX_CONTENT_CHARS, MEMORY_MAX_SOURCE_ENTRY_IDS } from "../src/core/memory-policy.ts";
import { projectMemories } from "../src/core/projector.ts";
import { recordsFromEntries } from "../src/core/session.ts";
import {
  appendMemoryEvent,
  appendMemoryEvents,
  appendWindowEvent,
  hashMemoryEvent,
  hashWindowEvent,
  loadMemories,
  memoryLogPath,
  readMemoryEvents,
  readWindowEvents,
  windowLogPath,
} from "../src/core/store.ts";
import { buildWindowManifest, persistWindowManifest } from "../src/core/window.ts";
import { renderWorkingHint } from "../src/core/working.ts";
import { registerHooks } from "../src/hooks.ts";
import { registerMemory } from "../src/memory.ts";
import type { MemoryEvent, MemoryRecord, SessionEntryLike, WindowManifest } from "../src/types.ts";

const tempCwd = (): string => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-memory-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "pi-compact.json"), `${JSON.stringify(DEFAULT_CONFIG)}\n`);
  return cwd;
};

const event = (overrides: Partial<MemoryEvent> & Pick<MemoryEvent, "type" | "recordId" | "payload">): MemoryEvent => ({
  seq: 1,
  ts: "2024-01-01T00:00:00.000Z",
  prevHash: "",
  hash: "test",
  author: "user",
  ...overrides,
});

const createPayload = (content: string, status: "provisional" | "active" = "active") => ({
  kind: "fact" as const,
  content,
  scope: "project" as const,
  status,
  priority: "normal" as const,
  sourceEntryIds: [] as string[],
  sourceHash: content,
});

/** 非空物理行数：验证拒绝追加后日志不再新增任何内容。 */
const lineCount = (path: string): number => readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).length;

test("事件重放是确定性的，重复 seq 不会覆盖首次事件", () => {
  const events: MemoryEvent[] = [
    event({ seq: 1, recordId: "mem_a", type: "create", payload: createPayload("first") }),
    event({ seq: 1, recordId: "mem_b", type: "create", payload: createPayload("duplicate-seq") }),
    event({ seq: 2, ts: "2024-01-01T00:00:01.000Z", recordId: "mem_a", type: "create", payload: createPayload("overwrite") }),
    event({ seq: 3, ts: "2024-01-01T00:00:02.000Z", recordId: "mem_c", type: "create", payload: createPayload("third") }),
  ];
  const first = projectMemories(events);
  const second = projectMemories(events);
  assert.deepEqual(first.map((record) => ({ id: record.id, content: record.content, status: record.status })), second.map((record) => ({ id: record.id, content: record.content, status: record.status })));
  const shuffled = projectMemories([
    event({ seq: 3, ts: "2024-01-01T00:00:02.000Z", recordId: "mem_c", type: "create", payload: createPayload("third") }),
    event({ seq: 1, recordId: "mem_a", type: "create", payload: createPayload("first") }),
  ]);
  assert.equal(shuffled.map((record) => record.id).sort().join(","), "mem_a,mem_c");
  assert.equal(first.find((record) => record.id === "mem_a")?.content, "first");
  assert.equal(first.some((record) => record.id === "mem_b"), false);
  assert.equal(first.find((record) => record.id === "mem_c")?.content, "third");
});

test("projector 拒绝 model/rule 创建 active 或 pin 权威记忆", () => {
  const records = projectMemories([
    event({ seq: 1, author: "model", recordId: "model-active", type: "create", payload: createPayload("模型伪造的 active", "active") }),
    event({ seq: 2, author: "rule", recordId: "rule-active", type: "create", payload: createPayload("规则伪造的 active", "active") }),
    event({ seq: 3, author: "model", recordId: "model-provisional", type: "create", payload: createPayload("模型 provisional", "provisional") }),
    event({ seq: 4, author: "model", recordId: "model-provisional", type: "pin", payload: {} }),
  ]);
  assert.equal(records.some((record) => record.id === "model-active"), false);
  assert.equal(records.some((record) => record.id === "rule-active"), false);
  const provisional = records.find((record) => record.id === "model-provisional");
  assert.equal(provisional?.status, "provisional");
  assert.equal(provisional?.pinned, false);
});

test("supersede 与 pin 建立版本关系，且不会改写已终结记录", () => {
  const events: MemoryEvent[] = [
    event({ seq: 1, recordId: "mem_old", type: "create", payload: createPayload("v1") }),
    event({ seq: 2, ts: "2024-01-01T00:00:01.000Z", recordId: "mem_old", type: "pin", payload: {} }),
    event({
      seq: 3,
      ts: "2024-01-01T00:00:02.000Z",
      recordId: "mem_old",
      type: "supersede",
      payload: { newRecordId: "mem_new", content: "v2", status: "active", sourceHash: "v2" },
    }),
    event({ seq: 4, ts: "2024-01-01T00:00:03.000Z", recordId: "mem_new", type: "pin", payload: {} }),
    event({ seq: 5, ts: "2024-01-01T00:00:04.000Z", recordId: "mem_old", type: "pin", payload: {} }),
    event({ seq: 6, ts: "2024-01-01T00:00:05.000Z", recordId: "mem_old", type: "resolve", payload: {} }),
  ];
  const records = projectMemories(events);
  const old = records.find((record) => record.id === "mem_old")!;
  const next = records.find((record) => record.id === "mem_new")!;
  assert.equal(old.status, "superseded");
  assert.equal(old.supersededBy, "mem_new");
  assert.equal(old.pinned, false);
  assert.equal(next.status, "pinned");
  assert.equal(next.supersedes, "mem_old");
  assert.equal(next.version, 2);
  assert.equal(next.content, "v2");
});

test("重启后从日志重建：EOF 半行可容忍追加，断链后拒绝追加", () => {
  const cwd = tempCwd();
  try {
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_ok1", author: "user", payload: createPayload("alpha") });
    appendMemoryEvent(cwd, { type: "pin", recordId: "mem_ok1", author: "user", payload: {} });
    appendFileSync(memoryLogPath(cwd), "{\"seq\":99,\"partial");
    // EOF 半行不可解析，不计入可解析行：追加仍允许，seal 后新事件可被重建。
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_ok2", author: "user", payload: createPayload("beta") });
    const rebuilt = loadMemories(cwd);
    assert.deepEqual(rebuilt.map((record) => record.id).sort(), ["mem_ok1", "mem_ok2"]);
    assert.equal(rebuilt.find((record) => record.id === "mem_ok1")?.status, "pinned");
    assert.equal(readFileSync(memoryLogPath(cwd), "utf8").includes("partial"), true);

    appendFileSync(memoryLogPath(cwd), `${JSON.stringify({ seq: 50, ts: "t", type: "create", recordId: "mem_bad", prevHash: "", hash: "nope", author: "user", payload: createPayload("bad") })}\n`);
    // 断链之后追加被拒绝：抛出明确错误，不产生任何新物理事件。
    const before = lineCount(memoryLogPath(cwd));
    assert.throws(
      () => appendMemoryEvent(cwd, { type: "create", recordId: "mem_ok3", author: "user", payload: createPayload("gamma") }),
      /可信前缀之后存在不接受的事件.*已拒绝追加.*人工修复/,
    );
    assert.equal(lineCount(memoryLogPath(cwd)), before);
    assert.equal(readFileSync(memoryLogPath(cwd), "utf8").includes("mem_ok3"), false);
    const again = loadMemories(cwd);
    assert.deepEqual(again.map((record) => record.id).sort(), ["mem_ok1", "mem_ok2"]);
    assert.equal(again.find((record) => record.id === "mem_ok1")?.status, "pinned");
    assert.equal(readMemoryEvents(cwd).every((item) => item.hash.length === 64), true);
    assert.equal(readFileSync(memoryLogPath(cwd), "utf8").includes("partial"), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("跨进程并发写入被文件锁串行化，memory/window seq 连续无丢失", async () => {
  const cwd = tempCwd();
  try {
    const storeUrl = new URL("../src/core/store.ts", import.meta.url).href;
    const scriptPath = join(cwd, "worker.ts");
    writeFileSync(scriptPath, `import { appendMemoryEvent, appendWindowEvent } from ${JSON.stringify(storeUrl)};
const cwd = process.argv[2];
const worker = process.argv[3] ?? "0";
for (let index = 0; index < 10; index++) {
  appendMemoryEvent(cwd, { type: "create", recordId: \`mem_w\${worker}_\${index}\`, author: "user", payload: { kind: "fact", content: \`w\${worker}-\${index}\`, scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: \`w\${worker}-\${index}\` } });
  appendWindowEvent(cwd, { windowId: \`win_w\${worker}_\${index}\`, keptEntryId: "k", sourceCount: 1, sourceHash: "s", previousHash: "", sourceEntryIds: ["e"], reason: "manual", isSplitTurn: false, createdAt: new Date().toISOString(), sessionId: "s" });
}
`);
    const projectRoot = fileURLToPath(new URL("..", import.meta.url));
    const children = [0, 1, 2, 3].map((worker) => spawn(process.execPath, ["--import", "tsx", scriptPath, cwd, String(worker)], { cwd: projectRoot, stdio: ["ignore", "pipe", "pipe"] }));
    const codes = await Promise.all(children.map((child) => new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)))));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    const events = readMemoryEvents(cwd);
    assert.equal(events.length, 40);
    assert.deepEqual(events.map((item) => item.seq), Array.from({ length: 40 }, (_, index) => index + 1));
    assert.equal(new Set(events.map((item) => item.recordId)).size, 40);
    const windows = readWindowEvents(cwd);
    assert.equal(windows.length, 40);
    assert.deepEqual(windows.map((item) => item.seq), Array.from({ length: 40 }, (_, index) => index + 1));
    assert.equal(existsSync(`${memoryLogPath(cwd)}.lock`), false);
    assert.equal(existsSync(`${windowLogPath(cwd)}.lock`), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("锁超时明确报错，死亡进程锁可恢复；无效 metadata 需人工清理", async () => {
  const cwd = tempCwd();
  const lockPath = `${memoryLogPath(cwd)}.lock`;
  try {
    mkdirSync(join(cwd, ".pi", "pi-compact"), { recursive: true });
    const previous = process.env.PI_COMPACT_LOCK_TIMEOUT_MS;
    process.env.PI_COMPACT_LOCK_TIMEOUT_MS = "200";
    try {
      writeFileSync(lockPath, "not-json\n");
      assert.throws(
        () => appendMemoryEvent(cwd, { type: "create", recordId: "mem_blocked", author: "user", payload: createPayload("blocked") }),
        /所有者 metadata 无法验证或锁仍被持有.*本次写入未完成/,
      );
      assert.equal(existsSync(lockPath), true);
      assert.equal(existsSync(memoryLogPath(cwd)), false);
      unlinkSync(lockPath);
      appendMemoryEvent(cwd, { type: "create", recordId: "mem_a", author: "user", payload: createPayload("alpha") });
      assert.equal(existsSync(lockPath), false);
    } finally {
      if (previous === undefined) delete process.env.PI_COMPACT_LOCK_TIMEOUT_MS;
      else process.env.PI_COMPACT_LOCK_TIMEOUT_MS = previous;
    }

    // 活进程持有的锁：有限超时后抛出明确错误，不静默丢失写入，也不按年龄回收。
    const holder = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve) => holder.stdout.on("data", () => resolve()));
    try {
      writeFileSync(lockPath, `${JSON.stringify({ pid: holder.pid, token: "other-holder", ts: Date.now() })}\n`);
      process.env.PI_COMPACT_LOCK_TIMEOUT_MS = "200";
      try {
        assert.throws(
          () => appendMemoryEvent(cwd, { type: "create", recordId: "mem_b", author: "user", payload: createPayload("beta") }),
          /获取日志锁超时.*所有者 metadata 无法验证或锁仍被持有/,
        );
      } finally {
        if (previous === undefined) delete process.env.PI_COMPACT_LOCK_TIMEOUT_MS;
        else process.env.PI_COMPACT_LOCK_TIMEOUT_MS = previous;
      }
      // 持有进程死亡后锁自动回收，后续写入恢复。
      holder.kill();
      await new Promise<void>((resolve) => holder.on("exit", () => resolve()));
      appendMemoryEvent(cwd, { type: "create", recordId: "mem_c", author: "user", payload: createPayload("gamma") });
      assert.equal(existsSync(lockPath), false);
      assert.deepEqual(readMemoryEvents(cwd).map((item) => item.recordId), ["mem_a", "mem_c"]);
    } finally {
      holder.kill();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("memory 断链/跳号/重复 seq 后拒绝追加，只保留可信前缀", () => {
  const cwd = tempCwd();
  try {
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_a", author: "user", payload: createPayload("a") });
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_b", author: "user", payload: createPayload("b") });
    // 单条 hash 自洽但 prevHash 断链：从该事件起停止接收，且追加被拒绝。
    const broken = event({ seq: 3, recordId: "mem_c", type: "create", payload: createPayload("c"), prevHash: "0".repeat(64) });
    broken.hash = hashMemoryEvent(broken);
    appendFileSync(memoryLogPath(cwd), `${JSON.stringify(broken)}\n`);
    const before = lineCount(memoryLogPath(cwd));
    assert.throws(
      () => appendMemoryEvent(cwd, { type: "create", recordId: "mem_d", author: "user", payload: createPayload("d") }),
      /可信前缀之后存在不接受的事件.*已拒绝追加.*人工修复/,
    );
    assert.equal(lineCount(memoryLogPath(cwd)), before);
    assert.equal(readFileSync(memoryLogPath(cwd), "utf8").includes("mem_d"), false);
    assert.deepEqual(readMemoryEvents(cwd).map((item) => item.recordId), ["mem_a", "mem_b"]);
    assert.deepEqual(loadMemories(cwd).map((record) => record.id).sort(), ["mem_a", "mem_b"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }

  const skipCwd = tempCwd();
  try {
    appendMemoryEvent(skipCwd, { type: "create", recordId: "mem_a", author: "user", payload: createPayload("a") });
    const skipped = event({ seq: 3, recordId: "mem_x", type: "create", payload: createPayload("x"), prevHash: readMemoryEvents(skipCwd)[0].hash });
    skipped.hash = hashMemoryEvent(skipped);
    appendFileSync(memoryLogPath(skipCwd), `${JSON.stringify(skipped)}\n`);
    assert.equal(readMemoryEvents(skipCwd).length, 1);
    const before = lineCount(memoryLogPath(skipCwd));
    assert.throws(
      () => appendMemoryEvent(skipCwd, { type: "create", recordId: "mem_y", author: "user", payload: createPayload("y") }),
      /已拒绝追加/,
    );
    assert.equal(lineCount(memoryLogPath(skipCwd)), before);
  } finally {
    rmSync(skipCwd, { recursive: true, force: true });
  }

  const dupCwd = tempCwd();
  try {
    appendMemoryEvent(dupCwd, { type: "create", recordId: "mem_a", author: "user", payload: createPayload("a") });
    const duplicated = event({ seq: 1, recordId: "mem_dup", type: "create", payload: createPayload("dup"), prevHash: "" });
    duplicated.hash = hashMemoryEvent(duplicated);
    appendFileSync(memoryLogPath(dupCwd), `${JSON.stringify(duplicated)}\n`);
    assert.equal(readMemoryEvents(dupCwd).length, 1);
    const before = lineCount(memoryLogPath(dupCwd));
    assert.throws(
      () => appendMemoryEvent(dupCwd, { type: "create", recordId: "mem_z", author: "user", payload: createPayload("z") }),
      /已拒绝追加/,
    );
    assert.equal(lineCount(memoryLogPath(dupCwd)), before);
  } finally {
    rmSync(dupCwd, { recursive: true, force: true });
  }
});

const windowManifest = (index: number): WindowManifest => ({
  windowId: `win_${index}`,
  keptEntryId: `k${index}`,
  sourceCount: 1,
  sourceHash: `hash-${index}`,
  previousHash: "",
  sourceEntryIds: [`e${index}`],
  reason: "manual",
  isSplitTurn: false,
  createdAt: `2024-01-01T00:00:0${index}.000Z`,
  sessionId: "s1",
});

test("window 断链后拒绝追加，只保留可信前缀", () => {
  const cwd = tempCwd();
  try {
    appendWindowEvent(cwd, windowManifest(1));
    appendWindowEvent(cwd, windowManifest(2));
    const broken = {
      seq: 3,
      ts: "2024-01-01T00:00:03.000Z",
      type: "open" as const,
      windowId: "win_bad",
      keptEntryId: "k",
      sourceCount: 1,
      sourceHash: "s",
      previousHash: "",
      sourceEntryIds: ["e"],
      reason: "manual" as const,
      isSplitTurn: false,
      prevHash: "f".repeat(64),
      hash: "",
    };
    broken.hash = hashWindowEvent(broken);
    appendFileSync(windowLogPath(cwd), `${JSON.stringify(broken)}\n`);
    const before = lineCount(windowLogPath(cwd));
    assert.throws(
      () => appendWindowEvent(cwd, windowManifest(3)),
      /可信前缀之后存在不接受的事件.*已拒绝追加.*人工修复/,
    );
    assert.equal(lineCount(windowLogPath(cwd)), before);
    assert.equal(readFileSync(windowLogPath(cwd), "utf8").includes("win_3"), false);
    assert.deepEqual(readWindowEvents(cwd).map((item) => item.windowId), ["win_1", "win_2"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("工作记忆预算优先保留 pinned，不会被 active 挤掉", () => {
  const pinned: MemoryRecord = {
    id: "mem_pin",
    kind: "fact",
    content: "必须保留的固定事实",
    scope: "workspace",
    status: "pinned",
    priority: "high",
    author: "user",
    sourceEntryIds: [],
    sourceHash: "pin",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    version: 1,
    pinned: true,
  };
  const active: MemoryRecord[] = Array.from({ length: 40 }, (_, index) => ({
    ...pinned,
    id: `mem_active_${index}`,
    status: "active" as const,
    pinned: false,
    priority: "low" as const,
    content: `很长的活动记忆内容 ${"x".repeat(80)} ${index}`,
  }));
  const hint = renderWorkingHint([pinned, ...active], 500);
  assert.match(hint.content, /mem_pin/);
  assert.match(hint.content, /必须保留的固定事实/);
  assert.equal(hint.pinnedIds.includes("mem_pin"), true);
  assert.ok(hint.content.length <= 500);
  assert.equal(hint.truncated, true);
});

test("没有 pinned 记忆时仍注入查询说明", () => {
  const hint = renderWorkingHint([], 800);
  assert.match(hint.content, /当前没有 pinned 记忆/);
  assert.match(hint.content, /\/remember/);
  assert.match(hint.content, /pi_memory_search/);
  assert.match(hint.content, /pi_compact_recall/);
});

test("规则派生只提取文件、命令、退出码和测试计数", () => {
  const records = recordsFromEntries([
    { type: "message", id: "u1", message: { role: "user", content: "请判断这是不是一个目标" } },
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts" } }] } },
    { type: "message", id: "b1", message: { role: "bashExecution", command: "npm test", output: "3 passed, 1 failed", exitCode: 1 } },
  ]);
  const facts = deriveFacts(records, "hash", "session-a");
  assert.ok(facts.some((fact) => fact.payload.content === "files: src/a.ts"));
  assert.ok(facts.some((fact) => fact.payload.content === "command: npm test exitCode=1"));
  assert.ok(facts.some((fact) => fact.payload.content === "tests: 3 passed, 1 failed"));
  assert.equal(facts.every((fact) => fact.payload.status === "provisional" && fact.payload.kind === "derived"), true);
  assert.equal(facts.every((fact) => fact.payload.scope === "session"), true);
  assert.equal(facts.every((fact) => fact.recordId.startsWith("mem_rule_")), true);
  assert.equal(deriveFacts(records, "hash", "session-b")[0].recordId === facts[0].recordId, false);
  assert.equal(facts.some((fact) => fact.payload.content.includes("目标")), false);

  const repeatedWindow = recordsFromEntries([
    { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "src/a.ts" } }] } },
    { type: "message", id: "b2", message: { role: "bashExecution", command: "npm test", output: "3 passed, 1 failed", exitCode: 1 } },
  ]);
  const repeatedFacts = deriveFacts(repeatedWindow, "later-hash", "session-a");
  for (const content of ["files: src/a.ts", "command: npm test exitCode=1", "tests: 3 passed, 1 failed"]) {
    const first = facts.find((fact) => fact.payload.content === content)!;
    const later = repeatedFacts.find((fact) => fact.payload.content === content)!;
    assert.equal(later.recordId, first.recordId, `${content} keeps a stable identity across windows`);
    assert.equal(later.payload.provenance, first.payload.provenance);
  }
  assert.equal(repeatedFacts.filter((fact) => fact.payload.content === "files: src/a.ts").length, 1);
});

test("只从用户明确且带持续性标记的原文提取偏好、约束和决策候选", () => {
  const records = recordsFromEntries([
    { type: "message", id: "u-pref", message: { role: "user", content: "我偏好 TypeScript；以后请默认使用 pnpm。" } },
    { type: "message", id: "u-rule", message: { role: "user", content: "本项目的代码注释必须使用中文。" } },
    { type: "message", id: "u-decision", message: { role: "user", content: "本项目决定采用 Node.js 22。" } },
    { type: "message", id: "u-weak", message: { role: "user", content: "请使用 npm 执行这次测试。" } },
    { type: "message", id: "a-fake", message: { role: "assistant", content: "本项目必须使用错误的选择。" } },
    { type: "message", id: "u-secret", message: { role: "user", content: "本项目保存 api_key: abc123。" } },
  ]);
  const drafts = deriveFacts(records, "source-hash", "session-a");
  const candidates = drafts.filter((draft) => draft.payload.kind !== "derived");
  assert.deepEqual(candidates.map((draft) => [draft.payload.kind, draft.payload.content, draft.payload.sourceEntryIds]), [
    ["preference", "我偏好 TypeScript;", ["u-pref"]],
    ["preference", "以后请默认使用 pnpm。", ["u-pref"]],
    ["constraint", "本项目的代码注释必须使用中文。", ["u-rule"]],
    ["decision", "本项目决定采用 Node.js 22。", ["u-decision"]],
  ]);
  assert.ok(candidates.every((draft) => draft.payload.scope === "session" && draft.payload.status === "provisional" && draft.payload.priority === "low"));
});

test("窗口 manifest 写入哈希链并可 round-trip", () => {
  const cwd = tempCwd();
  try {
    const records = recordsFromEntries([{ type: "message", id: "u1", message: { role: "user", content: "hello" } }]);
    const first = buildWindowManifest({
      cwd,
      records,
      sourceHash: "aaa",
      keptEntryId: "a1",
      reason: "manual",
      isSplitTurn: false,
      sessionId: "s1",
      createdAt: "2024-01-01T00:00:00.000Z",
    });
    persistWindowManifest(cwd, first);
    const second = buildWindowManifest({
      cwd,
      records,
      sourceHash: "bbb",
      keptEntryId: "a2",
      reason: "threshold",
      isSplitTurn: true,
      sessionId: "s1",
      createdAt: "2024-01-01T00:00:01.000Z",
    });
    const stored = appendWindowEvent(cwd, second);
    const roundTrip = JSON.parse(JSON.stringify(stored));
    assert.deepEqual(roundTrip, stored);
    assert.equal(stored.previousHash.length, 64);
    assert.equal(stored.parentWindowId, first.windowId);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("记忆命令与工具入口：用户写入权威，模型提议保持 provisional", async () => {
  const cwd = tempCwd();
  try {
    const notes: string[] = [];
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const pi = {
      on() {},
      registerTool(definition: any) { tools.set(definition.name, definition); },
      registerCommand(name: string, definition: any) { commands.set(name, definition); },
    };
    registerMemory(pi as any);
    const ctx = { cwd, ui: { notify(message: string) { notes.push(message); } }, sessionManager: { getSessionId: () => "s1" } };
    await commands.get("remember").handler("pin kind:constraint 使用 pnpm", ctx);
    const pinned = loadMemories(cwd).find((record) => record.content.includes("pnpm"))!;
    assert.equal(pinned.status, "pinned");
    assert.equal(pinned.author, "user");
    await commands.get("memories").handler("status:pinned", ctx);
    assert.ok(notes.some((note) => note.includes(pinned.id)));
    const proposed = await tools.get("pi_memory_propose").execute("c1", { content: "模型想记的事" }, new AbortController().signal, undefined, ctx);
    assert.match(proposed.content[0].text, /provisional/);
    const proposal = loadMemories(cwd).find((record) => record.content === "模型想记的事")!;
    assert.equal(proposal.status, "provisional");
    assert.equal(proposal.author, "model");
    const rejected = await tools.get("pi_memory_update").execute("c2", { recordId: pinned.id, action: "edit", content: "篡改" }, new AbortController().signal, undefined, ctx);
    assert.match(rejected.content[0].text, /不是模型 provisional/);
    assert.equal(loadMemories(cwd).find((record) => record.id === pinned.id)?.content.includes("pnpm"), true);
    const updated = await tools.get("pi_memory_update").execute("c3", { recordId: proposal.id, action: "edit", content: "更新后的提议" }, new AbortController().signal, undefined, ctx);
    assert.match(updated.content[0].text, /provisional/);
    const search = await tools.get("pi_memory_search").execute("c4", { query: "pnpm" }, new AbortController().signal, undefined, ctx);
    assert.match(search.content[0].text, /pnpm/);
    const read = await tools.get("pi_memory_read").execute("c5", { recordId: pinned.id, offset: 0, limit: 4 }, new AbortController().signal, undefined, ctx);
    const parsed = JSON.parse(read.content[0].text);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.content.length, 4);
    await commands.get("forget").handler(pinned.id, ctx);
    assert.equal(loadMemories(cwd).find((record) => record.id === pinned.id)?.status, "resolved");
    const compactTool = await tools.get("pi_compact_new_context").execute("c6", {}, new AbortController().signal, undefined, ctx);
    assert.match(compactTool.content[0].text, /\/compact/);
    assert.equal(compactTool.details.degraded, true);
    let compactCalled = false;
    const native = await tools.get("pi_compact_new_context").execute("c7", {}, new AbortController().signal, undefined, { ...ctx, compact() { compactCalled = true; } });
    assert.equal(compactCalled, false);
    assert.equal(native.details.deferred, true);
    assert.equal(native.details.degraded, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** memory 命令/工具注册的轻量 harness，供入口级测试复用。 */
const registerMemoryHarness = (): { tools: Map<string, any>; commands: Map<string, any> } => {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi = {
    on() {},
    registerTool(definition: any) { tools.set(definition.name, definition); },
    registerCommand(name: string, definition: any) { commands.set(name, definition); },
  };
  registerMemory(pi as any);
  return { tools, commands };
};

/** 无 sessionId 时模拟没有 sessionManager 的真实上下文。 */
const memoryCtx = (cwd: string, sessionId?: string, notes: string[] = []): any => ({
  cwd,
  ui: { notify(message: string) { notes.push(message); } },
  ...(sessionId === undefined ? {} : { sessionManager: { getSessionId: () => sessionId } }),
});

const runTool = (tools: Map<string, any>, name: string, input: any, ctx: any, callId = "c") => (
  tools.get(name).execute(callId, input, new AbortController().signal, undefined, ctx)
);

test("memory.enabled=false 时 read/update 不生效也不追加日志", async () => {
  const cwd = tempCwd();
  try {
    writeFileSync(join(cwd, ".pi", "pi-compact.json"), `${JSON.stringify({ ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false } })}\n`);
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    const recordId = "mem_disabled";
    appendMemoryEvent(cwd, {
      type: "create",
      recordId,
      author: "model",
      sessionId: "s1",
      payload: { kind: "fact", content: "禁用前写入", scope: "project", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "h", provenance: "model:test" },
    });
    const before = lineCount(memoryLogPath(cwd));
    const read = await runTool(tools, "pi_memory_read", { recordId }, ctx, "c1");
    assert.match(read.content[0].text, /记忆功能已关闭/);
    const update = await runTool(tools, "pi_memory_update", { recordId, action: "edit", content: "试图修改" }, ctx, "c2");
    assert.match(update.content[0].text, /记忆功能已关闭/);
    const search = await runTool(tools, "pi_memory_search", { query: "禁用前写入" }, ctx, "c3");
    assert.match(search.content[0].text, /记忆功能已关闭/);
    assert.equal(lineCount(memoryLogPath(cwd)), before);
    assert.equal(loadMemories(cwd).find((record) => record.id === recordId)?.content, "禁用前写入");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("旧 project/user 记忆事件均投影为 workspace 记忆", () => {
  const cwd = tempCwd();
  try {
    appendMemoryEvent(cwd, {
      type: "create",
      recordId: "mem_legacy_project",
      author: "user",
      payload: { ...createPayload("旧项目记忆"), scope: "project" },
    });
    appendMemoryEvent(cwd, {
      type: "create",
      recordId: "mem_legacy_user",
      author: "user",
      payload: { ...createPayload("旧 user 记忆"), scope: "user" },
    });

    assert.deepEqual(loadMemories(cwd).map((record) => [record.id, record.scope]), [
      ["mem_legacy_project", "workspace"],
      ["mem_legacy_user", "workspace"],
    ]);
    assert.equal((readMemoryEvents(cwd)[0].payload as { scope?: string }).scope, "project");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("不同 Pi cwd 的工作区记忆互不可见，即使 sessionId 相同", async () => {
  const cwdA = tempCwd();
  const cwdB = tempCwd();
  try {
    const { tools, commands } = registerMemoryHarness();
    const sessionA = memoryCtx(cwdA, "same-session-id");
    const sessionB = memoryCtx(cwdB, "same-session-id");
    await commands.get("remember").handler("kind:constraint 仅属于工作区 A", sessionA);
    await commands.get("remember").handler("scope:user 旧范围输入也只属于工作区 A", sessionA);
    assert.equal(loadMemories(cwdA).every((record) => record.scope === "workspace"), true);

    const result = await runTool(tools, "pi_memory_search", { query: "仅属于工作区 A" }, sessionB, "workspace-isolation");
    assert.match(result.content[0].text, /未找到匹配记忆/);
    assert.equal(loadMemories(cwdB).length, 0);
  } finally {
    rmSync(cwdA, { recursive: true, force: true });
    rmSync(cwdB, { recursive: true, force: true });
  }
});

test("session 范围记忆只在同一会话可搜读改，workspace 记忆在工作区内共享", async () => {
  const cwd = tempCwd();
  try {
    const { tools, commands } = registerMemoryHarness();
    const notesA: string[] = [];
    const notesB: string[] = [];
    const sessionA = memoryCtx(cwd, "session-a", notesA);
    const sessionB = memoryCtx(cwd, "session-b", notesB);
    const noSession = memoryCtx(cwd, undefined, notesA);

    await commands.get("remember").handler("scope:session kind:decision 仅本会话可见", sessionA);
    await commands.get("remember").handler("kind:constraint 项目共享约束", sessionA);
    const sessionRecord = loadMemories(cwd).find((record) => record.content === "仅本会话可见")!;
    const projectRecord = loadMemories(cwd).find((record) => record.content === "项目共享约束")!;
    assert.equal(sessionRecord.scope, "session");
    assert.equal(sessionRecord.sessionId, "session-a");
    assert.equal(projectRecord.scope, "workspace");
    assert.equal((readMemoryEvents(cwd).find((event) => event.recordId === projectRecord.id)?.payload as { scope?: string }).scope, "workspace");

    // /memories：B 会话看不到 A 的 session 记录，但 workspace 记录共享可见。
    await commands.get("memories").handler("", sessionB);
    const listB = notesB.at(-1) ?? "";
    assert.equal(listB.includes(sessionRecord.id), false);
    assert.equal(listB.includes(projectRecord.id), true);

    const searchB = await runTool(tools, "pi_memory_search", { query: "仅本会话可见" }, sessionB, "s1");
    assert.equal(searchB.content[0].text.includes(sessionRecord.id), false);
    const readB = await runTool(tools, "pi_memory_read", { recordId: sessionRecord.id }, sessionB, "s2");
    assert.match(readB.content[0].text, /找不到/);
    await commands.get("forget").handler(sessionRecord.id, sessionB);
    assert.match(notesB.at(-1) ?? "", /找不到/);
    assert.equal(loadMemories(cwd).find((record) => record.id === sessionRecord.id)?.status, "active");

    // 模型 provisional 的 session 记录同样不能跨会话读改。
    await runTool(tools, "pi_memory_propose", { content: "会话内临时提议", scope: "session" }, sessionA, "s3");
    const provisional = loadMemories(cwd).find((record) => record.content === "会话内临时提议")!;
    assert.equal(provisional.scope, "session");
    assert.equal(provisional.sessionId, "session-a");
    const updateB = await runTool(tools, "pi_memory_update", { recordId: provisional.id, action: "edit", content: "跨会话篡改" }, sessionB, "s4");
    assert.match(updateB.content[0].text, /找不到/);
    const updateA = await runTool(tools, "pi_memory_update", { recordId: provisional.id, action: "edit", content: "会话内更新" }, sessionA, "s5");
    assert.match(updateA.content[0].text, /provisional/);

    // 缺失 sessionId：不能创建 session scope，也不能访问 session 记录。
    await commands.get("remember").handler("scope:session 无会话不应写入", noSession);
    assert.match(notesA.at(-1) ?? "", /没有 sessionId/);
    assert.equal(loadMemories(cwd).some((record) => record.content === "无会话不应写入"), false);
    const readNoSession = await runTool(tools, "pi_memory_read", { recordId: sessionRecord.id }, noSession, "s6");
    assert.match(readNoSession.content[0].text, /找不到/);
    const proposeNoSession = await runTool(tools, "pi_memory_propose", { content: "无会话提议", scope: "session" }, noSession, "s7");
    assert.match(proposeNoSession.content[0].text, /没有 sessionId/);
    assert.equal(loadMemories(cwd).some((record) => record.content === "无会话提议"), false);

    // project 记录在 B 会话可读。
    const readProjectB = await runTool(tools, "pi_memory_read", { recordId: projectRecord.id }, sessionB, "s8");
    assert.equal(JSON.parse(readProjectB.content[0].text).content, "项目共享约束");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("默认 memory search 优先返回 pinned 与用户权威记忆", async () => {
  const cwd = tempCwd();
  try {
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    appendMemoryEvent(cwd, {
      type: "create",
      recordId: "mem_rule_old",
      author: "rule",
      ts: "2024-01-01T00:00:00.000Z",
      payload: { kind: "derived", content: "旧派生信息", scope: "project", status: "provisional", priority: "low", sourceEntryIds: [], sourceHash: "r" },
    });
    appendMemoryEvent(cwd, {
      type: "create",
      recordId: "mem_user_active",
      author: "user",
      ts: "2025-01-01T00:00:00.000Z",
      payload: { kind: "constraint", content: "项目用户约束", scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "a" },
    });
    appendMemoryEvent(cwd, {
      type: "create",
      recordId: "mem_user_pin",
      author: "user",
      ts: "2025-06-01T00:00:00.000Z",
      payload: { kind: "constraint", content: "固定用户约束", scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "p" },
    });
    appendMemoryEvent(cwd, { type: "pin", recordId: "mem_user_pin", author: "user", payload: {} });

    const result = await runTool(tools, "pi_memory_search", {}, ctx, "ordered-list");
    const ids = [...result.content[0].text.matchAll(/^- \[([^\]]+)\]/gm)].map((match: RegExpMatchArray) => match[1]);
    assert.deepEqual(ids, ["mem_user_pin", "mem_user_active"]);
    // 过期的 provisional 从默认列表隐藏，但显式 status 仍可回查。
    const stale = await runTool(tools, "pi_memory_search", { status: "provisional" }, ctx, "stale-provisional");
    assert.match(stale.content[0].text, /mem_rule_old/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("search 显式 status=resolved/superseded 无 query 也返回对应记录", async () => {
  const cwd = tempCwd();
  try {
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_resolved", author: "user", sessionId: "s1", payload: { kind: "fact", content: "已解决记忆", scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "r1" } });
    appendMemoryEvent(cwd, { type: "resolve", recordId: "mem_resolved", author: "user", payload: {} });
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_superseded", author: "user", payload: { kind: "fact", content: "旧记忆", scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "s1" } });
    appendMemoryEvent(cwd, { type: "supersede", recordId: "mem_superseded", author: "user", payload: { newRecordId: "mem_new", content: "新记忆", scope: "project", status: "active", priority: "normal", sourceHash: "s2" } });

    const resolvedSearch = await runTool(tools, "pi_memory_search", { status: "resolved" }, ctx, "c1");
    assert.match(resolvedSearch.content[0].text, /mem_resolved/);
    assert.equal(resolvedSearch.content[0].text.includes("mem_new"), false);
    const supersededSearch = await runTool(tools, "pi_memory_search", { status: "superseded" }, ctx, "c2");
    assert.match(supersededSearch.content[0].text, /mem_superseded/);

    // 无显式 status 时保留旧默认语义：只返回 live 记录。
    const defaultSearch = await runTool(tools, "pi_memory_search", {}, ctx, "c3");
    assert.equal(defaultSearch.content[0].text.includes("- [mem_resolved]"), false);
    assert.equal(defaultSearch.content[0].text.includes("- [mem_superseded]"), false);
    assert.match(defaultSearch.content[0].text, /- \[mem_new\]/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("20 万字符记忆的 search/read 输出受硬预算限制且分页可拼回原文", async () => {
  const cwd = tempCwd();
  try {
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    const marker = "记忆标记";
    const content = marker + Array.from({ length: 200000 - marker.length }, (_, index) => String.fromCharCode(0x4e00 + (index % 2000))).join("");
    assert.equal(content.length, 200000);
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_huge", author: "user", sessionId: "s1", payload: { kind: "fact", content, scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "huge" } });

    const search = await runTool(tools, "pi_memory_search", { query: marker }, ctx, "c1");
    assert.ok(search.content[0].text.length <= MEMORY_TOOL_MAX_CHARS);
    assert.match(search.content[0].text, /mem_huge/);
    assert.equal(search.details.count, 1);
    assert.equal(search.details.truncated, true);

    const defaultRead = await runTool(tools, "pi_memory_read", { recordId: "mem_huge" }, ctx, "c2");
    assert.ok(defaultRead.content[0].text.length <= MEMORY_TOOL_MAX_CHARS);
    const defaultParsed = JSON.parse(defaultRead.content[0].text);
    assert.equal(defaultParsed.content.length, 4000);
    assert.equal(defaultParsed.truncated, true);
    assert.equal(defaultParsed.nextOffset, 4000);

    const oversizedRead = await runTool(tools, "pi_memory_read", { recordId: "mem_huge", offset: 0, limit: 1_000_000 }, ctx, "c3");
    assert.ok(oversizedRead.content[0].text.length <= MEMORY_TOOL_MAX_CHARS);
    const oversizedParsed = JSON.parse(oversizedRead.content[0].text);
    assert.ok(oversizedParsed.content.length > 4000);
    assert.equal(oversizedParsed.truncated, true);

    let offset = 0;
    let rebuilt = "";
    let guard = 0;
    while (guard < 100) {
      const page = await runTool(tools, "pi_memory_read", { recordId: "mem_huge", offset }, ctx, `p${guard}`);
      assert.ok(page.content[0].text.length <= MEMORY_TOOL_MAX_CHARS);
      const parsed = JSON.parse(page.content[0].text);
      assert.equal(parsed.offset, offset);
      rebuilt += parsed.content;
      if (!parsed.truncated) break;
      assert.equal(typeof parsed.nextOffset, "number");
      assert.ok(parsed.nextOffset > offset);
      offset = parsed.nextOffset;
      guard += 1;
    }
    assert.equal(guard < 100, true);
    assert.equal(rebuilt.length, content.length);
    assert.equal(rebuilt, content);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("read 对 JSON 转义与超大元数据做有界有效 JSON 降级", async () => {
  const cwd = tempCwd();
  try {
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    const content = "引号\" 反斜杠\\ 换行\n 制表\t ".repeat(20000);
    const sourceEntryIds = Array.from({ length: 5000 }, (_, index) => `entry_${index}_${"x".repeat(40)}`);
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_escaped", author: "user", sessionId: "s1", payload: { kind: "fact", content, scope: "project", status: "active", priority: "normal", sourceEntryIds, sourceHash: "esc" } });

    const read = await runTool(tools, "pi_memory_read", { recordId: "mem_escaped" }, ctx, "c1");
    const text = read.content[0].text;
    assert.ok(text.length <= MEMORY_TOOL_MAX_CHARS);
    const parsed = JSON.parse(text);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.metadataTruncated, true);
    assert.equal(Array.isArray(parsed.sourceEntryIds), true);
    assert.ok(parsed.sourceEntryIds.length <= 64);
    assert.ok(parsed.sourceEntryIdsOmitted > 0);
    assert.ok(parsed.content.length > 0);
    assert.equal(content.startsWith(parsed.content), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("search 多条命中超过总预算时截断并给出 nextOffset", async () => {
  const cwd = tempCwd();
  try {
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    for (let index = 0; index < 30; index++) {
      appendMemoryEvent(cwd, { type: "create", recordId: `mem_many_${index}`, author: "user", sessionId: "s1", payload: { kind: "fact", content: `共享关键词 batch ${index} ${"内容".repeat(1500)}`, scope: "project", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: `many-${index}` } });
    }
    const search = await runTool(tools, "pi_memory_search", { query: "共享关键词", limit: 30 }, ctx, "c1");
    assert.ok(search.content[0].text.length <= MEMORY_TOOL_MAX_CHARS);
    assert.equal(search.details.truncated, true);
    assert.equal(typeof search.details.nextOffset, "number");
    assert.ok(search.details.count < 30);
    assert.ok(search.details.nextOffset <= search.details.count);
    const next = await runTool(tools, "pi_memory_search", { query: "共享关键词", limit: 30, offset: search.details.nextOffset }, ctx, "c2");
    assert.equal(search.details.count + next.details.count, 30);
    const firstIds = [...search.content[0].text.matchAll(/^- \[([^\]]+)\]/gm)].map((match: RegExpMatchArray) => match[1]);
    const nextIds = [...next.content[0].text.matchAll(/^- \[([^\]]+)\]/gm)].map((match: RegExpMatchArray) => match[1]);
    assert.equal(firstIds.some((id: string) => nextIds.includes(id)), false);
    assert.equal(next.details.nextOffset, undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("批量追加在同一事务内生成连续 seq、prevHash 与 hash", () => {
  const cwd = tempCwd();
  try {
    const events = appendMemoryEvents(cwd, [
      { type: "create", recordId: "mem_batch_1", author: "model", payload: { kind: "fact", content: "batch one", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "h1" } },
      { type: "create", recordId: "mem_batch_2", author: "model", payload: { kind: "fact", content: "batch two", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "h2" } },
      { type: "resolve", recordId: "mem_batch_1", author: "model", payload: {} },
    ]);
    assert.deepEqual(events.map((item) => item.seq), [1, 2, 3]);
    assert.equal(events[0].prevHash, "");
    assert.equal(events[1].prevHash, events[0].hash);
    assert.equal(events[2].prevHash, events[1].hash);
    assert.equal(events.every((item) => item.hash === hashMemoryEvent(item)), true);
    assert.equal(readMemoryEvents(cwd).length, 3);
    assert.deepEqual(loadMemories(cwd).map((record) => [record.id, record.status]), [
      ["mem_batch_1", "resolved"],
      ["mem_batch_2", "provisional"],
    ]);
    assert.deepEqual(appendMemoryEvents(cwd, []), []);
    assert.equal(readMemoryEvents(cwd).length, 3);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("批量追加在日志断链后拒绝整批写入", () => {
  const cwd = tempCwd();
  try {
    appendMemoryEvent(cwd, {
      type: "create",
      recordId: "mem_batch_ok",
      author: "user",
      payload: { kind: "fact", content: "valid", scope: "workspace", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "ok" },
    });
    const log = memoryLogPath(cwd);
    const broken = event({
      type: "create",
      recordId: "mem_batch_bad",
      seq: 99,
      hash: "broken",
      payload: { kind: "fact", content: "broken", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "bad" },
    });
    appendFileSync(log, `${JSON.stringify(broken)}\n`);
    assert.throws(() => appendMemoryEvents(cwd, [
      { type: "create", recordId: "mem_batch_new", author: "model", payload: { kind: "fact", content: "new", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "new" } },
    ]), /拒绝追加/);
    assert.equal(readMemoryEvents(cwd).length, 1);
    assert.equal(readFileSync(log, "utf8").includes("mem_batch_new"), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("pi_memory_propose 对同 scope 同正文只写入一次", async () => {
  const cwd = tempCwd();
  try {
    const { tools } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1");
    const first = await runTool(tools, "pi_memory_propose", { content: "重复提议" }, ctx, "p1");
    const second = await runTool(tools, "pi_memory_propose", { content: "重复提议" }, ctx, "p2");
    assert.equal(second.details.deduplicated, true);
    assert.match(second.content[0].text, new RegExp(first.details.recordId));
    assert.equal(loadMemories(cwd).filter((record) => record.content === "重复提议").length, 1);
    await runTool(tools, "pi_memory_propose", { content: "重复提议", scope: "session" }, ctx, "p3");
    assert.equal(loadMemories(cwd).filter((record) => record.content === "重复提议").length, 2);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("记忆写入拒绝超过上限的正文，并限制 sourceEntryIds", async () => {
  const cwd = tempCwd();
  try {
    const notes: string[] = [];
    const { tools, commands } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1", notes);
    const tooLong = "x".repeat(MEMORY_MAX_CONTENT_CHARS + 1);
    const proposed = await runTool(tools, "pi_memory_propose", { content: tooLong }, ctx, "p1");
    assert.equal(proposed.details.rejected, true);
    assert.equal(loadMemories(cwd).length, 0);
    await commands.get("remember").handler(tooLong, ctx);
    assert.match(notes.at(-1) ?? "", /超过/);
    assert.equal(loadMemories(cwd).length, 0);

    const sourceIds = Array.from({ length: 100 }, (_, i) => `entry-${i}`);
    const bounded = await runTool(tools, "pi_memory_propose", { content: "带很多来源", sourceEntryIds: sourceIds }, ctx, "p2");
    assert.equal(bounded.details.sourceEntryIdsTruncated, true);
    const record = loadMemories(cwd).find((item) => item.content === "带很多来源")!;
    assert.equal(record.sourceEntryIds.length, MEMORY_MAX_SOURCE_ENTRY_IDS);

    const updated = await runTool(tools, "pi_memory_update", { recordId: record.id, action: "edit", content: tooLong }, ctx, "p3");
    assert.equal(updated.details.rejected, true);
    assert.equal(loadMemories(cwd).find((item) => item.id === record.id)?.content, "带很多来源");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("过期 provisional 从 /memories 默认列表隐藏，显式 status 可见", async () => {
  const cwd = tempCwd();
  try {
    const notes: string[] = [];
    const { commands } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1", notes);
    appendMemoryEvent(cwd, {
      type: "create", recordId: "mem_old", author: "model",
      ts: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      payload: { kind: "fact", content: "过期提议", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "old" },
    });
    appendMemoryEvent(cwd, {
      type: "create", recordId: "mem_new", author: "model",
      ts: new Date().toISOString(),
      payload: { kind: "fact", content: "新提议", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "new" },
    });
    await commands.get("memories").handler("", ctx);
    assert.match(notes.at(-1) ?? "", /mem_new/);
    assert.equal((notes.at(-1) ?? "").includes("mem_old"), false);
    await commands.get("memories").handler("status:provisional", ctx);
    assert.match(notes.at(-1) ?? "", /mem_old/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("boundSourceEntryIds 去重并限制条数与总字符", () => {
  const many = Array.from({ length: 100 }, (_, i) => `e${i}`);
  const bounded = boundSourceEntryIds(["a", "a", "", ...many]);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.ids.length, MEMORY_MAX_SOURCE_ENTRY_IDS);
  assert.equal(bounded.ids[0], "a");
  const chars = boundSourceEntryIds(["x".repeat(4096), "y"]);
  assert.equal(chars.truncated, true);
  assert.deepEqual(chars.ids, ["x".repeat(4096)]);
});

test("可信前缀检查点校验新增字节，发现前缀篡改与截断后回退全量校验", () => {
  const cwd = tempCwd();
  try {
    for (let i = 0; i < 3; i++) {
      appendMemoryEvent(cwd, { type: "create", recordId: `mem_cp_${i}`, author: "user", payload: createPayload(`content-${i}`) });
    }
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_cp_3", author: "user", payload: createPayload("content-3") });
    const events = readMemoryEvents(cwd);
    assert.deepEqual(events.map((item) => item.seq), [1, 2, 3, 4]);
    assert.equal(events[3].prevHash, events[2].hash);

    // 同字节长度篡改已缓存前缀：摘要失配后回退全量校验，发现坏行并拒绝追加。
    const log = memoryLogPath(cwd);
    const original = readFileSync(log, "utf8");
    const tampered = original.replace("content-1", "contemX-1");
    assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
    writeFileSync(log, tampered);
    const before = lineCount(log);
    assert.throws(
      () => appendMemoryEvent(cwd, { type: "create", recordId: "mem_cp_bad", author: "user", payload: createPayload("bad") }),
      /可信前缀之后存在不接受的事件.*已拒绝追加/,
    );
    assert.equal(lineCount(log), before);
    assert.equal(readFileSync(log, "utf8").includes("mem_cp_bad"), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }

  const truncateCwd = tempCwd();
  try {
    for (let i = 0; i < 3; i++) {
      appendMemoryEvent(truncateCwd, { type: "create", recordId: `mem_t_${i}`, author: "user", payload: createPayload(`t-${i}`) });
    }
    const log = memoryLogPath(truncateCwd);
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    // 截断到合法前缀：缓存长度不再匹配，回退全量校验后按剩余末条续接。
    writeFileSync(log, `${lines.slice(0, 2).join("\n")}\n`);
    appendMemoryEvent(truncateCwd, { type: "create", recordId: "mem_t_new", author: "user", payload: createPayload("t-new") });
    const events = readMemoryEvents(truncateCwd);
    assert.deepEqual(events.map((item) => item.recordId), ["mem_t_0", "mem_t_1", "mem_t_new"]);
    assert.deepEqual(events.map((item) => item.seq), [1, 2, 3]);
    assert.equal(events[2].prevHash, events[1].hash);

    // 模拟其他进程合法追加后，本进程继续追加仍保持连续链。
    appendMemoryEvent(truncateCwd, { type: "create", recordId: "mem_t_new2", author: "user", payload: createPayload("t-new2") });
    assert.deepEqual(readMemoryEvents(truncateCwd).map((item) => item.seq), [1, 2, 3, 4]);
    assert.equal(loadMemories(truncateCwd).some((record) => record.id === "mem_t_new2"), true);
  } finally {
    rmSync(truncateCwd, { recursive: true, force: true });
  }
});

test("窗口日志的可信前缀检查点同样拒绝前缀篡改", () => {
  const cwd = tempCwd();
  try {
    appendWindowEvent(cwd, windowManifest(1));
    appendWindowEvent(cwd, windowManifest(2));
    const log = windowLogPath(cwd);
    const original = readFileSync(log, "utf8");
    const tampered = original.replace("\"win_1\"", "\"win_X\"");
    assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
    writeFileSync(log, tampered);
    const before = lineCount(log);
    assert.throws(
      () => appendWindowEvent(cwd, windowManifest(3)),
      /可信前缀之后存在不接受的事件.*已拒绝追加/,
    );
    assert.equal(lineCount(log), before);
    assert.equal(readFileSync(log, "utf8").includes("win_3"), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("规则派生把窗口内文件路径聚合为一条 files 记录", () => {
  const records = recordsFromEntries([
    { type: "message", id: "f1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/a.ts" } }] } },
    { type: "message", id: "f2", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "src/b.ts" } }] } },
    { type: "message", id: "f3", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "read", arguments: { path: "src/a.ts" } }] } },
  ]);
  const drafts = deriveFacts(records, "hash", "session-files");
  const fileDrafts = drafts.filter((draft) => draft.payload.provenance === "rule:files");
  assert.equal(fileDrafts.length, 1);
  assert.equal(fileDrafts[0].payload.content, "files: src/a.ts src/b.ts");
  assert.deepEqual(fileDrafts[0].payload.sourceEntryIds, ["f1", "f2"]);
  assert.equal(drafts.some((draft) => draft.payload.content.startsWith("file: ")), false);
});

test("新的聚合 files 记录会替换同会话旧的 rule:file/rule:files 记录", () => {
  const base: MemoryRecord = {
    id: "x", kind: "derived", content: "x", scope: "session", status: "provisional", priority: "low",
    author: "rule", sourceEntryIds: [], sourceHash: "h", createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z", version: 1, pinned: false, sessionId: "s1", provenance: "rule:file",
  };
  const existing: MemoryRecord[] = [
    { ...base, id: "mem_rule_old_file", content: "file: src/old.ts" },
    { ...base, id: "mem_rule_old_files", content: "files: src/old2.ts", provenance: "rule:files" },
    { ...base, id: "mem_rule_other_session", content: "file: src/other.ts", sessionId: "s2" },
    { ...base, id: "mem_user_keep", content: "file: keep", author: "user", provenance: "user:/remember" },
  ];
  const records = recordsFromEntries([
    { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/new.ts" } }] } },
  ]);
  const drafts = deriveFacts(records, "h2", "s1");
  const plan = planDerivedEvents(existing, drafts, "s1");
  const resolves = plan.events.filter((event) => event.type === "resolve").map((event) => event.recordId).sort();
  assert.deepEqual(resolves, ["mem_rule_old_file", "mem_rule_old_files"]);
  const creates = plan.events.filter((event) => event.type === "create");
  assert.equal(creates.length, 1);
  assert.equal(plan.createdCount, 1);
  assert.equal((creates[0].payload as { content: string }).content, "files: src/new.ts");
  assert.equal(creates[0].author, "rule");

  // 相同内容再次规划时不重复创建也不重复 resolve。
  const replay = planDerivedEvents(
    [...existing, { ...base, id: creates[0].recordId, content: "files: src/new.ts", provenance: "rule:files" }],
    drafts,
    "s1",
  );
  assert.equal(replay.events.length, 0);
  assert.equal(replay.createdCount, 0);
});

test("GC 只 resolve 目标 provisional 记录，保留用户记忆与日志链", async () => {
  const cwd = tempCwd();
  try {
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const recent = new Date().toISOString();
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_gc_old_rule", author: "rule", ts: old, sessionId: "s1", payload: { kind: "derived", content: "旧派生", scope: "session", status: "provisional", priority: "low", sourceEntryIds: [], sourceHash: "1" } });
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_gc_old_model", author: "model", ts: old, payload: { kind: "fact", content: "旧提议", scope: "workspace", status: "provisional", priority: "normal", sourceEntryIds: [], sourceHash: "2" } });
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_gc_new_rule", author: "rule", ts: recent, sessionId: "s1", payload: { kind: "derived", content: "新派生", scope: "session", status: "provisional", priority: "low", sourceEntryIds: [], sourceHash: "3" } });
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_gc_user", author: "user", ts: old, payload: { kind: "fact", content: "用户记忆", scope: "workspace", status: "active", priority: "normal", sourceEntryIds: [], sourceHash: "4" } });

    const expired = collectMemoryGarbage(cwd, "expired", "s1");
    assert.equal(expired.resolved, 2);
    const afterExpired = loadMemories(cwd);
    assert.equal(afterExpired.find((record) => record.id === "mem_gc_old_rule")?.status, "resolved");
    assert.equal(afterExpired.find((record) => record.id === "mem_gc_old_model")?.status, "resolved");
    assert.equal(afterExpired.find((record) => record.id === "mem_gc_new_rule")?.status, "provisional");
    assert.equal(afterExpired.find((record) => record.id === "mem_gc_user")?.status, "active");
    assert.deepEqual(readMemoryEvents(cwd).map((item) => item.seq), [1, 2, 3, 4, 5, 6]);

    const derived = collectMemoryGarbage(cwd, "derived", "s1");
    assert.equal(derived.resolved, 1);
    assert.equal(loadMemories(cwd).find((record) => record.id === "mem_gc_new_rule")?.status, "resolved");
    assert.equal(loadMemories(cwd).find((record) => record.id === "mem_gc_user")?.status, "active");
    assert.equal(collectMemoryGarbage(cwd, "derived", "s1").resolved, 0);

    const notes: string[] = [];
    const { commands } = registerMemoryHarness();
    const ctx = memoryCtx(cwd, "s1", notes);
    appendMemoryEvent(cwd, { type: "create", recordId: "mem_gc_cmd", author: "rule", ts: recent, sessionId: "s1", payload: { kind: "derived", content: "待命令清理", scope: "session", status: "provisional", priority: "low", sourceEntryIds: [], sourceHash: "5" } });
    await commands.get("pi-compact-gc").handler("derived", ctx);
    assert.match(notes.at(-1) ?? "", /已 resolve 1 条/);
    assert.equal(loadMemories(cwd).find((record) => record.id === "mem_gc_cmd")?.status, "resolved");
    await commands.get("pi-compact-gc").handler("bogus", ctx);
    assert.match(notes.at(-1) ?? "", /用法/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
