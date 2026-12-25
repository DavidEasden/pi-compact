import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./src/config.ts";
import { notifyConfigIssue, registerHooks } from "./src/hooks.ts";
import { registerMemory } from "./src/memory.ts";
import { registerRecall } from "./src/recall.ts";
import { registerStatus } from "./src/status.ts";
import { maintain } from "./src/core/maintenance.ts";
import { migrateLegacyMemory } from "./src/core/store.ts";

export default function piCompact(pi: ExtensionAPI): void {
  const suspended = new Set<string>();
  let prepared: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const schedule = (_event: unknown, ctx: ExtensionContext) => {
    clearTimeout(timer);
    const epoch = ++generation;
    const global = loadConfig(ctx.cwd, ctx, pi).memory.mode === "global";
    const allowed = () => {
      if (epoch !== generation) return false;
      const config = loadConfig(ctx.cwd, ctx, pi);
      return config.enabled && config.memory.enabled && (!global || config.memory.mode === "global") && ctx.isIdle?.() !== false;
    };
    timer = setTimeout(() => {
      try { if (allowed()) void maintain(ctx.cwd, allowed, global).catch(() => undefined); } catch { /* 会话已结束。 */ }
    }, 500);
    timer.unref();
  };
  const refresh = (_event: unknown, ctx: ExtensionContext) => {
    const config = loadConfig(ctx.cwd, ctx, pi);
    notifyConfigIssue(ctx, ctx.cwd);
    const enabled = config.memory.enabled;
    if (!enabled) prepared = undefined;
    else if (config.enabled && prepared !== ctx.cwd) {
      try { migrateLegacyMemory(ctx.cwd); prepared = ctx.cwd; } catch { /* 旧数据保持原样，稍后重试。 */ }
      schedule(_event, ctx);
    }
    // 仅恢复本扩展先前隐藏的工具，不覆盖用户的工具白名单。
    if (!pi.getActiveTools || !pi.setActiveTools) return;
    const active = pi.getActiveTools();
    if (!enabled) {
      for (const name of active) if (/^pi_memory_(read|search|propose|update)$/.test(name)) suspended.add(name);
      if (active.some((name) => suspended.has(name))) pi.setActiveTools(active.filter((name) => !suspended.has(name)));
    } else if (suspended.size) {
      pi.setActiveTools([...new Set([...active, ...suspended])]);
      suspended.clear();
    }
  };
  pi.on("session_start", refresh);
  pi.on("session_compact", schedule);
  pi.on("agent_end", schedule);
  pi.on("session_shutdown", () => { generation++; clearTimeout(timer); prepared = undefined; });
  pi.on("before_agent_start", refresh);
  registerHooks(pi);
  registerRecall(pi);
  registerMemory(pi);
  registerStatus(pi);
}
