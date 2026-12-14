export interface InjectionStats {
  hits: number;
  misses: number;
  lastChars: number;
  lastTokens: number;
  lastAt?: string;
}

export interface CompactStats {
  lastReason?: string;
  /** 提交阶段耗时（窗口/摘要/派生写入），不含 Pi 的准备阶段。 */
  lastDurationMs?: number;
  lastRecords?: number;
  lastCheckpointChars?: number;
  lastDerivedCreated?: number;
  lastAt?: string;
}

export interface UsageTotals {
  requests: number;
  input: number;
  read: number;
  write: number;
  writeCost: number;
  priced: number;
}

interface ProviderStats {
  provider: string;
  model: string;
  scope: string;
  windowId: string;
  window: UsageTotals;
  total: UsageTotals;
  first: UsageTotals;
  second: UsageTotals;
  steady: UsageTotals;
}

const emptyUsage = (): UsageTotals => ({ requests: 0, input: 0, read: 0, write: 0, writeCost: 0, priced: 0 });
const providers = new Map<string, ProviderStats>();
const windows = new Map<string, { id: string; position: number }>();
const scopeOf = (cwd: string, id: string) => JSON.stringify([cwd, id]);
const remember = <T>(map: Map<string, T>, key: string, value: T) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > 128) map.delete(map.keys().next().value!);
};

/** 只将进程实际见证的压缩计为首轮；恢复旧会话时不伪造压缩事件。 */
export const trackWindow = (cwd: string, sessionId: string, id: string, committed = false): void => {
  const key = scopeOf(cwd, sessionId);
  if (windows.get(key)?.id !== id) remember(windows, key, { id, position: committed ? 0 : 2 });
};

interface UsageMessage {
  provider?: string;
  api?: string;
  model?: string;
  usage?: { input?: number; cacheRead?: number; cacheWrite?: number; cost?: { cacheWrite?: number } };
}

export const trackUsage = (cwd: string, sessionId: string, message: UsageMessage): void => {
  const usage = message.usage;
  if (!usage || !message.model || !(message.provider || message.api)) return;
  const { input, cacheRead: read, cacheWrite: write } = usage;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!valid(input) || !valid(read) || !valid(write) || !(input + read + write)) return;
  const scope = scopeOf(cwd, sessionId);
  const window = windows.get(scope) ?? { id: "", position: 2 };
  const provider = message.provider || message.api!;
  const key = JSON.stringify([scope, provider, message.model]);
  const stats = providers.get(key) ?? {
    provider, model: message.model, scope, windowId: window.id, window: emptyUsage(),
    total: emptyUsage(), first: emptyUsage(), second: emptyUsage(), steady: emptyUsage(),
  };
  if (stats.windowId !== window.id) {
    stats.windowId = window.id;
    stats.window = emptyUsage();
  }
  const stage = window.position === 0 ? stats.first : window.position === 1 ? stats.second : stats.steady;
  window.position++;
  for (const totals of [stats.total, stats.window, stage]) {
    totals.requests++;
    totals.input += input;
    totals.read += read;
    totals.write += write;
    const cost = usage.cost?.cacheWrite;
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
      totals.writeCost += cost;
      totals.priced++;
    }
  }
  remember(providers, key, stats);
};

export const providerStats = (cwd: string, sessionId: string) => {
  const scope = scopeOf(cwd, sessionId);
  const current = windows.get(scope)?.id ?? "";
  return [...providers.values()].filter((row) => row.scope === scope)
    .map((row) => ({ ...row, window: row.windowId === current ? row.window : emptyUsage(), windowId: current }));
};

export const cacheRate = ({ input, read, write }: UsageTotals): string =>
  input + read + write ? (100 * read / (input + read + write)).toFixed(1) + "%" : "无样本";

const readStats = () => ({ hits: 0, misses: 0, rejected: 0, evictions: 0, incremental: 0 });
const recallStats = () => ({ injected: 0, tokens: 0, indexed: 0, reused: 0 });

export interface RuntimeStats {
  read: ReturnType<typeof readStats>;
  recall: ReturnType<typeof recallStats>;
  injection: InjectionStats;
  compact: CompactStats;
}

export const runtimeStats: RuntimeStats = {
  read: readStats(), recall: recallStats(),
  injection: { hits: 0, misses: 0, lastChars: 0, lastTokens: 0 },
  compact: {},
};

/** 仅供测试和诊断重置；生产路径只增量更新。 */
export const resetRuntimeStats = (): void => {
  providers.clear();
  windows.clear();
  runtimeStats.read = readStats();
  runtimeStats.recall = recallStats();
  runtimeStats.injection = { hits: 0, misses: 0, lastChars: 0, lastTokens: 0 };
  runtimeStats.compact = {};
};
