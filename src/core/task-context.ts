import type { HistoryRecord } from "../types.ts";
import type { ReportedTask } from "./work-state.ts";
import { reportedTasks } from "./work-state.ts";
import { controlOnly } from "./language/intent.ts";
import { normalizeText, tokenize } from "./language/text.ts";

export type ContextEvidenceRole = "request" | "plan" | "taskState" | "validation";
export type ContextLink = { from: string; to: string; relation: "answers" | "tracks" | "verifies" };
export interface ContextEvidence {
  row: HistoryRecord;
  role: ContextEvidenceRole;
  matched: string[];
  tasks?: ReportedTask[];
}
export interface ContextReview {
  evidenceComplete: boolean;
  missing: ContextEvidenceRole[];
}
export interface TaskContextSelection {
  evidence: ContextEvidence[];
  links: ContextLink[];
  review: ContextReview;
}

const PLAN_QUERY = /(?:规划|计划|实施方案|路线图|步骤|阶段|roadmap|implementation plan|\bsteps?\b|\bphases?\b)/iu;
const STATUS_QUERY = /(?:完成|进度|状态|剩余|还要|还没|做完|全部|下一步|继续|progress|status|done|complete|finished|remaining|next step|what next)/iu;
const NEXT_QUERY = /(?:下一步|接下来.{0,8}(?:做|干|办)|后续.{0,8}(?:做|干|办)|what should (?:i|we) do next|what next|next step|continue\s+(?:the|with|our)\s+(?:task|work|plan|project))/iu;
const PLAN_EVIDENCE = /(?:实施方案|实施计划|工作计划|路线图|分阶段|规划如下|方案如下|(?:^|\n)\s*#{1,4}\s*[^\n]{0,50}(?:计划|方案|plan|roadmap)|\b(?:implementation plan|roadmap|phases?|steps?)\b)/iu;
const PLAN_STRUCTURE = /(?:^|\n)\s*(?:#{1,4}\s+|(?:阶段|phase)\s*[0-9一二三四五六七八九十]+|[0-9]+[.)、])|(?:交付|验收|优先级|milestone|deliverable)/gimu;
const TEST_COMMAND = /(?:\b(?:npm|pnpm|yarn|bun)\s+(?:(?:run|exec)\s+)?(?:test|check|typecheck|lint|build)\b|\b(?:pytest|vitest|jest|tsc|cargo\s+test|go\s+test)\b)/iu;
const TEST_OUTPUT = /(?:\b(?:tests?|pass|fail)\s*[:=]?\s*\d+|\b\d+\s+(?:passed|failed|passing|failing)\b|(?:测试|构建|编译)(?:通过|失败|完成))/iu;
const STOP = new Set(["之前", "上次", "先前", "刚才", "历史", "全部", "计划", "规划", "方案", "阶段", "步骤", "完成", "进度", "状态", "continue", "next", "step", "plan", "phase", "roadmap", "what", "should", "done", "status"]);

export const isTaskContextQuery = (prompt: string): boolean =>
  (PLAN_QUERY.test(prompt) && STATUS_QUERY.test(prompt)) || NEXT_QUERY.test(prompt);

const isPlanEvidence = (row: HistoryRecord): boolean => {
  if (row.message?.role !== "assistant" || row.text.length < 50 || !PLAN_EVIDENCE.test(row.text)) return false;
  PLAN_STRUCTURE.lastIndex = 0;
  let count = 0;
  while (PLAN_STRUCTURE.exec(row.text) && count < 2) count++;
  PLAN_STRUCTURE.lastIndex = 0;
  return count >= 2;
};

const latest = (rows: HistoryRecord[]): HistoryRecord | undefined => rows.at(-1);
const isRequest = (row: HistoryRecord) => row.message?.role === "user" && !controlOnly.test(normalizeText(row.text));

const queryFocus = (prompt: string): string[] => tokenize(prompt).filter((term) => term.length > 1 && !STOP.has(term));

const planScore = (row: HistoryRecord, prompt: string, request?: HistoryRecord): number => {
  const terms = queryFocus(prompt);
  const text = normalizeText(`${row.text}\n${request?.text ?? ""}`);
  return terms.reduce((score, term) => score + (text.includes(normalizeText(term)) ? 1 : 0), 0);
};

const linkedCommands = (corpus: HistoryRecord[]): Map<string, string> => {
  const commands = new Map<string, string>();
  for (const row of corpus) {
    if (row.message?.role !== "assistant" || !Array.isArray(row.message.content)) continue;
    for (const part of row.message.content as Array<Record<string, any>>) {
      if (part?.type === "toolCall" && typeof part.id === "string" && typeof part.arguments?.command === "string") {
        commands.set(part.id, part.arguments.command);
      }
    }
  }
  return commands;
};

const isValidation = (row: HistoryRecord, commands: Map<string, string>): boolean => {
  const message = row.message;
  if (!message || (message.role !== "toolResult" && message.role !== "bashExecution")) return false;
  const command = message.role === "bashExecution" ? String(message.command ?? "")
    : message.toolCallId ? commands.get(message.toolCallId) ?? "" : "";
  return TEST_COMMAND.test(command) || (TEST_OUTPUT.test(row.text) && (message.exitCode !== undefined || message.isError !== undefined));
};

const requestBefore = (corpus: HistoryRecord[], plan: HistoryRecord): HistoryRecord | undefined => {
  for (let i = corpus.indexOf(plan) - 1; i >= 0; i--) if (isRequest(corpus[i])) return corpus[i];
};

/**
 * 从历史原始记录临时建立任务依赖图：用户请求 -> 助手计划 -> 成功 todo 快照/验证结果。
 * 图只用于当前恢复，不持久化、不跨分支，也不把工具参数当作可见证据。
 */
export const selectTaskContext = (
  corpus: HistoryRecord[],
  prompt: string,
  usable: (row: HistoryRecord) => boolean,
  visible: (row: HistoryRecord) => boolean,
  maxEvidence: number,
): TaskContextSelection | undefined => {
  if (!isTaskContextQuery(prompt)) return;
  const planQuery = PLAN_QUERY.test(prompt) && STATUS_QUERY.test(prompt);
  const planRows = corpus.filter((row) => isPlanEvidence(row) && (usable(row) || visible(row)));
  const plans = planRows.map((row) => ({ row, request: requestBefore(corpus, row) }))
    .sort((a, b) => planScore(b.row, prompt, b.request) - planScore(a.row, prompt, a.request)
      || b.row.sourceOrdinal - a.row.sourceOrdinal);
  const plan = planQuery ? plans[0]?.row : undefined;
  const request = plan ? requestBefore(corpus, plan) : latest(corpus.filter(isRequest));
  const commands = linkedCommands(corpus);
  const taskRows = corpus.filter((row) => row.message && reportedTasks(row.message) && (usable(row) || visible(row)));
  const taskState = latest(taskRows.filter((row) => !plan || row.sourceOrdinal > plan.sourceOrdinal));
  const validationRows = corpus.filter((row) => isValidation(row, commands) && (usable(row) || visible(row)));
  const validation = latest(validationRows.filter((row) => !plan || row.sourceOrdinal > plan.sourceOrdinal));

  const expected: ContextEvidenceRole[] = planQuery ? ["plan", "taskState", "validation"] : ["taskState", "validation", "request"];
  const candidates: ContextEvidence[] = [];
  const add = (row: HistoryRecord | undefined, role: ContextEvidenceRole, matched: string[]) => {
    if (!row || visible(row) || !usable(row) || candidates.some((item) => item.row.entryId === row.entryId)) return;
    const tasks = role === "taskState" && row.message ? reportedTasks(row.message) : undefined;
    candidates.push({ row, role, matched, ...(tasks ? { tasks } : {}) });
  };

  if (planQuery) {
    add(plan, "plan", ["实施计划", "阶段", "步骤", "plan"]);
    add(taskState, "taskState", ["任务状态"]);
    add(validation, "validation", ["验证结果"]);
    // 初始请求是关联边的根；预算允许时也恢复其用户约束原文。
    if (maxEvidence > 3) add(request, "request", ["原始任务"]);
  } else {
    add(taskState, "taskState", ["当前任务状态"]);
    add(validation, "validation", ["最近验证结果"]);
    add(request, "request", ["当前任务"]);
  }

  const selected = candidates.slice(0, Math.max(1, Math.min(maxEvidence, 5)));
  const available = new Set<ContextEvidenceRole>();
  if (plan && (visible(plan) || selected.some((item) => item.role === "plan"))) available.add("plan");
  if (taskState && (visible(taskState) || selected.some((item) => item.role === "taskState"))) available.add("taskState");
  if (validation && (visible(validation) || selected.some((item) => item.role === "validation"))) available.add("validation");
  if (request && (visible(request) || selected.some((item) => item.role === "request"))) available.add("request");
  const missing = expected.filter((role) => !available.has(role));

  const selectedIds = new Set(selected.map((item) => item.row.entryId));
  const links = [] as ContextLink[];
  if (plan && request && selectedIds.has(plan.entryId) && (usable(request) || visible(request))) {
    links.push({ from: request.entryId, to: plan.entryId, relation: "answers" });
  }
  if (plan && taskState && selectedIds.has(plan.entryId) && selectedIds.has(taskState.entryId)) {
    links.push({ from: plan.entryId, to: taskState.entryId, relation: "tracks" });
  }
  if (plan && validation && selectedIds.has(plan.entryId) && selectedIds.has(validation.entryId)) {
    links.push({ from: plan.entryId, to: validation.entryId, relation: "verifies" });
  }
  return { evidence: selected, links, review: { evidenceComplete: missing.length === 0, missing } };
};
