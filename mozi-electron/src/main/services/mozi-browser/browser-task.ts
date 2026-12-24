/**
 * Mozi 浏览器任务生命周期状态机与单窗口串行调度器。
 *
 * 单次任务状态流转：
 *   created → queued → running ⇄ waiting_user → cancelling → succeeded / failed / cancelled
 *
 * 核心设计约束：
 * 1. 总超时（默认 120s）从入队即开始计时，包含排队、加载、提取与等待用户验证的全部耗时；
 * 2. 取消具有“协作式清理”语义：处于 running/waiting_user 被取消时进入 `cancelling`，
 *    调度器必须等待宿主 runner 的 finally 清理（如释放 CDP debugger）完成后才启动下一个任务；
 * 3. 任务一旦结束，必须彻底解绑外部 AbortSignal 监听与定时器，防止内存泄漏。
 */
import {
  BROWSER_MAX_PENDING,
  BrowserFailure,
  type BrowserCallContext,
  type BrowserOperation,
  type BrowserProgress,
  type BrowserResult,
} from "../../../../../shared/browser";

export type BrowserTaskState =
  | "created"
  | "queued"
  | "running"
  | "waiting_user"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled";

/** One async operation: progress callbacks, a final result, and cooperative cancellation. */
export class BrowserTask {
  readonly result: Promise<BrowserResult>;
  private readonly controller = new AbortController();
  private resolve!: (result: BrowserResult) => void;
  private reject!: (error: unknown) => void;
  private currentState: BrowserTaskState = "created";
  private timer?: ReturnType<typeof setTimeout>;
  private cancelled?: () => void;
  private resumeWait?: () => void;
  stage?: BrowserProgress["stage"];
  interactionDispatched?: boolean;

  constructor(
    readonly operation: BrowserOperation,
    readonly context: BrowserCallContext,
  ) {
    this.result = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  get state(): BrowserTaskState {
    return this.currentState;
  }
  get cancellationRequested(): boolean {
    return this.controller.signal.aborted;
  }
  get reason(): unknown {
    return this.controller.signal.reason;
  }
  get waitingForUser(): boolean {
    return this.state === "waiting_user";
  }
  private get settled(): boolean {
    return (
      this.state === "succeeded" ||
      this.state === "failed" ||
      this.state === "cancelled"
    );
  }

  /** Called by the scheduler on submission; starts the deadline, including queue time and manual verification. */
  onSubmitted(timeoutMs: number, onCancel: () => void): void {
    if (this.state !== "created")
      throw new Error("Only created tasks can be submitted.");
    this.currentState = "queued";
    this.cancelled = onCancel;
    this.controller.signal.addEventListener("abort", onCancel, { once: true });
    // waiting_user progress is UI-only; the model learns about it only from this final error.
    this.timer = setTimeout(
      () =>
        this.cancel(
          new BrowserFailure(
            "TIMEOUT",
            this.waitingForUser
              ? "等待在 Mozi 浏览器完成登录或验证超时，任务已结束；完成登录或验证后需重新发起读取。"
              : "浏览器任务超时，任务已结束；操作可能已部分执行。",
          ),
        ),
      timeoutMs,
    );
    this.context.signal.addEventListener("abort", this.externalCancel, {
      once: true,
    });
    if (this.context.signal.aborted) this.externalCancel();
  }
  private readonly externalCancel = () =>
    this.cancel(
      this.context.signal.reason instanceof BrowserFailure
        ? this.context.signal.reason
        : new BrowserFailure("CANCELLED", "浏览器任务已取消。"),
    );

  /** Owns execution and settlement; callers await the same promise exposed as result. */
  execute(
    run: (task: BrowserTask) => Promise<BrowserResult>,
  ): Promise<BrowserResult> {
    if (this.cancellationRequested) return this.result;
    if (this.state !== "queued")
      return Promise.reject(new Error("Only queued tasks can execute."));
    this.currentState = "running";
    void (async () => {
      try {
        this.succeed(await run(this));
      } catch (error) {
        this.fail(error);
      }
    })();
    return this.result;
  }
  report(progress: BrowserProgress): void {
    this.throwIfCancelled();
    if (this.settled) return;
    this.stage = progress.stage;
    this.context.onProgress(progress);
  }
  cancel(reason: unknown): void {
    if (this.settled || this.cancellationRequested) return;
    const notRunning = this.state === "created" || this.state === "queued";
    this.currentState = "cancelling";
    this.controller.abort(reason);
    // Tasks that have not started have no runner cleanup to wait for.
    if (notRunning) this.fail(this.reason);
  }
  throwIfCancelled(): void {
    this.controller.signal.throwIfAborted();
  }

  /** Stop waiting on cancellation; the runner still owns stopping and cleaning up the host. */
  wait<T>(work: Promise<T>): Promise<T> {
    const signal = this.controller.signal;
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener("abort", abort);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) reject(signal.reason);
          else resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(signal.aborted ? signal.reason : error);
        },
      );
      if (signal.aborted) abort();
    });
  }
  async pause(ms: number): Promise<void> {
    this.throwIfCancelled();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.wait(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      );
    } finally {
      clearTimeout(timer);
    }
  }
  async waitForResume(announce: () => void): Promise<void> {
    this.throwIfCancelled();
    if (this.state !== "running")
      throw new Error("Only running tasks can wait for user input.");
    const resumed = new Promise<void>((resolve) => {
      this.resumeWait = resolve;
    });
    this.currentState = "waiting_user";
    try {
      announce();
      await this.wait(resumed);
    } finally {
      this.resumeWait = undefined;
      if (this.waitingForUser) this.currentState = "running";
    }
  }
  resume(): void {
    if (this.waitingForUser) this.resumeWait?.();
  }

  // Settlement happens only after the runner's finally blocks have completed.
  private succeed(result: BrowserResult): void {
    if (this.settled) return;
    if (this.cancellationRequested) {
      this.fail(this.reason);
      return;
    }
    this.finish("succeeded");
    this.resolve(result);
  }
  private fail(error: unknown): void {
    if (this.settled) return;
    const cancelled = this.cancellationRequested;
    this.finish(cancelled ? "cancelled" : "failed");
    this.reject(cancelled ? this.reason : error);
  }
  private finish(state: "succeeded" | "failed" | "cancelled"): void {
    this.currentState = state;
    clearTimeout(this.timer);
    this.context.signal.removeEventListener("abort", this.externalCancel);
    if (this.cancelled)
      this.controller.signal.removeEventListener("abort", this.cancelled);
    this.cancelled = undefined;
    this.resumeWait = undefined;
  }
}

/**
 * 单窗口串行调度器（BrowserTaskScheduler）：
 * - 保证同一时刻只有一个任务操作 MoziBrowser 窗口（上限 BROWSER_MAX_PENDING=16）；
 * - 排队中的任务被取消时直接从队列移除，绝不触发 runner；
 * - 正在执行的任务被取消时尽力调用 stop() 停止页面加载，但仍等待其 execute() 彻底退出后再调度下一个任务。
 */
export class BrowserTaskScheduler {
  private readonly tasks = new Map<string, BrowserTask>();
  private readonly queue: BrowserTask[] = [];
  private current?: BrowserTask;
  private closed = false;
  get active(): BrowserTask | undefined {
    return this.current;
  }
  get size(): number {
    return this.tasks.size;
  }

  constructor(
    private readonly run: (task: BrowserTask) => Promise<BrowserResult>,
    private readonly stop: (task: BrowserTask) => void,
    private readonly finished: (task: BrowserTask) => void,
    private readonly timeoutMs: number,
  ) {}

  enqueue(task: BrowserTask): void {
    const id = task.context.requestId;
    if (this.closed)
      throw new BrowserFailure("UNAVAILABLE", "Mozi 浏览器已关闭。");
    if (this.tasks.has(id) || this.tasks.size >= BROWSER_MAX_PENDING) {
      throw new BrowserFailure(
        "CAPACITY_EXCEEDED",
        "浏览器任务重复或队列已满。",
      );
    }
    if (task.state !== "created")
      throw new Error("Only created tasks can be submitted.");
    this.tasks.set(id, task);
    this.queue.push(task);
    task.onSubmitted(this.timeoutMs, () => {
      if (this.current === task) {
        // Stopping the host is best effort; task waits must still receive cancellation.
        try {
          this.stop(task);
        } catch {
          /* A closing target may already be gone. */
        }
      } else {
        const index = this.queue.indexOf(task);
        if (index >= 0) this.queue.splice(index, 1);
        this.tasks.delete(id);
      }
    });
    if (!task.cancellationRequested) {
      try {
        task.report({ stage: "queued", message: "等待 Mozi 浏览器执行任务…" });
      } catch (error) {
        task.cancel(error);
      }
    }
    this.pump();
  }
  cancel(id: string, reason: unknown): void {
    this.tasks.get(id)?.cancel(reason);
  }
  cancelAll(reason: unknown): void {
    for (const task of [...this.tasks.values()]) task.cancel(reason);
  }
  dispose(reason: unknown): void {
    this.closed = true;
    this.cancelAll(reason);
  }

  private pump(): void {
    if (this.current || this.closed) return;
    const task = this.queue.shift();
    if (!task) return;
    this.current = task;
    void this.execute(task);
  }
  private async execute(task: BrowserTask): Promise<void> {
    try {
      await task.execute(this.run);
    } catch {
      /* Task has already settled its result; release ownership below. */
    } finally {
      this.tasks.delete(task.context.requestId);
      this.current = undefined;
      try {
        this.finished(task);
      } catch {
        /* Window titles must not strand the queue. */
      }
      this.pump();
    }
  }
}
