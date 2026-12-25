import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { replaceFile } from "./atomic.ts";

// 一个文件内顺序封存 gzip 帧，末尾仍可直接追加 JSONL。一次 rename 同时提交归档和活跃段，
// 读者无需取锁，也没有“归档已生效但原文尚未截断”的双写窗口。旧纯文本是零帧情形。
export const SEGMENT_BYTES = 64 * 1024;
const MAGIC = Buffer.from("\0PCG1");
const HEADER = MAGIC.length + 4 + 4 + 32;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const endOfArchive = (data: Buffer, blocks?: Buffer[]): number => {
  let offset = 0;
  while (data[offset] === 0) {
    const start = offset + HEADER;
    if (start >= data.length || !data.subarray(offset, offset + MAGIC.length).equals(MAGIC)) throw new Error("归档头损坏");
    const end = start + data.readUInt32BE(offset + MAGIC.length);
    const length = data.readUInt32BE(offset + MAGIC.length + 4);
    if (!length || length > SEGMENT_BYTES || data[end] !== 10) throw new Error("归档长度不符");
    if (blocks) {
      const plain = gunzipSync(data.subarray(start, end), { maxOutputLength: length });
      if (plain.length !== length || !digest(plain).equals(data.subarray(start - 32, start))) throw new Error("归档校验失败");
      blocks.push(plain);
    }
    offset = end + 1;
  }
  if (data.subarray(offset, offset + 128).includes(0)) throw new Error("日志前缀损坏");
  return offset;
};

export const unpackLog = (data: Buffer): Buffer => {
  const blocks: Buffer[] = [];
  const offset = endOfArchive(data, blocks);
  return offset ? Buffer.concat([...blocks, data.subarray(offset)]) : data;
};

/** 仅由持锁写者对已校验日志执行。跨帧的 UTF-8 字符在拼接字节后才解码。 */
export const packLog = (path: string, threshold = SEGMENT_BYTES): Buffer | undefined => {
  if (statSync(path).size < threshold) return;
  const data = readFileSync(path);
  const offset = endOfArchive(data);
  if (data.length - offset < threshold || data.at(-1) !== 10) return;
  const blocks = [data.subarray(0, offset)];
  for (let i = offset; i < data.length; i += SEGMENT_BYTES) {
    const bytes = data.subarray(i, i + SEGMENT_BYTES);
    const zipped = gzipSync(bytes, { level: 4 });
    const header = Buffer.alloc(HEADER);
    MAGIC.copy(header);
    header.writeUInt32BE(zipped.length, MAGIC.length);
    header.writeUInt32BE(bytes.length, MAGIC.length + 4);
    digest(bytes).copy(header, HEADER - 32);
    blocks.push(header, zipped, Buffer.from("\n"));
  }
  const next = Buffer.concat(blocks);
  if (next.length >= data.length) return;
  replaceFile(path, next, (stored) => {
    if (!unpackLog(stored.subarray(offset)).equals(data.subarray(offset))) throw new Error("归档回读不一致");
  });
  return next;
};
