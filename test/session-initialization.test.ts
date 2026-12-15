import { describe, expect, it, vi } from "vitest";
import { SessionInitialization } from "../src/session-initialization.js";

describe("SessionInitialization", () => {
  it("初始化成功后标记就绪，后续 ensure 不再执行任务", async () => {
    const initialization = new SessionInitialization();
    initialization.beginSession();
    const task = vi.fn(async (guard: () => boolean) => {
      expect(guard()).toBe(true);
      return "snapshot";
    });

    expect(await initialization.ensure(task, () => true)).toEqual({
      initialized: true,
      value: "snapshot",
    });
    expect(initialization.isInitialized()).toBe(true);
    expect(await initialization.ensure(task, () => true)).toEqual({
      initialized: true,
    });
    expect(task).toHaveBeenCalledOnce();
  });

  it("并发 ensure 共享同一次任务，且任务开始前已安装取消令牌", async () => {
    const initialization = new SessionInitialization();
    initialization.beginSession();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const guards: boolean[] = [];
    const task = vi.fn(async (guard: () => boolean) => {
      guards.push(guard());
      await gate;
      guards.push(guard());
      return 7;
    });

    const first = initialization.ensure(task, () => true);
    const second = initialization.ensure(task, () => true);
    await vi.waitFor(() => expect(task).toHaveBeenCalledOnce());
    release();

    expect(await first).toEqual({ initialized: true, value: 7 });
    expect(await second).toEqual({ initialized: true, value: 7 });
    expect(task).toHaveBeenCalledOnce();
    expect(guards).toEqual([true, true]);
  });

  it("取消在途初始化会拒绝标记成功，后续恢复重新执行一次", async () => {
    const initialization = new SessionInitialization();
    initialization.beginSession();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstTask = vi.fn(async () => {
      await gate;
      return "stale";
    });
    const pending = initialization.ensure(firstTask, () => true);
    await vi.waitFor(() => expect(firstTask).toHaveBeenCalledOnce());

    initialization.cancelPending();
    release();
    expect(await pending).toEqual({ initialized: false });
    expect(initialization.isInitialized()).toBe(false);

    const secondTask = vi.fn(async () => "fresh");
    expect(await initialization.ensure(secondTask, () => true)).toEqual({
      initialized: true,
      value: "fresh",
    });
    expect(secondTask).toHaveBeenCalledOnce();
  });

  it("取消后抛出的过期错误不会打扰旧调用方", async () => {
    const initialization = new SessionInitialization();
    initialization.beginSession();
    let reject!: (error: Error) => void;
    const gate = new Promise<never>((_resolve, fail) => {
      reject = fail;
    });
    const pending = initialization.ensure(() => gate, () => true);
    initialization.cancelPending();
    reject(new Error("stale failure"));
    expect(await pending).toEqual({ initialized: false });
  });

  it("初始化失败保持未就绪并允许重试", async () => {
    const initialization = new SessionInitialization();
    initialization.beginSession();
    const failing = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(initialization.ensure(failing, () => true)).rejects.toThrow(
      "boom",
    );
    expect(initialization.isInitialized()).toBe(false);

    const retry = vi.fn(async () => "ok");
    expect(await initialization.ensure(retry, () => true)).toEqual({
      initialized: true,
      value: "ok",
    });
    expect(failing).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("开始新会话后旧会话的就绪状态与配置记录标记都失效", async () => {
    const initialization = new SessionInitialization();
    const firstGeneration = initialization.beginSession();
    await initialization.ensure(async () => undefined, () => true);
    initialization.markConfigRecorded(firstGeneration);
    expect(initialization.isInitialized()).toBe(true);
    expect(initialization.needsConfigRecord()).toBe(false);

    const secondGeneration = initialization.beginSession();
    expect(secondGeneration).not.toBe(firstGeneration);
    expect(initialization.isInitialized()).toBe(false);
    expect(initialization.needsConfigRecord()).toBe(true);
    expect(initialization.isCurrent(firstGeneration)).toBe(false);
  });
});
