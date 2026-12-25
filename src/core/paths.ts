import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";

export const GLOBAL = Symbol("pi-compact-global");
export type Store = string | typeof GLOBAL;

export const agentDirectory = (): string => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".pi", "agent");
  return resolve(dir.replace(/^~(?=[/\\]|$)/, homedir()));
};

// 只认最近的工作树，不沿 .git 文件指向的共享仓库合并不同 worktree。
export const projectRoot = (cwd: string): string => {
  let path: string;
  try { path = realpathSync(cwd); } catch { return resolve(cwd); }
  for (let dir = path; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return path;
  }
};

export const dataDir = () => join(agentDirectory(), "pi-compact");
export const storeDir = (store: Store): string => store === GLOBAL
  ? join(dataDir(), "global")
  : join(dataDir(), "projects", createHash("sha256").update(projectRoot(store)).digest("hex"));
