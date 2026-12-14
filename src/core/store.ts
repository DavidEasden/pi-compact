import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MemoryEvent, MemoryRecord, WindowEvent, WindowManifest } from "../types.ts";
import { appendJsonl, appendJsonlBatch, ensureDir, hashText, incrementalReader, readJsonl, stableHash } from "./jsonl.ts";
import { withLogLock } from "./lock.ts";
import { isMemoryEvent, projectMemories } from "./projector.ts";

export { withLogLock } from "./lock.ts";

export const storeDir = (cwd: string): string => join(cwd, ".pi", "pi-compact");
export const memoryLogPath = (cwd: string): string => join(storeDir(cwd), "memory.jsonl");
export const windowLogPath = (cwd: string): string => join(storeDir(cwd), "windows.jsonl");

export const ensureStore = (cwd: string): string => {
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

export const withMemoryLogLock = <T>(cwd: string, fn: () => T): T => withLogLock(memoryLogPath(cwd), fn);
export const withWindowLogLock = <T>(cwd: string, fn: () => T): T => withLogLock(windowLogPath(cwd), fn);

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

/**
 * 在追加事务内使用：读取原始可解析行并计算可信前缀。
 * 若可信事件数不等于可解析行总数，说明日志在可信前缀后存在不接受的事件，
 * 此时追加只会让新事件物理落在坏行之后且永远不可见，必须拒绝并要求人工修复。
 * 不通过截断、重写或自动修复来隐藏问题。EOF 半行不可解析，不计入可解析行，因此仍可追加。
 */
const appendableEvents = <T extends { seq: number; prevHash: string; hash: string }>(
  logPath: string,
  logName: string,
  isEvent: (value: unknown) => value is T,
  hashOf: (event: T) => string,
): T[] => {
  const rows = readJsonl(logPath);
  const events = trustedPrefix(rows, isEvent, hashOf);
  if (events.length !== rows.length) {
    throw new Error(
      `pi-compact: ${logName} 日志在可信前缀之后存在不接受的事件（可信 ${events.length} 条 / 可解析 ${rows.length} 行），已拒绝追加。` +
        `请先人工修复日志（校验并移除坏行、重建哈希链）后再写入；不会自动截断或重写日志。`,
    );
  }
  return events;
};

export const readMemoryEvents = (cwd: string): MemoryEvent[] => trustedPrefix(readJsonl(memoryLogPath(cwd)), isMemoryEvent, hashMemoryEvent);

export const readWindowEvents = (cwd: string): WindowEvent[] => trustedPrefix(readJsonl(windowLogPath(cwd)), isWindowEvent, hashWindowEvent);

export const loadMemories = (cwd: string): MemoryRecord[] => projectMemories(readMemoryEvents(cwd));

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

export type MemoryEventInput = Omit<MemoryEvent, "seq" | "ts" | "prevHash" | "hash"> & { ts?: string };

export const appendMemoryEvents = (cwd: string, inputs: MemoryEventInput[]): MemoryEvent[] => {
  if (inputs.length === 0) return [];
  ensureStore(cwd);
  // 一次写入事务内完成读取、校验、算链和批量追加；
  // appendableEvents 仍对现有完整日志做可信前缀校验，坏行后拒绝追加的规则不变。
  return withMemoryLogLock(cwd, (): MemoryEvent[] => {
    const existing = appendableEvents(memoryLogPath(cwd), "memory.jsonl", isMemoryEvent, hashMemoryEvent);
    let last = existing.at(-1);
    const events: MemoryEvent[] = [];
    for (const input of inputs) {
      const event: MemoryEvent = {
        ...input,
        seq: (last?.seq ?? 0) + 1,
        ts: input.ts ?? new Date().toISOString(),
        prevHash: last?.hash ?? "",
        hash: "",
      };
      event.hash = hashMemoryEvent(event);
      events.push(event);
      last = event;
    }
    appendJsonlBatch(memoryLogPath(cwd), events);
    return events;
  });
};

export const appendMemoryEvent = (cwd: string, input: MemoryEventInput): MemoryEvent => appendMemoryEvents(cwd, [input])[0];

export const appendWindowEvent = (cwd: string, manifest: WindowManifest): WindowEvent => {
  ensureStore(cwd);
  return withWindowLogLock(cwd, (): WindowEvent => {
    const existing = appendableEvents(windowLogPath(cwd), "windows.jsonl", isWindowEvent, hashWindowEvent);
    const last = existing.at(-1);
    const event: WindowEvent = {
      seq: (last?.seq ?? 0) + 1,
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
      prevHash: last?.hash ?? "",
      hash: "",
    };
    event.hash = hashWindowEvent(event);
    appendJsonl(windowLogPath(cwd), event);
    return event;
  });
};

export const contentHash = (content: string): string => hashText(content);
