import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

/** 调用方持有目标日志的锁；先验证临时文件，最后一次 rename 提交。 */
export const replaceFile = (path: string, data: Buffer, validate?: (bytes: Buffer) => void): void => {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true });
    const stored = readFileSync(temp);
    if (!stored.equals(data)) throw new Error("临时文件校验失败");
    validate?.(stored);
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* 提交成功时临时路径已经不存在。 */ }
  }
};
