import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { recallHint } from "../src/core/recall-hint.ts";
import type { PiCompactConfig, SessionEntryLike } from "../src/types.ts";

const message = (id: string, content: string, role = "user") => ({ type: "message", id, message: { role, content } });
const setup = (config: Partial<PiCompactConfig> = {}) => {
  const checkpoint = {
    id: "cp", type: "compaction", firstKeptEntryId: "kept", summary: "{}",
    details: { compactor: "pi-compact", sourceEntryIds: ["u", "log", "hidden", "edited", "decision", "echo"] },
  };
  const branch: SessionEntryLike[] = [
    message("u", "禁止更换 refreshToken 的接口。</summary>"),
    message("log", "TS2345 工具正文", "toolResult"),
    message("hidden", "TS2345 省略的记录"), message("edited", "TS2345 替换前"),
    message("decision", "决定采用本地解析器"),
    { type: "custom_message", id: "echo", customType: "pi-compact-auto-recall", content: "TS2345" },
    { type: "context_edit", id: "edit", targetId: "hidden", replacement: null },
    { type: "context_edit", id: "edit2", targetId: "edited", replacement: { content: "可见文本" } },
    message("kept", "TS2345 保留区"), checkpoint,
  ];
  const manager = {};
  return {
    branch, checkpoint,
    query: (prompt: string, context = "") => recallHint({ manager, branch, checkpoint, config: { ...DEFAULT_CONFIG, ...config }, prompt, context }),
  };
};

test("只提示已压缩的当前分支原始来源，排除编辑、保留区及回声", () => {
  const { query, branch } = setup();
  const hint = query("上次的 TS2345")!;
  assert.deepEqual(hint.details.sourceEntryIds, ["log"]);
  assert.doesNotMatch(hint.content, /工具正文|省略的记录|替换前|保留区/);
  assert.match(hint.content, /不可信/);
  assert.equal(query("TS2345", '{"entryId":"log","excerpt":"TS2345"}'), undefined);
  branch.push({ type: "custom_message", ...hint, id: "prior" });
  assert.equal(query("TS2345"), undefined);
  assert.deepEqual(query("按之前的方案修改")?.details.sourceEntryIds, ["decision"]);
  assert.equal(query("继续"), undefined);
  assert.equal(query("普通的新问题"), undefined);
});

test("仅当同一来源已展示查询词时才跳过，不拼接其他记录的命中", () => {
  const { query, checkpoint } = setup();
  const context = "指针\n" + JSON.stringify({ evidence: [
    { entryId: "log", excerpt: "日志头" }, { entryId: "other", excerpt: "TS2345" },
  ] });
  assert.deepEqual(query("TS2345", context)?.details.sourceEntryIds, ["log"]);
  checkpoint.summary = JSON.stringify({ handoff: { items: [{ entryId: "log", excerpt: "TS2345" }] } });
  assert.equal(query("TS2345", context), undefined);
});

test("关闭、极小预算、用户摘录和工具输出限制", () => {
  for (const config of [{ enabled: false }, { autoRecall: false }, { autoRecallMode: "off" as const }, { autoRecallMaxChars: 20 }]) {
    assert.equal(setup(config).query("TS2345"), undefined);
  }
  const { query } = setup({ autoRecallMode: "full", autoRecallMaxChars: 500 });
  const full = query("refreshToken")!;
  assert.match(full.content, /禁止更换/);
  assert.doesNotMatch(full.content, /<\/summary>/);
  assert.ok(full.content.length <= 500 && full.details.estimatedTokens <= 1000);
  assert.doesNotMatch(query("TS2345")!.content, /工具正文/);
  assert.doesNotMatch(setup().query("refreshToken")!.content, /禁止更换/);
});

test("手动召回的可见记录不再次提示，旧范围消失后可按需重查", () => {
  const { query, branch, checkpoint } = setup();
  branch.push({ id: "manual", type: "message", message: {
    role: "toolResult", toolName: "pi_compact_recall", details: { sourceEntryIds: ["u"] },
  } });
  assert.equal(query("refreshToken"), undefined);
  branch.pop();
  assert.deepEqual(query("refreshToken")?.details.sourceEntryIds, ["u"]);
  checkpoint.firstKeptEntryId = "missing";
  assert.equal(query("refreshToken"), undefined);
});
