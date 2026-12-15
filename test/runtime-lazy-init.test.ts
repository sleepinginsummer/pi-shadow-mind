import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ShadowMindRuntime } from "../src/runtime.js";
import type { RegistrySnapshot } from "../src/types.js";

const dirs: string[] = [];
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = (args: string, ctx: ExtensionContext) => Promise<void>;

interface Internals {
  paused: boolean;
  recentEvents: unknown[];
  configStore: { initialize(): Promise<void> };
  registry: { initialize(): Promise<void> };
  usageStore: { initialize(): Promise<void> };
  refresh(ctx: ExtensionContext): Promise<RegistrySnapshot>;
}

const state = (enabled: boolean) => ({
  type: "custom",
  customType: "pi-web-shadow-mind-state",
  data: { enabled },
});

async function harness(options: {
  mode?: ExtensionContext["mode"];
  entries?: unknown[];
  piWeb?: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "shadow-lazy-init-"));
  dirs.push(dir);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  vi.stubEnv("PI_WEB_RUNTIME_PACKAGE_ROOT", options.piWeb ? "/fixture/pi-web" : "");

  const handlers = new Map<string, Handler>();
  let command: Command | undefined;
  const appendEntry = vi.fn();
  const sendMessage = vi.fn();
  const setStatus = vi.fn();
  const runtime = new ShadowMindRuntime({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (_name: string, definition: { handler: Command }) => {
      command = definition.handler;
    },
    registerShortcut: vi.fn(),
    registerMessageRenderer: vi.fn(),
    appendEntry,
    sendMessage,
    getAllTools: () => [],
    registerTool: vi.fn(),
  } as unknown as ExtensionAPI);
  const internal = runtime as unknown as Internals;
  const entries = options.entries ?? [];
  const ctx = {
    mode: options.mode ?? "rpc",
    isIdle: () => true,
    hasPendingMessages: () => false,
    model: { provider: "openai", id: "fixture" },
    sessionManager: {
      getEntries: () => entries,
      getLeafId: () => null,
      getSessionFile: () => undefined,
    },
    ui: { setStatus, setWidget: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext;
  runtime.register();
  return {
    internal,
    dir,
    appendEntry,
    sendMessage,
    setStatus,
    ctx,
    event: async (name: string, event: unknown = {}) =>
      handlers.get(name)!(event, ctx),
    command: (args: string) => command!(args, ctx),
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const configPath = (dir: string) => join(dir, "shadow-minds", "config.json");

it("CLI/TUI 的 session_start 保持立即初始化并记录一次 session-config", async () => {
  const h = await harness({ mode: "tui", piWeb: false });
  await h.event("session_start", { reason: "startup" });

  expect(h.internal.paused).toBe(false);
  expect(existsSync(configPath(h.dir))).toBe(true);
  expect(h.appendEntry).toHaveBeenCalledTimes(1);
  expect(h.appendEntry).toHaveBeenCalledWith(
    "shadow-mind-event",
    expect.objectContaining({ kind: "session-config" }),
  );
});

it.each([{ entries: [] }, { entries: [state(false)] }])(
  "Pi Web 默认关闭：session_start 与随后 pause 都不初始化、不产生文件或事件: %j",
  async ({ entries }) => {
    const h = await harness({ piWeb: true, entries });
    const configInit = vi.spyOn(h.internal.configStore, "initialize");
    const usageInit = vi.spyOn(h.internal.usageStore, "initialize");
    const registryInit = vi.spyOn(h.internal.registry, "initialize");

    await h.event("session_start", { reason: "startup" });
    // Pi Web 在 session_start 完成后才调用 pause。
    await h.command("pause");
    await h.event("input", { source: "user" });
    await h.event("turn_end", { toolResults: [{ toolName: "read" }] });
    await h.event("agent_end", {
      messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
    });
    await h.event("agent_settled");

    expect(h.internal.paused).toBe(true);
    expect(configInit).not.toHaveBeenCalled();
    expect(usageInit).not.toHaveBeenCalled();
    expect(registryInit).not.toHaveBeenCalled();
    expect(existsSync(join(h.dir, "shadow-minds"))).toBe(false);
    expect(h.appendEntry).not.toHaveBeenCalled();
    expect(h.internal.recentEvents).toEqual([]);
  },
);

it("RPC 初始状态未知时先延迟读盘，随后到达的 pause 仍保持零初始化", async () => {
  const h = await harness({ piWeb: false, entries: [] });
  const configInit = vi.spyOn(h.internal.configStore, "initialize");
  const usageInit = vi.spyOn(h.internal.usageStore, "initialize");
  const registryInit = vi.spyOn(h.internal.registry, "initialize");

  await h.event("session_start", { reason: "startup" });
  expect(existsSync(join(h.dir, "shadow-minds"))).toBe(false);
  expect(h.appendEntry).not.toHaveBeenCalled();

  await h.command("pause");
  expect(h.internal.paused).toBe(true);
  expect(configInit).not.toHaveBeenCalled();
  expect(usageInit).not.toHaveBeenCalled();
  expect(registryInit).not.toHaveBeenCalled();
  expect(existsSync(join(h.dir, "shadow-minds"))).toBe(false);
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.internal.recentEvents).toEqual([]);
});

it("Pi Web 已开启会话在 session_start 立即初始化，重复 resume 不重复初始化", async () => {
  const h = await harness({ piWeb: true, entries: [state(true)] });
  const configInit = vi.spyOn(h.internal.configStore, "initialize");

  await h.event("session_start", { reason: "startup" });
  expect(h.internal.paused).toBe(false);
  expect(configInit).toHaveBeenCalledOnce();
  expect(existsSync(configPath(h.dir))).toBe(true);
  const sessionConfig = h.appendEntry.mock.calls.filter(
    ([, event]) => (event as { kind?: string }).kind === "session-config",
  );
  expect(sessionConfig).toHaveLength(1);

  await h.command("resume");
  expect(configInit).toHaveBeenCalledOnce();
  expect(
    h.appendEntry.mock.calls.filter(
      ([, event]) => (event as { kind?: string }).kind === "session-config",
    ),
  ).toHaveLength(1);
});

it("恢复时延迟初始化一次并共享并发调用，再次暂停恢复不重复初始化", async () => {
  const h = await harness({ piWeb: true, entries: [] });
  const configInit = vi.spyOn(h.internal.configStore, "initialize");
  const usageInit = vi.spyOn(h.internal.usageStore, "initialize");
  const registryInit = vi.spyOn(h.internal.registry, "initialize");

  await h.event("session_start", { reason: "startup" });
  expect(configInit).not.toHaveBeenCalled();

  await Promise.all([
    h.command("resume"),
    h.command("resume"),
    h.event("turn_end", { toolResults: [{ toolName: "read" }] }),
  ]);

  expect(configInit).toHaveBeenCalledOnce();
  expect(usageInit).toHaveBeenCalledOnce();
  expect(registryInit).toHaveBeenCalledOnce();
  expect(existsSync(configPath(h.dir))).toBe(true);
  expect(
    h.appendEntry.mock.calls.filter(
      ([, event]) => (event as { kind?: string }).kind === "session-config",
    ),
  ).toHaveLength(1);
  expect(h.appendEntry).toHaveBeenCalledWith(
    "shadow-mind-event",
    expect.objectContaining({ kind: "heartbeat" }),
  );

  await h.command("pause");
  await h.command("resume");
  expect(configInit).toHaveBeenCalledOnce();
  expect(usageInit).toHaveBeenCalledOnce();
  expect(registryInit).toHaveBeenCalledOnce();
  expect(
    h.appendEntry.mock.calls.filter(
      ([, event]) => (event as { kind?: string }).kind === "session-config",
    ),
  ).toHaveLength(1);
});

it("初始化进行中暂停会停止后续步骤且不写事件，恢复后重新初始化一次", async () => {
  const h = await harness({ piWeb: true, entries: [] });
  await h.event("session_start", { reason: "startup" });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const configInit = vi
    .spyOn(h.internal.configStore, "initialize")
    .mockImplementationOnce(async () => {
      await gate;
    });
  const usageInit = vi.spyOn(h.internal.usageStore, "initialize");
  const registryInit = vi.spyOn(h.internal.registry, "initialize");

  const firstResume = h.command("resume");
  await vi.waitFor(() => expect(configInit).toHaveBeenCalledOnce());
  const pause = h.command("pause");
  release();
  await Promise.all([firstResume, pause]);

  expect(h.internal.paused).toBe(true);
  expect(usageInit).not.toHaveBeenCalled();
  expect(registryInit).not.toHaveBeenCalled();
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.internal.recentEvents).toEqual([]);

  await h.command("resume");
  expect(configInit).toHaveBeenCalledTimes(2);
  expect(usageInit).toHaveBeenCalledOnce();
  expect(registryInit).toHaveBeenCalledOnce();
  expect(existsSync(configPath(h.dir))).toBe(true);
  expect(
    h.appendEntry.mock.calls.filter(
      ([, event]) => (event as { kind?: string }).kind === "session-config",
    ),
  ).toHaveLength(1);
});

it("重载时旧初始化不会写入新会话，恢复后新会话重新初始化一次", async () => {
  const h = await harness({ piWeb: true, entries: [] });
  await h.event("session_start", { reason: "startup" });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const configInit = vi
    .spyOn(h.internal.configStore, "initialize")
    .mockImplementationOnce(async () => {
      await gate;
    });
  const usageInit = vi.spyOn(h.internal.usageStore, "initialize");

  const staleResume = h.command("resume");
  await vi.waitFor(() => expect(configInit).toHaveBeenCalledOnce());
  await h.event("session_shutdown", { reason: "reload" });
  await h.event("session_start", { reason: "reload" });
  h.appendEntry.mockClear();
  h.internal.recentEvents.length = 0;
  release();
  await staleResume;

  expect(h.internal.paused).toBe(true);
  expect(usageInit).not.toHaveBeenCalled();
  expect(h.appendEntry).not.toHaveBeenCalled();
  expect(h.internal.recentEvents).toEqual([]);

  await h.command("resume");
  expect(configInit).toHaveBeenCalledTimes(2);
  expect(usageInit).toHaveBeenCalledOnce();
  expect(existsSync(configPath(h.dir))).toBe(true);
  expect(
    h.appendEntry.mock.calls.filter(
      ([, event]) => (event as { kind?: string }).kind === "session-config",
    ),
  ).toHaveLength(1);
});
