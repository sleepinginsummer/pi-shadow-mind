import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** 与 Pi Web 的会话开关协议一致；在 session_start 写事件之前恢复，而不是等待后续 pause 命令。 */
export function readPiWebSessionPaused(
  ctx: Pick<ExtensionContext, "mode" | "sessionManager">,
  runtimeRoot = process.env.PI_WEB_RUNTIME_PACKAGE_ROOT,
): boolean | undefined {
  // 独立 TUI/CLI 不采用 Pi Web 的默认关闭策略，保持其现有暂停状态。
  if (!runtimeRoot || ctx.mode !== "rpc") return undefined;
  const entries = ctx.sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== "pi-web-shadow-mind-state") continue;
    const enabled = (entry.data as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled === "boolean") return !enabled;
  }
  return true;
}
