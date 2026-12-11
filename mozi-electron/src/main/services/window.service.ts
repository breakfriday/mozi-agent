import { BrowserWindow, shell } from "electron";
import path from "node:path";

import type { BrowserWindowConstructorOptions, WebContents } from "electron";
import type {
  WindowState,
  TokenMonitorTarget,
} from "../../../../shared/electron-api";
import type { RendererEntry } from "../../env_config.types";

export const MAIN_WINDOW_CHANNEL_ID = "main_window";

export interface WindowCreateOptions extends Omit<
  BrowserWindowConstructorOptions,
  "backgroundColor"
> {
  bgColor?: BrowserWindowConstructorOptions["backgroundColor"];
}

export type { WindowCreatePayload } from "../../../../shared/electron-api";

function parseSafeExternalUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    // 拦截 https://user:pass@evil.com 这类带凭据的钓鱼链接
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
export class WindowService {
  private readonly windowMap = new Map<string, BrowserWindow>();

  openTokenMonitor(
    entry: RendererEntry,
    target: TokenMonitorTarget,
  ): BrowserWindow {
    const channel = `token-monitor:${target.sessionId}`;
    const query = new URLSearchParams({
      sessionId: target.sessionId,
      ...(target.runId ? { runId: target.runId } : {}),
    });
    const route = `/angetTokenMonitor?${query}`;
    const destination: RendererEntry =
      entry.type === "file"
        ? { ...entry, hash: route }
        : {
            type: "url",
            url: new URL(
              `angetTokenMonitor?${query}`,
              entry.url.endsWith("/") ? entry.url : `${entry.url}/`,
            ).href,
          };
    const existing = this.getWindow(channel);
    const win = this.createWindow(channel, destination, {
      title: "Agent Token Monitor",
      width: 1180,
      height: 860,
      minWidth: 760,
      minHeight: 540,
      bgColor: "#141414",
    });
    if (!existing) {
      win.webContents.setWindowOpenHandler(({ url }) => {
        try {
          const link = new URL(url);
          if (
            ["https:", "http:"].includes(link.protocol) &&
            !link.username &&
            !link.password
          )
            void shell.openExternal(link.href).catch(() => {});
        } catch {
          /* Ignore invalid source URLs. */
        }
        return { action: "deny" };
      });
    } else if (
      destination.type === "url"
        ? win.webContents.getURL() !== destination.url
        : !win.webContents.getURL() ||
          new URL(win.webContents.getURL()).hash.slice(1) !== route
    ) {
      // Reloading a different scope also releases the old window's Agent subscription.
      const loading =
        destination.type === "url"
          ? win.loadURL(destination.url)
          : win.loadFile(destination.filePath, { hash: destination.hash });
      void loading.catch((error) =>
        console.error("Failed to navigate token monitor:", error),
      );
    }
    return win;
  }

  openSessionViewer(url: string): BrowserWindow {
    const channel = "pi-session-viewer";
    const existing = this.getWindow(channel);
    const win = this.createWindow(
      channel,
      { type: "url", url },
      {
        frame: true,
        title: "Pi Session Viewer",
        width: 1280,
        height: 860,
        minWidth: 880,
        minHeight: 580,
        bgColor: "#0f1115",
      },
    );
    if (!existing) {
      win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
        try {
          const link = new URL(targetUrl);
          if (
            ["https:", "http:"].includes(link.protocol) &&
            !link.username &&
            !link.password
          )
            void shell.openExternal(link.href).catch(() => {});
        } catch {
          /* Ignore invalid source URLs. */
        }
        return { action: "deny" };
      });
    } else if (win.webContents.getURL() !== url) {
      void win
        .loadURL(url)
        .catch((error) =>
          console.error("Failed to navigate session viewer:", error),
        );
    }
    return win;
  }

  createMainWindow(entry: RendererEntry): BrowserWindow {
    return this.createWindow(MAIN_WINDOW_CHANNEL_ID, entry, {
      frame: false,
      width: 1280,
      height: 860,
      minWidth: 960,
      minHeight: 640,
      bgColor: "#141414",
    });
  }

  openDebugTool(win: BrowserWindow | undefined): boolean {
    if (!win || win.isDestroyed()) {
      return false;
    }

    if (win.webContents.isDevToolsOpened()) {
      win.webContents.devToolsWebContents?.focus();
    } else {
      win.webContents.openDevTools();
    }
    return true;
  }

  createWindow(
    channelId: string,
    entry: string | RendererEntry,
    options: WindowCreateOptions = {},
  ): BrowserWindow {
    const {
      frame = false,
      transparent = false,
      bgColor = transparent ? "#00000000" : "#2e2c29",
      width = 1200,
      height = 900,
      webPreferences,
      ...browserWindowOptions
    } = options;
    const existingWindow = this.getWindow(channelId);
    if (existingWindow) {
      if (existingWindow.isMinimized()) {
        existingWindow.restore();
      }
      existingWindow.show();
      existingWindow.focus();
      return existingWindow;
    }

    const win = new BrowserWindow({
      ...browserWindowOptions,
      width,
      height,
      autoHideMenuBar: browserWindowOptions.autoHideMenuBar ?? true,
      backgroundColor: bgColor,
      frame,
      transparent,
      webPreferences: {
        ...webPreferences,
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: false,
      },
    });

    win.setMenu(null);
    // win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.setWindowOpenHandler(({ url }) => {
      const safeUrl = parseSafeExternalUrl(url);
      if (safeUrl) {
        void shell.openExternal(safeUrl.href).catch((err) => {
          console.error("[window.service] Failed to open external URL:", err);
        });
      }
      return { action: "deny" };
    });
    const publishState = () => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send("window:state-changed", {
        isFullScreen: win.isFullScreen(),
      } satisfies WindowState);
    };
    win.on("enter-full-screen", publishState);
    win.on("leave-full-screen", publishState);
    win.webContents.on("before-input-event", (event, input) => {
      const closeModifier =
        process.platform === "darwin"
          ? input.meta && !input.control
          : input.control && !input.meta;
      if (
        input.type === "keyDown" &&
        input.key.toLowerCase() === "w" &&
        closeModifier &&
        !input.alt &&
        !input.shift
      ) {
        event.preventDefault();
        win.close();
        return;
      }
      if (
        input.type === "keyDown" &&
        input.key === "Escape" &&
        win.isFullScreen()
      ) {
        win.setFullScreen(false);
        event.preventDefault();
      }
    });

    this.windowMap.set(channelId, win);
    win.once("closed", () => {
      this.windowMap.delete(channelId);
    });

    const target: RendererEntry =
      typeof entry === "string"
        ? /^(https?|file):\/\//.test(entry)
          ? { type: "url", url: entry }
          : { type: "file", filePath: entry, hash: "" }
        : entry;
    const loading =
      target.type === "url"
        ? win.loadURL(target.url)
        : win.loadFile(target.filePath, { hash: target.hash });
    void loading.catch((error: Error) => {
      console.error(`Failed to load window ${channelId}:`, target, error);
    });

    return win;
  }

  getWindow(channelId: string): BrowserWindow | undefined {
    const win = this.windowMap.get(channelId);

    if (!win || win.isDestroyed()) {
      this.windowMap.delete(channelId);
      return undefined;
    }

    return win;
  }

  closeWindow(channelId: string): void {
    this.getWindow(channelId)?.close();
  }

  getWindowForWebContents(webContents: WebContents): BrowserWindow | undefined {
    for (const win of this.windowMap.values()) {
      if (!win.isDestroyed() && win.webContents === webContents) return win;
    }
    return undefined;
  }
}
