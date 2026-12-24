/**
 * Mozi 浏览器统一 DOM 交互域（零 Electron 依赖，只面向 PageDriver 接口）。
 *
 * 架构与安全职责：
 * 1. 收口全部页面操作原语：`inspect` / `click` / `fill` / `press` / `scroll`；
 * 2. 独占两份页面会话状态，并订阅 `driver.onReset()` 在导航/关窗/销毁时自动清零：
 *    - `inspected`   : 一次性元素令牌（Single-Use Token），任一交互尝试前立即作废，防止 DOM 漂移误操作；
 *    - `scrollState` : 单轮滚动护栏（单 Run 同页上限 10 次 + 连续 2 次无进展熔断），防止无限滚动流死循环；
 * 3. 内置隔离世界 1001 轻量探针运行时 `installMoziDom`（挂载 `globalThis.__moziDom`），绝不向网页 DOM 写 `data-*` 属性。
 */
import { randomUUID } from "node:crypto";
import {
  BROWSER_MAX_ELEMENTS,
  BROWSER_MAX_SCROLLS_PER_RUN,
  BrowserFailure,
  isBrowserResult,
  type BrowserInputExpectation,
  type BrowserOperation,
  type BrowserResult,
  type BrowserScrollDirection,
} from "../../../../../shared/browser";
import type { BrowserTask } from "./browser-task";
import type { CdpInput, PageDriver, PageLocation } from "./browser.service";

type InspectOp = Extract<BrowserOperation, { action: "inspect" }>;
type ClickOp = Extract<BrowserOperation, { action: "click" }>;
type FillOp = Extract<BrowserOperation, { action: "fill" }>;
type PressOp = Extract<BrowserOperation, { action: "press" }>;
type ScrollOp = Extract<BrowserOperation, { action: "scroll" }>;
type InteractionOp = ClickOp | FillOp | PressOp;

export type DomErrorCode =
  | "STALE_ELEMENT"
  | "ELEMENT_NOT_INTERACTABLE"
  | "INPUT_MISMATCH";

type DomError = { kind: "error"; code: DomErrorCode };
type DomReady = { kind: "ready" };
type DomPoint = { kind: "point"; x: number; y: number };
type DomInspectResult = Extract<BrowserResult, { kind: "inspect" }>;

type ScrollMetrics = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};
type ScrollReady = {
  kind: "ready";
  x: number;
  y: number;
  deltaY: number;
} & ScrollMetrics;
type ScrollFallbackResult = { kind: "fallback"; applied: boolean };
type ScrollMetricsResult = { kind: "metrics" } & ScrollMetrics;
type ScrollError = {
  kind: "error";
  code: "STALE_ELEMENT" | "ELEMENT_NOT_INTERACTABLE";
};

export type MoziDomApi = {
  inspect(
    token: string,
    query: string,
    maximum: number,
    filter?: "inputs",
  ): DomInspectResult;
  locate(
    token: string,
    elementId: string,
    expect?: BrowserInputExpectation,
    fillText?: string,
  ): DomPoint | DomError;
  guard(
    token: string,
    elementId: string,
    expect?: BrowserInputExpectation,
  ): DomReady | DomError;
  focus(
    token: string,
    elementId: string,
    selectAll: boolean,
    expect?: BrowserInputExpectation,
    fillText?: string,
  ): DomReady | DomError;
  isReady(
    token: string,
    elementId: string,
    expect?: BrowserInputExpectation,
    fillText?: string,
  ): DomReady | DomError;
  verifyValue(
    token: string,
    elementId: string,
    expected: string,
  ): DomReady | DomError;
  scrollPrepare(
    scrollToken: string,
    inspectToken: string,
    elementId: string,
    direction: BrowserScrollDirection,
    pages: number,
  ): ScrollReady | ScrollError;
  scrollJump(
    scrollToken: string,
    direction: BrowserScrollDirection,
  ): ScrollFallbackResult;
  scrollFallback(
    scrollToken: string,
    direction: BrowserScrollDirection,
    pages: number,
    beforeTop: number,
  ): ScrollFallbackResult;
  scrollMeasure(scrollToken: string): ScrollMetricsResult;
};

/**
 * 在 Chromium 隔离世界（Isolated World 1001）中按需安装轻量 DOM 探针运行时 `globalThis.__moziDom`。
 * 不引用外部闭包，不污染页面 DOM 属性；主框架导航后由 Chromium 自动随隔离世界清空。
 */
export function installMoziDom(): void {
  type Entry = { node: HTMLElement; signature: string };
  const world = globalThis as typeof globalThis & {
    __moziDom?: MoziDomApi;
    __moziElements?: { token: string; entries: Map<string, Entry> };
    __moziScrollTarget?: { token: string; node: Element };
  };
  if (world.__moziDom) return;

  const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
  const normalized = (value: string) => value.replace(/\r\n?/g, "\n");

  const visible = (el: HTMLElement): boolean => {
    if (
      !el.isConnected ||
      !el.getClientRects().length ||
      el.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return false;
    for (
      let parent: HTMLElement | null = el;
      parent;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      if (
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        Number(style.opacity) === 0
      )
        return false;
    }
    return true;
  };

  const disabled = (el: HTMLElement): boolean =>
    el.matches(":disabled") || !!el.closest('[aria-disabled="true"], [inert]');

  const inputValue = (el: HTMLElement): string =>
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
      ? el.value
      : el.innerText;

  const describe = (el: HTMLElement) => {
    const labelled = (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    const input = el instanceof HTMLInputElement;
    const textarea = el instanceof HTMLTextAreaElement;
    const field = input || textarea || el.isContentEditable;
    const inputType = input
      ? el.type
      : textarea
        ? "textarea"
        : el.isContentEditable
          ? "contenteditable"
          : undefined;
    const textControl =
      textarea ||
      (input &&
        ["text", "search", "email", "url", "tel", "password"].includes(
          el.type,
        )) ||
      el.isContentEditable;
    const readOnly =
      ((input || textarea) && el.readOnly) ||
      el.getAttribute("aria-readonly") === "true";
    const placeholder = (
      el.getAttribute("placeholder") ??
      el.getAttribute("aria-placeholder") ??
      ""
    ).slice(0, 400);
    const labels =
      input || textarea
        ? [...(el.labels ?? [])]
            .map((label) => label.textContent ?? "")
            .join(" ")
        : "";
    const name =
      [
        labelled,
        el.getAttribute("aria-label"),
        labels,
        field ? "" : el.innerText,
        el.getAttribute("title"),
        el.querySelector("img[alt]")?.getAttribute("alt"),
        placeholder,
        input && ["button", "submit", "reset"].includes(el.type)
          ? el.value
          : "",
        el.getAttribute("name"),
      ]
        .map((candidate) => tidy(candidate ?? ""))
        .find(Boolean)
        ?.slice(0, 400) ?? "";
    const role = (
      el.getAttribute("role") ||
      (el.tagName === "A"
        ? "link"
        : el.tagName === "SUMMARY"
          ? "button"
          : input && el.type === "search"
            ? "searchbox"
            : textControl
              ? "textbox"
              : el.tagName.toLowerCase())
    ).slice(0, 100);
    const rawHref = el.getAttribute("href");
    let href: string | undefined;
    try {
      const url =
        rawHref === null ? undefined : new URL(rawHref, location.href);
      if (
        url &&
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        url.href.length <= 4096
      )
        href = url.href;
    } catch {
      /* JavaScript-driven controls need no destination URL. */
    }
    const signature = JSON.stringify([
      role,
      name,
      el.tagName,
      rawHref,
      inputType,
      placeholder,
      readOnly,
      textControl ? undefined : el.getAttribute("aria-expanded"),
      el.getAttribute("aria-checked"),
      el.closest("form")?.getAttribute("action"),
    ]);
    return {
      name,
      role,
      href,
      signature,
      editable: !!textControl && !readOnly && !disabled(el),
      readOnly: !!readOnly,
      inputType,
      placeholder,
      hasValue: textControl ? inputValue(el).length > 0 : undefined,
      focused:
        document.activeElement === el || el.contains(document.activeElement),
    };
  };

  /**
   * 隔离世界交互前置校验（locate / guard / focus / isReady / verifyValue 共用）：
   * 1) token 一致 + 节点仍在 DOM 树 + 语义 signature 未漂移 → 否则 STALE_ELEMENT；
   * 2) 节点可见、未禁用且允许指针事件 → 否则 ELEMENT_NOT_INTERACTABLE；
   * 3) 若传了 expect（站内搜索防呆），核验对应输入框真实 DOM 值（排除 placeholder）→ 不一致返回 INPUT_MISMATCH；
   * 4) 若传了 fillText，核验节点可编辑、单行 input 不含换行且未超 maxLength。
   */
  const resolveTarget = (
    token: string,
    elementId: string,
    expect?: BrowserInputExpectation,
    fillText?: string,
  ): { ok: true; entry: Entry } | { ok: false; error: DomError } => {
    const entry =
      world.__moziElements?.token === token
        ? world.__moziElements.entries.get(elementId)
        : undefined;
    if (
      !entry ||
      !entry.node.isConnected ||
      describe(entry.node).signature !== entry.signature
    )
      return { ok: false, error: { kind: "error", code: "STALE_ELEMENT" } };
    const node = entry.node;
    if (
      !visible(node) ||
      disabled(node) ||
      getComputedStyle(node).pointerEvents === "none"
    )
      return {
        ok: false,
        error: { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" },
      };
    if (expect) {
      const expectedEntry = world.__moziElements?.entries.get(expect.elementId);
      if (
        !expectedEntry ||
        !expectedEntry.node.isConnected ||
        describe(expectedEntry.node).signature !== expectedEntry.signature
      ) {
        return { ok: false, error: { kind: "error", code: "STALE_ELEMENT" } };
      }
      const field = expectedEntry.node;
      if (
        !visible(field) ||
        disabled(field) ||
        describe(field).hasValue === undefined
      )
        return {
          ok: false,
          error: { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" },
        };
      // 明确排除 placeholder：仅输入框真实 DOM 值匹配才允许提交
      if (normalized(inputValue(field)) !== normalized(expect.text))
        return { ok: false, error: { kind: "error", code: "INPUT_MISMATCH" } };
    }
    if (fillText !== undefined) {
      if (
        !describe(node).editable ||
        (node instanceof HTMLInputElement && /[\r\n]/.test(fillText)) ||
        ((node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement) &&
          node.maxLength >= 0 &&
          fillText.length > node.maxLength)
      ) {
        return {
          ok: false,
          error: { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" },
        };
      }
    }
    return { ok: true, entry };
  };

  const docEl = (): Element =>
    document.scrollingElement ?? document.documentElement ?? document.body;

  const isDoc = (el: Element): boolean =>
    el === document.scrollingElement ||
    el === document.documentElement ||
    el === document.body;

  const readMetrics = (el: Element): ScrollMetrics => {
    const clientHeight = Math.max(
      0,
      Math.round(isDoc(el) ? innerHeight || el.clientHeight : el.clientHeight),
    );
    const scrollHeight = Math.max(
      clientHeight,
      Math.round(el.scrollHeight || clientHeight),
    );
    const scrollTop = Math.max(
      0,
      Math.round(
        isDoc(el) ? window.scrollY || el.scrollTop || 0 : el.scrollTop || 0,
      ),
    );
    return { scrollTop, scrollHeight, clientHeight };
  };

  const canScrollY = (el: Element): boolean => {
    if (el.scrollHeight <= el.clientHeight + 1) return false;
    if (isDoc(el)) return true;
    const style = getComputedStyle(el);
    return (
      ["auto", "scroll", "overlay"].includes(style.overflowY) &&
      style.visibility !== "hidden" &&
      style.display !== "none"
    );
  };

  const visibleCenter = (el: Element): { x: number; y: number } | undefined => {
    const rect = el.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (right - left < 2 || bottom - top < 2) return undefined;
    return {
      x: Math.floor((left + right) / 2),
      y: Math.floor((top + bottom) / 2),
    };
  };

  const defaultCenter = () => ({
    x: Math.max(1, Math.floor((innerWidth || 800) / 2)),
    y: Math.max(1, Math.floor((innerHeight || 600) / 2)),
  });

  const storedScrollTarget = (scrollToken: string): Element =>
    world.__moziScrollTarget?.token === scrollToken &&
    world.__moziScrollTarget.node.isConnected
      ? world.__moziScrollTarget.node
      : docEl();

  world.__moziDom = {
    inspect(token, query, maximum, filter) {
      const entries = new Map<string, Entry>();
      const elements: DomInspectResult["elements"] = [];
      let truncated = false;
      const needle = query.toLocaleLowerCase();
      for (const node of document.querySelectorAll<HTMLElement>(
        'a[href], button, summary, input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [onclick]',
      )) {
        if (!visible(node)) continue;
        const info = describe(node);
        if (
          filter === "inputs" &&
          !info.inputType &&
          !["textbox", "searchbox", "combobox"].includes(info.role)
        )
          continue;
        if (
          filter === "inputs" &&
          ["button", "submit", "reset", "checkbox", "radio"].includes(
            info.inputType ?? "",
          )
        )
          continue;
        if (
          needle &&
          !`${info.name} ${info.placeholder}`.toLocaleLowerCase().includes(needle)
        )
          continue;
        if (elements.length >= maximum) {
          truncated = true;
          break;
        }
        const elementId = `${token}:${elements.length + 1}`;
        entries.set(elementId, { node, signature: info.signature });
        elements.push({
          elementId,
          name: info.name,
          role: info.role,
          disabled: disabled(node),
          editable: info.editable,
          readOnly: info.readOnly,
          focused: info.focused,
          ...(info.hasValue === undefined ? {} : { hasValue: info.hasValue }),
          ...(info.inputType
            ? { inputType: info.inputType, placeholder: info.placeholder }
            : {}),
          ...(info.href ? { href: info.href } : {}),
        });
      }
      world.__moziElements = { token, entries };
      return {
        kind: "inspect",
        url: location.href,
        title: document.title.slice(0, 1000),
        elements,
        truncated,
      };
    },

    locate(token, elementId, expect, fillText) {
      const resolved = resolveTarget(token, elementId, expect, fillText);
      if (!resolved.ok) return resolved.error;
      const { node, signature } = resolved.entry;
      node.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
      if (!node.isConnected || describe(node).signature !== signature)
        return { kind: "error", code: "STALE_ELEMENT" };
      for (const rect of node.getClientRects()) {
        const left = Math.max(0, rect.left),
          right = Math.min(innerWidth, rect.right);
        const top = Math.max(0, rect.top),
          bottom = Math.min(innerHeight, rect.bottom);
        if (right - left < 2 || bottom - top < 2) continue;
        const x = Math.floor((left + right) / 2),
          y = Math.floor((top + bottom) / 2);
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === node || node.contains(hit)))
          return { kind: "point", x, y };
      }
      return { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" };
    },

    guard(token, elementId, expect) {
      const resolved = resolveTarget(token, elementId, expect);
      return resolved.ok ? { kind: "ready" } : resolved.error;
    },

    focus(token, elementId, selectAll, expect, fillText) {
      const resolved = resolveTarget(token, elementId, expect, fillText);
      if (!resolved.ok) return resolved.error;
      const { node, signature } = resolved.entry;
      node.focus({ preventScroll: true });
      if (!node.isConnected || describe(node).signature !== signature)
        return { kind: "error", code: "STALE_ELEMENT" };
      if (
        document.activeElement !== node &&
        !node.contains(document.activeElement)
      )
        return { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" };
      if (selectAll) {
        if (
          node instanceof HTMLInputElement ||
          node instanceof HTMLTextAreaElement
        )
          node.select();
        else {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
      }
      return { kind: "ready" };
    },

    isReady(token, elementId, expect, fillText) {
      const resolved = resolveTarget(token, elementId, expect, fillText);
      if (!resolved.ok) return resolved.error;
      const { node } = resolved.entry;
      return document.activeElement === node ||
        node.contains(document.activeElement)
        ? { kind: "ready" }
        : { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" };
    },

    verifyValue(token, elementId, expected) {
      const resolved = resolveTarget(token, elementId, undefined, expected);
      if (!resolved.ok) return resolved.error;
      return normalized(inputValue(resolved.entry.node)) ===
        normalized(expected)
        ? { kind: "ready" }
        : { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" };
    },

    scrollPrepare(scrollToken, inspectToken, elementId, direction, pages) {
      let target: Element = docEl();
      let point = defaultCenter();

      if (elementId) {
        const entry =
          world.__moziElements?.token === inspectToken
            ? world.__moziElements.entries.get(elementId)
            : undefined;
        if (!entry || !entry.node.isConnected)
          return { kind: "error", code: "STALE_ELEMENT" };
        const node = entry.node;
        if (
          !node.getClientRects().length ||
          node.closest('[hidden], [inert], [aria-hidden="true"]')
        )
          return { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" };
        node.scrollIntoView({
          block: "nearest",
          inline: "nearest",
          behavior: "instant",
        });
        const center = visibleCenter(node);
        if (!center) return { kind: "error", code: "ELEMENT_NOT_INTERACTABLE" };
        point = center;
        let cur: Element | null = node;
        let found: Element | undefined;
        while (cur) {
          if (canScrollY(cur)) {
            found = cur;
            break;
          }
          cur = cur.parentElement;
        }
        target = found ?? docEl();
      } else if (!canScrollY(target)) {
        let best:
          | { el: Element; area: number; point: { x: number; y: number } }
          | undefined;
        for (const el of document.querySelectorAll("*")) {
          if (isDoc(el) || !canScrollY(el)) continue;
          if (el.clientWidth < 80 || el.clientHeight < 80) continue;
          const rect = el.getBoundingClientRect();
          const w = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
          const h = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
          if (w < 80 || h < 80) continue;
          const area = w * h;
          const center = visibleCenter(el);
          if (center && (!best || area > best.area))
            best = { el, area, point: center };
        }
        if (best) {
          target = best.el;
          point = best.point;
        }
      }

      world.__moziScrollTarget = { token: scrollToken, node: target };
      const metrics = readMetrics(target);
      const step = Math.max(
        1,
        Math.round((metrics.clientHeight || 600) * pages),
      );
      const deltaY =
        direction === "down" ? step : direction === "up" ? -step : 0;
      return { kind: "ready", ...point, deltaY, ...metrics };
    },

    scrollJump(scrollToken, direction) {
      const stored = storedScrollTarget(scrollToken);
      const dest = direction === "top" ? 0 : stored.scrollHeight;
      if (isDoc(stored)) window.scrollTo({ top: dest, behavior: "instant" });
      else stored.scrollTo({ top: dest, behavior: "instant" });
      return { kind: "fallback", applied: true };
    },

    scrollFallback(scrollToken, direction, pages, beforeTop) {
      const stored = storedScrollTarget(scrollToken);
      const current = readMetrics(stored);
      if (Math.abs(current.scrollTop - beforeTop) >= 1)
        return { kind: "fallback", applied: false };
      const canMove =
        direction === "down"
          ? current.scrollTop + current.clientHeight < current.scrollHeight - 2
          : direction === "up"
            ? current.scrollTop > 1
            : false;
      if (!canMove) return { kind: "fallback", applied: false };
      const step = Math.max(
        1,
        Math.round((current.clientHeight || 600) * pages),
      );
      const deltaY = direction === "down" ? step : -step;
      if (isDoc(stored)) window.scrollBy({ top: deltaY, behavior: "instant" });
      else stored.scrollBy({ top: deltaY, behavior: "instant" });
      return { kind: "fallback", applied: true };
    },

    scrollMeasure(scrollToken) {
      const stored = storedScrollTarget(scrollToken);
      if (world.__moziScrollTarget?.token === scrollToken)
        delete world.__moziScrollTarget;
      return { kind: "metrics", ...readMetrics(stored) };
    },
  };
}

/** 构造在隔离世界 1001 中按需安装并调用 `globalThis.__moziDom[method]` 的脚本。 */
export function buildDomCallScript<K extends keyof MoziDomApi>(
  method: K,
  args: Parameters<MoziDomApi[K]>,
): string {
  return `(() => {
    if (!globalThis.__moziDom) (${installMoziDom.toString()})();
    return globalThis.__moziDom[${JSON.stringify(method)}](...${JSON.stringify(args)});
  })()`;
}

/**
 * 统一 DOM 交互模块（只依赖 PageDriver，零 Electron 依赖）：
 * 收口 inspect / click / fill / press / scroll 全部页面交互动作，
 * 独占一次性元素令牌（inspected）与单轮滚动护栏（scrollState）。
 */
export class BrowserActions {
  private inspected?: {
    token: string;
    sessionId: string;
    url: string;
    navigation: number;
  };
  private scrollState?: {
    runId: string;
    navigation: number;
    count: number;
    stalled: number;
  };

  constructor(private readonly driver: PageDriver) {
    // 控制反转：导航、关窗、销毁时由本模块自行清空令牌和滚动护栏
    this.driver.onReset(() => {
      this.inspected = undefined;
      this.scrollState = undefined;
    });
  }

  /** 扫描当前页可见可交互元素，并签发全新 `<uuid>:1..N` 一次性编号。 */
  async inspect(task: BrowserTask, operation: InspectOp): Promise<BrowserResult> {
    this.driver.ensurePage(false);
    const { page, unchanged } = await this.pageContext(task);
    this.inspected = undefined;
    this.driver.progress(task, "extracting", "正在查看当前页面可交互元素…");
    const token = randomUUID();
    const result = await this.callDom(
      task,
      "inspect",
      token,
      operation.query ?? "",
      BROWSER_MAX_ELEMENTS,
      operation.filter,
    );
    unchanged();
    if (result.kind !== "inspect" || !isBrowserResult(result))
      throw new BrowserFailure("EXTRACTION_FAILED", "无法提取页面元素。");
    this.inspected = { token, sessionId: task.context.sessionId, ...page };
    return result;
  }

  /** 点击元素：二次 hover 定位防遮挡 → guard 复核 expect → 通过 CDP 发送真实左键按下/释放。 */
  async click(task: BrowserTask, operation: ClickOp): Promise<BrowserResult> {
    this.driver.ensurePage(false);
    return this.driver.withCdpInput(task, async (cdp) => {
      const { point, token, expect, unchanged } = await this.prepareInteraction(
        task,
        cdp,
        operation,
      );
      const guarded = await this.callDom(
        task,
        "guard",
        token,
        operation.elementId,
        expect,
      );
      unchanged();
      if (guarded.kind === "error") this.throwDomError(guarded.code);
      task.interactionDispatched = true;
      await cdp.mouseClick(point.x, point.y);
      return this.finishInteraction(task, operation);
    });
  }

  /** 替换输入框内容：聚焦并全选 → 通过 CDP insertText（空串发 Backspace）写入 → verifyValue 核验真实 DOM 值。 */
  async fill(task: BrowserTask, operation: FillOp): Promise<BrowserResult> {
    this.driver.ensurePage(false);
    return this.driver.withCdpInput(task, async (cdp) => {
      const { token, unchanged } = await this.prepareTextInput(
        task,
        cdp,
        operation,
      );
      task.interactionDispatched = true;
      if (operation.text) await cdp.insertText(operation.text);
      else await cdp.pressKey("Backspace");
      await this.driver.pause(task, 100);
      const verified = await this.callDom(
        task,
        "verifyValue",
        token,
        operation.elementId,
        operation.text,
      );
      unchanged();
      if (verified.kind === "error") this.throwDomError(verified.code);
      return this.finishInteraction(task, operation);
    });
  }

  /** 发送功能按键（如 Enter 提交站内搜索）：校验可选 expect 并聚焦控件 → 通过 CDP 派发按键事件。 */
  async press(task: BrowserTask, operation: PressOp): Promise<BrowserResult> {
    this.driver.ensurePage(false);
    return this.driver.withCdpInput(task, async (cdp) => {
      await this.prepareTextInput(task, cdp, operation);
      task.interactionDispatched = true;
      await cdp.pressKey(operation.key);
      return this.finishInteraction(task, operation);
    });
  }

  /**
   * 受控滚动（支持主文档、SPA 内部最大滚动容器自动探测、以及指定 elementId 局部容器）：
   * - 前置护栏：单 Run 同页最多滚动 BROWSER_MAX_SCROLLS_PER_RUN(10) 次，连续 2 次无位移且无内容增长直接熔断；
   * - 执行策略：down/up 优先 CDP mouseWheel（触发真实滚轮与懒加载），未触边但无位移时 scrollBy 兜底；top/bottom 直接跳转；
   * - 令牌安全：滚动会引发布局位移与虚拟列表回收，执行前立即作废旧 elementId。
   */
  async scroll(task: BrowserTask, operation: ScrollOp): Promise<BrowserResult> {
    this.driver.ensurePage(false);
    return this.driver.withCdpInput(task, async (cdp) => {
      this.driver.progress(task, "loading", "正在获取当前页面状态…");
      const page = await this.driver.settledPage(task);
      if (
        !this.scrollState ||
        this.scrollState.runId !== task.context.runId ||
        this.scrollState.navigation !== page.navigation
      ) {
        this.scrollState = {
          runId: task.context.runId,
          navigation: page.navigation,
          count: 0,
          stalled: 0,
        };
      }
      if (this.scrollState.count >= BROWSER_MAX_SCROLLS_PER_RUN) {
        throw new BrowserFailure(
          "CAPACITY_EXCEEDED",
          `本轮任务在当前页面已达到最大滚动次数上限（${BROWSER_MAX_SCROLLS_PER_RUN} 次）。请先基于已加载内容汇总答复用户；若用户需要继续加载更多内容，可再发起新一轮读取。`,
        );
      }
      if (this.scrollState.stalled >= 2) {
        throw new BrowserFailure(
          "EXTRACTION_FAILED",
          "连续多次滚动均无位置变化或新内容加载，已到达可滚动边界。请停止继续滚动并基于已获取内容作答。",
        );
      }

      let inspectToken = "";
      if (operation.elementId) {
        inspectToken = this.verifyTokenOwnership(task, page, operation.elementId);
      }
      // 滚动会改变布局或触发虚拟列表回收，立即作废旧 elementId
      this.inspected = undefined;

      const pages = operation.pages ?? 0.8;
      const scrollToken = randomUUID();
      const prepared = await this.callDom(
        task,
        "scrollPrepare",
        scrollToken,
        inspectToken,
        operation.elementId ?? "",
        operation.direction,
        pages,
      );
      task.throwIfCancelled();
      if (prepared.kind === "error") {
        throw new BrowserFailure(
          prepared.code,
          prepared.code === "STALE_ELEMENT"
            ? "目标元素已消失或页面已变化，请重新 inspect。"
            : "目标元素不可见或无法滚动，请检查页面后重试。",
        );
      }
      if (prepared.kind !== "ready")
        throw new BrowserFailure("EXTRACTION_FAILED", "无法获取页面滚动状态。");

      this.driver.progress(task, "interacting", "正在滚动页面…");
      task.interactionDispatched = true;
      if (operation.direction === "top" || operation.direction === "bottom") {
        await this.callDom(task, "scrollJump", scrollToken, operation.direction);
        await this.driver.pause(task, 450);
      } else {
        await cdp.mouseMove(prepared.x, prepared.y);
        await cdp.mouseWheel(prepared.x, prepared.y, prepared.deltaY);
        await this.driver.pause(task, 450);
        const fallback = await this.callDom(
          task,
          "scrollFallback",
          scrollToken,
          operation.direction,
          pages,
          prepared.scrollTop,
        );
        if (fallback.kind === "fallback" && fallback.applied)
          await this.driver.pause(task, 350);
      }

      const measured = await this.callDom(task, "scrollMeasure", scrollToken);
      if (measured.kind !== "metrics")
        throw new BrowserFailure("EXTRACTION_FAILED", "无法测量滚动后位置。");
      const destination = await this.driver.settledPage(task);
      const moved = Math.abs(measured.scrollTop - prepared.scrollTop) >= 1;
      const contentGrew = measured.scrollHeight > prepared.scrollHeight + 2;
      let scrollCount = 1;
      if (
        this.scrollState &&
        this.scrollState.runId === task.context.runId &&
        this.scrollState.navigation === destination.navigation
      ) {
        this.scrollState.count += 1;
        this.scrollState.stalled =
          !moved && !contentGrew ? this.scrollState.stalled + 1 : 0;
        scrollCount = this.scrollState.count;
      }

      return {
        kind: "scroll",
        title: this.driver.currentState().title.slice(0, 1000),
        url: destination.url,
        dispatched: true,
        direction: operation.direction,
        moved,
        atStart: measured.scrollTop <= 1,
        atEnd:
          measured.scrollTop + measured.clientHeight >=
          measured.scrollHeight - 2,
        contentGrew,
        scrollTop: measured.scrollTop,
        scrollHeight: measured.scrollHeight,
        clientHeight: measured.clientHeight,
        scrollCount,
        ...(operation.elementId ? { elementId: operation.elementId } : {}),
      };
    });
  }

  private callDom<K extends keyof MoziDomApi>(
    task: BrowserTask,
    method: K,
    ...args: Parameters<MoziDomApi[K]>
  ): Promise<ReturnType<MoziDomApi[K]>> {
    return this.driver.evalInWorld(task, buildDomCallScript(method, args));
  }

  private throwDomError(code: DomErrorCode): never {
    throw new BrowserFailure(
      code,
      code === "STALE_ELEMENT"
        ? "元素已消失或内容发生变化，请重新 inspect。"
        : code === "INPUT_MISMATCH"
          ? "未提交：输入框实际内容与预期关键词不一致；占位提示不算输入。请重新 inspect、fill 正确关键词，再带 expect 提交。不要构造搜索 URL 绕过失败。"
          : "元素无法操作：可能被遮挡、禁用、只读、输入类型不支持或未保留输入内容。请检查页面并重新 inspect。",
    );
  }

  private verifyTokenOwnership(
    task: BrowserTask,
    page: PageLocation,
    elementId: string,
  ): string {
    const inspected = this.inspected;
    if (
      !inspected ||
      inspected.sessionId !== task.context.sessionId ||
      inspected.navigation !== page.navigation ||
      inspected.url !== page.url ||
      !elementId.startsWith(`${inspected.token}:`)
    ) {
      throw new BrowserFailure(
        "STALE_ELEMENT",
        "元素编号不属于当前会话和页面，请先 inspect 获取新编号。",
      );
    }
    return inspected.token;
  }

  private async pageContext(task: BrowserTask) {
    this.driver.progress(task, "loading", "正在获取当前页面状态…");
    const page = await this.driver.settledPage(task);
    const unchanged = () => {
      task.throwIfCancelled();
      const latest = this.driver.currentState();
      if (page.navigation !== latest.navigation || page.url !== latest.url) {
        throw new BrowserFailure(
          "STALE_ELEMENT",
          "页面已经变化，请重新 inspect 后再操作。",
        );
      }
    };
    return { page, unchanged };
  }

  private async prepareInteraction(
    task: BrowserTask,
    cdp: CdpInput,
    operation: InteractionOp,
  ) {
    const { page, unchanged } = await this.pageContext(task);
    const token = this.verifyTokenOwnership(task, page, operation.elementId);
    // 单次有效令牌：任何交互尝试（无论成功与否）立即作废整组旧编号
    this.inspected = undefined;
    this.driver.progress(
      task,
      "interacting",
      operation.action === "fill"
        ? "正在输入文本…"
        : operation.action === "press"
          ? "正在向页面发送按键…"
          : "正在定位并点击页面元素…",
    );
    const expect =
      operation.action === "click" || operation.action === "press"
        ? operation.expect
        : undefined;
    const fillText = operation.action === "fill" ? operation.text : undefined;

    const locate = async () => {
      const result = await this.callDom(
        task,
        "locate",
        token,
        operation.elementId,
        expect,
        fillText,
      );
      unchanged();
      if (result.kind === "error") this.throwDomError(result.code);
      if (!Number.isFinite(result.x) || !Number.isFinite(result.y))
        throw new BrowserFailure("EXTRACTION_FAILED", "无法定位元素。");
      return result;
    };

    const first = await locate();
    await cdp.mouseMove(first.x, first.y);
    // 悬停或滚动回调可能改变布局，派发前二次确认落点
    await this.driver.pause(task, 100);
    const point = await locate();
    unchanged();
    return { point, token, expect, fillText, unchanged };
  }

  private async prepareTextInput(
    task: BrowserTask,
    cdp: CdpInput,
    operation: FillOp | PressOp,
  ) {
    const context = await this.prepareInteraction(task, cdp, operation);
    const focused = await this.callDom(
      task,
      "focus",
      context.token,
      operation.elementId,
      operation.action === "fill",
      context.expect,
      context.fillText,
    );
    context.unchanged();
    if (focused.kind === "error") this.throwDomError(focused.code);
    await this.driver.pause(task, 50);
    const ready = await this.callDom(
      task,
      "isReady",
      context.token,
      operation.elementId,
      context.expect,
      context.fillText,
    );
    context.unchanged();
    if (ready.kind === "error") this.throwDomError(ready.code);
    return context;
  }

  private async finishInteraction(
    task: BrowserTask,
    operation: InteractionOp,
  ): Promise<BrowserResult> {
    await this.driver.pause(task, 400);
    const destination = await this.driver.settledPage(task);
    return {
      kind: operation.action,
      elementId: operation.elementId,
      dispatched: true,
      ...(operation.action === "fill" || operation.expect
        ? { inputVerified: true as const }
        : {}),
      url: destination.url,
      title: this.driver.currentState().title.slice(0, 1000),
    };
  }
}
