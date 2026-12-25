import type { HistoryRecord } from "../types.ts";
import type { ReportedTask } from "./work-state.ts";
import { reportedTasks } from "./work-state.ts";
import { activeTaskTerms, taskPattern } from "./focus.ts";
import { textContent } from "./reference.ts";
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
const STATUS_QUERY = /(?:完成|实现完|进度|状态|剩余|还要|还没|做完|全部|下一步|继续|progress|status|done|complete|finished|remaining|next step|what next)/iu;
const NEXT_QUERY = /(?:继续(?:之前|上次|前面)的?(?:工作|任务)|继续.{1,48}(?:任务|模块|工作)|回到.{1,48}(?:任务|工作|模块)|(?:任务|模块).{0,20}(?:进度|完成了吗)|(?:继续|回到).{1,48}(?:进度|下一步)|resume (?:the )?.{0,40}(?:task|work)|下一步|接下来.{0,8}(?:做|干|办)|后续.{0,8}(?:做|干|办)|what should (?:i|we) do next|what next|next step|continue\s+(?:the|with|our)\s+(?:task|work|plan|project))/iu;
const PLAN_EVIDENCE = /(?:实施方案|实施计划|工作计划|路线图|分阶段|规划如下|方案如下|(?:^|\n)\s*#{1,4}\s*[^\n]{0,50}(?:计划|方案|plan|roadmap)|\b(?:implementation plan|roadmap|phases?|steps?)\b)/iu;
const PLAN_STRUCTURE = /(?:^|\n)\s*(?:#{1,4}\s+|(?:阶段|phase)\s*[0-9一二三四五六七八九十]+|[0-9]+[.)、])|(?:交付|验收|优先级|milestone|deliverable)/gimu;
// 日志中的通过计数不是执行证据。只接受明确启动检查的命令，不猜测任意脚本。
const TEST_COMMAND = /^\s*(?:cd\s+[^;&|\n]+&&\s*)?(?:\w+=\S+\s+)*(?:(?:npm|pnpm|yarn|bun)\s+(?:(?:run|exec)\s+)?(?:test|check|typecheck|lint|build)|(?:npx\s+)?(?:pytest|vitest|jest|tsc)|python3?\s+-m\s+pytest|node\s+(?:[^;&|\n]*\s+)?--test|(?:cargo|go|make)\s+(?:test|check|build))\b/iu;
const STOP = new Set(["之前", "上次", "先前", "刚才", "历史", "全部", "计划", "规划", "方案", "阶段", "步骤", "完成", "进度", "状态", "continue", "next", "step", "plan", "phase", "roadmap", "what", "should", "done", "status"]);

export const isTaskContextQuery = (prompt: string): boolean =>
  (PLAN_QUERY.test(prompt) && STATUS_QUERY.test(prompt)) || NEXT_QUERY.test(prompt);

const isPlanEvidence = (row: HistoryRecord): boolean => {
  if (row.message?.role !== "assistant") return false;
  const body = textContent(row.message);
  if (body.length < 50 || !PLAN_EVIDENCE.test(body)) return false;
  PLAN_STRUCTURE.lastIndex = 0;
  let count = 0;
  while (PLAN_STRUCTURE.exec(body) && count < 2) count++;
  PLAN_STRUCTURE.lastIndex = 0;
  return count >= 2;
};

const isRequest = (row: HistoryRecord) => row.message?.role === "user" && !controlOnly.test(normalizeText(row.text));

const queryFocus = (prompt: string): string[] => tokenize(prompt).filter((term) => term.length > 1 && !STOP.has(term));

// 同名命令和时间靠近都不是跨任务的依据。显式标识符、路径和 Todo 键优先于普通分词。
const taskAnchors = (text: string) => {
  const names = activeTaskTerms(text);
  if (names.length) return names;
  const subject = /(?:继续|回到|关于|之前的|上次的|^)(?:之前的?|上次的?)?([\p{Script=Han}]{2,16}?)(?:的)?(?:任务|模块)/u.exec(text)?.[1];
  if (subject && !/^(?:之前|上次|最初|当前|之前的|刚才|最早|原来|前面|这个|之前列出的)$/.test(subject)) return [subject];
  const words = text.matchAll(/\b[a-z][a-z0-9_.-]{1,60}\b|(?:任务|模块)\s*([A-Z])\b/giu);
  return [...new Set([...words].map((match) => normalizeText(match[1] ?? match[0])))].filter((term) => !STOP.has(term)
    && !/^(?:the|and|of|for|with|our|task|work|resume|previous|implementation|is|all|are|finished|please|test|npm|tests|build|file|module|progress|complete|remaining|latest|earlier|last|now|how|my|we|on|to|do|in|about|did|what|steps|phases)$/i.test(term)).slice(0, 8);
};

interface Thread {
  request?: HistoryRecord;
  plan?: HistoryRecord;
  taskState?: HistoryRecord;
  validation?: HistoryRecord;
  keys: Set<string>;
  paths: Set<string>;
}

const selectThread = (corpus: HistoryRecord[], prompt: string, allowed: (row: HistoryRecord) => boolean, planQuery: boolean) => {
  const commands = new Map<string, string>();
  const owner = new Map<string, Thread>();
  const threads: Thread[] = [];
  let current: Thread | undefined;
  const terms = queryFocus(prompt).slice(0, 32);
  const explicit = taskAnchors(prompt).map((key) => new RegExp(taskPattern(key)));
  const describe = (item: Thread) => normalizeText([item.request?.text, textContent(item.plan?.message),
    ...item.keys, ...item.paths].join("\n")).replaceAll("\\", "/");
  for (const row of corpus) {
    if (isRequest(row)) {
      // 不可见的请求同样是边界，不能把后续结果接到前一项任务上。
      current = undefined;
      commands.clear();
      if (!allowed(row)) continue;
      const resume = row.text.length < 512 && /继续|回到|接着|恢复|\b(?:resume|continue|back to)\b/iu.test(row.text);
      if (resume) {
        const names = taskAnchors(row.text).map((key) => new RegExp(taskPattern(key)));
        const match = names.length ? threads.filter((thread) => names.every((pattern) => pattern.test(describe(thread)))) : [];
        if (match.length === 1) {
          current = match[0];
          threads.splice(threads.indexOf(current), 1);
          threads.push(current);
          continue;
        }
      }
      current = { request: row, keys: new Set(), paths: new Set() };
      threads.push(current);
      continue;
    }
    if (!current || !row.message || !allowed(row)) continue;
    if (isPlanEvidence(row)) {
      // 先切断旧计划中尚未返回的检查，再登记新计划同条消息里的工具调用。
      commands.clear();
      if (current.plan) {
        current = { request: current.request, keys: new Set(), paths: new Set() };
        threads.push(current);
      }
      current.plan = row;
      current.validation = undefined;
      current.taskState = undefined;
    }
    if (row.message.role === "assistant" && Array.isArray(row.message.content)) {
      for (const part of row.message.content) {
        if (part?.type !== "toolCall") continue;
        if (part.name === "bash" && typeof part.arguments?.command === "string") commands.set(part.id, part.arguments.command);
        if (typeof part.arguments?.path === "string" && current.paths.size < 64) current.paths.add(part.arguments.path);
      }
    }
    const tasks = reportedTasks(row.message);
    if (tasks) {
      const keys = tasks.map((task) => task.key);
      const active = tasks.find((task) => task.status === "in_progress");
      const previous = owner.get(active?.key ?? keys[0]);
      const known = current.keys;
      if ((previous && previous !== current) || (keys.length && known.size && !keys.some((key) => known.has(key)))) {
        // 快照切到另一项工作，之后的检查不再属于旧计划。
        current = undefined;
        continue;
      }
      for (const key of keys) {
        known.add(key);
        owner.set(key, current);
      }
      current.taskState = row;
    }
    if (["edit", "write"].includes(row.message.toolName ?? "") && row.message.isError === false) {
      current.validation = undefined;
      commands.clear();
    }
    if (isValidation(row, commands)) current.validation = row;
    if (row.message.toolCallId) commands.delete(row.message.toolCallId);
  }
  let best: Thread | undefined;
  let bestScore = -1;
  for (const item of threads) {
    if (planQuery && !item.plan) continue;
    const label = describe(item);
    const specific = explicit.filter((pattern) => pattern.test(label)).length;
    if (specific < explicit.length) continue;
    const score = specific * 100 + terms.filter((term) => label.includes(normalizeText(term))).length;
    if (score >= bestScore) { bestScore = score; best = item; }
  }
  return best;
};

const isValidation = (row: HistoryRecord, commands: Map<string, string>): boolean => {
  const message = row.message;
  if (!message || message.cancelled || (message.role !== "bashExecution"
    && (message.role !== "toolResult" || message.toolName !== "bash" || !commands.has(message.toolCallId ?? "")))) return false;
  const command = message.role === "bashExecution" ? String(message.command ?? "")
    : message.toolCallId ? commands.get(message.toolCallId) ?? "" : "";
  return (message.exitCode !== undefined || message.isError !== undefined) && TEST_COMMAND.test(command);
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
  const thread = selectThread(corpus, prompt, (row) => usable(row) || visible(row), planQuery);
  const plan = thread?.plan;
  const { request, taskState, validation } = thread ?? {};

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
    if (plan && (maxEvidence > 3 || !taskState || !validation)) add(request, "request", ["原始任务"]);
  } else {
    add(taskState, "taskState", ["当前任务状态"]);
    add(validation, "validation", ["最近验证结果"]);
    add(request, "request", ["当前任务"]);
    add(plan, "plan", ["实施计划", "阶段", "步骤", "plan"]);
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
