import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { withLogLock } from "./lock.ts";
import { collectMemoryGarbage } from "./memory-gc.ts";
import { dataDir, GLOBAL, storeDir } from "./paths.ts";
import { packLog } from "./segments.ts";
import { memoryLogPath } from "./store.ts";

const DAY = 86_400_000;
const defaults = { project: 2 * 1024 ** 2, total: 32 * 1024 ** 2, ttl: 14 * DAY };
interface CacheFile { path: string; project: string; size: number; modified: number }

// 只枚举可重建缓存的已知路径，不跟随符号链接，不把长期记忆计入回收预算。
async function* entries(path: string) {
  try { for await (const item of await opendir(path)) yield item; } catch { /* 目录尚未创建或不可读。 */ }
}

export const pruneCaches = async (now = Date.now(), limits = defaults, allowed = () => true) => {
  const root = join(dataDir(), "projects");
  const files: CacheFile[] = [];
  const usage = new Map<string, number>();
  let total = 0;
  for await (const dir of entries(root)) {
    if (!dir.isDirectory() || !/^[0-9a-f]{64}$/.test(dir.name)) continue;
    const project = join(root, dir.name);
    const inspect = (path: string) => {
      try {
        const stat = lstatSync(path);
        if (!stat.isFile()) return;
        files.push({ path, project, size: stat.size, modified: stat.mtimeMs });
        usage.set(project, (usage.get(project) ?? 0) + stat.size);
        total += stat.size;
      } catch { /* 并发移除。 */ }
    };
    for await (const item of entries(project)) {
      if (item.isFile() && item.name === "windows.jsonl") inspect(join(project, item.name));
      if (!item.isDirectory() || item.name !== "sessions") continue;
      for await (const file of entries(join(project, item.name))) {
        if (file.isFile() && /^[0-9a-f]{64}\.jsonl$/.test(file.name)) inspect(join(project, item.name, file.name));
      }
    }
  }
  const oldest = files.sort((a, b) => a.modified - b.modified);
  const removed = new Set<string>();
  // 先按项目整理，避免一个大项目把其他小项目的缓存全部挤掉。
  for (const global of [false, true]) {
    for (const file of oldest) {
      if (global && total <= limits.total) break;
      const used = usage.get(file.project)!;
      if (removed.has(file.path) || (!global && used <= limits.project && now - file.modified < limits.ttl)) continue;
      if (!allowed()) return removed.size;
      try {
        withLogLock(file.path, () => {
          const current = lstatSync(file.path);
          if (!current.isFile() || current.size !== file.size || current.mtimeMs !== file.modified) return;
          unlinkSync(file.path);
          removed.add(file.path);
          usage.set(file.project, used - file.size);
          total -= file.size;
        }, false);
      } catch { /* 忙碌或已变更，软上限允许暂时超额。 */ }
      if (removed.size >= 32) return removed.size;
    }
  }
  return removed.size;
};

let lastSweep = 0;
const lastGc = new Map<string, number>();
export const maintain = async (cwd: string, allowed: () => boolean, global = false) => {
  const now = Date.now();
  for (const store of global ? [cwd, GLOBAL] as const : [cwd]) {
    const project = storeDir(store);
    const path = memoryLogPath(store);
    if (now - (lastGc.get(project) ?? 0) > DAY && existsSync(path) && allowed()) {
      try {
        withLogLock(path, () => {
          const result = collectMemoryGarbage(store, "expired", undefined, now);
          if (result.resolved || now - lstatSync(path).mtimeMs > DAY) packLog(path, 4096);
        }, false);
        if (lastGc.size >= 64) lastGc.delete(lastGc.keys().next().value!);
        lastGc.set(project, now);
      } catch { /* 不等待其他写者，下次空闲时重试。 */ }
    }
  }
  if (now - lastSweep < 3600_000 || !allowed()) return;
  lastSweep = now;
  await pruneCaches(now, defaults, allowed);
};
