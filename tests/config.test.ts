import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configWarning, DEFAULT_CONFIG, loadConfig, scaffoldConfig } from "../src/config.ts";
import { notifyConfigIssue } from "../src/hooks.ts";

const makeCwd = (): string => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-compact-config-merge-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  return cwd;
};

const writeProjectConfig = (cwd: string, value: unknown): void => {
  writeFileSync(join(cwd, ".pi", "pi-compact.json"), typeof value === "string" ? value : JSON.stringify(value));
};

test("项目配置按字段覆盖全局配置并合并嵌套对象", () => {
  const cwd = makeCwd();
  const home = mkdtempSync(join(tmpdir(), "pi-compact-home-"));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  try {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "pi-compact.json"), JSON.stringify({
      debug: true,
      summaryMaxChars: 5000,
      activeContext: { delta: false, batchSize: 4 },
      memory: { hintMaxChars: 1500, enabled: false },
    }));
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    // 项目只覆盖单个字段，不清空全局配置的其他字段。
    writeProjectConfig(cwd, { recallMaxResults: 7, memory: { enabled: true },
      activeContext: { mask: false, batchSize: 0, delta: "yes", minChars: 999999, keepRecent: 3 } });
    const config = loadConfig(cwd);
    assert.deepEqual(config.activeContext, { enabled: true, delta: false, mask: false, minChars: 100000, targetChars: 32000, keepRecent: 3, batchSize: 4 });
    assert.equal(config.debug, true);
    assert.equal(config.summaryMaxChars, 5000);
    assert.equal(config.recallMaxResults, 7);
    assert.equal(config.memory.enabled, false);
    assert.equal(config.memory.hintMaxChars, 1500);
    assert.equal(config.memory.deriveOnCompact, DEFAULT_CONFIG.memory.deriveOnCompact);

    // 非法字段被忽略，继续使用下层的合法值。
    writeProjectConfig(cwd, { debug: "yes", recallMaxResults: 0, memory: { hintMaxChars: -1 } });
    const fallback = loadConfig(cwd);
    assert.equal(fallback.debug, true);
    assert.equal(fallback.recallMaxResults, DEFAULT_CONFIG.recallMaxResults);
    assert.equal(fallback.memory.hintMaxChars, 1500);
    assert.equal(configWarning(cwd), undefined);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("配置解析失败时沿用上次有效配置并报告警告，修复后清除", () => {
  const cwd = makeCwd();
  try {
    writeProjectConfig(cwd, { debug: true, recallMaxResults: 9 });
    assert.equal(loadConfig(cwd).debug, true);
    assert.equal(loadConfig(cwd).recallMaxResults, 9);
    assert.equal(configWarning(cwd), undefined);

    writeProjectConfig(cwd, "{ broken json");
    const retained = loadConfig(cwd);
    assert.equal(retained.debug, true);
    assert.equal(retained.recallMaxResults, 9);
    assert.match(configWarning(cwd) ?? "", /pi-compact\.json 解析失败.*沿用上次有效配置/);

    // 同一警告只向 UI 提醒一次；配置修复后再次损坏允许重新提醒。
    const notes: string[] = [];
    const ctx = { ui: { notify(message: string, level: string) { notes.push(`${level}:${message}`); } } };
    loadConfig(cwd);
    notifyConfigIssue(ctx, cwd);
    notifyConfigIssue(ctx, cwd);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^warning:pi-compact:.*解析失败/);

    writeProjectConfig(cwd, { debug: false });
    assert.equal(loadConfig(cwd).debug, false);
    assert.equal(configWarning(cwd), undefined);
    notifyConfigIssue(ctx, cwd);

    writeProjectConfig(cwd, "[]");
    const nonObject = loadConfig(cwd);
    assert.equal(nonObject.debug, false);
    assert.match(configWarning(cwd) ?? "", /配置必须是 JSON 对象/);
    notifyConfigIssue(ctx, cwd);
    assert.equal(notes.length, 2);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("首次即损坏的配置被忽略并回退到默认值", () => {
  const cwd = makeCwd();
  try {
    writeProjectConfig(cwd, "{oops");
    const config = loadConfig(cwd);
    assert.deepEqual(config, DEFAULT_CONFIG);
    assert.match(configWarning(cwd) ?? "", /忽略该文件/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("脚手架配置不包含已移除的无效字段", () => {
  const cwd = makeCwd();
  try {
    scaffoldConfig(cwd);
    const written = JSON.parse(readFileSync(join(cwd, ".pi", "pi-compact.json"), "utf8"));
    assert.equal("history" in written, false);
    assert.equal("autoRecallMode" in written, false);
    assert.equal("proposalsProvisionalOnly" in written.memory, false);
    assert.deepEqual(loadConfig(cwd), DEFAULT_CONFIG);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
