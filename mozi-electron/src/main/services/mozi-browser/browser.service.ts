/**
 * Mozi 受控浏览器（MoziBrowser）主进程入口与 Electron 驱动底座。
 *
 * 目录 5 文件分层（控制反转架构）：
 * - `browser.service.ts`        : 定义零 Electron 依赖的 `PageDriver` / `CdpInput` 抽象、实现 `ElectronPageDriver`，
 *                                 并通过 `MoziBrowser` 门面组装各域并按 `action` 路由分发；
 * - `browser-task.ts`           : 单任务状态机（超时、取消、人机验证挂起）与单窗口串行调度队列；
 * - `browser-reader.ts`         : 信息阅读域（`search` / `read`、15 秒双轨稳定采样、会话级全文快照续读）；
 * - `browser-page-extractor.ts` : 隔离世界只读 DOM → 结构化 Markdown 抽取算法；
 * - `browser-actions.ts`        : 统一 DOM 交互域（`inspect` / `click` / `fill` / `press` / `scroll` 与 `__moziDom` 探针）。
 */
import { BrowserWindow, Menu, type WebContents } from "electron";
import {
  BROWSER_TIMEOUT_MS,
  BrowserFailure,
  isBrowserOperation,
  isBrowserUrl,
  type BrowserCallContext,
  type BrowserOperation,
  type BrowserProgress,
  type BrowserResult,
} from "../../../../../shared/browser";
import { BrowserActions } from "./browser-actions";
import { BrowserReader } from "./browser-reader";
import { BrowserTask, BrowserTaskScheduler } from "./browser-task";

export type PageLocation = { url: string; navigation: number };

/** 后台无焦点输入原语（由 Driver 在 CDP 调试会话内提供）。 */
export interface CdpInput {
  mouseMove(x: number, y: number): Promise<void>;
  mouseClick(x: number, y: number): Promise<void>;
  mouseWheel(x: number, y: number, deltaY: number): Promise<void>;
  insertText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
}

/**
 * 浏览器宿主驱动抽象（控制反转边界）。
 * 上层业务模块（BrowserReader / BrowserActions）只依赖此接口，不直接接触 Electron 对象。
 */
export interface PageDriver {
  ensurePage(openIfMissing: boolean): void;
  currentState(): {
    url: string;
    title: string;
    navigation: number;
    loading: boolean;
    responseStatus?: number;
  };
  settledPage(task: BrowserTask): Promise<PageLocation>;
  navigate(task: BrowserTask, url: string): Promise<void>;
  evalInWorld<T>(task: BrowserTask, code: string): Promise<T>;
  withCdpInput<T>(
    task: BrowserTask,
    fn: (cdp: CdpInput) => Promise<T>,
  ): Promise<T>;
  pause(task: BrowserTask, ms: number): Promise<void>;
  progress(
    task: BrowserTask,
    stage: BrowserProgress["stage"],
    message: string,
  ): void;
  waitForUser(task: BrowserTask): Promise<void>;
  onReset(listener: (reason: "navigation" | "closed" | "disposed") => void): () => void;
}

/**
 * Electron 宿主驱动实现（唯一直接接触 BrowserWindow 与 webContents.debugger 的类）。
 * 负责窗口生命周期、安全守卫、导航事件广播与 CDP 后台无焦点输入原语，不持有任何业务状态。
 */
class ElectronPageDriver implements PageDriver {
  private window?: BrowserWindow;
  private closing = false;
  private navigation = 0;
  private responseStatus?: number;
  private readonly resetListeners = new Set<
    (reason: "navigation" | "closed" | "disposed") => void
  >();

  constructor(
    private readonly getActive: () => BrowserTask | undefined,
    private readonly cancelOne: (requestId: string) => void,
    private readonly cancelAll: (error: BrowserFailure) => void,
    private readonly isExpectedNavigation: (
      task: BrowserTask,
      url: string,
    ) => boolean,
  ) {}

  onReset(
    listener: (reason: "navigation" | "closed" | "disposed") => void,
  ): () => void {
    this.resetListeners.add(listener);
    return () => this.resetListeners.delete(listener);
  }

  private emitReset(reason: "navigation" | "closed" | "disposed"): void {
    for (const listener of this.resetListeners) listener(reason);
  }

  stopLoading(): void {
    if (this.window && !this.window.webContents.isDestroyed())
      this.window.webContents.stop();
  }

  updateIdleTitle(cancelled: boolean): void {
    if (
      this.window &&
      !this.window.isDestroyed() &&
      !this.window.webContents.isDestroyed()
    ) {
      this.window.setTitle(
        `Mozi 浏览器 · ${cancelled ? "已停止" : "就绪"} · ${this.window.webContents.getURL()}`,
      );
    }
  }

  dispose(): void {
    this.emitReset("disposed");
    this.window?.destroy();
    this.window = undefined;
  }

  ensurePage(openIfMissing: boolean): void {
    const win = openIfMissing ? this.ensureWindow() : this.window;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      throw new BrowserFailure(
        "UNAVAILABLE",
        "Mozi 浏览器没有可读取的当前页面，请先打开网页或搜索。",
      );
    }
  }

  private activeContents(): WebContents {
    const win = this.window;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      throw new BrowserFailure(
        "UNAVAILABLE",
        "Mozi 浏览器没有可读取的当前页面，请先打开网页或搜索。",
      );
    }
    return win.webContents;
  }

  currentState() {
    const contents = this.activeContents();
    return {
      url: contents.getURL(),
      title: contents.getTitle(),
      navigation: this.navigation,
      loading: contents.isLoadingMainFrame(),
      responseStatus: this.responseStatus,
    };
  }

  async settledPage(task: BrowserTask): Promise<PageLocation> {
    const contents = this.activeContents();
    while (contents.isLoadingMainFrame()) await this.pause(task, 100);
    task.throwIfCancelled();
    const url = contents.getURL();
    if (!isBrowserUrl(url)) {
      throw new BrowserFailure(
        "UNAVAILABLE",
        "Mozi 浏览器没有可读取的当前网页，请先打开网页或搜索。",
      );
    }
    return { url, navigation: this.navigation };
  }

  async navigate(task: BrowserTask, url: string): Promise<void> {
    const contents = this.activeContents();
    try {
      await task.wait(contents.loadURL(url));
    } catch (error) {
      if (task.cancellationRequested) throw task.reason;
      throw new BrowserFailure(
        "LOAD_FAILED",
        `网页加载失败：${error instanceof Error ? error.message.slice(0, 500) : "未知错误"}`,
      );
    }
  }

  evalInWorld<T>(task: BrowserTask, code: string): Promise<T> {
    const contents = this.activeContents();
    return task.wait(
      contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]),
    );
  }

  pause(task: BrowserTask, ms: number): Promise<void> {
    return task.pause(ms);
  }

  progress(
    task: BrowserTask,
    stage: BrowserProgress["stage"],
    message: string,
  ): void {
    message = message.slice(0, 1000);
    task.report({ stage, message });
    if (
      task === this.getActive() &&
      this.window &&
      !this.window.isDestroyed()
    ) {
      this.window.setTitle(
        `Mozi 浏览器 · ${message} · 会话 ${task.context.sessionId.slice(0, 8)}`,
      );
    }
  }

  waitForUser(task: BrowserTask): Promise<void> {
    return task.waitForResume(() =>
      this.progress(
        task,
        "waiting_user",
        "当前页面可能需要登录或验证，请检查页面；处理后选择菜单“继续读取”，也可停止任务。",
      ),
    );
  }

  /**
   * 建立独占的 CDP 后台无焦点输入会话：
   * 1) 挂载 webContents.debugger(1.3)，并开启 Emulation.setFocusEmulationEnabled(true) 仿真页面内焦点；
   * 2) 监听外部 detach（如用户手动打开 DevTools），一旦断开立即取消当前任务避免半执行；
   * 3) 无论成功、失败还是被取消，finally 均带 1s 超时恢复焦点仿真并释放调试连接，防止句柄悬挂。
   */
  async withCdpInput<T>(
    task: BrowserTask,
    fn: (cdp: CdpInput) => Promise<T>,
  ): Promise<T> {
    const contents = this.activeContents();
    task.throwIfCancelled();
    if (contents.debugger.isAttached()) {
      throw new BrowserFailure(
        "UNAVAILABLE",
        "浏览器已有调试连接，请关闭调试后重试后台操作。",
      );
    }
    try {
      contents.debugger.attach("1.3");
    } catch {
      throw new BrowserFailure("UNAVAILABLE", "无法建立后台浏览器调试连接。");
    }
    let detached = false;
    const onDetach = () => {
      detached = true;
      task.cancel(
        new BrowserFailure(
          "UNAVAILABLE",
          "后台浏览器调试连接已断开，请重新观察页面后重试。",
        ),
      );
    };
    contents.debugger.on("detach", onDetach);

    const send = async (method: string, params: Record<string, unknown>) => {
      task.throwIfCancelled();
      try {
        await task.wait(contents.debugger.sendCommand(method, params));
      } catch (error) {
        task.throwIfCancelled();
        throw new BrowserFailure(
          "UNAVAILABLE",
          `后台浏览器操作失败：${error instanceof Error ? error.message : "调试连接不可用"}`,
        );
      }
    };

    const keyCodes: Record<string, number> = {
      Backspace: 8,
      Tab: 9,
      Enter: 13,
      Escape: 27,
      ArrowLeft: 37,
      ArrowUp: 38,
      ArrowRight: 39,
      ArrowDown: 40,
    };

    const cdp: CdpInput = {
      mouseMove: (x, y) =>
        send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }),
      mouseClick: async (x, y) => {
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
      },
      mouseWheel: (x, y, deltaY) =>
        send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX: 0,
          deltaY,
        }),
      insertText: (text) => send("Input.insertText", { text }),
      pressKey: async (key) => {
        const params = { key, code: key, windowsVirtualKeyCode: keyCodes[key] };
        await send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown" });
        if (key === "Enter") {
          await send("Input.dispatchKeyEvent", {
            ...params,
            type: "char",
            text: "\r",
            unmodifiedText: "\r",
          });
        }
        await send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
      },
    };

    try {
      await send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return await fn(cdp);
    } finally {
      if (
        !detached &&
        !contents.isDestroyed() &&
        contents.debugger.isAttached()
      ) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            contents.debugger.sendCommand(
              "Emulation.setFocusEmulationEnabled",
              { enabled: false },
            ),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 1000);
            }),
          ]);
        } catch {
          /* The target may close while restoring its state. */
        } finally {
          clearTimeout(timer);
        }
      }
      contents.debugger.removeListener("detach", onDetach);
      if (
        !detached &&
        !contents.isDestroyed() &&
        contents.debugger.isAttached()
      ) {
        contents.debugger.detach();
      }
    }
  }

  /**
   * 按需创建并持有受控 BrowserWindow（全局单例）：
   * - 安全隔离：独立持久化分区 `persist:mozi-browser` + sandbox + contextIsolation + webSecurity，禁用 nodeIntegration；
   * - 权限收敛：默认拒绝网页全部权限请求（摄像头、麦克风、定位、通知等）；
   * - 导航与弹窗守卫：仅允许 http/https，拦截非预期跳转；对普通 GET 新窗口弹窗转为当前页打开，对 POST 表单拒绝降级为 GET；
   * - 控制反转：主框架导航 / 崩溃 / 关窗时统一广播 `emitReset()`，由各业务域自行清理快照、令牌与护栏状态。
   */
  private ensureWindow(): BrowserWindow {
    if (this.closing) {
      throw new BrowserFailure(
        "WINDOW_CLOSED",
        "Mozi 浏览器正在关闭，请稍后重试。",
      );
    }
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = new BrowserWindow({
      title: "Mozi 浏览器",
      width: 1200,
      height: 850,
      minWidth: 700,
      minHeight: 450,
      show: false,
      autoHideMenuBar: false,
      webPreferences: {
        partition: "persist:mozi-browser",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });
    this.window = win;
    const contents = win.webContents;

    contents.session.setPermissionRequestHandler(
      (_contents, _permission, callback) => callback(false),
    );
    contents.session.setPermissionCheckHandler(() => false);
    contents.on("page-title-updated", (event) => event.preventDefault());

    // 拦截新窗口弹窗：普通 GET 链接在当前受控窗口内打开；POST 表单弹窗直接拒绝以防破坏提交语义
    contents.setWindowOpenHandler(({ url, referrer, postBody }) => {
      if (isBrowserUrl(url) && !postBody) {
        const task = this.getActive();
        if (task && !task.waitingForUser && !task.interactionDispatched) {
          task.cancel(
            new BrowserFailure(
              "NAVIGATION_CHANGED",
              "页面已切换，本次读取已停止。",
            ),
          );
        }
        void contents.loadURL(url, { httpReferrer: referrer }).catch(() => {
          if (
            !win.isDestroyed() &&
            !contents.isDestroyed() &&
            !contents.isLoading() &&
            contents.getURL() === url &&
            !this.getActive()
          ) {
            win.setTitle("Mozi 浏览器 · 链接加载失败，可刷新重试");
          }
        });
      }
      return { action: "deny" };
    });

    // 导航守卫：禁止非 http(s) 协议；若读取阶段发生非预期跳转（非用户手动验证、非交互触发、非预期搜索重定向），立即中止当前读取
    contents.on("will-navigate", (event) => {
      if (!isBrowserUrl(event.url)) {
        event.preventDefault();
        return;
      }
      const task = this.getActive();
      if (
        task &&
        !task.waitingForUser &&
        !task.interactionDispatched &&
        task.stage !== "loading" &&
        !this.isExpectedNavigation(task, event.url)
      ) {
        task.cancel(
          new BrowserFailure(
            "NAVIGATION_CHANGED",
            "页面已切换，本次读取已停止。",
          ),
        );
      }
    });

    contents.on("will-redirect", (event) => {
      if (!isBrowserUrl(event.url)) {
        event.preventDefault();
        this.getActive()?.cancel(
          new BrowserFailure("LOAD_FAILED", "网页跳转到不支持的地址。"),
        );
      }
    });

    // 主框架开始导航：递增导航代次并广播 reset，通知 BrowserReader / BrowserActions 自动失效旧快照、旧元素令牌与旧滚动计数
    contents.on("did-start-navigation", (event) => {
      if (event.isMainFrame) {
        this.navigation++;
        this.responseStatus = undefined;
        this.emitReset("navigation");
      }
    });

    contents.on("did-navigate", (_event, _url, status) => {
      this.responseStatus = status;
    });

    contents.on("render-process-gone", () => {
      this.emitReset("closed");
      this.cancelAll(
        new BrowserFailure("LOAD_FAILED", "浏览器页面进程已退出，请重试。"),
      );
    });

    win.on("close", () => {
      this.emitReset("closed");
      this.closing = true;
      this.cancelAll(
        new BrowserFailure("WINDOW_CLOSED", "用户关闭了 Mozi 浏览器。"),
      );
    });

    win.on("closed", () => {
      if (this.window !== win) return;
      this.window = undefined;
      this.closing = false;
      this.emitReset("closed");
      this.cancelAll(
        new BrowserFailure("WINDOW_CLOSED", "用户关闭了 Mozi 浏览器。"),
      );
    });

    const manual = (action: () => void) => {
      const task = this.getActive();
      if (task && !task.waitingForUser) this.cancelOne(task.context.requestId);
      action();
    };

    win.setMenu(
      Menu.buildFromTemplate([
        {
          label: "Mozi 浏览器",
          submenu: [
            {
              label: "后退",
              accelerator: "Alt+Left",
              click: () =>
                manual(() => {
                  if (contents.navigationHistory.canGoBack())
                    contents.navigationHistory.goBack();
                }),
            },
            {
              label: "前进",
              accelerator: "Alt+Right",
              click: () =>
                manual(() => {
                  if (contents.navigationHistory.canGoForward())
                    contents.navigationHistory.goForward();
                }),
            },
            {
              label: "刷新",
              accelerator: "CmdOrCtrl+R",
              click: () => manual(() => contents.reload()),
            },
            { type: "separator" },
            {
              label: "停止任务",
              accelerator: "Escape",
              click: () => {
                this.cancelAll(
                  new BrowserFailure("CANCELLED", "用户停止了浏览器任务。"),
                );
                contents.stop();
              },
            },
            {
              label: "继续读取（完成验证后）",
              accelerator: "CmdOrCtrl+Enter",
              click: () => this.getActive()?.resume(),
            },
            { type: "separator" },
            { role: "copy", label: "复制" },
            { role: "selectAll", label: "全选" },
            { type: "separator" },
            {
              label: "开发者工具",
              accelerator: "F12",
              click: () => {
                if (contents.isDevToolsOpened()) {
                  contents.devToolsWebContents?.focus();
                } else {
                  contents.openDevTools();
                }
              },
            },
            {
              label: "关闭",
              accelerator: "CmdOrCtrl+W",
              click: () => win.close(),
            },
          ],
        },
      ]),
    );
    // 新建窗口时不抢占用户前台键盘焦点
    win.showInactive();
    return win;
  }
}

/**
 * Mozi 受控浏览器对外门面：
 * 组装 ElectronPageDriver + BrowserReader（读域）+ BrowserActions（统一 DOM 交互域），
 * 通过串行调度器将每个 action 路由到对应能力模块。
 */
export class MoziBrowser {
  private readonly scheduler: BrowserTaskScheduler;
  private readonly driver: ElectronPageDriver;
  private readonly reader: BrowserReader;
  private readonly actions: BrowserActions;
  private disposed = false;

  constructor(timeoutMs = BROWSER_TIMEOUT_MS) {
    this.driver = new ElectronPageDriver(
      () => this.scheduler.active,
      (requestId) => this.cancel(requestId),
      (error) => this.scheduler.cancelAll(error),
      (task, url) => BrowserReader.isSearchPage(task, url),
    );
    this.reader = new BrowserReader(this.driver);
    this.actions = new BrowserActions(this.driver);
    this.scheduler = new BrowserTaskScheduler(
      (task) => this.runTask(task),
      () => this.driver.stopLoading(),
      (task) => this.driver.updateIdleTitle(task.cancellationRequested),
      timeoutMs,
    );
  }

  cancel(requestId: string): void {
    this.scheduler.cancel(
      requestId,
      new BrowserFailure("CANCELLED", "浏览器任务已取消。"),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scheduler.dispose(
      new BrowserFailure("UNAVAILABLE", "Mozi 浏览器已关闭。"),
    );
    this.driver.dispose();
  }

  execute(
    operation: BrowserOperation,
    context: BrowserCallContext,
  ): Promise<BrowserResult> {
    try {
      return this.submit(operation, context).result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  submit(
    operation: BrowserOperation,
    context: BrowserCallContext,
  ): BrowserTask {
    if (this.disposed)
      throw new BrowserFailure("UNAVAILABLE", "Mozi 浏览器已关闭。");
    if (!isBrowserOperation(operation)) {
      throw new BrowserFailure(
        "INVALID_ARGUMENT",
        "浏览器操作参数无效，请按工具定义提供 action 及其对应参数。",
      );
    }
    const task = new BrowserTask(operation, context);
    this.scheduler.enqueue(task);
    return task;
  }

  private wait<T>(task: BrowserTask, work: Promise<T>): Promise<T> {
    return task.wait(work);
  }

  private runTask(task: BrowserTask): Promise<BrowserResult> {
    task.throwIfCancelled();
    const { operation } = task;
    switch (operation.action) {
      case "search":
        return this.reader.search(task, operation);
      case "read":
        return this.reader.read(task, operation);
      case "inspect":
        return this.actions.inspect(task, operation);
      case "click":
        return this.actions.click(task, operation);
      case "fill":
        return this.actions.fill(task, operation);
      case "press":
        return this.actions.press(task, operation);
      case "scroll":
        return this.actions.scroll(task, operation);
    }
  }
}
