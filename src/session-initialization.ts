/**
 * 管理单次会话的延迟初始化与代次失效。
 *
 * 暂停或会话切换会取消尚未完成的初始化；旧任务即使在取消后恢复执行，
 * 也不能再写事件、更新界面状态或把新会话标记为已初始化。
 */
export interface SessionInitializationResult<T> {
  initialized: boolean;
  value?: T;
}

export class SessionInitialization {
  private generation = 0;
  private initializedGeneration = -1;
  private configRecordedGeneration = -1;
  private pending?: {
    generation: number;
    token: symbol;
    promise: Promise<SessionInitializationResult<unknown>>;
  };

  get currentGeneration(): number {
    return this.generation;
  }

  beginSession(): number {
    this.generation += 1;
    this.cancelPending();
    this.initializedGeneration = -1;
    return this.generation;
  }

  endSession(): void {
    this.generation += 1;
    this.cancelPending();
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  isInitialized(generation = this.generation): boolean {
    return (
      generation === this.generation &&
      this.initializedGeneration === generation
    );
  }

  needsConfigRecord(generation = this.generation): boolean {
    return (
      generation === this.generation &&
      this.configRecordedGeneration !== generation
    );
  }

  markConfigRecorded(generation = this.generation): void {
    if (generation === this.generation) {
      this.configRecordedGeneration = generation;
    }
  }

  cancelPending(): void {
    this.pending = undefined;
  }

  ensure<T>(
    task: (guard: () => boolean) => Promise<T>,
    canInitialize: () => boolean,
  ): Promise<SessionInitializationResult<T>> {
    const generation = this.generation;
    if (this.initializedGeneration === generation) {
      return Promise.resolve({ initialized: true });
    }
    if (!canInitialize()) return Promise.resolve({ initialized: false });
    if (this.pending?.generation === generation) {
      return this.pending.promise as Promise<SessionInitializationResult<T>>;
    }

    const token = Symbol("session-initialization");
    // 暂停、新的 session_start 或 session_shutdown 都会让旧任务的 guard 失效。
    const guard = () =>
      this.generation === generation &&
      this.pending?.token === token &&
      canInitialize();
    const promise = Promise.resolve().then(async () => {
      try {
        const value = await task(guard);
        if (!guard()) return { initialized: false };
        this.initializedGeneration = generation;
        return { initialized: true, value };
      } catch (error) {
        // 已被暂停或会话切换的初始化不再向调用方抛出过期错误。
        if (!guard()) return { initialized: false };
        throw error;
      } finally {
        if (this.pending?.token === token) this.pending = undefined;
      }
    });
    this.pending = { generation, token, promise };
    return promise;
  }
}
