import type { MemoryRecord } from "../types.ts";
import { isStaleProvisional } from "./memory-policy.ts";
import { appendMemoryEvents, loadMemories, withMemoryLogLock } from "./store.ts";
import type { Store } from "./paths.ts";
import type { MemoryEventInput } from "./store.ts";

export type MemoryGcMode = "expired" | "derived";

export interface MemoryGcResult {
  mode: MemoryGcMode;
  /** 当前日志投影出的记录总数，仅供诊断。 */
  scanned: number;
  /** 本次追加 resolve 事件的记录数。 */
  resolved: number;
}

const gcTarget = (record: MemoryRecord, mode: MemoryGcMode, now: number): boolean => {
  // 用户写入的权威记忆永不被清理；已终结的记录也不重复处理。
  if (record.status !== "provisional" || record.author === "user") return false;
  if (mode === "derived") return record.author === "rule";
  return isStaleProvisional(record, now);
};

/** 仅追加 resolve 事件，不删除或重写日志；保留完整可审计的哈希链。 */
export const collectMemoryGarbage = (
  cwd: Store,
  mode: MemoryGcMode,
  sessionId?: string,
  now = Date.now(),
): MemoryGcResult => withMemoryLogLock(cwd, () => {
  const records = loadMemories(cwd);
  const pending: MemoryEventInput[] = [];
  for (const record of records) {
    if (!gcTarget(record, mode, now)) continue;
    pending.push({
      type: "resolve",
      recordId: record.id,
      // 非用户事件只能由同一作者 resolve；projector 会校验 author 与当前 author 一致。
      author: record.author,
      sessionId: sessionId ?? record.sessionId,
      payload: { reason: `gc:${mode}` },
    });
  }
  if (pending.length > 0) appendMemoryEvents(cwd, pending);
  return { mode, scanned: records.length, resolved: pending.length };
});
