import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HANDOFF_TRUST } from "../src/core/handoff.ts";
import { maintain, pruneCaches } from "../src/core/maintenance.ts";
import { storeDir } from "../src/core/paths.ts";
import { unpackLog } from "../src/core/segments.ts";
import { appendMemoryEvents, loadMemories, memoryLogPath, readMemoryEvents, windowLogPath, withMemoryLogLock, type MemoryEventInput } from "../src/core/store.ts";
import { appendSessionSummary, readSessionSummaryEvents, sessionSummaryLogPath } from "../src/core/summary.ts";

const records = (n: number): MemoryEventInput[] => Array.from({ length: n }, (_, i) => ({
  type: "create", recordId: "m" + i, ts: "2010-01-01", author: i ? "model" : "user",
  payload: { content: ("中文和表情😀" + i).repeat(16), kind: "fact", scope: "workspace", priority: "normal", status: i ? "provisional" : "active", sourceHash: "h", sourceEntryIds: [] },
}));

test("归档逐字节无损，重启可续写；损坏拒绝追加，不截断权威日志", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pc-pack-"));
  try {
    const batch = appendMemoryEvents(cwd, records(1000));
    const raw = Buffer.from(batch.map((event) => JSON.stringify(event) + "\n").join(""));
    const path = memoryLogPath(cwd);
    assert.ok(statSync(path).size < raw.length * 0.5);
    assert.deepEqual(unpackLog(readFileSync(path)), raw);
    assert.deepEqual(readMemoryEvents(cwd), batch);
    const pin = { type: "pin", recordId: "m0", author: "user", payload: {} } as const;
    assert.equal(appendMemoryEvents(cwd, [pin])[0].prevHash, batch.at(-1)?.hash);
    const broken = readFileSync(path);
    broken[27] ^= 255;
    writeFileSync(path, broken);
    assert.throws(() => appendMemoryEvents(cwd, [pin]));
    assert.deepEqual(readFileSync(path), broken);
    assert.deepEqual(loadMemories(cwd), []);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("自动维护不等待锁；过期候选终结且回收缓存不触及权威记忆", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pc-gc-"));
  try {
    const path = memoryLogPath(cwd);
    appendMemoryEvents(cwd, records(150));
    writeFileSync(path + ".lock", "busy");
    assert.throws(() => withMemoryLogLock(cwd, () => {}, false), /繁忙/);
    await maintain(cwd, () => true);
    assert.equal(loadMemories(cwd)[1].status, "provisional");
    rmSync(path + ".lock");
    await maintain(cwd, () => true);
    assert.equal(loadMemories(cwd)[1].status, "resolved");
    assert.equal(loadMemories(cwd)[0].status, "active");
    mkdirSync(join(storeDir(cwd), "sessions"), { recursive: true });
    const summary = sessionSummaryLogPath(cwd, "s");
    const other = join(storeDir(cwd), "unknown");
    writeFileSync(other, "未识别的文件");
    for (let i = 0; i < 25; i++) appendSessionSummary({ cwd, sessionId: "s", sourceHash: "h", compactionEntryId: "c" + i, records: [], maxEvidence: 5,
      handoff: { version: 1, trust: HANDOFF_TRUST, items: [{ entryId: "u", kind: "user", slot: "request", excerpt: "历史参考".repeat(320) }] } });
    assert.equal(readSessionSummaryEvents(cwd, "s").length, 25);
    writeFileSync(windowLogPath(cwd), "{}\n");
    const limits = { project: 1, total: 1, ttl: 1 };
    await pruneCaches(Date.now(), limits, () => false);
    assert.ok(existsSync(summary));
    await pruneCaches(Date.now(), limits);
    assert.ok(!existsSync(summary) && !existsSync(windowLogPath(cwd)));
    assert.ok(existsSync(other) && existsSync(path));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
