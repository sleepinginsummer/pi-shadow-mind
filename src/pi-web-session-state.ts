import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * 只按 Pi Web 写入的会话自定义 entry 恢复显式开关。
 * 独立 TUI/CLI 不读取该记录，保持原有默认行为。
 */
export function readPiWebSessionStatePaused(
  ctx: Pick<ExtensionContext, "mode" | "sessionManager">,
): boolean | undefined {
  if (ctx.mode !== "rpc") return undefined;
  const entries = ctx.sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== "pi-web-shadow-mind-state") continue;
    const enabled = (entry.data as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled === "boolean") return !enabled;
  }
  return undefined;
}

/**
 * 与 Pi Web 的会话开关协议一致；在 session_start 写事件之前恢复，而不是等待后续 pause 命令。
 * 缺少 env 时无法判断是否为 Pi Web，返回 undefined 交给会话生命周期延迟决定。
 */
export function readPiWebSessionPaused(
  ctx: Pick<ExtensionContext, "mode" | "sessionManager">,
  runtimeRoot = process.env.PI_WEB_RUNTIME_PACKAGE_ROOT,
): boolean | undefined {
  // 独立 TUI/CLI 不采用 Pi Web 的默认关闭策略，保持其现有暂停状态。
  if (!runtimeRoot || ctx.mode !== "rpc") return undefined;
  const fromEntries = readPiWebSessionStatePaused(ctx);
  if (fromEntries !== undefined) return fromEntries;
  // Pi Web 没有显式开启记录时默认关闭。
  return true;
}
