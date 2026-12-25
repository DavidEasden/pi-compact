import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { agentDirectory, projectRoot } from "./core/paths.ts";
import type { MemoryMode } from "./types.ts";
import { join } from "node:path";
import type { ActiveContextSettings, MemorySettings, PiCompactConfig, SessionSummarySettings, WindowSettings } from "./types.ts";

export const DEFAULT_CONFIG: PiCompactConfig = {
  enabled: true,
  overrideDefaultCompaction: true,
  summaryMaxChars: 12000,
  autoRecall: true,
  autoRecallMaxChars: 2400,
  recallMaxResults: 3,
  recallMaxChars: 16000,
  debug: false,
  activeContext: { enabled: true, delta: true, mask: true, minChars: 1600, targetChars: 32_000, keepRecent: 10, batchSize: 8 },
  memory: {
    mode: "project",
    enabled: true,
    pinnedInjection: true,
    hintMaxChars: 4000,
    deriveOnCompact: true,
  },
  window: {
    manifest: true,
  },
  sessionSummary: {
    enabled: true,
    inject: true,
    maxChars: 6000,
    maxEvidence: 80,
  },
};

const configPath = (cwd: string): string => join(cwd, ".pi", "pi-compact.json");
const globalConfigPath = (): string => join(agentDirectory(), "pi-compact.json");

const asRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
};

// 原生文件和 SDK 合并值共用同一校验；结构错误不能被解释为“未配置、允许记忆”。
const nativeOptions = (settings: Record<string, unknown> | undefined): Record<string, unknown> => {
  if (settings?.piCompact === undefined) return {};
  const options = asRecord(settings.piCompact);
  if (!options) throw new Error("piCompact 必须是对象");
  const memory = asRecord(options.memory);
  if (options.memory !== undefined && !memory) throw new Error("piCompact.memory 必须是对象");
  const enabled = memory?.enabled === undefined ? options.memoryEnabled : memory.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("记忆开关必须是布尔值");
  return options;
};

const optionalBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

const optionalPositiveInteger = (value: unknown, maximum: number): number | undefined => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return undefined;
  return Math.min(value, maximum);
};

type PartialMemorySettings = Partial<MemorySettings>;
type PartialWindowSettings = Partial<WindowSettings>;
type PartialSessionSummarySettings = Partial<SessionSummarySettings>;

/** 只保留解析成功且类型合法的字段；缺失与非法字段都不出现在结果里，由下层配置/默认值补齐。 */
interface PartialConfig {
  enabled?: boolean;
  overrideDefaultCompaction?: boolean;
  summaryMaxChars?: number;
  autoRecall?: boolean;
  legacyRecallOff?: boolean;
  autoRecallMaxChars?: number;
  recallMaxResults?: number;
  recallMaxChars?: number;
  debug?: boolean;
  activeContext?: Partial<ActiveContextSettings>;
  memory?: PartialMemorySettings;
  window?: PartialWindowSettings;
  sessionSummary?: PartialSessionSummarySettings;
}

const parsePartialConfig = (parsed: Record<string, unknown>): PartialConfig => {
  const partial: PartialConfig = {};
  const set = <K extends keyof PartialConfig>(key: K, value: PartialConfig[K] | undefined): void => {
    if (value !== undefined) partial[key] = value;
  };
  set("enabled", optionalBoolean(parsed.enabled));
  set("overrideDefaultCompaction", optionalBoolean(parsed.overrideDefaultCompaction));
  set("summaryMaxChars", optionalPositiveInteger(parsed.summaryMaxChars, 100_000));
  set("autoRecall", optionalBoolean(parsed.autoRecall));
  // 旧配置只在读取时合并为开关；保留全局与项目配置原有的逐字段覆盖顺序。
  const legacy = parsed.autoRecallMode;
  if (legacy === "off" || legacy === "hint" || legacy === "full") partial.legacyRecallOff = legacy === "off";
  set("autoRecallMaxChars", optionalPositiveInteger(parsed.autoRecallMaxChars, 50_000));
  set("recallMaxResults", optionalPositiveInteger(parsed.recallMaxResults, 30));
  set("recallMaxChars", optionalPositiveInteger(parsed.recallMaxChars, 100_000));
  set("debug", optionalBoolean(parsed.debug));

  const active = asRecord(parsed.activeContext);
  if (active) {
    const settings: Partial<ActiveContextSettings> = {};
    for (const key of ["enabled", "delta", "mask"] as const) {
      if (typeof active[key] === "boolean") settings[key] = active[key];
    }
    const target = optionalPositiveInteger(active.targetChars, 1_000_000);
    if (target !== undefined) settings.targetChars = target;
    for (const key of ["minChars", "keepRecent", "batchSize"] as const) {
      const value = optionalPositiveInteger(active[key], key === "minChars" ? 100_000 : 1000);
      if (value !== undefined) settings[key] = value;
    }
    partial.activeContext = settings;
  }

  const memoryNested = asRecord(parsed.memory) ?? {};
  const memory: PartialMemorySettings = {};
  const setMemory = <K extends keyof MemorySettings>(key: K, value: MemorySettings[K] | undefined): void => {
    if (value !== undefined) memory[key] = value;
  };
  if (memoryNested.mode !== undefined) setMemory("mode", memoryMode(memoryNested.mode));
  setMemory("enabled", optionalBoolean(memoryNested.enabled ?? parsed.memoryEnabled));
  setMemory("pinnedInjection", optionalBoolean(memoryNested.pinnedInjection ?? parsed.memoryPinnedInjection));
  setMemory("hintMaxChars", optionalPositiveInteger(memoryNested.hintMaxChars ?? parsed.memoryHintMaxChars, 50_000));
  setMemory("deriveOnCompact", optionalBoolean(memoryNested.deriveOnCompact ?? parsed.memoryDeriveOnCompact));
  if (Object.keys(memory).length > 0) partial.memory = memory;

  const windowNested = asRecord(parsed.window) ?? {};
  const window: PartialWindowSettings = {};
  const manifest = optionalBoolean(windowNested.manifest ?? parsed.windowManifest);
  if (manifest !== undefined) window.manifest = manifest;
  if (Object.keys(window).length > 0) partial.window = window;

  const summaryNested = asRecord(parsed.sessionSummary) ?? {};
  const sessionSummary: PartialSessionSummarySettings = {};
  const summaryEnabled = optionalBoolean(summaryNested.enabled);
  if (summaryEnabled !== undefined) sessionSummary.enabled = summaryEnabled;
  const summaryInject = optionalBoolean(summaryNested.inject);
  if (summaryInject !== undefined) sessionSummary.inject = summaryInject;
  const summaryMaxChars = optionalPositiveInteger(summaryNested.maxChars, 30_000);
  if (summaryMaxChars !== undefined) sessionSummary.maxChars = summaryMaxChars;
  const summaryMaxEvidence = optionalPositiveInteger(summaryNested.maxEvidence, 500);
  if (summaryMaxEvidence !== undefined) sessionSummary.maxEvidence = Math.max(2, summaryMaxEvidence);
  if (Object.keys(sessionSummary).length > 0) partial.sessionSummary = sessionSummary;

  return partial;
};

type ParsedConfigFile =
  | { ok: true; partial: PartialConfig }
  | { ok: false; error: string; partial?: PartialConfig };

/** 按 stat 指纹缓存解析结果，避免每个 hook 都重新读盘与 JSON.parse。 */
const configFileCache = new Map<string, { key: string; result: ParsedConfigFile }>();
/** 解析失败时沿用该路径上次成功解析的配置，避免一次手误把运行中的设置整体打回默认。 */
const lastValidPartial = new Map<string, PartialConfig>();
const configWarnings = new Map<string, string>();

const statKeyOf = (path: string): string | undefined => {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
};

const readConfigLayer = (path: string, native = false): ParsedConfigFile | undefined => {
  const key = statKeyOf(path);
  if (key === undefined) {
    configFileCache.delete(path);
    return undefined;
  }
  const cached = configFileCache.get(path);
  if (cached?.key === key) return cached.result;
  let result: ParsedConfigFile;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      result = { ok: false, error: "配置必须是 JSON 对象" };
    } else {
      const settings = parsed as Record<string, unknown>;
      const partial = parsePartialConfig(native ? nativeOptions(settings) : settings);
      lastValidPartial.set(path, partial);
      result = { ok: true, partial };
    }
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!result.ok) {
    const previous = lastValidPartial.get(path);
    if (previous) result = { ...result, partial: previous };
  }
  configFileCache.set(path, { key, result });
  return result;
};

const memoryMode = (value: unknown): MemoryMode => value === "project" || value === "global" ? value : "off";
const restrict = (a: MemoryMode, b?: MemoryMode): MemoryMode =>
  a === "off" || b === "off" ? "off" : a === "project" || b === "project" ? "project" : "global";

// getSettings 返回的是合并结果，不能据此授权全局共享。只有用户级 settings.json 能扩大范围。
export const loadConfig = (cwd: string, ctx?: { isProjectTrusted?: () => boolean }, pi?: { getSettings?: () => unknown }): PiCompactConfig => {
  const projectPath = configPath(cwd);
  const globalPath = globalConfigPath();
  const merged: PiCompactConfig = {
    ...DEFAULT_CONFIG,
    activeContext: { ...DEFAULT_CONFIG.activeContext },
    memory: { ...DEFAULT_CONFIG.memory },
    window: { ...DEFAULT_CONFIG.window },
    sessionSummary: { ...DEFAULT_CONFIG.sessionSummary },
  };
  let legacyRecallOff = false;
  const warnings: string[] = [];

  const applyLayer = (path: string, label: string, file: ParsedConfigFile | undefined): void => {
    if (!file) return;
    if (!file.ok) {
      warnings.push(`${label} 解析失败（${file.error}），已${file.partial ? "沿用上次有效配置" : "忽略该文件"}`);
    }
    const partial = file.partial;
    if (!partial) return;
    if (partial.enabled !== undefined) merged.enabled = partial.enabled;
    if (partial.overrideDefaultCompaction !== undefined) merged.overrideDefaultCompaction = partial.overrideDefaultCompaction;
    if (partial.summaryMaxChars !== undefined) merged.summaryMaxChars = partial.summaryMaxChars;
    if (partial.autoRecall !== undefined) merged.autoRecall = partial.autoRecall;
    if (partial.legacyRecallOff !== undefined) legacyRecallOff = partial.legacyRecallOff;
    if (partial.autoRecallMaxChars !== undefined) merged.autoRecallMaxChars = partial.autoRecallMaxChars;
    if (partial.recallMaxResults !== undefined) merged.recallMaxResults = partial.recallMaxResults;
    if (partial.recallMaxChars !== undefined) merged.recallMaxChars = partial.recallMaxChars;
    if (partial.debug !== undefined) merged.debug = partial.debug;
    if (partial.activeContext) Object.assign(merged.activeContext, partial.activeContext);
    if (partial.memory) merged.memory = { ...merged.memory, ...partial.memory };
    if (partial.window) merged.window = { ...merged.window, ...partial.window };
    if (partial.sessionSummary) merged.sessionSummary = { ...merged.sessionSummary, ...partial.sessionSummary };
  };

  const nativePath = join(agentDirectory(), "settings.json");
  const personal = readConfigLayer(nativePath, true);
  applyLayer(globalPath, globalPath, readConfigLayer(globalPath));
  const legacyOff = !merged.memory.enabled || merged.memory.mode === "off";
  applyLayer(nativePath, nativePath, personal);
  const choice = personal?.partial?.memory;
  let mode: MemoryMode = choice?.enabled === false || (personal && !personal.ok) ? "off"
    : choice?.mode ?? (legacyOff ? "off" : "project");
  let trusted = false;
  try { trusted = ctx?.isProjectTrusted?.() !== false; } catch { /* 无法核实信任状态时不启用记忆。 */ }
  if (trusted) {
    const root = projectRoot(cwd);
    for (const dir of new Set([root, cwd])) {
      const local = readConfigLayer(dir === cwd ? projectPath : configPath(dir));
      const native = readConfigLayer(join(dir, ".pi", "settings.json"), true);
      applyLayer(configPath(dir), ".pi/pi-compact.json", local);
      applyLayer(join(dir, ".pi", "settings.json"), ".pi/settings.json", native);
      const policy = native?.partial?.memory;
      if ((native && !native.ok) || policy?.enabled === false || (!policy?.mode && local?.partial?.memory?.enabled === false)) mode = "off";
      mode = restrict(mode, policy?.mode ?? local?.partial?.memory?.mode);
    }
  } else mode = "off";
  try {
    const options = nativeOptions(asRecord(pi?.getSettings?.()));
    const effective = asRecord(options.memory);
    if (effective?.mode !== undefined) mode = restrict(mode, memoryMode(effective.mode));
    if ((effective?.enabled ?? options.memoryEnabled) === false) mode = "off";
  } catch { mode = "off"; }
  merged.memory.mode = mode;
  merged.memory.enabled = mode !== "off";
  if (legacyRecallOff) merged.autoRecall = false;
  if (warnings.length > 0) configWarnings.set(cwd, warnings.join("；"));
  else configWarnings.delete(cwd);
  return merged;
};

/** 最近一次 loadConfig 遇到的配置问题（用于 UI 提示）；解析恢复后返回 undefined。 */
export const configWarning = (cwd: string): string | undefined => configWarnings.get(cwd);

export const scaffoldConfig = (cwd: string): void => {
  const path = configPath(cwd);
  if (existsSync(path) || existsSync(globalConfigPath())) return;
  try {
    const directory = join(cwd, ".pi");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, { flag: "wx" });
  } catch {
    // 配置文件是可选的，权限问题不应阻止扩展加载。
  }
};
