/**
 * Mozi 浏览器信息阅读域（零 Electron 依赖，只面向 PageDriver 接口）。
 *
 * 职责覆盖：
 * 1. `search` / `read` 流程编排与 15 秒双轨稳定采样（精确 3 次一致 `stable` + 80 字符分块容错 `best_effort`）；
 * 2. 登录墙 / 人机验证码启发式检测（`checkPageAccess`）与挂起恢复（`driver.waitForUser`）；
 * 3. 宿主会话级固定全文快照（`BrowserReadSnapshots`）与 UTF-16 代理对安全切片（`sliceReadText`）。
 */
import {
  BROWSER_MAX_TEXT,
  BrowserFailure,
  isBrowserResult,
  isBrowserUrl,
  type BrowserOperation,
  type BrowserResult,
} from "../../../../../shared/browser";
import { extractPage, type ExtractedPage } from "./browser-page-extractor";
import type { BrowserTask } from "./browser-task";
import type { PageDriver, PageLocation } from "./browser.service";

// ── 登录 / 验证码启发式检测（序列化注入隔离世界 1001 执行） ─────────

export type PageAccessCheck = {
  suspectedBlock: "login" | "verification" | null;
  evidence: ("visible_challenge" | "short_page_with_password" | "verification_text")[];
};

/** 仅报告疑似登录或验证阻断，不读取密码也不执行任何页面操作。 */
export function checkPageAccess(): PageAccessCheck {
  const visible = (el: Element) =>
    el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const text = document.body?.innerText ?? "";
  const evidence: PageAccessCheck["evidence"] = [];
  const challenge = [...document.querySelectorAll(
    'iframe[src*="captcha"], iframe[src*="challenge"], #challenge-running, #b_captcha, input[name="captcha"]',
  )].some(visible);
  const login = text.length < 2000 &&
    [...document.querySelectorAll('input[type="password"]')].some(visible);
  const verificationText = /verify (?:that )?you are human|checking your browser|unusual traffic from your computer|完成验证|请输入验证码|验证您是人类/i.test(text.slice(0, 6000));
  if (challenge) evidence.push("visible_challenge");
  if (login) evidence.push("short_page_with_password");
  if (verificationText) evidence.push("verification_text");
  return { suspectedBlock: challenge || verificationText ? "verification" : login ? "login" : null, evidence };
}

// ── 稳定采样质量判断 ────────────────────────────────────────────────

export function isReadPlaceholder(content: string): boolean {
  return /^(?:loading(?:\.{0,3}|…)?|please wait(?:\.{0,3}|…)?|正在加载[\s.…。]*|加载中[\s.…。]*|请稍候[\s.…。]*)$/i.test(content.trim());
}

export function hasStableReadBody(previous: string, current: string): boolean {
  if (previous.length < 200 || current.length < 200) return false;
  const size = 80;
  const count = Math.max(Math.ceil(previous.length / size), Math.ceil(current.length / size));
  let same = 0;
  for (let i = 0; i < count; i++) {
    if (previous.slice(i * size, (i + 1) * size) === current.slice(i * size, (i + 1) * size)) same++;
  }
  return same / count >= 0.9;
}

// ── 会话级固定全文快照与 UTF-16 安全切片 ────────────────────────────

type ReadResult = Extract<BrowserResult, { kind: "read" }>;
export type ReadSnapshot = {
  sessionId: string;
  navigation: number;
  url: string;
  fullContent: string;
  capturedAt: number;
  result: ReadResult;
};
export const MAX_SNAPSHOT_CHARS = 2_000_000;
const MAX_TOTAL_CHARS = 4_000_000;
const MAX_SESSIONS = 4;
const TTL_MS = 10 * 60_000;

/** UTF-16 精确切片：禁止切开代理对，绝不静默移动调用方起始偏移。 */
export function sliceReadText(text: string, offset: number, limit = BROWSER_MAX_TEXT): string {
  const high = (n: number) => n >= 0xd800 && n <= 0xdbff;
  const low = (n: number) => n >= 0xdc00 && n <= 0xdfff;
  if (!Number.isInteger(offset) || offset < 0 || (offset > 0 && offset >= text.length)) {
    throw new BrowserFailure("INVALID_ARGUMENT", `读取偏移量(${offset})超出快照范围，请从 offset=0 重新读取。`);
  }
  if (offset > 0 && high(text.charCodeAt(offset - 1)) && low(text.charCodeAt(offset))) {
    throw new BrowserFailure("INVALID_ARGUMENT", "读取偏移位于 UTF-16 代理对中间，请使用上次 offset + content.length。");
  }
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && high(text.charCodeAt(end - 1)) && low(text.charCodeAt(end))) end--;
  return text.slice(offset, end);
}

/** 宿主会话级固定全文快照容器：受容量与 TTL 约束，失效时拒绝静默重建。 */
export class BrowserReadSnapshots {
  private readonly entries = new Map<string, ReadSnapshot>();
  constructor(private readonly now: () => number = Date.now) {}
  clear(): void { this.entries.clear(); }
  delete(sessionId: string): void { this.entries.delete(sessionId); }
  private prune(): void {
    for (const [id, entry] of this.entries) {
      if (this.now() - entry.capturedAt >= TTL_MS) this.entries.delete(id);
    }
  }
  put(entry: ReadSnapshot): boolean {
    this.prune();
    this.delete(entry.sessionId);
    if (entry.fullContent.length > MAX_SNAPSHOT_CHARS) return false;
    const size = () => [...this.entries.values()].reduce((sum, e) => sum + e.fullContent.length, 0);
    while (this.entries.size >= MAX_SESSIONS || size() + entry.fullContent.length > MAX_TOTAL_CHARS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(entry.sessionId, { ...entry, result: { ...entry.result, warnings: [...(entry.result.warnings ?? [])] } });
    return true;
  }
  read(sessionId: string, navigation: number, url: string, offset: number): ReadResult {
    this.prune();
    const entry = this.entries.get(sessionId);
    if (!entry || entry.navigation !== navigation || entry.url !== url) {
      this.delete(sessionId);
      throw new BrowserFailure("INVALID_ARGUMENT", "正文快照不存在、已过期或页面已变化，请使用 target=current、offset=0 重新读取；不能接续旧偏移。");
    }
    const content = sliceReadText(entry.fullContent, offset);
    return {
      ...entry.result,
      warnings: [...(entry.result.warnings ?? [])],
      content, offset, totalLength: entry.fullContent.length,
      truncated: offset + content.length < entry.fullContent.length,
      capturedAt: entry.capturedAt,
    };
  }
}

type ReadOp = Extract<BrowserOperation, { action: "read" }>;
type SearchOp = Extract<BrowserOperation, { action: "search" }>;

/**
 * 信息阅读模块（只依赖 PageDriver，零 Electron 依赖）：
 * 负责 `search` 与 `read`，独占全文快照缓存、15 秒稳定采样管线与人机协同登录/验证恢复。
 */
export class BrowserReader {
  private readonly snapshots = new BrowserReadSnapshots();

  constructor(private readonly driver: PageDriver) {
    // 控制反转：导航、关窗、销毁时由本模块自行清空阅读快照
    this.driver.onReset(() => this.snapshots.clear());
  }

  async search(task: BrowserTask, operation: SearchOp): Promise<BrowserResult> {
    this.driver.ensurePage(true);
    const target = `https://www.bing.com/search?q=${encodeURIComponent(operation.query)}`;
    this.driver.progress(task, "loading", `正在搜索：${operation.query}`);
    await this.driver.navigate(task, target);
    return this.collectPage(task, operation);
  }

  /**
   * 网页读取入口：
   * - `offset > 0`：必须配合 `target="current"`，直接从本会话固定全文快照切片续读（不重新采样 DOM）；
   * - `offset = 0`（默认）：先清空本会话旧快照，按需导航或等待当前页加载完成，再进入 `collectPage` 稳定采样并写入新快照。
   */
  async read(task: BrowserTask, operation: ReadOp): Promise<BrowserResult> {
    this.driver.ensurePage(operation.target !== "current");
    let currentPage: PageLocation | undefined;
    const offset = operation.offset ?? 0;

    if (offset > 0) {
      if (operation.target !== "current") {
        throw new BrowserFailure(
          "INVALID_ARGUMENT",
          "续读必须使用 target=current；read(url) 请从 offset=0 建立新快照。",
        );
      }
      currentPage = await this.driver.settledPage(task);
      task.throwIfCancelled();
      const result = this.snapshots.read(
        task.context.sessionId,
        currentPage.navigation,
        currentPage.url,
        offset,
      );
      if (!isBrowserResult(result))
        throw new BrowserFailure("EXTRACTION_FAILED", "快照片段无效。");
      return result;
    }

    // 新一轮 offset=0 读取会替换本会话快照，即使后续失败也不保留旧版本
    this.snapshots.delete(task.context.sessionId);
    if (operation.target === "current") {
      this.driver.progress(
        task,
        "loading",
        "正在获取 Mozi 浏览器当前页面，等待页面加载完成…",
      );
      currentPage = await this.driver.settledPage(task);
    } else {
      if (!operation.url)
        throw new BrowserFailure("INVALID_ARGUMENT", "打开网页需要提供网址。");
      this.driver.progress(
        task,
        "loading",
        `正在打开：${operation.url.slice(0, 300)}`,
      );
      await this.driver.navigate(task, operation.url);
    }
    return this.collectPage(task, operation, currentPage);
  }

  static isSearchPage(task: BrowserTask, url: string): boolean {
    if (task.operation.action !== "search" || !isBrowserUrl(url)) return false;
    const parsed = new URL(url);
    return (
      /(^|\.)bing\.com$/.test(parsed.hostname) &&
      parsed.pathname === "/search" &&
      parsed.searchParams.get("q") === task.operation.query
    );
  }

  private async snapshot(
    task: BrowserTask,
  ): Promise<ExtractedPage & { access: PageAccessCheck }> {
    const before = this.driver.currentState();
    const offset =
      task.operation.action === "read" ? (task.operation.offset ?? 0) : 0;
    const source = `({ ...(${extractPage.toString()})(${JSON.stringify(task.operation.action === "search" ? "search" : "read")}, ${task.operation.action === "search" ? (task.operation.limit ?? 5) : 5}, ${BROWSER_MAX_TEXT}, ${offset}), access: (${checkPageAccess.toString()})() })`;
    const page = await this.driver.evalInWorld<
      ExtractedPage & { access: PageAccessCheck }
    >(task, source);
    const after = this.driver.currentState();
    if (
      before.navigation !== after.navigation ||
      before.url !== after.url ||
      page.url !== after.url
    ) {
      throw new BrowserFailure(
        "NAVIGATION_CHANGED",
        "提取期间页面发生变化，请重新读取目标网址。",
      );
    }
    return page;
  }

  private commitReadSnapshot(
    task: BrowserTask,
    page: ExtractedPage,
    result: BrowserResult,
  ): BrowserResult {
    if (result.kind !== "read") return result;
    const capturedAt = Date.now();
    result.capturedAt = capturedAt;
    result.offset = 0;
    if (page.fullContent === undefined) {
      result.content = sliceReadText(page.content, 0);
      result.warnings = [
        ...(result.warnings ?? []),
        "snapshot_not_cached_size_limit",
      ];
      return result;
    }
    result.content = sliceReadText(page.fullContent, 0);
    result.truncated = result.content.length < page.fullContent.length;
    result.totalLength = page.fullContent.length;
    this.snapshots.put({
      sessionId: task.context.sessionId,
      navigation: this.driver.currentState().navigation,
      url: page.url,
      capturedAt,
      fullContent: page.fullContent,
      result,
    });
    return result;
  }

  /**
   * 核心稳定采样循环（15 秒窗口）：
   * - 每次采样在隔离世界原子执行 `extractPage` + `checkPageAccess`，并校验采集期间未发生主框架跳转；
   * - 命中登录墙或验证码时挂起等待用户手动处理（`waitForUser`），恢复后重置 15 秒采样窗口重新采集；
   * - 双轨稳定判定：
   *   1) `stable >= 2`（连续 3 次结果指纹完全一致）→ 返回 `stability: "stable"`；
   *   2) `jitterStable >= 3`（主框架已加载完且连续分块重合率 >= 90%，适配带动态计时/广告抖动的页面）→ 返回 `stability: "best_effort"`；
   *   3) 15 秒到期仍有有效正文 → 保底返回 `best_effort` + `stability_deadline_reached` 警告。
   */
  private async collectPage(
    task: BrowserTask,
    operation: SearchOp | ReadOp,
    currentPage?: PageLocation,
  ): Promise<BrowserResult> {
    this.driver.progress(task, "extracting", "正在读取页面内容…");
    let previous = "";
    let stable = 0;
    let previousContent = "";
    let jitterStable = 0;
    let deadline = Date.now() + 15_000;
    const resetSampling = () => {
      previous = "";
      stable = 0;
      previousContent = "";
      jitterStable = 0;
    };

    for (;;) {
      task.throwIfCancelled();
      const state = this.driver.currentState();
      if (
        currentPage &&
        (currentPage.navigation !== state.navigation ||
          currentPage.url !== state.url)
      ) {
        throw new BrowserFailure(
          "NAVIGATION_CHANGED",
          "读取期间当前页面发生变化，请重新读取当前页面。",
        );
      }

      let page: ExtractedPage & { access: PageAccessCheck };
      try {
        page = await this.snapshot(task);
      } catch (error) {
        // Bing 区域/客户端重定向期间允许在窗口期内重试采样
        task.throwIfCancelled();
        if (
          !BrowserReader.isSearchPage(task, this.driver.currentState().url) ||
          Date.now() >= deadline
        )
          throw error;
        resetSampling();
        await this.driver.pause(task, 400);
        continue;
      }

      if (!isBrowserUrl(page.url))
        throw new BrowserFailure("LOAD_FAILED", "网页地址不受支持。");

      if (page.access.suspectedBlock !== null) {
        await this.driver.waitForUser(task);
        if (currentPage) currentPage = await this.driver.settledPage(task);
        deadline = Date.now() + 15_000;
        resetSampling();
        this.driver.progress(task, "extracting", "正在重新读取页面…");
        continue;
      }

      const latest = this.driver.currentState();
      if (latest.responseStatus !== undefined && latest.responseStatus >= 400) {
        throw new BrowserFailure(
          "LOAD_FAILED",
          `网页返回 HTTP ${latest.responseStatus}，无法读取有效内容。`,
        );
      }
      if (
        operation.action === "search" &&
        !BrowserReader.isSearchPage(task, page.url)
      ) {
        throw new BrowserFailure(
          "NAVIGATION_CHANGED",
          "搜索页面已跳转，请重新搜索或使用网页阅读工具。",
        );
      }
      if (operation.action === "read" && page.unsupportedType === "pdf") {
        throw new BrowserFailure(
          "EXTRACTION_FAILED",
          "当前地址为 PDF 文档，浏览器网页阅读不支持直接提取 PDF 正文。",
        );
      }
      if (operation.action === "read" && page.unsupportedType === "binary") {
        throw new BrowserFailure(
          "EXTRACTION_FAILED",
          "当前地址为非文本媒体或二进制资源，无法提取网页正文。",
        );
      }

      const offset = operation.action === "read" ? (operation.offset ?? 0) : 0;
      const loaded = !latest.loading;
      const result: BrowserResult =
        operation.action === "search"
          ? {
              kind: "search",
              query: operation.query,
              url: page.url,
              results: page.results,
            }
          : {
              kind: "read",
              title: page.title,
              url: page.url,
              content: page.content,
              truncated: page.truncated,
              ...(operation.offset !== undefined ? { offset } : {}),
              totalLength: page.totalLength,
              warnings: page.warnings ?? [],
            };

      const usable =
        operation.action === "search"
          ? page.results.length > 0 || page.empty
          : page.content.trim().length > 0 && !isReadPlaceholder(page.content);
      const fingerprint = JSON.stringify(result);
      stable = usable && fingerprint === previous ? stable + 1 : 0;
      previous = fingerprint;

      if (
        operation.action === "read" &&
        usable &&
        loaded &&
        hasStableReadBody(previousContent, page.content)
      ) {
        jitterStable++;
      } else {
        jitterStable = 0;
      }
      previousContent = usable ? page.content : "";

      if (usable && (stable >= 2 || jitterStable >= 3)) {
        if (result.kind === "read") {
          result.stability = stable >= 2 ? "stable" : "best_effort";
          if (stable < 2)
            result.warnings = [
              ...(result.warnings ?? []),
              "dynamic_content_snapshot",
            ];
        }
        if (!isBrowserResult(result))
          throw new BrowserFailure(
            "EXTRACTION_FAILED",
            "提取结果无效或超过容量。",
          );
        return this.commitReadSnapshot(task, page, result);
      }

      if (Date.now() >= deadline) {
        if (result.kind === "read" && usable && isBrowserResult(result)) {
          result.stability = "best_effort";
          result.warnings = [
            ...(result.warnings ?? []),
            "stability_deadline_reached",
          ];
          return this.commitReadSnapshot(task, page, result);
        }
        throw new BrowserFailure(
          "EXTRACTION_FAILED",
          "未能提取稳定的页面内容；页面可能需要登录、仍在加载或布局不受支持。",
        );
      }

      await this.driver.pause(task, 400);
    }
  }
}
