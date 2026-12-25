import { unpackLog } from "./segments.ts";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MemoryEvent, MemoryRecord, WindowEvent, WindowManifest } from "../types.ts";
import { appendJsonl, appendJsonlBatch, ensureDir, hashText, incrementalReader, parseJsonlRows, readJsonl, stableHash } from "./jsonl.ts";
import { withLogLock } from "./lock.ts";
import { isMemoryEvent, projectMemories } from "./projector.ts";

export { withLogLock } from "./lock.ts";

import { projectRoot, storeDir, type Store } from "./paths.ts";
import { replaceFile } from "./atomic.ts";
export { storeDir };
export const memoryLogPath = (cwd: Store): string => join(storeDir(cwd), "memory.jsonl");
export const windowLogPath = (cwd: string): string => join(storeDir(cwd), "windows.jsonl");

export const ensureStore = (cwd: Store): string => {
  const directory = storeDir(cwd);
  ensureDir(directory);
  return directory;
};

export const newMemoryId = (): string => `mem_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
export const newWindowId = (sourceHash: string, seq: number): string => `win_${seq.toString(16)}_${sourceHash.slice(0, 8)}`;

const eventForHash = (event: MemoryEvent): unknown => ({
  seq: event.seq,
  ts: event.ts,
  type: event.type,
  recordId: event.recordId,
  prevHash: event.prevHash,
  author: event.author,
  sessionId: event.sessionId ?? "",
  payload: event.payload,
});

export const hashMemoryEvent = (event: Omit<MemoryEvent, "hash"> | MemoryEvent): string => stableHash(eventForHash(event as MemoryEvent));

const windowForHash = (event: WindowEvent): unknown => ({
  seq: event.seq,
  ts: event.ts,
  type: event.type,
  windowId: event.windowId,
  parentWindowId: event.parentWindowId ?? "",
  keptEntryId: event.keptEntryId,
  sourceCount: event.sourceCount,
  sourceHash: event.sourceHash,
  previousHash: event.previousHash,
  sourceEntryIds: event.sourceEntryIds,
  reason: event.reason,
  isSplitTurn: event.isSplitTurn,
  firstSourceEntryId: event.firstSourceEntryId ?? "",
  lastSourceEntryId: event.lastSourceEntryId ?? "",
  sessionId: event.sessionId ?? "",
  prevHash: event.prevHash,
});

export const hashWindowEvent = (event: Omit<WindowEvent, "hash"> | WindowEvent): string => stableHash(windowForHash(event as WindowEvent));

export const withMemoryLogLock = <T>(cwd: Store, fn: () => T, wait = true): T => {
  const path = memoryLogPath(cwd);
  return withLogLock(path, () => {
    // 启动时迁移可能因旧写者持锁被跳过。首次事务必须先迁移，不能用新库遮住旧记忆。
    if (typeof cwd === "string" && !existsSync(path)) migrateLegacyMemory(cwd);
    return fn();
  }, wait);
};
export const withWindowLogLock = <T>(cwd: string, fn: () => T, wait = true): T => withLogLock(windowLogPath(cwd), fn, wait);

const isWindowEvent = (value: unknown): value is WindowEvent => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  return Number.isSafeInteger(event.seq)
    && typeof event.ts === "string"
    && event.type === "open"
    && typeof event.windowId === "string"
    && typeof event.keptEntryId === "string"
    && typeof event.sourceHash === "string"
    && typeof event.previousHash === "string"
    && typeof event.hash === "string"
    && typeof event.prevHash === "string"
    && Array.isArray(event.sourceEntryIds);
};

/**
 * 严格链校验：seq 必须从 1 起严格连续，prevHash 必须等于上一条被接受事件的 hash。
 * 遇到首个非法/断链/重复/跳号事件即停止，只保留可信前缀，不跳过后接收后续。
 */
const trustedPrefix = <T extends { seq: number; prevHash: string; hash: string }>(
  rows: unknown[],
  isEvent: (value: unknown) => value is T,
  hashOf: (event: T) => string,
  previous?: { seq: number; hash: string },
): T[] => {
  const events: T[] = [];
  let expectedSeq = (previous?.seq ?? 0) + 1;
  let prevHash = previous?.hash ?? "";
  for (const row of rows) {
    if (!isEvent(row)) break;
    if (row.seq !== expectedSeq || row.prevHash !== prevHash) break;
    if (row.hash !== hashOf(row)) break;
    events.push(row);
    expectedSeq += 1;
    prevHash = row.hash;
  }
  return events;
};

/** 只导入根目录的完整旧链；不合并未知子目录，不修改原文件或覆盖已有新库。 */
export const migrateLegacyMemory = (cwd: string): void => {
  const target = memoryLogPath(cwd);
  if (existsSync(target)) return;
  const path = join(projectRoot(cwd), ".pi", "pi-compact", "memory.jsonl");
  if (!existsSync(path) || realpathSync(path) !== path || !statSync(path).isFile()) return;
  withLogLock(target, () => {
    if (existsSync(target)) return;
    const data = readFileSync(path);
    const rows = data.toString("utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
    const events = trustedPrefix(rows, isMemoryEvent, hashMemoryEvent);
    if (events.length !== rows.length || existsSync(path + ".lock") || !readFileSync(path).equals(data)) {
      throw new Error("旧记忆不完整或正在被其他进程写入");
    }
    if (events.length) replaceFile(target, data);
  }, false);
};

export const readMemoryEvents = (cwd: Store): MemoryEvent[] => trustedPrefix(readJsonl(memoryLogPath(cwd)), isMemoryEvent, hashMemoryEvent);

export const readWindowEvents = (cwd: string): WindowEvent[] => trustedPrefix(readJsonl(windowLogPath(cwd)), isWindowEvent, hashWindowEvent);

interface ChainEvent {
  seq: number;
  prevHash: string;
  hash: string;
}

interface LogCheckpoint {
  /** 已校验过的日志前缀字节数。 */
  bytes: number;
  /** 该前缀完整字节的 sha256，用于确认前缀未被篡改或截断。 */
  digest: string;
  lastSeq: number;
  lastHash: string;
}

const logCheckpoints = new Map<string, LogCheckpoint>();
const LOG_CHECKPOINT_LIMIT = 16;

const rememberCheckpoint = (path: string, checkpoint: LogCheckpoint): void => {
  logCheckpoints.delete(path);
  logCheckpoints.set(path, checkpoint);
  if (logCheckpoints.size > LOG_CHECKPOINT_LIMIT) {
    const oldest = logCheckpoints.keys().next().value;
    if (oldest !== undefined) logCheckpoints.delete(oldest);
  }
};

interface PreparedAppend {
  before: Buffer;
  cacheable: boolean;
  lastSeq: number;
  lastHash: string;
}

/** 不允许把不可读的日志视为空库从头写入。 */
const readLogBuffer = (path: string): Buffer | undefined => {
  try {
    return existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  } catch {
    return undefined;
  }
};

/**
 * 在追加事务内校验日志并返回末条可信事件。
 * 仅当缓存的整段前缀摘要仍然匹配时，才只解析并校验新增字节；否则退回全量逐条校验。
 * 任何不匹配、截断或新增字节中的坏事件都会走全量校验，保持原有“坏行后拒绝追加”的错误语义：
 * 若可信事件数不等于可解析行总数，说明日志在可信前缀后存在不接受的事件，
 * 此时追加只会让新事件物理落在坏行之后且永远不可见，必须拒绝并要求人工修复。
 * 不通过截断、重写或自动修复来隐藏问题。EOF 半行不可解析，不计入可解析行，因此仍可追加。
 */
const prepareAppend = <T extends ChainEvent>(
  logPath: string,
  logName: string,
  isEvent: (value: unknown) => value is T,
  hashOf: (event: T) => string,
): PreparedAppend => {
  const before = readLogBuffer(logPath);
  if (before === undefined) {
    throw new Error(`无法读取 ${logName}，拒绝追加`);
  }
  const cached = logCheckpoints.get(logPath);
  if (cached && before.length >= cached.bytes && hashText(before.subarray(0, cached.bytes)) === cached.digest) {
    const rows = parseJsonlRows(unpackLog(before.subarray(cached.bytes)).toString("utf8"));
    const events = trustedPrefix(rows, isEvent, hashOf, { seq: cached.lastSeq, hash: cached.lastHash });
    if (events.length === rows.length) {
      const last = events.at(-1);
      return {
        before,
        cacheable: true,
        lastSeq: last?.seq ?? cached.lastSeq,
        lastHash: last?.hash ?? cached.lastHash,
      };
    }
    // 新增字节含坏事件：退回全量校验，得到准确的可信前缀计数并抛出明确错误。
  }
  const rows = parseJsonlRows(unpackLog(before).toString("utf8"));
  const events = trustedPrefix(rows, isEvent, hashOf);
  if (events.length !== rows.length) {
    logCheckpoints.delete(logPath);
    throw new Error(
      `pi-compact: ${logName} 日志在可信前缀之后存在不接受的事件（可信 ${events.length} 条 / 可解析 ${rows.length} 行），已拒绝追加。` +
        `请先人工修复日志（校验并移除坏行、重建哈希链）后再写入；不会自动截断或重写日志。`,
    );
  }
  const last = events.at(-1);
  return { before, cacheable: true, lastSeq: last?.seq ?? 0, lastHash: last?.hash ?? "" };
};

/** 追加成功后用旧前缀与本次实际写入的字节更新检查点，不重新读取文件。 */
const commitCheckpoint = (logPath: string, prepared: PreparedAppend, events: ChainEvent[], written: string | Buffer): void => {
  const last = events.at(-1);
  if (!prepared.cacheable || !last || written.length === 0) return;
  const data = typeof written === "string" ? Buffer.concat([prepared.before, Buffer.from(written)]) : written;
  rememberCheckpoint(logPath, {
    bytes: data.length,
    digest: hashText(data),
    lastSeq: last.seq,
    lastHash: last.hash,
  });
};

interface MemorySnapshot {
  seq: number;
  hash: string;
  records: MemoryRecord[];
}

/** 增量重放必须保留全部状态，避免对已失效、非用户或重复 ID 的记录作出不同裁决。 */
export const memoryReader = incrementalReader<MemorySnapshot>((rows, previous) => {
  const events = trustedPrefix(rows, isMemoryEvent, hashMemoryEvent, previous);
  const last = events.at(-1) ?? previous;
  const records = projectMemories(events, previous?.records);
  return {
    state: { records, seq: last?.seq ?? 0, hash: last?.hash ?? "" },
    valid: events.length === rows.length,
    weight: records.length,
  };
});

/** 读取并投影全部记忆；复用增量读取缓存，并复制记录避免调用方污染缓存对象。 */
export const loadMemories = (cwd: Store): MemoryRecord[] => {
  const path = memoryLogPath(cwd);
  if (!existsSync(path)) return [];
  try {
    const records = memoryReader.read(path).state.records;
    return records.map((record) => ({ ...record, sourceEntryIds: [...record.sourceEntryIds] }));
  } catch {
    return projectMemories(readMemoryEvents(cwd));
  }
};

export type MemoryEventInput = Omit<MemoryEvent, "seq" | "ts" | "prevHash" | "hash"> & { ts?: string };

export const appendMemoryEvents = (cwd: Store, inputs: MemoryEventInput[]): MemoryEvent[] => {
  if (inputs.length === 0) return [];
  ensureStore(cwd);
  // 一次写入事务内完成读取、校验、算链和批量追加；
  // 校验优先复用可信前缀检查点，只解析新增字节；失配或坏行时退回全量校验，坏行后拒绝追加的规则不变。
  return withMemoryLogLock(cwd, (): MemoryEvent[] => {
    const logPath = memoryLogPath(cwd);
    const prepared = prepareAppend(logPath, "memory.jsonl", isMemoryEvent, hashMemoryEvent);
    let seq = prepared.lastSeq;
    let prevHash = prepared.lastHash;
    const events: MemoryEvent[] = [];
    for (const input of inputs) {
      const event: MemoryEvent = {
        ...input,
        seq: seq + 1,
        ts: input.ts ?? new Date().toISOString(),
        prevHash,
        hash: "",
      };
      event.hash = hashMemoryEvent(event);
      events.push(event);
      seq = event.seq;
      prevHash = event.hash;
    }
    const written = appendJsonlBatch(logPath, events);
    commitCheckpoint(logPath, prepared, events, written);
    return events;
  });
};

export const appendMemoryEvent = (cwd: Store, input: MemoryEventInput): MemoryEvent => appendMemoryEvents(cwd, [input])[0];

export const appendWindowEvent = (cwd: string, manifest: WindowManifest): WindowEvent => {
  ensureStore(cwd);
  return withWindowLogLock(cwd, (): WindowEvent => {
    const logPath = windowLogPath(cwd);
    const prepared = prepareAppend(logPath, "windows.jsonl", isWindowEvent, hashWindowEvent);
    const event: WindowEvent = {
      seq: prepared.lastSeq + 1,
      ts: manifest.createdAt,
      type: "open",
      windowId: manifest.windowId,
      parentWindowId: manifest.parentWindowId,
      keptEntryId: manifest.keptEntryId,
      sourceCount: manifest.sourceCount,
      sourceHash: manifest.sourceHash,
      previousHash: manifest.previousHash,
      sourceEntryIds: manifest.sourceEntryIds,
      reason: manifest.reason,
      isSplitTurn: manifest.isSplitTurn,
      firstSourceEntryId: manifest.firstSourceEntryId,
      lastSourceEntryId: manifest.lastSourceEntryId,
      sessionId: manifest.sessionId,
      prevHash: prepared.lastHash,
      hash: "",
    };
    event.hash = hashWindowEvent(event);
    const written = appendJsonl(logPath, event);
    commitCheckpoint(logPath, prepared, [event], written);
    return event;
  });
};

export const contentHash = (content: string): string => hashText(content);
