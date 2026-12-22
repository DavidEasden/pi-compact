import { createHash } from "node:crypto";
import type { MessageLike } from "../types.ts";
import type { SessionEvidence } from "./handoff.ts";

export interface ReportedTask {
  key: string;
  subject: string;
  status: "in_progress" | "pending" | "completed";
}

export interface WorkState {
  tasks?: ReportedTask[];
  modifiedBy?: "edit" | "write";
  checkStatus?: "failed" | "passed" | "cancelled" | "unknown";
  needsRecheck?: true;
  supersededBy?: string;
}

export const validTasks = (value: unknown): value is ReportedTask[] => Array.isArray(value) && value.length <= 50
  && value.every((task) => task && typeof task.key === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(task.key)
    && typeof task.subject === "string" && task.subject.trim().length > 0 && task.subject.length <= 160
    && ["in_progress", "pending", "completed"].includes(task.status))
  && new Set(value.map((task) => task.key)).size === value.length
  && value.filter((task) => task.status === "in_progress").length <= 1;

/** 只认 pi-todo 成功返回的完整快照，空列表表示清空，不从调用参数或助手自述推断。 */
export const reportedTasks = (message: MessageLike): ReportedTask[] | undefined => {
  if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError !== false) return;
  const details = message.details as { tasks?: unknown; error?: unknown } | undefined;
  if (!details || details.error || !validTasks(details.tasks)) return;
  return details.tasks.map(({ key, subject, status }) => ({ key, subject, status }));
};

export const validWorkState = (item: Record<string, unknown>) =>
  (item.tasks === undefined || (item.kind === "result" && validTasks(item.tasks)))
  && (item.modifiedBy === undefined || (item.kind === "result" && (item.modifiedBy === "edit" || item.modifiedBy === "write")))
  && (item.checkStatus === undefined || ((item.kind === "command" || item.kind === "result")
    && ["failed", "passed", "cancelled", "unknown"].includes(String(item.checkStatus))))
  && (item.needsRecheck === undefined || (item.needsRecheck === true && item.checkStatus === "passed"))
  && (item.supersededBy === undefined || (item.checkStatus !== undefined && typeof item.supersededBy === "string" && !!item.supersededBy));

export const checkStatus = (item: Pick<SessionEvidence, "isError" | "exitCode" | "checkStatus">) => {
  if (item.checkStatus === "cancelled") return "cancelled";
  if (item.isError || (item.exitCode !== undefined && item.exitCode !== 0)) return "failed";
  if (item.exitCode === 0 || item.isError === false) return "passed";
  return "unknown";
};

/** 先区分完整命令（包括参数和目录前缀），再截短显示；不因显示相同而合并两次检查。 */
export const longCheckId = (command: string) => createHash("sha256").update(command.trim()).digest("hex");

/** 只按分支先后顺序合并，不依赖各窗口内从零开始的 ordinal。 */
export const currentWork = (items: SessionEvidence[], focused: ReadonlyMap<string, string[]>): SessionEvidence[] => {
  const checks = new Map<string, string>();
  let plan = false;
  let changed = false;
  const result: SessionEvidence[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    let item = items[i];
    if (item.tasks) {
      if (plan) continue;
      plan = true;
    }
    if (item.modifiedBy) changed = true;
    if (item.isCheck) {
      const status = checkStatus(item);
      const command = item.command?.trim();
      if (command) {
        const key = item.checkId ?? command;
        const newer = checks.get(key) ?? item.supersededBy;
        if (newer) {
          // 点名的旧日志可作历史证据，但不能再次成为当前失败，哪怕配额只够显示这一条。
          if (focused.has(item.entryId)) result.push({ ...item, checkStatus: status, supersededBy: newer });
          continue;
        }
        // 取消或缺少终态的重试不能消除已知失败。
        if (status === "passed" || status === "failed") checks.set(key, item.entryId);
      }
      // 先于证据配额标记待复核；即使修改记录放不下，也不能把旧检查当作刚通过。
      if (changed && status === "passed" && !item.needsRecheck) item = { ...item, checkStatus: status, needsRecheck: true };
    }
    result.push(item);
  }
  return result.reverse();
};
