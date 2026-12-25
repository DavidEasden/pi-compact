/** 只统计真正展开的请求副本；索引、摘要、手动回查均不能算自动命中。 */
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { estimateTokensFromText } from "../src/core/content.ts";
import { recallHint, restoreHint } from "../src/core/recall-hint.ts";
import { hashRecords, recordsFromEntries } from "../src/core/session.ts";

const entry = (id, message) => ({ id, type: "message", message });
const user = (id, content) => entry(id, { role: "user", content });
const read = (id, path, content, args = {}) => [
  entry("call-" + id, { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path, ...args } }] }),
  entry(id, { role: "toolResult", toolName: "read", toolCallId: id, isError: false, content }),
];
const noise = "progress...\n".repeat(500);
const many = (fn) => Array.from({ length: 40 }, (_, i) => fn(i));
const log = [user("full", "refreshTokenExtra\n" + noise + "TS2345 at refreshToken()"),
  ...many((i) => user("prefix-" + i, "TS23456 refreshTokenExtra " + i)),
  ...many((i) => user("part-" + i, "refreshToken " + i))];
const files = [user("task", "检查 lib/report.ts 的导出逻辑"),
  ...read("setup", "config.json", "{}"), ...read("old", "lib/report.ts", "previous version"),
  ...read("new", "lib/report.ts", noise + "export function renderReport() {}"),
  ...read("other", "other/report.ts", "renderReport()"), ...read("bak", "lib/report.ts.bak", "not a source")];
const pages = [1, 401, 801, 1201, 1601].flatMap((offset) => read("p" + offset, "/work/src/table.ts",
  Array.from({ length: 400 }, (_, i) => `record at line ${offset + i} ;`).join("\n"), { offset, limit: 400 }));
const decisions = [user("topic", "关于日志轮转，我们决定采用按天轮转。"), user("en", "We decided to use SQLite for offline import."),
  ...many((i) => user("newer-" + i, "决定使用界面设计稿 " + i))];
const work = [user("goal", "核对第一轮的清单"), ...read("draft", "draft.txt", "version one"),
  ...read("done", "draft.txt", "version two"), user("next", "再处理其他工作"), ...read("other", "next.txt", "other work")];

// 目标 = 来源 ID + 必须实际可见的原文；无目标时任何展开都算误召回。
const cases = [
  [log, "回查 TS2345", "full", "TS2345"],
  [log, "查看 refreshToken 的 TS2345", "full", "TS2345 at refreshToken()"],
  [[user("goal", "定位问题"), ...read("build", "build.log", "readOrder()\n" + noise + "TS4321 at readOrder()"),
    entry("next", { role: "assistant", content: "类型不匹配" })], "readOrder 的 TS4321 前后发生了什么？", "build", "TS4321 at readOrder()"],
  [[user("goal", "处理支付模块"), user("new", "处理运输模块")], "继续支付模块的任务，下一步？", "goal", "处理支付模块"],
  [[user("shipping", "处理运输模块")], "继续支付模块的任务，下一步？"],
  [log, "TS234"], [log, "refreshTo"], [log, "继续"],
  [files, "最早的 lib/report.ts", "old", "previous version"],
  [files, "lib/report.ts 最新版本中的 renderReport", "new", "export function renderReport"],
  [files, "第二份文件的最新版本，取末尾", "new", "renderReport"],
  [files, "按最初讨论过的那项工作最后记录的状态继续，取末尾", "new", "renderReport"],
  [files, "report.ts 的最新版本"], [files, "lib/report.ts 的第 9999 行"],
  [pages, "src/table.ts:705", "p401", "record at line 705 ;"],
  [pages, "line 916 of /work/src/table.ts", "p801", "record at line 916 ;"],
  [pages, "请取 /work/src/table.ts 第 62 行", "p1", "record at line 62 ;"],
  [pages, "src/table.ts:2001"],
  [decisions, "按之前关于日志轮转的决定继续", "topic", "按天轮转"],
  [decisions, "Recall our previous decision on offline import", "en", "SQLite"],
  [decisions, "回查之前关于订单同步的决定"],
  [work, "按最初讨论的任务最新状态继续", "done", "version two"],
  [work, "Resume the original task from its last recorded state", "done", "version two"],
  [work, "第二份文件的最后一行", "done", "version two"],
  [work, "按之前的工作继续"],
  [[user("goal", "核对资料"), ...read("a", "a.txt", "a"), ...read("b", "b.txt", "b")], "最初任务的最新状态"],
];

export const checkRecovery = () => {
  let top = 0, hits = 0, positives = 0, falsePositives = 0;
  const failures = [];
  for (const [head, prompt, id, needle] of cases) {
    const checkpoint = { type: "compaction", id: "cp", firstKeptEntryId: "tail", summary: "{}", details: {
      compactor: "pi-compact", sourceEntryIds: head.map((row) => row.id), sourceHash: hashRecords(recordsFromEntries(head)),
    } };
    const branch = [...head, user("tail", "保留"), checkpoint];
    const manager = {};
    const hint = recallHint({ manager, branch, checkpoint, config: DEFAULT_CONFIG, context: "", prompt });
    let items = [];
    if (hint) {
      branch.push({ type: "custom_message", id: "hint", ...hint });
      const [{ content }] = restoreHint([{ role: "custom", ...hint }], manager, branch, DEFAULT_CONFIG, prompt);
      assert.ok(content.length <= DEFAULT_CONFIG.autoRecallMaxChars && estimateTokensFromText(content) <= 1000);
      items = JSON.parse(content).items.filter((item) => item.excerpt);
      for (const item of items) {
        const body = head.find((e) => e.id === item.entryId).message.content;
        const start = item.textOffset ?? 0;
        assert.equal(item.excerpt, body.slice(start, start + item.excerpt.length));
      }
    }
    const rank = items.findIndex((item) => item.entryId === id && item.excerpt.includes(needle));
    if (id) {
      positives++;
      if (rank === 0) top++;
      if (rank >= 0) hits++;
    } else if (items.length) falsePositives++;
    if (id ? rank !== 0 : items.length) failures.push({ prompt, expected: id ?? null, restored: items.map((item) => item.entryId) });
  }
  console.log(`跨窗口自动恢复（合成）：首条原文命中=${top}/${positives} 预算内命中=${hits}/${positives} 负例误展开=${falsePositives}/${cases.length - positives}`);
  assert.deepEqual(failures, []);
};
