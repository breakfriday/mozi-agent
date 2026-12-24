import { app } from "electron";
import started from "electron-squirrel-startup";
import { existsSync } from "node:fs";
import path from "node:path";
import rendererConfig from "../dual-electron.config.cjs";
import debugConfig from "../devDeug/config.json";
import type { RendererEntry } from "./env_config.types";
import { TrayService } from "./main/services/tray.service";
import { WindowService } from "./main/services/window.service";
import { SessionViewerService } from "./main/services/session-viewer.service";
import { registerWindowIpc } from "./main/window-ipc";
import { registerAgentIpc } from "./main/agent-ipc";
import { AgentProcessManager } from "./main/agent/process-manager";
import { registerAgentShutdown } from "./main/agent/app-lifecycle";
import { createAgentLogger } from "../../shared/agent/logging";
import { MoziBrowser } from "./main/services/mozi-browser/browser.service";
import { AgentTransport } from "./main/agent/transport";

import { installParticleSettings } from "./main/particles/settings";
import { installParticleSidecar } from "./main/particles";
import { installTtsService } from "./main/tts";
import { installVoiceAsrService } from "./main/voice";
import { installDeviceLinkService } from "./main/device-link";

const log = createAgentLogger("main");

function resolveRendererEntry(): RendererEntry {
  const mode = app.isPackaged
    ? "filelocal"
    : process.env.ELECTRON_RENDERER_MODE?.trim() || "dev";
  if (mode === "dev") {
    const url =
      process.env.ELECTRON_RENDERER_URL?.trim() ||
      rendererConfig.rendererDevUrl;
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol))
      throw new Error("ELECTRON_RENDERER_URL must use http:// or https://.");
    return { type: "url", url };
  }
  if (mode !== "filelocal")
    throw new Error("ELECTRON_RENDERER_MODE must be dev or filelocal.");
  const root = app.isPackaged
    ? process.resourcesPath
    : path.join(app.getAppPath(), "resources");
  const filePath = path.join(root, "renderer", "index.html");
  if (!existsSync(filePath))
    throw new Error(
      `Renderer file is missing: ${filePath}. Run pnpm build:renderer and pnpm copy:renderer.`,
    );
  return { type: "file", filePath, hash: rendererConfig.rendererHash || "/" };
}

if (started) {
  app.quit();
} else if (!app.requestSingleInstanceLock()) {
  log.info(
    "app.instance.forwarded",
    { stage: "single-instance" },
    {
      message: "Mozi 已有实例运行，已请求旧实例显示窗口；当前实例退出。",
    },
  );
  app.quit();
} else {
  let stopAgent: (() => Promise<void>) | undefined;
  let disposeAgentIpc: (() => void) | undefined;
  app
    .whenReady()
    .then(() => {
      const windowService = new WindowService();
      const rendererEntry = resolveRendererEntry();
      const trayService = new TrayService(windowService, rendererEntry);
      const agentDataDir = path.join(app.getPath("userData"), "agent");
      const sessionViewer = new SessionViewerService(path.join(agentDataDir, "pi-sessions"));

      registerWindowIpc(windowService, () => trayService.quitApplication(), rendererEntry, sessionViewer);

      // ========== Agent 初始化与启动：开始 ==========
      const browser = new MoziBrowser();
      const transport = new AgentTransport(undefined, (operation, context) => browser.execute(operation, context));
      const agentIpc = registerAgentIpc(windowService, rendererEntry, transport);
      const particles = installParticleSidecar({ windows: windowService });
      const particleSettings = installParticleSettings({ windows: windowService, entry: rendererEntry, filePath: path.join(app.getPath("userData"), "particle-settings.json"), apply: particles.applySettings });
      const voiceAsr = installVoiceAsrService({ windows: windowService, userDataDir: app.getPath("userData") });
      const tts = installTtsService({ windows: windowService, entry: rendererEntry, userDataDir: app.getPath("userData"), onSettingsSaved: () => voiceAsr.refreshSharedCredentials() });
      const deviceLink = installDeviceLinkService({ windows: windowService, entry: rendererEntry, userDataDir: app.getPath("userData"), asrConfig: voiceAsr });
      const agentProcess = new AgentProcessManager(agentIpc.transport, {
        entry: path.join(__dirname, "agent.mjs"),
        dataDir: agentDataDir,
        debug: !app.isPackaged && (process.env.MOZI_AGENT_DEBUG === "inspect" || process.env.MOZI_AGENT_DEBUG === "inspect-brk")
          ? { ...debugConfig.agent, breakOnStart: process.env.MOZI_AGENT_DEBUG === "inspect-brk" || debugConfig.agent.breakOnStart }
          : undefined,
      });
      stopAgent = () => agentProcess.stop();
      disposeAgentIpc = () => { void sessionViewer.dispose(); void deviceLink.dispose(); voiceAsr.dispose(); tts.dispose(); particleSettings.dispose(); particles.dispose(); agentIpc.dispose(); browser.dispose(); };
      registerAgentShutdown(agentProcess, disposeAgentIpc);
      app.on("will-quit", () => { void sessionViewer.dispose(); void deviceLink.dispose(); voiceAsr.dispose(); tts.dispose(); browser.dispose(); });
      agentProcess.start();
      // ========== Agent 初始化与启动：结束 ==========

      trayService.start([
        { label: "粒子场", submenu: [
          { label: "开启粒子场", click: () => { particles.open(); } },
          { label: "粒子场设置", click: () => particleSettings.open() },
          { label: "清空投影文字", click: () => particles.clear() },
          { label: "关闭粒子场", click: () => particles.close() },
        ] },
        { label: "语音配置", submenu: [
          { label: "语音配置与测试", click: () => { tts.openSettings(); } },
          { label: "停止当前播报", click: () => { tts.stop(); } },
        ] },
        { label: "互联服务", submenu: [
          { label: "互联服务配置", click: () => { deviceLink.openSettings(); } },
          { label: "开启互联服务", click: () => { void deviceLink.start(); } },
          { label: "关闭互联服务", click: () => { void deviceLink.stop(); } },
        ] },
      ]);
      trayService.showApplication();
      app.on("activate", () => trayService.showApplication());
      app.on("second-instance", () => {
        log.info("app.instance.received");
        trayService.showApplication();
      });
      app.on("window-all-closed", () => {
        // Subscribing prevents Electron's default quit; the tray owns explicit exit.
      });
      log.info("app.started");
    })
    .catch(async (error: unknown) => {
      log.error(
        "app.startup.failed",
        { stage: "startup" },
        {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
      );
      // A failed startup must not leave an invisible process holding the instance lock.
      try {
        await stopAgent?.();
      } finally {
        try {
          disposeAgentIpc?.();
        } finally {
          app.exit(1);
        }
      }
    });
}
