import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ShadowMindRuntime } from "../src/runtime.js";
import { readPiWebSessionPaused } from "../src/pi-web-session-state.js";
import { parseShadowMarkdown } from "../src/registry.js";
import { zeroUsage } from "../src/usage.js";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = (args: string, ctx: ExtensionContext) => Promise<void>;
interface Internals {
  paused: boolean;
  epoch: number;
  recentEvents: unknown[];
  active: Map<string, unknown>;
  sessionLifetime: { activate(): void };
  configStore: { initialize(): Promise<void> };
  registry: { initialize(): Promise<void> };
  usageStore: { initialize(): Promise<void>; add(value: unknown): Promise<void>; flush(): Promise<void> };
  runner: { abortAll(): void; run(options: unknown): Promise<unknown> };
  refresh(): Promise<{ shadows: []; diagnostics: [] }>;
  acceptReport(report: unknown): void;
  deliverReports(reports: unknown[]): Promise<void>;
  handleRunEnd(id: string, shadow: unknown, result: unknown): void;
  launchShadow(options: unknown): void;
  hasRecentRunErrors(): boolean;
  completionReview: { slotAvailable(): void; complete(request: unknown): void };
}
function harness(entries: unknown[] = [], mode = "rpc") {
  const handlers = new Map<string, Handler>();
  let command: Command;
  const appendEntry = vi.fn();
  const sendMessage = vi.fn();
  const runtime = new ShadowMindRuntime({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (_name: string, definition: { handler: Command }) => { command = definition.handler; },
    registerShortcut: vi.fn(), registerMessageRenderer: vi.fn(), appendEntry, sendMessage,
    registerTool: vi.fn(),
  } as unknown as ExtensionAPI);
  const internal = runtime as unknown as Internals;
  vi.spyOn(internal.configStore, "initialize").mockResolvedValue(undefined);
  vi.spyOn(internal.registry, "initialize").mockResolvedValue(undefined);
  vi.spyOn(internal.usageStore, "initialize").mockResolvedValue(undefined);
  vi.spyOn(internal.usageStore, "add").mockResolvedValue(undefined);
  vi.spyOn(internal.usageStore, "flush").mockResolvedValue(undefined);
  vi.spyOn(internal, "refresh").mockResolvedValue({ shadows: [], diagnostics: [] });
  const abort = vi.spyOn(internal.runner, "abortAll");
  const ctx = { mode, isIdle: () => true, model: { provider: "openai", id: "fixture" }, sessionManager: { getEntries: () => entries },
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() } } as unknown as ExtensionContext;
  runtime.register();
  internal.sessionLifetime.activate();
  return { internal, appendEntry, sendMessage, abort, ctx,
    event: async (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx),
    command: (args: string) => command!(args, ctx),
  };
}
const state = (enabled: unknown) => ({ type: "custom", customType: "pi-web-shadow-mind-state", data: { enabled } });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllTimers(); vi.useRealTimers(); });

it("关闭时输入、跳过与初始化均不追加任何自身事件，开启后正常记录", async () => {
  vi.useFakeTimers();
  const h = harness();
  await h.command("pause");
  expect(h.abort).toHaveBeenCalledOnce();
  await h.event("input", { source: "user" });
  await h.event("turn_end", { toolResults: [] });
  await h.event("turn_end", { toolResults: [{ toolName: "read" }] });
  await h.event("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] });
  await h.event("agent_settled");
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.internal.recentEvents).toEqual([]);
  await h.command("resume");
  await h.event("turn_end", { toolResults: [{ toolName: "read" }] });
  expect(h.appendEntry).toHaveBeenCalledWith("shadow-mind-event", expect.objectContaining({ kind: "heartbeat" }));
});

it("关闭仍取消实际任务，迟到的结束与报告在关闭及恢复后都不会发出", async () => {
  vi.useFakeTimers();
  const h = harness();
  const shadow = parseShadowMarkdown("---\nid: paused-run\n---\nReview", "paused-run.md");
  const epoch = h.internal.epoch;
  h.internal.active.set("old", { shadow, epoch });
  await h.command("pause");
  const report = { epoch, runId: "old", shadowId: shadow.id, shadowName: shadow.name, content: "late report" };
  h.internal.acceptReport(report);
  await h.internal.deliverReports([report]);
  expect(h.abort).toHaveBeenCalledOnce();
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.sendMessage).not.toHaveBeenCalled();
  await h.command("resume");
  h.appendEntry.mockClear();
  h.internal.handleRunEnd("old", shadow, { reason: "aborted", durationMs: 1, toolNames: [], missingTools: [], toolCalls: 0, toolFailures: 0, toolStats: [], usage: zeroUsage() });
  h.internal.acceptReport(report);
  await h.internal.deliverReports([report]);
  await vi.runAllTimersAsync();
  expect(h.internal.active.size).toBe(0);
  expect(h.internal.usageStore.add).toHaveBeenCalledOnce();
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.sendMessage).not.toHaveBeenCalled();
});

it.each([false, true])("运行异常在关闭恢复后拒绝时丢弃，当前代次仍记录（关闭恢复=%s）", async (restart) => {
  const h = harness();
  const shadow = parseShadowMarkdown("---\nid: rejected-run\n---\nReview", "rejected-run.md");
  let reject!: (error: Error) => void;
  const pending = new Promise<never>((_resolve, deny) => { reject = deny; });
  vi.spyOn(h.internal.runner, "run").mockReturnValue(pending);
  const ctx = { ...h.ctx, cwd: "/fixture", getSystemPrompt: () => "fixture" };
  h.internal.launchShadow({ ctx, shadow, mainModel: ctx.model, fullModelId: "openai/fixture", context: { messages: [] }, availableTools: new Set() });
  expect(h.internal.active.size).toBe(1);
  h.appendEntry.mockClear();
  h.internal.recentEvents.length = 0;
  if (restart) {
    await h.command("pause");
    await h.command("resume");
    h.appendEntry.mockClear();
    h.internal.recentEvents.length = 0;
  }
  const slotAvailable = vi.spyOn(h.internal.completionReview, "slotAvailable");
  const complete = vi.spyOn(h.internal.completionReview, "complete");
  reject(new Error("late persistence failure"));
  await expect(pending).rejects.toThrow("late persistence failure");
  await vi.waitFor(() => expect(h.internal.active.size).toBe(0));
  expect(slotAvailable).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledOnce();
  if (restart) {
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.internal.recentEvents).toEqual([]);
    expect(h.internal.hasRecentRunErrors()).toBe(false);
  } else {
    expect(h.appendEntry).toHaveBeenCalledOnce();
    expect(h.appendEntry).toHaveBeenCalledWith("shadow-mind-event", expect.objectContaining({ kind: "run-end", data: expect.objectContaining({ reason: "error", error: "late persistence failure" }) }));
    expect(h.internal.hasRecentRunErrors()).toBe(true);
  }
});
it.each([{ entries: [] }, { entries: [state(false)] }, { entries: [state(true), state(false)] }])("Pi Web 关闭快照在 session_start 写入之前恢复: $entries", async ({ entries }) => {
  vi.stubEnv("PI_WEB_RUNTIME_PACKAGE_ROOT", "/fixture/pi-web");
  const h = harness(entries);
  await h.event("session_start");
  expect(h.internal.paused).toBe(true);
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.internal.recentEvents).toEqual([]);
});

it("Pi Web 已开启的会话照常记录初始化，非 Web TUI 保留原默认状态", async () => {
  vi.stubEnv("PI_WEB_RUNTIME_PACKAGE_ROOT", "/fixture/pi-web");
  const h = harness([state(true)]);
  await h.event("session_start");
  expect(h.internal.paused).toBe(false);
  expect(h.appendEntry).toHaveBeenCalledWith("shadow-mind-event", expect.objectContaining({ kind: "session-config" }));
  const standalone = harness([], "tui");
  await standalone.event("session_start");
  expect(standalone.internal.paused).toBe(false);
  expect(readPiWebSessionPaused(standalone.ctx)).toBeUndefined();
  expect(readPiWebSessionPaused(h.ctx, "")).toBeUndefined();
});
