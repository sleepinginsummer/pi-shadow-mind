import { randomUUID } from "node:crypto";
import {
  type SessionContext,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Model } from "@earendil-works/pi-ai";
import {
  CompletionReview,
  type CompletionReviewRun,
} from "./completion-review.js";
import { ConfigStore } from "./config.js";
import { EntityStore } from "./entity-store.js";
import { FinalResponseBudget } from "./final-response-budget.js";
import { registerManagementTools } from "./management-tools.js";
import { ShadowRegistry } from "./registry.js";
import { ReportBatcher, formatReportBatch } from "./report-batcher.js";
import { ReportBrowser } from "./report-browser.js";
import { createRandom } from "./random.js";
import { shouldPersistRuntimeEvent } from "./runtime-event-persistence.js";
import {
  readPiWebSessionPaused,
  readPiWebSessionStatePaused,
} from "./pi-web-session-state.js";
import { SessionInitialization } from "./session-initialization.js";
import { buildShadowSessionContext } from "./acp-projection.js";
import {
  decideFinalResponse,
  decideHeartbeat,
  extractToolNames,
  shouldEvaluateFinalResponse,
  shouldEvaluateHeartbeat,
} from "./scheduler.js";
import { SessionLifetime } from "./session-lifetime.js";
import {
  ShadowRunner,
  resolveShadowTools,
  type ShadowRunResult,
} from "./shadow-runner.js";
import { waitForSettled } from "./shutdown-drain.js";
import type {
  RegistrySnapshot,
  RuntimeEvent,
  ShadowDefinition,
  ShadowReport,
} from "./types.js";
import { UsageStore } from "./usage-store.js";
import {
  addUsage,
  formatUsageCost,
  formatUsageDetail,
  formatUsageSummary,
  formatUsageTokens,
  zeroUsage,
  type ShadowUsage,
} from "./usage.js";

const SESSION_TEARDOWN_TIMEOUT_MS = 1_000;

interface ShadowLaunch {
  ctx: ExtensionContext;
  shadow: ShadowDefinition;
  mainModel: Model<any>;
  fullModelId: string;
  context: SessionContext;
  availableTools: Set<string>;
  epoch?: number;
  completionReview?: CompletionReviewRun;
}
interface ActiveRun {
  shadow: ShadowDefinition;
  epoch: number;
  completionReview?: CompletionReviewRun;
}

interface PendingFinalRun extends Omit<ShadowLaunch, "completionReview"> {
  epoch: number;
  shadowId: string;
}
interface SessionReady {
  ready: boolean;
  snapshot?: RegistrySnapshot;
}

export class ShadowMindRuntime {
  private readonly agentDir = getAgentDir();
  private readonly configStore = new ConfigStore(this.agentDir);
  private readonly registry = new ShadowRegistry(this.agentDir);
  private readonly entityStore = new EntityStore(
    this.registry,
    this.configStore.configPath,
  );
  private readonly runner = new ShadowRunner();
  private readonly usageStore = new UsageStore(this.agentDir);
  private readonly active = new Map<string, ActiveRun>();
  private readonly finalResponseBudget = new FinalResponseBudget();
  private readonly completionReview = new CompletionReview<PendingFinalRun>({
    currentEpoch: () => this.epoch,
    maxParallel: () => this.configStore.current.maxParallelShadows,
    activeCount: () => this.active.size,
    activeShadowIds: () =>
      new Set([...this.active.values()].map(({ shadow }) => shadow.id)),
    canLaunch: () => !this.batcher.hasPending,
    launch: (pending, review) =>
      this.launchShadow({ ...pending, completionReview: review }),
    deliver: (reports) => void this.deliverReports(reports),
    onReviewCompleted: (shadowIds) =>
      this.finalResponseBudget.commit(shadowIds),
  });
  private readonly recentEvents: RuntimeEvent[] = [];
  private readonly recentRuns: Array<{
    shadowName: string;
    completedAt: string;
    result: ShadowRunResult;
  }> = [];
  private readonly reports = new ReportBrowser();
  private readonly batcher: ReportBatcher;
  private readonly sessionLifetime = new SessionLifetime();
  private readonly sessionInitialization = new SessionInitialization();
  private epoch = 0;
  private modelCalls = 0;
  private paused = false;
  private panelVisible = false;
  private latestContext?: ExtensionContext;
  private diagnostics: string[] = [];
  private sessionUsage: ShadowUsage = zeroUsage();
  private shadowCount = 0;
  private completedWithFinalText = false;
  private random: () => number = Math.random;

  constructor(private readonly pi: ExtensionAPI) {
    this.batcher = new ReportBatcher(
      this.configStore.current.resultBatchWindowMs,
      (reports) => {
        this.completionReview.invalidate();
        void this.deliverReports(reports);
      },
    );
  }

  register(): void {
    registerManagementTools(
      this.pi,
      this.entityStore,
      () => this.configStore.current,
    );
    this.registerEvents();
    this.registerUi();
  }

  private registerEvents(): void {
    this.pi.on("session_start", async (_event, ctx) => {
      this.sessionLifetime.activate();
      const generation = this.sessionInitialization.beginSession();
      const restoredPause =
        readPiWebSessionStatePaused(ctx) ?? readPiWebSessionPaused(ctx);
      this.paused = restoredPause ?? false;
      this.latestContext = ctx;
      this.modelCalls = 0;
      this.completedWithFinalText = false;
      this.finalResponseBudget.reset();
      this.sessionUsage = zeroUsage();
      this.recentRuns.length = 0;
      this.reports.reset();
      this.diagnostics = [];
      this.shadowCount = 0;
      // 暂停期间不初始化配置、用量和 registry，也不写会话事件；等恢复或明确使用时再做一次。
      if (this.paused) {
        this.updateStatus(ctx);
        return;
      }
      // Pi Web 在 session_start 完成后才调用 pause；初始状态未知时先延迟读盘，
      // 由随后的 pause 保持关闭，或在首次调度/恢复时初始化。
      if (restoredPause === undefined && ctx.mode === "rpc") {
        this.updateStatus(ctx);
        return;
      }
      await this.ensureSessionInitialized(ctx, generation);
    });

    this.pi.on("input", (event, ctx) => {
      this.latestContext = ctx;
      if (event.source === "extension") return;
      this.completedWithFinalText = false;
      this.finalResponseBudget.reset();
      this.epoch += 1;
      this.abortAll("new-user-input");
    });

    this.pi.on("after_provider_response", (_event, ctx) => {
      this.latestContext = ctx;
      this.modelCalls += 1;
    });

    this.pi.on("turn_end", async (event, ctx) => {
      this.latestContext = ctx;
      if (this.paused) return;
      const toolResults = event.toolResults ?? [];
      const executedTools = extractToolNames(toolResults);
      if (executedTools.size === 0) {
        this.record("heartbeat-skipped", {
          reason: "no-tool-activity",
          modelCalls: this.modelCalls,
        });
        return;
      }
      await this.onHeartbeat(ctx, executedTools);
    });

    this.pi.on("agent_end", (event, ctx) => {
      this.latestContext = ctx;
      this.completedWithFinalText = !this.paused && shouldEvaluateFinalResponse(event.messages);
    });

    this.pi.on("agent_settled", async (_event, ctx) => {
      this.latestContext = ctx;
      if (this.paused) { this.completedWithFinalText = false; return; }
      if (!this.completedWithFinalText) {
        this.record("final-response-skipped", {
          reason: "no-final-assistant-text",
        });
        return;
      }
      this.completedWithFinalText = false;
      await this.onFinalResponse(ctx);
    });

    this.pi.on("session_shutdown", async (event, ctx) => {
      this.latestContext = ctx;
      this.sessionInitialization.endSession();
      if (
        event.reason === "quit" &&
        (ctx.mode === "print" || ctx.mode === "json")
      ) {
        await this.drainHeadless(ctx);
      }
      this.epoch += 1;
      this.abortAll("session-shutdown");
      if (this.active.size > 0) {
        const result = await waitForSettled({
          timeoutMs: SESSION_TEARDOWN_TIMEOUT_MS,
          isSettled: () => this.active.size === 0,
        });
        if (!result.settled) this.active.clear();
      }
      await this.usageStore.flush();
      this.reports.reset();
      ctx.ui.setStatus("shadow-mind", undefined);
      ctx.ui.setWidget("shadow-mind-panel", undefined);
      this.sessionLifetime.deactivate();
    });
  }

  private registerUi(): void {
    this.pi.registerCommand("shadow", {
      description: "Show Shadow Mind status, or toggle/pause/resume it",
      handler: async (args, ctx) => {
        this.latestContext = ctx;
        const command = args.trim().toLowerCase();
        if (command === "pause") {
          await this.setPaused(true, ctx);
          return;
        }
        if (command === "resume") {
          await this.setPaused(false, ctx);
          return;
        }
        if (command === "toggle") {
          await this.setPaused(!this.paused, ctx);
          return;
        }
        if (await this.reports.handleCommand(command, ctx)) return;
        if (command === "status") {
          await this.refreshForUi(ctx);
          ctx.ui.notify(
            this.statusLines().join("\n"),
            this.diagnostics.length ? "warning" : "info",
          );
        } else if (command === "hide") {
          this.panelVisible = false;
          ctx.ui.setWidget("shadow-mind-panel", undefined);
        } else {
          await this.refreshForUi(ctx);
          this.panelVisible = !this.panelVisible;
        }
        this.updateStatus(ctx);
      },
    });

    for (const shortcut of ["f6", "alt+s"] as const) {
      this.pi.registerShortcut(shortcut, {
        description: "Pause or resume Shadow Mind",
        handler: async (ctx) => {
          this.latestContext = ctx;
          await this.setPaused(!this.paused, ctx);
        },
      });
    }

    this.pi.registerMessageRenderer(
      "shadow-report",
      (message, _options, theme) => {
        const content =
          typeof message.content === "string"
            ? message.content
            : "Shadow report";
        const prefix = theme.fg("accent", "🐙 shadow · ");
        return new Text(`${prefix}${content}`, 0, 0);
      },
    );
  }

  private async onHeartbeat(
    ctx: ExtensionContext,
    executedTools: ReadonlySet<string>,
  ): Promise<void> {
    const ready = await this.ensureSessionInitialized(ctx);
    if (!ready.ready) return;
    const snapshot = ready.snapshot ?? (await this.refresh(ctx));
    const config = this.configStore.current;
    if (!shouldEvaluateHeartbeat(executedTools, config.heartbeatTools)) {
      this.record("heartbeat-skipped", {
        reason: "tool-filtered",
        modelCalls: this.modelCalls,
      });
      return;
    }
    if (this.paused || !ctx.model) {
      this.record("heartbeat-skipped", {
        reason: this.paused ? "paused" : "no-model",
        modelCalls: this.modelCalls,
      });
      return;
    }
    const fullModelId = `${ctx.model.provider}/${ctx.model.id}`;
    const decision = decideHeartbeat({
      heartbeatProbability: config.heartbeatProbability,
      availableSlots: Math.max(0, config.maxParallelShadows - this.active.size),
      shadows: snapshot.shadows,
      activeShadowIds: new Set(
        [...this.active.values()].map(({ shadow }) => shadow.id),
      ),
      mainModelId: fullModelId,
      random: this.random,
      executedTools,
    });
    this.record("heartbeat", {
      modelCalls: this.modelCalls,
      roll: decision.heartbeatRoll,
      candidates: decision.candidates,
      activated: decision.activated.map(({ shadow, roll }) => ({
        id: shadow.id,
        roll,
      })),
      ...(decision.modelFiltered.length
        ? { modelFiltered: decision.modelFiltered }
        : {}),
      ...(decision.runningExcluded.length
        ? { runningExcluded: decision.runningExcluded }
        : {}),
      ...(decision.toolFiltered.length
        ? { toolFiltered: decision.toolFiltered }
        : {}),
    });
    if (!decision.activated.length) return;

    const context = buildShadowSessionContext(
      ctx.sessionManager.getEntries(),
      ctx.sessionManager.getLeafId(),
      ctx.sessionManager.getSessionFile(),
    );
    const availableTools = new Set(
      this.pi.getAllTools().map((tool) => tool.name),
    );
    for (const { shadow } of decision.activated) {
      this.launchShadow({
        ctx,
        shadow,
        mainModel: ctx.model,
        fullModelId,
        context,
        availableTools,
      });
    }
  }

  private async onFinalResponse(ctx: ExtensionContext): Promise<void> {
    if (this.batcher.hasPending) {
      await this.batcher.flush();
      return;
    }
    const request = this.completionReview.begin(this.epoch);
    const ready = await this.ensureSessionInitialized(ctx);
    if (!ready.ready) return;
    const snapshot = ready.snapshot ?? (await this.refresh(ctx));
    if (!this.completionReview.isCurrent(request)) {
      this.record("final-response-skipped", { reason: "superseded" });
      return;
    }
    if (this.paused || !ctx.model) {
      this.completionReview.cancel(request);
      this.record("final-response-skipped", {
        reason: this.paused ? "paused" : "no-model",
      });
      return;
    }
    const mainModel = ctx.model;
    const fullModelId = `${mainModel.provider}/${mainModel.id}`;
    const decision = decideFinalResponse({
      shadows: snapshot.shadows,
      mainModelId: fullModelId,
      canRunFinalResponse: (shadow) => this.finalResponseBudget.canRun(shadow),
    });
    this.record("final-response", {
      candidates: decision.candidates,
      activated: decision.activated.map(({ shadow }) => shadow.id),
      ...(decision.modelFiltered.length
        ? { modelFiltered: decision.modelFiltered }
        : {}),
      ...(decision.runningExcluded.length
        ? { runningExcluded: decision.runningExcluded }
        : {}),
      ...(decision.roundFiltered.length
        ? { roundFiltered: decision.roundFiltered }
        : {}),
    });
    if (!decision.activated.length) {
      this.completionReview.schedule(request, []);
      return;
    }

    const context = buildShadowSessionContext(
      ctx.sessionManager.getEntries(),
      ctx.sessionManager.getLeafId(),
      ctx.sessionManager.getSessionFile(),
    );
    const availableTools = new Set(
      this.pi.getAllTools().map((tool) => tool.name),
    );
    this.completionReview.schedule(
      request,
      decision.activated.map(({ shadow }) => ({
        epoch: request.epoch,
        shadowId: shadow.id,
        ctx,
        shadow,
        mainModel,
        fullModelId,
        context,
        availableTools,
      })),
    );
  }

  private launchShadow(options: ShadowLaunch): void {
    const {
      ctx,
      shadow,
      mainModel,
      fullModelId,
      context,
      availableTools,
      completionReview,
    } = options;
    const runId = randomUUID();
    const runEpoch = options.epoch ?? this.epoch;
    const { tools, missing } = resolveShadowTools(shadow.tools, availableTools);
    const activeRun: ActiveRun = { shadow, epoch: runEpoch };
    if (completionReview) activeRun.completionReview = completionReview;
    this.active.set(runId, activeRun);
    this.record("run-start", {
      runId,
      shadowId: shadow.id,
      model:
        shadow.runWithModel ??
        this.configStore.current.defaultShadowModel ??
        fullModelId,
      ...(missing.length ? { missingTools: missing } : {}),
    });
    this.updateStatus(ctx);
    void this.runner
      .run({
        shadow: structuredClone(shadow),
        config: structuredClone(this.configStore.current),
        epoch: runEpoch,
        runId,
        cwd: ctx.cwd,
        agentDir: this.agentDir,
        mainSystemPrompt: ctx.getSystemPrompt(),
        // SAFETY: buildSessionContext returns Pi messages; ShadowRunner treats them as read-only records.
        messages: context.messages as unknown as Record<string, unknown>[],
        mainModel,
        tools,
        resolveModel: (id) => resolveModel(ctx, id),
        modelAuthOk: (model) =>
          ctx.modelRegistry.hasConfiguredAuth(model) ||
          ctx.modelRegistry.isUsingOAuth(model),
        mainThinkingLevel: ctx.thinkingLevel,
        onReport: (report) => {
          if (completionReview) completionReview.accept(report);
          else this.acceptReport(report);
        },
      })
      .then((result) => this.handleRunEnd(runId, shadow, result))
      .catch((error) => {
        const activeRun = this.active.get(runId);
        this.active.delete(runId);
        this.completionReview.slotAvailable();
        this.completionReview.complete(activeRun?.completionReview);
        // 清理仍要执行；用启动时的代次判定，避免恢复后补写旧任务错误。
        if (runEpoch !== this.epoch) return;
        this.record("run-end", {
          runId,
          shadowId: shadow.id,
          reason: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private handleRunEnd(
    runId: string,
    shadow: ShadowDefinition,
    result: ShadowRunResult,
  ): void {
    const activeRun = this.active.get(runId);
    this.active.delete(runId);
    this.completionReview.slotAvailable();
    const persisted = this.usageStore.add(result.usage);
    if (activeRun?.epoch !== this.epoch) {
      this.completionReview.complete(activeRun?.completionReview);
      return;
    }
    this.sessionUsage = addUsage(this.sessionUsage, result.usage);
    this.recentRuns.push({
      shadowName: shadow.name,
      completedAt: new Date().toISOString(),
      result,
    });
    if (this.recentRuns.length > 5) this.recentRuns.shift();
    this.record("run-end", { runId, shadowId: shadow.id, ...result });
    if (this.latestContext && this.sessionLifetime.isActive)
      this.updateStatus(this.latestContext);
    this.completionReview.complete(activeRun.completionReview);
    void persisted.then(() => {
      if (this.latestContext && this.sessionLifetime.isActive)
        this.updateStatus(this.latestContext);
    });
  }

  private acceptReport(report: ShadowReport): void {
    if (this.paused || report.epoch !== this.epoch) return;
    this.batcher.add(report);
  }

  private async deliverReports(
    reports: readonly ShadowReport[],
  ): Promise<void> {
    if (this.paused) return;
    const current = reports.filter((report) => report.epoch === this.epoch);
    if (!current.length) return;
    const content = formatReportBatch(current);
    this.record("report-delivered", {
      runIds: current.map((report) => report.runId),
      count: current.length,
    });
    const idle = this.latestContext?.isIdle() ?? true;
    const delivered = this.sessionLifetime.run(() => {
      this.pi.sendMessage(
        {
          customType: "shadow-report",
          content,
          display: true,
          details: {
            reports: current.map(({ shadowId, runId }) => ({
              shadowId,
              runId,
            })),
          },
        },
        { triggerTurn: true, deliverAs: idle ? "followUp" : "steer" },
      );
    });
    if (delivered) this.reports.add(current);
  }

  private async refresh(
    ctx: ExtensionContext,
    guard: () => boolean = () => true,
  ): Promise<RegistrySnapshot> {
    const config = await this.configStore.reload();
    if (!guard()) return { shadows: [], diagnostics: [] };
    const registry = await this.registry.load();
    if (!guard()) return registry;
    this.batcher.setWindow(config.config.resultBatchWindowMs);
    this.shadowCount = registry.shadows.length;
    this.diagnostics = [
      ...(config.error ? [`config: ${config.error}`] : []),
      ...registry.diagnostics.map(
        (item) => `${item.filePath}: ${item.message}`,
      ),
    ];
    this.updateStatus(ctx);
    return registry;
  }

  private async refreshForUi(ctx: ExtensionContext): Promise<void> {
    if (this.sessionInitialization.isInitialized()) {
      await this.refresh(ctx);
      return;
    }
    if (this.paused) return;
    await this.ensureSessionInitialized(ctx);
  }

  /**
   * 暂停期间不读盘；恢复、首次调度或会话启动时只初始化一次。
   * 同一会话的并发调用共享初始化任务，暂停或会话切换会取消未完成的任务。
   */
  private async ensureSessionInitialized(
    ctx: ExtensionContext,
    generation = this.sessionInitialization.currentGeneration,
  ): Promise<SessionReady> {
    if (!this.sessionInitialization.isCurrent(generation)) return { ready: false };
    const result = await this.sessionInitialization.ensure<RegistrySnapshot | undefined>(
      async (guard) => {
        await this.configStore.initialize();
        if (!guard()) return undefined;
        await this.usageStore.initialize();
        if (!guard()) return undefined;
        this.random = createRandom(this.configStore.current.randomSeed);
        const snapshot = await this.refresh(ctx, guard);
        if (!guard()) return undefined;
        if (
          this.sessionInitialization.needsConfigRecord(generation) &&
          !this.paused
        ) {
          this.record("session-config", {
            randomSeed: this.configStore.current.randomSeed ?? "random",
          });
          this.sessionInitialization.markConfigRecorded(generation);
        }
        this.updateStatus(ctx);
        return snapshot;
      },
      () =>
        !this.paused &&
        this.sessionInitialization.isCurrent(generation) &&
        this.sessionLifetime.isActive,
    );
    if (!result.initialized) return { ready: false };
    return { ready: true, snapshot: result.value };
  }

  private abortAll(reason: string): void {
    this.runner.abortAll();
    this.completionReview.invalidate();
    this.batcher.clear();
    // 尚未初始化的延迟会话不应在暂停或关闭时产生任何持久事件。
    if (this.sessionInitialization.isInitialized()) {
      this.record("runs-aborted", { reason, count: this.active.size });
    }
  }

  private async drainHeadless(ctx: ExtensionContext): Promise<void> {
    if (this.active.size === 0 && !this.batcher.hasPending) return;
    const timeoutMs =
      this.configStore.current.headlessDrainTimeoutSeconds * 1000;
    this.record("headless-drain-start", {
      timeoutMs,
      active: this.active.size,
    });
    const result = await waitForSettled({
      timeoutMs,
      isSettled: () =>
        this.active.size === 0 &&
        !this.batcher.hasPending &&
        ctx.isIdle() &&
        !ctx.hasPendingMessages(),
    });
    this.record(
      result.settled ? "headless-drain-complete" : "headless-drain-timeout",
      {
        durationMs: result.durationMs,
        active: this.active.size,
      },
    );
    if (!result.settled) this.abortAll("headless-drain-timeout");
  }

  private record(kind: string, data?: Record<string, unknown>): void {
    // 关闭后连内存诊断也不产生；实际取消与用量结算独立执行。
    if (this.paused) return;
    const event: RuntimeEvent = {
      at: new Date().toISOString(),
      kind,
      epoch: this.epoch,
      data,
    };
    this.recentEvents.push(event);
    if (this.recentEvents.length > 20) this.recentEvents.shift();
    if (!shouldPersistRuntimeEvent(kind)) return;
    this.sessionLifetime.run(() =>
      this.pi.appendEntry("shadow-mind-event", event),
    );
  }

  private async setPaused(
    paused: boolean,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (this.paused === paused) {
      if (!paused) await this.ensureSessionInitialized(ctx);
      else this.updateStatus(ctx);
      return;
    }
    this.paused = paused;
    if (paused) {
      this.epoch += 1;
      this.completedWithFinalText = false;
      this.sessionInitialization.cancelPending();
      this.abortAll("paused");
    }
    ctx.ui.notify(
      paused ? "Shadow Mind paused" : "Shadow Mind resumed",
      "info",
    );
    this.updateStatus(ctx);
    if (!paused) await this.ensureSessionInitialized(ctx);
  }

  private updateStatus(ctx: ExtensionContext): void {
    this.sessionLifetime.run(() => {
      const diagnostics = this.usageStore.error
        ? [...this.diagnostics, `usage: ${this.usageStore.error}`]
        : this.diagnostics;
      const warning =
        diagnostics.length || this.hasRecentRunErrors() ? " !" : "";
      const usage = `${formatUsageTokens(this.sessionUsage.totalTokens)} · ${formatUsageCost(this.sessionUsage.cost.total)}`;
      ctx.ui.setStatus(
        "shadow-mind",
        this.paused
          ? `🐙 Paused · ${usage}${warning}`
          : `🐙 ${this.active.size} · ${usage}${warning}`,
      );
      if (this.panelVisible)
        ctx.ui.setWidget("shadow-mind-panel", this.statusLines(), {
          placement: "aboveEditor",
        });
    });
  }

  private hasRecentRunErrors(): boolean {
    return this.recentEvents
      .slice(-3)
      .some(
        (event) =>
          event.kind === "run-end" &&
          (event.data?.reason === "error" || event.data?.reason === "timeout"),
      );
  }

  private statusLines(): string[] {
    const config = this.configStore.current;
    const diagnostics = this.usageStore.error
      ? [...this.diagnostics, `usage: ${this.usageStore.error}`]
      : this.diagnostics;
    return [
      `🐙 Shadow Mind · ${this.paused ? "paused" : "active"} · running ${this.active.size}/${config.maxParallelShadows}`,
      `heartbeat ${formatNumber(config.heartbeatProbability)} · batch ${config.resultBatchWindowMs}ms · timeout ${config.defaultShadowTimeoutSeconds}s · drain ${config.headlessDrainTimeoutSeconds}s · thinking ${config.defaultThinkingLevel}`,
      `definitions: ${this.shadowCount} valid · ${this.diagnostics.length} invalid`,
      formatUsageDetail("session", this.sessionUsage),
      `usage lifetime · ${formatUsageSummary(this.usageStore.current)}`,
      ...this.recentRuns
        .slice(-3)
        .map(
          ({ shadowName, completedAt, result }) =>
            `recent run · ${formatCompletedAt(completedAt)} · ${shadowName} · ${result.reason} · ${formatUsageSummary(result.usage)}`,
        ),
      ...diagnostics.map((diagnostic) => `diagnostic: ${diagnostic}`),
      ...this.recentEvents.slice(-5).map((event) => {
        const failed =
          event.kind === "run-end" &&
          (event.data?.reason === "error" || event.data?.reason === "timeout");
        const detail = failed
          ? ` ${event.data?.error ?? event.data?.reason}`
          : "";
        return `${new Date(event.at).toLocaleTimeString("en-GB", { hour12: false })} ${event.kind}${detail}`;
      }),
      "Shortcut: Alt+S toggle · Commands: /shadow toggle | pause | resume | status | hide | reports",
    ];
  }
}

function resolveModel(ctx: ExtensionContext, fullId: string) {
  const separator = fullId.indexOf("/");
  if (separator <= 0 || separator === fullId.length - 1) return undefined;
  return ctx.modelRegistry.find(
    fullId.slice(0, separator),
    fullId.slice(separator + 1),
  );
}

function formatNumber(value: number): string {
  return Number(value.toFixed(3)).toString();
}

function formatCompletedAt(completedAt: string): string {
  return new Date(completedAt).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}
