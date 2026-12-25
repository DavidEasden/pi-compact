import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import piCompact from "../index.ts";
import { observations, observationHint } from "../src/core/observations.ts";
import { loadConfig } from "../src/config.ts";
import { GLOBAL, storeDir } from "../src/core/paths.ts";
import { loadMemories, memoryLogPath, migrateLegacyMemory } from "../src/core/store.ts";

const sandbox = () => {
  const root = mkdtempSync(join(tmpdir(), "pc-mode-"));
  const dir = (name: string) => { const path = join(root, name); mkdirSync(path); return path; };
  const agent = dir("agent"), a = dir("a"), b = dir("b");
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  const settings = (mode: string, path = agent) => writeFileSync(join(path, "settings.json"), JSON.stringify({ piCompact: { memory: { mode } } }));
  const hooks = new Map<string, Function[]>(), commands = new Map<string, any>(), tools = new Map<string, any>();
  let active: string[] | undefined;
  piCompact({
    on(name: string, handler: Function) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    getActiveTools: () => active ?? [...tools.keys()], setActiveTools: (names: string[]) => active = names,
  } as any);
  const ctx = (cwd: string, id = "s", branch: any[] = []) => ({ cwd, sessionManager: { getSessionId: () => id, getBranch: () => branch } });
  const emit = (name: string, context: any, event: any = {}) => hooks.get(name)?.map((handler) => handler(event, context)).at(-1);
  const inject = (cwd: string, prompt = "继续", id = "s", branch: any[] = []) => {
    const sections: Record<string, string> = {};
    emit("before_agent_start", ctx(cwd, id, branch), { messageType: "user", prompt, systemPromptOptions: { sections } });
    return sections;
  };
  return { a, b, agent, settings, ctx, emit, inject, commands, tools, active: () => active, close: () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(root, { force: true, recursive: true });
  } };
};

test("用户授权是上限，根目录和当前目录只能缩小范围，未信任项目禁用记忆", () => {
  const h = sandbox();
  try {
    const local = join(h.a, ".pi"), sub = join(h.a, "src");
    for (const dir of [local, sub, join(h.a, ".git")]) mkdirSync(dir);
    assert.equal(storeDir(h.a), storeDir(sub));
    assert.notEqual(storeDir(h.a), storeDir(h.b));
    assert.equal(loadConfig(sub).memory.mode, "project");
    for (const [personal, project, effective] of [["global", "project", "project"], ["global", "off", "off"], ["project", "global", "project"], ["off", "global", "off"], ["global", "global", "global"]]) {
      h.settings(personal); h.settings(project, local);
      assert.equal(loadConfig(sub).memory.mode, effective);
    }
    assert.equal(loadConfig(sub, { isProjectTrusted: () => false }).memory.mode, "off");
    assert.equal(loadConfig(sub, {}, { getSettings: () => ({ piCompact: { memory: { mode: "off" } } }) }).memory.mode, "off");
    writeFileSync(join(h.agent, "settings.json"), "{");
    assert.equal(loadConfig(sub).memory.mode, "off");
  } finally { h.close(); }
});

test("原生记忆配置结构错误不能意外开启项目记忆或放宽为全局共享", () => {
  const h = sandbox();
  try {
    const local = join(h.a, ".pi");
    mkdirSync(local);
    for (const piCompact of [false, { memory: "off" }, { memory: null }, { memory: { enabled: "false" } }]) {
      const settings = { piCompact };
      writeFileSync(join(h.agent, "settings.json"), JSON.stringify(settings));
      assert.equal(loadConfig(h.b).memory.mode, "off");
      h.settings("global");
      writeFileSync(join(local, "settings.json"), JSON.stringify(settings));
      assert.equal(loadConfig(h.a).memory.mode, "off");
      assert.equal(loadConfig(h.b, {}, { getSettings: () => settings }).memory.mode, "off");
    }
    h.settings("project", local);
    assert.equal(loadConfig(h.a).memory.mode, "project");
    assert.equal(loadConfig(h.b).memory.mode, "global");
  } finally { h.close(); }
});

test("多句中的通用偏好不能脱离前后限定自动跨项目共享", () => {
  for (const input of ["只在当前目录生效。以后都用中文回复。", "I prefer Python. Only for this folder."]) {
    assert.equal(observations(input, "global")[0]?.global, false);
  }
});

test("全局观察只放行整句通用偏好，使用原文和版本，拒绝敏感、引用及问题", () => {
  const h = sandbox();
  try {
    h.settings("global");
    const prompt = "我希望你以后所有回复都使用中文。";
    for (const text of ["例如：" + prompt, "这个项目默认使用 pnpm 吗？", "本项目的密码是 npm", "这次使用 pnpm", "以前说过：“这个项目使用 npm”"]) {
      assert.deepEqual(observations(text, "global"), []);
    }
    assert.equal(observations("这个项目以后使用 pnpm。", "global")[0]?.global, false);
    assert.equal(observations(prompt, "project")[0]?.global, false);
    assert.equal(observations(prompt, "global")[0]?.global, true);
    const ctx = h.ctx(h.a, "first", [{ type: "message", id: "u1", message: { role: "user", content: prompt } }]);
    Object.assign(ctx.sessionManager, { getLeafId: () => null });
    h.emit("input", ctx, { source: "interactive", text: prompt });
    h.emit("turn_end", ctx, { message: { role: "assistant", stopReason: "stop" } });
    const global = loadMemories(GLOBAL);
    assert.equal(global.length, 1);
    assert.equal(global[0].status, "provisional");
    assert.equal(h.inject(h.b).pi_compact_authority, undefined);
    const hint = observationHint(h.b, "global", global, "你好", () => false, 1200);
    assert.equal(JSON.parse(hint).items[0].entryId, "u1");
    assert.equal(observationHint(h.b, "global", global, "这次请用英文回复。", () => false, 1200), "");
    assert.equal(observationHint(h.b, "project", global, "你好", () => false, 1200), "");
    assert.equal(observationHint(h.b, "global", global, "你好", (text) => text === prompt, 1200), "");
    assert.equal(observationHint(h.b, "global", global, "你好", () => false, 80), "");
  } finally { h.close(); }
});

test("关闭后仍可回查当前分支，不写项目；恢复后只共享用户明确保存的全局记录", async () => {
  const h = sandbox();
  try {
    h.settings("off"); h.emit("session_start", h.ctx(h.a));
    assert.ok(!h.active()?.some((name) => name.startsWith("pi_memory_")));
    assert.ok(h.active()?.includes("pi_compact_new_context"));
    const result = await h.tools.get("pi_compact_recall").execute("t", { entryIds: ["u"] }, undefined, undefined,
      h.ctx(h.a, "s", [{ id: "u", type: "message", message: { role: "user", content: "当前会话原文" } }]));
    assert.match(result.content[0].text, /当前会话原文/);
    assert.deepEqual(readdirSync(h.a), []);
    assert.ok(!existsSync(storeDir(h.a)));
    h.settings("global"); h.inject(h.a);
    const save = (args: string) => h.commands.get("remember").handler(args, h.ctx(h.a));
    await save("pin scope:global 使用中文"); await save("本地需求");
    assert.match(h.inject(h.b).pi_compact_authority, /使用中文/);
    assert.doesNotMatch(h.inject(h.b).pi_compact_authority, /本地需求/);
    const id = loadMemories(GLOBAL)[0].id;
    await save("supersede:" + id + " 使用英语");
    assert.match(h.inject(h.b).pi_compact_authority, /使用英语/);
    h.settings("off"); assert.equal(h.inject(h.a).pi_compact_authority, undefined);
    h.settings("project"); assert.match(h.inject(h.a).pi_compact_authority, /本地需求/);
    assert.equal(h.inject(h.b).pi_compact_authority, undefined);
    assert.deepEqual(readdirSync(h.a), []);
    const data = readFileSync(memoryLogPath(h.a));
    const legacy = join(h.b, ".pi", "pi-compact");
    mkdirSync(legacy, { recursive: true }); writeFileSync(join(legacy, "memory.jsonl"), data);
    migrateLegacyMemory(h.b); migrateLegacyMemory(h.b);
    assert.deepEqual(readFileSync(memoryLogPath(h.b)), data);
    assert.deepEqual(readFileSync(join(legacy, "memory.jsonl")), data);
  } finally { h.close(); }
});
