import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";

export const hashText = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/** 规范化对象后再哈希，避免键插入顺序破坏链式校验。 */
export const stableHash = (value: unknown): string => hashText(JSON.stringify(stableValue(value)));

const stableValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    output[key] = stableValue((value as Record<string, unknown>)[key]);
  }
  return output;
};

export const ensureDir = (directory: string): void => {
  mkdirSync(directory, { recursive: true });
};

const endsWithNewline = (path: string): boolean => {
  if (!existsSync(path)) return true;
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return true;
    const buf = Buffer.alloc(1);
    readSync(fd, buf, 0, 1, size - 1);
    return buf[0] === 10;
  } finally {
    closeSync(fd);
  }
};

/** 追加前若存在半行，先补换行，避免新行与损坏尾部粘连；返回是否补写了换行。 */
const sealPartialLine = (path: string): boolean => {
  if (!existsSync(path) || endsWithNewline(path)) return false;
  appendFileSync(path, "\n");
  return true;
};

export const readJsonl = (path: string): unknown[] => {
  if (!existsSync(path)) return [];
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return parseRows(text);
};

export const parseJsonlRows = (text: string): unknown[] => {
  const rows: unknown[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // 半行或损坏行：安全跳过，不让整份日志失效。
    }
  }
  return rows;
};

const parseRows = parseJsonlRows;

/** 只读重放。文件变化时先核对旧字节的完整摘要，不依赖大小或尾行推断只追加。
 * 写入事务不能使用它。仅保留最近两份小日志的重放状态，不缓存断链或未封行的结果。 */
export const incrementalReader = <T>(replay: (rows: unknown[], previous: T | undefined, path: string) => {
  state: T; valid: boolean; weight?: number;
}) => {
  const cache = new Map<string, { bytes: number; digest: string; state: T }>();
  return {
    clear: () => cache.clear(),
    read(path: string) {
      const data = readFileSync(path);
      const previous = cache.get(path);
      cache.delete(path);
      const hash = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
      const reuse = previous && data.length >= previous.bytes && hash(data.subarray(0, previous.bytes)) === previous.digest;
      const start = reuse ? previous.bytes : 0;
      const rows = parseRows(data.toString("utf8", start));
      const result = replay(rows, reuse ? previous.state : undefined, path);
      if (result.valid && data.at(-1) === 10 && data.length <= 4 * 1024 * 1024 && (result.weight ?? 0) <= 20000) {
        if (cache.size >= 2) cache.delete(cache.keys().next().value!);
        cache.set(path, { bytes: data.length, digest: hash(data), state: result.state });
      }
      return { state: result.state, incremental: !!reuse };
    },
  };
};

export const appendJsonlBatch = (path: string, values: unknown[]): string => {
  if (values.length === 0) return "";
  ensureDir(dirname(path));
  const sealed = sealPartialLine(path);
  // 单次调用可写入多条事件，但仍按固定大小分块，避免一次性构造超大字符串。
  // 返回实际追加到文件的文本，供调用方在不重读文件的情况下更新可信前缀检查点。
  let written = sealed ? "\n" : "";
  let buffer = "";
  for (const value of values) {
    const line = `${JSON.stringify(value)}\n`;
    if (buffer.length > 0 && buffer.length + line.length > 1024 * 1024) {
      appendFileSync(path, buffer);
      written += buffer;
      buffer = "";
    }
    buffer += line;
  }
  if (buffer.length > 0) {
    appendFileSync(path, buffer);
    written += buffer;
  }
  return written;
};

export const appendJsonl = (path: string, value: unknown): string => appendJsonlBatch(path, [value]);
