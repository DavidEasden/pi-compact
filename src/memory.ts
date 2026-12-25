import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerNewContext } from "./new-context.ts";
import { loadConfig } from "./config.ts";
import { GLOBAL, type Store } from "./core/paths.ts";
import { clip } from "./core/content.ts";
import { collectMemoryGarbage } from "./core/memory-gc.ts";
import { formatMemoryRead, formatMemorySearch } from "./core/memory-output.ts";
import { searchMemoryRecords, sortMemoryRecords } from "./core/memory-search.ts";
import { boundSourceEntryIds, contentTooLong, isStaleProvisional, MEMORY_MAX_CONTENT_CHARS } from "./core/memory-policy.ts";
import { appendMemoryEvent, appendMemoryEvents, contentHash, loadMemories, newMemoryId, withMemoryLogLock } from "./core/store.ts";
import type { MemoryKind, MemoryPriority, MemoryRecord, MemoryScope, MemoryStatus } from "./types.ts";

const KINDS = new Set<MemoryKind>(["fact", "preference", "constraint", "decision", "working", "derived"]);
const SCOPES = new Set<MemoryScope>(["workspace", "session"]);
const normalizeScopeInput = (value: string): MemoryScope | undefined => {
  if (value === "global") return "global";
  if (SCOPES.has(value as MemoryScope)) return value as MemoryScope;
  if (value === "project" || value === "user") return "workspace";
  return undefined;
};
const PRIORITIES = new Set<MemoryPriority>(["low", "normal", "high"]);
const STATUSES = new Set<MemoryStatus>(["provisional", "active", "pinned", "superseded", "resolved"]);

interface MemoryCommandInput {
  content: string;
  recordId?: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  priority?: MemoryPriority;
  status?: MemoryStatus;
  pin?: boolean;
  supersede?: string;
  query?: string;
}

const notify = (ctx: any, message: string, type: "info" | "warning" | "error" = "info"): void => {
  ctx.ui?.notify?.(message, type);
};

const sessionIdOf = (ctx: any): string | undefined => {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
};

/** session 记忆仅对创建它的 session 可见；workspace 记忆共享给同一 Pi cwd 下的 session。 */
const visibleToSession = (record: MemoryRecord, sessionId: string | undefined): boolean => (
  record.scope !== "session" || (sessionId !== undefined && record.sessionId === sessionId)
);

const visibleMemories = (cwd: Store, sessionId: string | undefined, global = false): MemoryRecord[] => {
  const local = loadMemories(cwd).filter((record) => (cwd === GLOBAL) === (record.scope === "global") && visibleToSession(record, sessionId));
  return global ? local.concat(visibleMemories(GLOBAL, sessionId)) : local;
};

const destination = (ctx: any, global: boolean, id?: string): Store =>
  global && id && visibleMemories(GLOBAL, sessionIdOf(ctx)).some((record) => record.id === id) ? GLOBAL : ctx.cwd;

const parseTokens = (args: string): MemoryCommandInput => {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const plain: string[] = [];
  const result: MemoryCommandInput = { content: "" };
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "pin") {
      result.pin = true;
      continue;
    }
    const separator = token.indexOf(":");
    if (separator <= 0) {
      plain.push(token);
      continue;
    }
    const key = token.slice(0, separator).toLowerCase();
    const value = token.slice(separator + 1);
    if (key === "id" || key === "recordid") result.recordId = value;
    else if (key === "kind" && KINDS.has(value as MemoryKind)) result.kind = value as MemoryKind;
    else if (key === "scope") {
      const scope = normalizeScopeInput(value);
      if (scope) result.scope = scope;
      else plain.push(token);
    } else if (key === "priority" && PRIORITIES.has(value as MemoryPriority)) result.priority = value as MemoryPriority;
    else if (key === "status" && STATUSES.has(value as MemoryStatus)) result.status = value as MemoryStatus;
    else if (key === "supersede") result.supersede = value;
    else if (key === "pin" && (value === "true" || value === "1")) result.pin = true;
    else plain.push(token);
  }
  result.content = plain.join(" ");
  result.query = result.content;
  return result;
};

const formatRecord = (record: MemoryRecord): string => (
  `- [${record.id}] ${record.status} ${record.kind} prio=${record.priority} author=${record.author} v${record.version}${record.supersedes ? ` supersedes=${record.supersedes}` : ""}\n  ${record.content}`
);

const createUserMemory = (cwd: Store, ctx: any, input: MemoryCommandInput, pin: boolean): MemoryRecord | undefined => {
  const content = input.content.trim();
  if (!content) return undefined;
  if (contentTooLong(content)) throw new Error(`记忆正文超过 ${MEMORY_MAX_CONTENT_CHARS} 字符上限`);
  const recordId = newMemoryId();
  const sessionId = sessionIdOf(ctx);
  // create(+pin) 是一个完整事务，放在同一把锁内；失败会抛出，不会假报成功。
  // create 与 pin 合并为一次批量追加，只做一次日志校验与写盘。
  return withMemoryLogLock(cwd, (): MemoryRecord | undefined => {
    const events: Parameters<typeof appendMemoryEvents>[1] = [{
      type: "create",
      recordId,
      author: "user",
      sessionId,
      payload: {
        kind: input.kind ?? "fact",
        content,
        scope: input.scope ?? "workspace",
        status: "active",
        priority: input.priority ?? "normal",
        sourceEntryIds: [],
        sourceHash: contentHash(content),
        provenance: "user:/remember",
      },
    }];
    if (pin) events.push({ type: "pin", recordId, author: "user", sessionId, payload: {} });
    appendMemoryEvents(cwd, events);
    return loadMemories(cwd).find((record) => record.id === recordId);
  });
};

const supersedeUserMemory = (cwd: Store, ctx: any, targetId: string, input: MemoryCommandInput, pin: boolean): MemoryRecord | undefined => {
  const newRecordId = newMemoryId();
  const sessionId = sessionIdOf(ctx);
  // 读取 current + supersede/pin 是一个事务，都在同一把锁内；成功返回前根据重读的 projected record 验证已生效。
  // supersede 与 pin 合并为一次批量追加，只做一次日志校验与写盘。
  return withMemoryLogLock(cwd, (): MemoryRecord | undefined => {
    const current = visibleMemories(cwd, sessionId).find((record) => record.id === targetId);
    if (!current || current.status === "superseded" || current.status === "resolved") return undefined;
    const content = input.content.trim() || current.content;
    if (contentTooLong(content)) throw new Error(`记忆正文超过 ${MEMORY_MAX_CONTENT_CHARS} 字符上限`);
    const events: Parameters<typeof appendMemoryEvents>[1] = [{
      type: "supersede",
      recordId: targetId,
      author: "user",
      sessionId,
      payload: {
        newRecordId,
        content,
        kind: input.kind ?? current.kind,
        scope: input.scope ?? current.scope,
        status: "active",
        priority: input.priority ?? current.priority,
        sourceEntryIds: current.sourceEntryIds,
        sourceHash: contentHash(content),
        provenance: "user:/remember",
      },
    }];
    if (pin || current.pinned) {
      events.push({ type: "pin", recordId: newRecordId, author: "user", sessionId, payload: {} });
    }
    appendMemoryEvents(cwd, events);
    const projected = loadMemories(cwd).find((record) => record.id === newRecordId);
    if (!projected || projected.supersedes !== targetId) {
      throw new Error(`supersede 后重读未发现新记录 ${newRecordId} 生效，事务结果与预期不符`);
    }
    return projected;
  });
};

export const registerMemory = (pi: ExtensionAPI): void => {
  pi.registerCommand("remember", {
    description: "把用户给出的事实写入权威长期记忆；可 pin，也可用 supersede:<id> 替换旧记忆",
    handler: async (args: string, ctx: any) => {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        notify(ctx, "pi-compact: 记忆功能已关闭。", "warning");
        return;
      }
      const input = parseTokens(args);
      if (input.scope === "session" && !sessionIdOf(ctx)) {
        notify(ctx, "pi-compact: 当前会话没有 sessionId，不能创建或改写 session 范围记忆。", "warning");
        return;
      }
      if (!input.content && !input.supersede && !input.recordId) {
        notify(ctx, "用法：/remember [pin] [kind:fact] [scope:workspace] 文本  或  /remember supersede:<id> 新文本", "warning");
        return;
      }
      const target = input.supersede ?? input.recordId;
      const global = config.memory.mode === "global";
      const store = target ? destination(ctx, global, target) : input.scope === "global" ? GLOBAL : ctx.cwd;
      if ((store === GLOBAL && !global) || (input.scope && (input.scope === "global") !== (store === GLOBAL))) {
        notify(ctx, "pi-compact: 未开启全局记忆或试图跨库替换记忆。", "warning");
        return;
      }
      let record: MemoryRecord | undefined;
      try {
        record = target
          ? supersedeUserMemory(store, ctx, target, input, input.pin === true)
          : createUserMemory(store, ctx, input, input.pin === true);
      } catch (error) {
        notify(ctx, `pi-compact: 记忆写入失败：${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      if (!record) {
        notify(ctx, "pi-compact: 未能写入记忆。请检查内容或目标 ID。", "warning");
        return;
      }
      notify(ctx, `pi-compact: 已写入记忆 ${record.id}（${record.status}）。这是用户权威记忆，不是模型摘要。`);
    },
  });

  pi.registerCommand("memories", {
    description: "列出或搜索长期记忆；可按 status:pinned 等过滤",
    handler: async (args: string, ctx: any) => {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        notify(ctx, "pi-compact: 记忆功能已关闭。", "warning");
        return;
      }
      const input = parseTokens(args);
      let records = visibleMemories(ctx.cwd, sessionIdOf(ctx), config.memory.mode === "global");
      if (input.status) records = records.filter((record) => record.status === input.status);
      else records = records.filter((record) => (
        (record.status === "pinned" || record.status === "active" || record.status === "provisional")
        && !isStaleProvisional(record)
      ));
      if (input.kind) records = records.filter((record) => record.kind === input.kind);
      if (input.query) records = searchMemoryRecords(records, input.query);
      else records = sortMemoryRecords(records);
      records = records.slice(0, 30);
      if (records.length === 0) {
        notify(ctx, "pi-compact: 没有匹配的记忆。使用 /remember 写入权威事实。");
        return;
      }
      notify(ctx, `pi-compact 记忆 ${records.length} 条：\n${records.map(formatRecord).join("\n")}`);
    },
  });

  pi.registerCommand("forget", {
    description: "将一条记忆标记为 resolved，不再进入工作记忆",
    handler: async (args: string, ctx: any) => {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        notify(ctx, "pi-compact: 记忆功能已关闭。", "warning");
        return;
      }
      const input = parseTokens(args);
      const recordId = input.recordId ?? args.trim().split(/\s+/).filter(Boolean)[0];
      if (!recordId) {
        notify(ctx, "用法：/forget <id>", "warning");
        return;
      }
      try {
        // 存在检查 + resolve 追加放在同一把锁内；返回成功前根据重读的 projected record 验证已 resolve。
        const store = destination(ctx, config.memory.mode === "global", recordId);
        const resolved = withMemoryLogLock(store, (): boolean => {
          const current = visibleMemories(store, sessionIdOf(ctx)).find((record) => record.id === recordId);
          if (!current) return false;
          appendMemoryEvent(store, { type: "resolve", recordId, author: "user", sessionId: sessionIdOf(ctx), payload: { reason: "user:/forget" } });
          const projected = loadMemories(store).find((record) => record.id === recordId);
          if (!projected || projected.status !== "resolved") {
            throw new Error(`resolve 后重读发现记忆 ${recordId} 仍为 ${projected?.status ?? "缺失"}，事务结果与预期不符`);
          }
          return true;
        });
        if (!resolved) {
          notify(ctx, `pi-compact: 找不到记忆 ${recordId}。`, "warning");
          return;
        }
      } catch (error) {
        notify(ctx, `pi-compact: 记忆写入失败：${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      notify(ctx, `pi-compact: 已 resolve 记忆 ${recordId}。`);
    },
  });

  pi.registerCommand("pi-compact-gc", {
    description: "清理过期或规则派生的 provisional 记忆；只追加 resolve 事件，不删除日志，也不影响用户记忆",
    handler: async (args: string, ctx: any) => {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        notify(ctx, "pi-compact: 记忆功能已关闭。", "warning");
        return;
      }
      const raw = args.trim().toLowerCase();
      const mode: "expired" | "derived" | undefined = raw === "" || raw === "expired" ? "expired" : raw === "derived" ? "derived" : undefined;
      if (!mode) {
        notify(ctx, "用法：/pi-compact-gc [expired|derived]；默认清理超期的 provisional 记忆", "warning");
        return;
      }
      try {
        const result = collectMemoryGarbage(ctx.cwd, mode, sessionIdOf(ctx));
        if (result.resolved === 0) {
          notify(ctx, `pi-compact: 没有需要清理的${mode === "derived" ? "规则派生" : "过期"} provisional 记忆。`);
          return;
        }
        notify(ctx, `pi-compact: 已 resolve ${result.resolved} 条${mode === "derived" ? "规则派生" : "过期"} provisional 记忆（仅追加事件，日志与用户记忆未受影响）。`);
      } catch (error) {
        notify(ctx, `pi-compact: 清理记忆失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerTool({
    name: "pi_memory_search",
    label: "Search long-term memory",
    description: "搜索当前工作区记忆。结果可能包含用户权威记忆与模型 provisional 提议；不要把 provisional 当成已确认事实。",
    promptSnippet: "搜索跨压缩仍保留的长期记忆",
    promptGuidelines: ["使用 pi_memory_search 查找长期记忆，不要把压缩 checkpoint 或模型自己的提议当成用户已确认事实。"],
    parameters: Type.Object({
      query: Type.Optional(Type.String()),
      status: Type.Optional(Type.String()),
      kind: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    async execute(_toolCallId: string, input: { query?: string; status?: string; kind?: string; limit?: number; offset?: number }, _signal: AbortSignal, _onUpdate: unknown, ctx: any) {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        return { content: [{ type: "text", text: "pi-compact: 记忆功能已关闭。" }], details: { count: 0 } };
      }
      let records = visibleMemories(ctx.cwd, sessionIdOf(ctx), config.memory.mode === "global");
      // 显式 status 优先：即使没有 query 也返回该状态（例如 resolved/superseded）。
      const explicitStatus = input.status && STATUSES.has(input.status as MemoryStatus) ? input.status as MemoryStatus : undefined;
      if (explicitStatus) records = records.filter((record) => record.status === explicitStatus);
      if (input.kind && KINDS.has(input.kind as MemoryKind)) records = records.filter((record) => record.kind === input.kind);
      if (input.query?.trim()) records = searchMemoryRecords(records, input.query);
      else if (!explicitStatus) records = records.filter((record) => (
        (record.status === "pinned" || record.status === "active" || record.status === "provisional")
        && !isStaleProvisional(record)
      ));
      records = sortMemoryRecords(records);
      const offset = input.offset ?? 0;
      const total = records.length;
      records = records.slice(offset, offset + (input.limit ?? 8));
      if (records.length === 0) {
        return { content: [{ type: "text", text: "pi-compact memory: 未找到匹配记忆。" }], details: { source: "memory-log", count: 0 } };
      }
      const result = formatMemorySearch(records, { query: input.query });
      const nextOffset = offset + result.shown < total ? offset + result.shown : undefined;
      return {
        content: [{ type: "text", text: result.text }],
        details: {
          source: "memory-log",
          count: result.shown,
          truncated: result.truncated || nextOffset !== undefined,
          ...(nextOffset !== undefined ? { nextOffset } : {}),
        },
      };
    },
  } as any);

  pi.registerTool({
    name: "pi_memory_read",
    label: "Read a memory record",
    description: "按 ID 读取一条长期记忆。长内容可用 offset/limit 分段，不要默认把全文灌入上下文。",
    promptSnippet: "按 ID 读取长期记忆，长内容请分段",
    promptGuidelines: ["读取记忆时使用 offset/limit 控制长度。"],
    parameters: Type.Object({
      recordId: Type.String(),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_toolCallId: string, input: { recordId: string; offset?: number; limit?: number }, _signal: AbortSignal, _onUpdate: unknown, ctx: any) {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        return { content: [{ type: "text", text: "pi-compact: 记忆功能已关闭。" }], details: { count: 0 } };
      }
      const record = visibleMemories(ctx.cwd, sessionIdOf(ctx), config.memory.mode === "global").find((item) => item.id === input.recordId);
      if (!record) {
        return { content: [{ type: "text", text: `pi-compact memory: 找不到 ${clip(input.recordId, 256)}` }], details: { count: 0 } };
      }
      const result = formatMemoryRead(record, { offset: input.offset, limit: input.limit });
      return {
        content: [{ type: "text", text: result.text }],
        details: {
          source: "memory-log",
          count: 1,
          truncated: result.truncated,
          ...(result.nextOffset !== undefined ? { nextOffset: result.nextOffset } : {}),
          metadataTruncated: result.metadataTruncated,
        },
      };
    },
  } as any);

  pi.registerTool({
    name: "pi_memory_propose",
    label: "Propose a provisional memory",
    description: "提出一条 provisional 记忆。模型提议不会自动变成 active 或 pinned，必须由用户 /remember 确认。",
    promptSnippet: "提出待用户确认的 provisional 记忆",
    promptGuidelines: ["只能提出 provisional 记忆；不要声称已经写入权威记忆。"],
    parameters: Type.Object({
      content: Type.String(),
      kind: Type.Optional(Type.String()),
      scope: Type.Optional(Type.String()),
      priority: Type.Optional(Type.String()),
      sourceEntryIds: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_toolCallId: string, input: { content: string; kind?: string; scope?: string; priority?: string; sourceEntryIds?: string[] }, _signal: AbortSignal, _onUpdate: unknown, ctx: any) {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        return { content: [{ type: "text", text: "pi-compact: 记忆功能已关闭。" }], details: { count: 0 } };
      }
      const content = input.content.trim();
      if (!content) {
        return { content: [{ type: "text", text: "pi-compact: content 不能为空。" }], details: { count: 0 } };
      }
      if (contentTooLong(content)) {
        return { content: [{ type: "text", text: `pi-compact: 记忆正文超过 ${MEMORY_MAX_CONTENT_CHARS} 字符上限，未写入。` }], details: { count: 0, rejected: true } };
      }
      const sessionId = sessionIdOf(ctx);
      if (input.scope === "global") return { content: [{ type: "text", text: "模型不能提出跨项目记忆。" }], details: { count: 0, rejected: true } };
      const scope = input.scope && SCOPES.has(input.scope as MemoryScope) ? input.scope as MemoryScope : "workspace";
      if (scope === "session" && !sessionId) {
        return { content: [{ type: "text", text: "pi-compact: 当前会话没有 sessionId，不能创建 session 范围记忆。" }], details: { count: 0, rejected: true } };
      }
      const sourceEntryIds = boundSourceEntryIds(input.sourceEntryIds ?? []);
      const recordId = newMemoryId();
      try {
        return withMemoryLogLock(ctx.cwd, () => {
          // 同一 scope/session 下相同正文的模型提议只保留一条，避免重复注入候选。
          const existing = loadMemories(ctx.cwd).find((record) => (
            record.author === "model"
            && record.status === "provisional"
            && record.scope === scope
            && (scope !== "session" || record.sessionId === sessionId)
            && record.content === content
          ));
          if (existing) {
            return {
              content: [{ type: "text", text: `已存在 provisional 记忆 ${existing.id}，本次未重复写入。` }],
              details: { source: "memory-log", recordId: existing.id, status: "provisional", deduplicated: true },
            };
          }
          appendMemoryEvent(ctx.cwd, {
            type: "create",
            recordId,
            author: "model",
            sessionId,
            payload: {
              kind: input.kind && KINDS.has(input.kind as MemoryKind) ? input.kind as MemoryKind : "fact",
              content,
              scope,
              status: "provisional",
              priority: input.priority && PRIORITIES.has(input.priority as MemoryPriority) ? input.priority as MemoryPriority : "normal",
              sourceEntryIds: sourceEntryIds.ids,
              sourceHash: contentHash(content),
              provenance: "model:pi_memory_propose",
            },
          });
          return {
            content: [{ type: "text", text: `已记录 provisional 记忆 ${recordId}。在用户 /remember 确认前，它不是权威事实，也不会被自动 pin。${sourceEntryIds.truncated ? " sourceEntryIds 已按上限截断。" : ""}` }],
            details: {
              source: "memory-log",
              recordId,
              status: "provisional",
              ...(sourceEntryIds.truncated ? { sourceEntryIdsTruncated: true } : {}),
            },
          };
        });
      } catch (error) {
        return {
          content: [{ type: "text", text: `pi-compact: 记忆写入失败，本次没有写入任何内容：${error instanceof Error ? error.message : String(error)}` }],
          details: { count: 0, error: true },
        };
      }
    },
  } as any);

  pi.registerTool({
    name: "pi_memory_update",
    label: "Update a provisional memory",
    description: "只能修改或撤回模型自己的 provisional 记忆。不能把提议升级为 active/pinned，也不能改写用户权威记忆。",
    promptSnippet: "修改或撤回 provisional 记忆",
    promptGuidelines: ["不要用 pi_memory_update 修改用户写入的 active/pinned 记忆。"],
    parameters: Type.Object({
      recordId: Type.String(),
      action: Type.Union([Type.Literal("edit"), Type.Literal("resolve")]),
      content: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId: string, input: { recordId: string; action: "edit" | "resolve"; content?: string }, _signal: AbortSignal, _onUpdate: unknown, ctx: any) {
      const config = loadConfig(ctx.cwd, ctx, pi);
      if (!config.memory.enabled) {
        return { content: [{ type: "text", text: "pi-compact: 记忆功能已关闭。" }], details: { count: 0 } };
      }
      const newRecordId = newMemoryId();
      // 读取 provisional + resolve/supersede 追加放在同一把锁内；返回成功前根据重读的 projected record 验证已生效。
      try {
        return withMemoryLogLock(ctx.cwd, (): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } => {
          const current = visibleMemories(ctx.cwd, sessionIdOf(ctx)).find((record) => record.id === input.recordId);
          if (!current) {
            return { content: [{ type: "text", text: `找不到记忆 ${input.recordId}` }], details: { count: 0 } };
          }
          if (current.status !== "provisional" || current.author !== "model") {
            return {
              content: [{ type: "text", text: `记忆 ${input.recordId} 不是模型 provisional 提议。请让用户使用 /remember 或 /forget。` }],
              details: { count: 0, rejected: true },
            };
          }
          if (input.action === "resolve") {
            appendMemoryEvent(ctx.cwd, { type: "resolve", recordId: current.id, author: "model", sessionId: sessionIdOf(ctx), payload: { reason: "model:withdraw" } });
            const projected = loadMemories(ctx.cwd).find((record) => record.id === current.id);
            if (!projected || projected.status !== "resolved") {
              throw new Error(`resolve 后重读发现记忆 ${current.id} 仍为 ${projected?.status ?? "缺失"}，事务结果与预期不符`);
            }
            return { content: [{ type: "text", text: `已撤回 provisional 记忆 ${current.id}。` }], details: { recordId: current.id, status: "resolved" } };
          }
          const content = input.content?.trim();
          if (!content) {
            return { content: [{ type: "text", text: "edit 需要提供 content。" }], details: { count: 0 } };
          }
          if (contentTooLong(content)) {
            return { content: [{ type: "text", text: `记忆正文超过 ${MEMORY_MAX_CONTENT_CHARS} 字符上限，未更新。` }], details: { count: 0, rejected: true } };
          }
          appendMemoryEvent(ctx.cwd, {
            type: "supersede",
            recordId: current.id,
            author: "model",
            sessionId: sessionIdOf(ctx),
            payload: {
              newRecordId,
              content,
              kind: current.kind,
              scope: current.scope,
              status: "provisional",
              priority: current.priority,
              sourceEntryIds: current.sourceEntryIds,
              sourceHash: contentHash(content),
              provenance: "model:pi_memory_update",
            },
          });
          const projected = loadMemories(ctx.cwd).find((record) => record.id === newRecordId);
          if (!projected || projected.status !== "provisional" || projected.supersedes !== current.id) {
            throw new Error(`supersede 后重读未发现新记录 ${newRecordId} 生效，事务结果与预期不符`);
          }
          return { content: [{ type: "text", text: `已更新 provisional 记忆 ${newRecordId}（替换 ${current.id}）。仍需用户确认才会成为权威记忆。` }], details: { recordId: newRecordId, status: "provisional" } };
        });
      } catch (error) {
        const action = input.action === "resolve" ? "撤回" : "更新";
        return { content: [{ type: "text", text: `pi-compact: 记忆写入失败，未${action}：${error instanceof Error ? error.message : String(error)}` }], details: { count: 0, error: true } };
      }
    },
  } as any);

  registerNewContext(pi);
};
