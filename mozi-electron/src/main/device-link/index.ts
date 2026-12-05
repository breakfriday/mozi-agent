import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  dialog,
  ipcMain,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { createAgentLogger } from "../../../../shared/agent/logging";
import {
  DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE,
  DEVICE_LINK_CHANNELS,
  type DeviceLinkEvent,
  type DeviceLinkMessageView,
  type DeviceLinkSettingsSaveInput,
  type DeviceLinkStateView,
  type DeviceLinkUploadedFile,
  type DeviceLinkVoiceInputState,
} from "../../../../shared/device-link";
import type { RendererEntry } from "../../env_config.types";
import {
  DeviceLinkService,
  type DeviceLinkClientInfo,
  type DeviceLinkConfig,
  type DeviceLinkHandlers,
} from "../services/device-link";
import {
  VolcengineRealtimeAsrService,
  type VolcengineRealtimeAsrDependencies,
  type VolcengineRealtimeAsrSession,
} from "../services/volcengine";
import type { WindowService } from "../services/window.service";
import { VoiceAsrSettingsStore, type VoiceAsrConfigProvider } from "../voice";
import { DeviceLinkDownloadService } from "./download.service";
import { DeviceLinkSettingsStore } from "./settings";
import { DeviceLinkUploadService } from "./upload.service";

const log = createAgentLogger("main");

/** 显式发送了 audio_control:start 时的异常断流保护超时（防手机强退未发 stop）。 */
const EXPLICIT_STREAM_IDLE_TIMEOUT_MS = 15_000;
/** 未发控制帧、仅靠裸 PCM 自动开启时的静默收尾超时。 */
const IMPLICIT_STREAM_IDLE_TIMEOUT_MS = 2_000;
/** 音频收流字节进度向渲染进程推送的节流间隔。 */
const AUDIO_PROGRESS_THROTTLE_MS = 150;

interface ActiveAudioStreamCapture {
  localSessionId: string;
  clientId: string;
  remoteAddress: string;
  explicitControl: boolean;
  finishing: boolean;
  asrSession?: VolcengineRealtimeAsrSession;
  idleTimer?: ReturnType<typeof setTimeout>;
  progressTimer?: ReturnType<typeof setTimeout>;
}

export interface InstallDeviceLinkServiceOptions {
  windows: Pick<WindowService, "createWindow" | "getWindowForWebContents">;
  entry: RendererEntry;
  userDataDir: string;
  asrConfig?: VoiceAsrConfigProvider;
  createService?: (config: DeviceLinkConfig, handlers: DeviceLinkHandlers) => DeviceLinkService;
  asrDependencies?: Omit<VolcengineRealtimeAsrDependencies, "onDiagnostic">;
  audioIdleTimeouts?: {
    explicitMs?: number;
    implicitMs?: number;
  };
}

export function installDeviceLinkService({
  windows,
  entry,
  userDataDir,
  asrConfig,
  createService,
  asrDependencies,
  audioIdleTimeouts,
}: InstallDeviceLinkServiceOptions) {
  const store = new DeviceLinkSettingsStore(userDataDir);
  const resolvedAsrConfig: VoiceAsrConfigProvider = asrConfig ?? (() => {
    const fallbackStore = new VoiceAsrSettingsStore(userDataDir);
    return {
      getSettings: () => fallbackStore.getSettings(),
      getView: () => fallbackStore.getView(),
      toRealtimeAsrConfig: () => fallbackStore.toRealtimeAsrConfig(),
      onChange: () => () => {},
    };
  })();
  const subscribers = new Set<WebContents>();
  let settingsWindow: BrowserWindow | undefined;
  let lastError: string | undefined;

  const explicitIdleMs = audioIdleTimeouts?.explicitMs ?? EXPLICIT_STREAM_IDLE_TIMEOUT_MS;
  const implicitIdleMs = audioIdleTimeouts?.implicitMs ?? IMPLICIT_STREAM_IDLE_TIMEOUT_MS;

  const asrService = new VolcengineRealtimeAsrService(resolvedAsrConfig.toRealtimeAsrConfig(), {
    ...asrDependencies,
    onDiagnostic: (diag) => {
      log[diag.level](diag.name, undefined, diag.detail);
    },
  });

  let activeCapture: ActiveAudioStreamCapture | undefined;
  let voiceState: DeviceLinkVoiceInputState = { ...DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE };

  const workspace = path.resolve(
    process.env.MOZI_AGENT_CWD || path.join(userDataDir, "agent", "workspace"),
  );
  let fileRecords: DeviceLinkMessageView[] = [];
  const uploads = new DeviceLinkUploadService(path.join(workspace, "upload"), undefined, (file) => {
    fileRecords.unshift({
      id: file.id,
      direction: "incoming",
      text: file.name,
      isLink: false,
      timestamp: file.timestamp,
      remoteAddress: file.remoteAddress,
      file,
    });
    fileRecords = fileRecords.slice(0, 30);
    broadcastState();
  });
  const downloads = new DeviceLinkDownloadService();

  const sendToSubscribers = (payload: DeviceLinkEvent): void => {
    if (subscribers.size === 0) return;
    for (const target of subscribers) {
      if (target.isDestroyed()) {
        subscribers.delete(target);
        continue;
      }
      target.send(DEVICE_LINK_CHANNELS.event, payload);
    }
  };

  const emitVoiceEvent = (isSessionFinal = false): void => {
    sendToSubscribers({
      type: "voiceInput",
      voice: { ...voiceState },
      autoSendToChat: resolvedAsrConfig.getSettings().autoSendToChat,
      ...(isSessionFinal ? { isSessionFinal: true } : {}),
    });
  };

  const clearCaptureTimers = (capture: ActiveAudioStreamCapture): void => {
    if (capture.idleTimer) {
      clearTimeout(capture.idleTimer);
      capture.idleTimer = undefined;
    }
    if (capture.progressTimer) {
      clearTimeout(capture.progressTimer);
      capture.progressTimer = undefined;
    }
  };

  const scheduleIdleStop = (capture: ActiveAudioStreamCapture): void => {
    if (capture.finishing) return;
    if (capture.idleTimer) clearTimeout(capture.idleTimer);
    const timeoutMs = capture.explicitControl ? explicitIdleMs : implicitIdleMs;
    capture.idleTimer = setTimeout(() => {
      if (activeCapture === capture && !capture.finishing) {
        log.info("device_link.audio.idle_timeout", {
          clientId: capture.clientId,
          explicit: String(capture.explicitControl),
        });
        finishAudioCapture(capture);
      }
    }, timeoutMs);
    capture.idleTimer.unref?.();
  };

  const scheduleProgressBroadcast = (capture: ActiveAudioStreamCapture): void => {
    if (capture.progressTimer) return;
    capture.progressTimer = setTimeout(() => {
      capture.progressTimer = undefined;
      if (activeCapture === capture) {
        emitVoiceEvent(false);
      }
    }, AUDIO_PROGRESS_THROTTLE_MS);
    capture.progressTimer.unref?.();
  };

  const finishAudioCapture = (capture: ActiveAudioStreamCapture): void => {
    if (capture.finishing) return;
    capture.finishing = true;
    clearCaptureTimers(capture);

    if (capture.asrSession?.active) {
      voiceState = {
        ...voiceState,
        status: "finishing",
        updatedAt: Date.now(),
      };
      emitVoiceEvent(false);
      capture.asrSession.finish();
      return;
    }

    if (activeCapture === capture) {
      activeCapture = undefined;
    }
    if (voiceState.status !== "error") {
      voiceState = {
        ...voiceState,
        status: "idle",
        updatedAt: Date.now(),
      };
    }
    emitVoiceEvent(false);
    broadcastState();
  };

  const cancelActiveAudioCapture = (): void => {
    const current = activeCapture;
    if (!current) return;
    activeCapture = undefined;
    clearCaptureTimers(current);
    current.asrSession?.cancel();
    voiceState = {
      ...voiceState,
      status: "idle",
      updatedAt: Date.now(),
    };
    emitVoiceEvent(false);
  };

  const beginAudioCapture = (client: DeviceLinkClientInfo, explicitControl: boolean): ActiveAudioStreamCapture => {
    // 若上一轮正处于 finishing 等待尾包且同一客户端又发起了新一轮录音，先安全释放上一轮占用
    if (activeCapture && activeCapture.finishing) {
      clearCaptureTimers(activeCapture);
      activeCapture = undefined;
    }

    const localSessionId = `voice_${randomUUID().slice(0, 8)}`;
    const capture: ActiveAudioStreamCapture = {
      localSessionId,
      clientId: client.clientId,
      remoteAddress: client.remoteAddress,
      explicitControl,
      finishing: false,
    };
    activeCapture = capture;

    const currentAsrSettings = resolvedAsrConfig.getSettings();
    voiceState = {
      status: currentAsrSettings.enabled ? "connecting" : "listening",
      sessionId: localSessionId,
      clientId: client.clientId,
      remoteAddress: client.remoteAddress,
      audioBytes: 0,
      audioDurationMs: 0,
      completedText: "",
      partialText: "",
      combinedText: "",
      updatedAt: Date.now(),
    };

    log.info("device_link.audio.started", {
      sessionId: localSessionId,
      clientId: client.clientId,
      asrEnabled: String(currentAsrSettings.enabled),
    });

    if (currentAsrSettings.enabled) {
      asrService.configure(resolvedAsrConfig.toRealtimeAsrConfig());
      const session = asrService.startSession({
        onStarted: ({ logId }) => {
          if (activeCapture !== capture) return;
          voiceState = {
            ...voiceState,
            status: capture.finishing ? "finishing" : "listening",
            ...(logId ? { logId } : {}),
            updatedAt: Date.now(),
          };
          emitVoiceEvent(false);
        },
        onTranscript: (update) => {
          if (voiceState.sessionId !== localSessionId) return;
          voiceState = {
            ...voiceState,
            status: capture.finishing ? "finishing" : "listening",
            completedText: update.completedText,
            partialText: update.partialText,
            combinedText: update.combinedText,
            audioDurationMs: update.audioDurationMs,
            ...(update.logId ? { logId: update.logId } : {}),
            updatedAt: Date.now(),
          };
          emitVoiceEvent(false);
        },
        onComplete: (res) => {
          clearCaptureTimers(capture);
          if (activeCapture === capture) {
            activeCapture = undefined;
          }
          if (voiceState.sessionId !== localSessionId) return;
          voiceState = {
            ...voiceState,
            status: "idle",
            completedText: res.completedText,
            partialText: "",
            combinedText: res.combinedText,
            audioDurationMs: Math.max(voiceState.audioDurationMs, res.audioDurationMs),
            ...(res.logId ? { logId: res.logId } : {}),
            updatedAt: Date.now(),
          };
          emitVoiceEvent(true);
          broadcastState();
        },
        onError: (err) => {
          if (voiceState.sessionId !== localSessionId) return;
          capture.asrSession = undefined;
          voiceState = {
            ...voiceState,
            status: "error",
            errorCode: err.code,
            errorMessage: err.message,
            ...(err.logId ? { logId: err.logId } : {}),
            updatedAt: Date.now(),
          };
          if (capture.finishing && activeCapture === capture) {
            clearCaptureTimers(capture);
            activeCapture = undefined;
          }
          emitVoiceEvent(false);
          broadcastState();
        },
      });

      if (session.active) {
        capture.asrSession = session;
      }
    }

    scheduleIdleStop(capture);
    emitVoiceEvent(false);
    broadcastState();
    return capture;
  };

  const initial = store.get();
  const handlers: DeviceLinkHandlers = {
    handleHttpRequest: (req, res) => uploads.handleRequest(req, res) || downloads.handleRequest(req, res),
    onTextMessage: (item, client) => {
      log.info("device_link.text.received", {
        id: item.id,
        isLink: String(item.isLink),
        clientId: client?.clientId ?? "http",
      });
      broadcastState();
    },
    onDeliveryAck: (ack, client) => {
      log.info("device_link.delivery.ack", {
        id: ack.id,
        status: ack.status,
        clientId: client.clientId,
        ...(ack.error ? { error: ack.error } : {}),
      });
    },
    onAudioControl: (action, client) => {
      if (action === "start") {
        if (activeCapture && !activeCapture.finishing) {
          if (activeCapture.clientId === client.clientId) {
            activeCapture.explicitControl = true;
            scheduleIdleStop(activeCapture);
          }
          return;
        }
        beginAudioCapture(client, true);
        return;
      }

      if (action === "stop" && activeCapture && activeCapture.clientId === client.clientId) {
        finishAudioCapture(activeCapture);
      }
    },
    onAudioFrame: (pcm, client) => {
      if (pcm.byteLength === 0) return;

      if (activeCapture && !activeCapture.finishing && activeCapture.clientId !== client.clientId) {
        // 多设备连接时采用先占互斥，忽略其他设备并发音频帧避免混流
        return;
      }

      const capture =
        activeCapture && !activeCapture.finishing && activeCapture.clientId === client.clientId
          ? activeCapture
          : beginAudioCapture(client, false);

      voiceState = {
        ...voiceState,
        audioBytes: voiceState.audioBytes + pcm.byteLength,
        updatedAt: Date.now(),
      };
      capture.asrSession?.writePcm(pcm);
      scheduleIdleStop(capture);
      scheduleProgressBroadcast(capture);
    },
    onClientConnected: () => {
      broadcastState();
    },
    onClientDisconnected: (client) => {
      if (activeCapture && activeCapture.clientId === client.clientId) {
        finishAudioCapture(activeCapture);
      }
      broadcastState();
    },
    onDiagnostic: (diag) => {
      log[diag.level](diag.name, undefined, diag.detail);
    },
  };

  const service = createService
    ? createService({ port: initial.port, path: initial.path }, handlers)
    : new DeviceLinkService({ port: initial.port, path: initial.path }, handlers);

  const buildStateView = (): DeviceLinkStateView => {
    const status = service.getStatus();
    const settings = store.get();
    return {
      settings: {
        ...settings,
        enabled: status.running,
      },
      running: status.running,
      host: status.host,
      activePort: status.port,
      path: status.path,
      lanAddresses: status.lanAddresses,
      wsEndpoints: status.wsEndpoints,
      connectedClients: status.connectedClients,
      recentMessages: [
        ...fileRecords,
        ...service
          .getHistory()
          .slice(0, 30)
          .map((item) => ({
            id: item.id,
            direction: item.direction,
            text: item.text,
            isLink: item.isLink,
            ...(item.url ? { url: item.url } : {}),
            timestamp: item.timestamp,
            ...(item.clientId ? { clientId: item.clientId } : {}),
            ...(item.remoteAddress ? { remoteAddress: item.remoteAddress } : {}),
          })),
      ]
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 30),
      voiceInput: { ...voiceState },
      ...(lastError ? { lastError } : {}),
    };
  };

  const trackSubscriber = (sender: WebContents): void => {
    if (subscribers.has(sender) || sender.isDestroyed()) return;
    subscribers.add(sender);
    sender.once("destroyed", () => {
      subscribers.delete(sender);
    });
  };

  function broadcastState(): void {
    if (subscribers.size === 0) return;
    sendToSubscribers({
      type: "stateChanged",
      state: buildStateView(),
    });
  }

  const authorize = (event: IpcMainInvokeEvent): BrowserWindow => {
    if (event.senderFrame !== event.sender.mainFrame) {
      throw new Error("DeviceLink IPC only accepts main-frame callers");
    }
    const win = windows.getWindowForWebContents(event.sender);
    if (!win) {
      throw new Error("Untrusted DeviceLink IPC caller window");
    }
    trackSubscriber(event.sender);
    return win;
  };

  const applyEnabled = async (enabled: boolean): Promise<DeviceLinkStateView> => {
    if (!enabled) {
      if (activeCapture) {
        finishAudioCapture(activeCapture);
      }
      await service.stop();
      store.setEnabled(false);
      lastError = undefined;
      const view = buildStateView();
      broadcastState();
      return view;
    }

    const cfg = store.get();
    try {
      await service.start({ host: "0.0.0.0", port: cfg.port, path: cfg.path });
      store.setEnabled(true);
      lastError = undefined;
    } catch (err) {
      store.setEnabled(false);
      lastError = err instanceof Error ? err.message : String(err);
      log.error("device_link.start.failed", undefined, { message: lastError });
    }
    const view = buildStateView();
    broadcastState();
    return view;
  };

  const saveAndApply = async (rawInput: unknown): Promise<DeviceLinkStateView> => {
    const prev = store.get();
    const wasRunning = service.getStatus().running;
    const next = store.save((rawInput ?? {}) as DeviceLinkSettingsSaveInput);
    const shouldRun =
      typeof (rawInput as DeviceLinkSettingsSaveInput | undefined)?.enabled === "boolean"
        ? next.enabled
        : wasRunning;

    if (!shouldRun) {
      if (wasRunning) {
        if (activeCapture) {
          finishAudioCapture(activeCapture);
        }
        await service.stop();
      }
      store.setEnabled(false);
      lastError = undefined;
      const view = buildStateView();
      broadcastState();
      return view;
    }

    const configChanged = next.port !== prev.port || next.path !== prev.path || !wasRunning;
    if (configChanged) {
      try {
        await service.start({ host: "0.0.0.0", port: next.port, path: next.path });
        store.setEnabled(true);
        lastError = undefined;
      } catch (err) {
        store.setEnabled(false);
        lastError = err instanceof Error ? err.message : String(err);
        log.error("device_link.reconfigure.failed", undefined, { message: lastError });
      }
    }

    const view = buildStateView();
    broadcastState();
    return view;
  };

  const detachAsrConfigChange = resolvedAsrConfig.onChange((saved, runtimeCfg) => {
    asrService.configure(runtimeCfg);

    // 若用户刚刚补填了有效的 API Key 或关闭了 ASR 开关，清除之前遗留的 UNCONFIGURED 错误提示
    if (
      voiceState.status === "error" &&
      (!saved.settings.enabled ||
        (voiceState.errorCode === "UNCONFIGURED" && saved.credentials.configured))
    ) {
      voiceState = {
        ...voiceState,
        status: activeCapture ? "listening" : "idle",
        errorCode: undefined,
        errorMessage: undefined,
        updatedAt: Date.now(),
      };
      emitVoiceEvent(false);
    }

    if (!saved.settings.enabled && activeCapture?.asrSession?.active) {
      activeCapture.asrSession.cancel();
      activeCapture.asrSession = undefined;
    }

    broadcastState();
  });

  const openSettings = (): void => {
    const destination: RendererEntry =
      entry.type === "file"
        ? { ...entry, hash: "/deviceLinkSettings" }
        : {
            type: "url",
            url: new URL(
              "deviceLinkSettings",
              entry.url.endsWith("/") ? entry.url : `${entry.url}/`,
            ).href,
          };
    const existing = settingsWindow;
    settingsWindow = windows.createWindow("device-link-settings", destination, {
      title: "互联服务配置",
      width: 860,
      height: 820,
      minWidth: 660,
      minHeight: 600,
    });
    if (!existing || existing.isDestroyed()) {
      settingsWindow.once("closed", () => {
        settingsWindow = undefined;
      });
    }
    trackSubscriber(settingsWindow.webContents);
  };

  ipcMain.handle(DEVICE_LINK_CHANNELS.getState, (event) => {
    authorize(event);
    return buildStateView();
  });

  ipcMain.handle(DEVICE_LINK_CHANNELS.setEnabled, async (event, enabled: unknown) => {
    authorize(event);
    if (typeof enabled !== "boolean") {
      throw new Error("enabled 参数必须是布尔值");
    }
    return applyEnabled(enabled);
  });

  ipcMain.handle(DEVICE_LINK_CHANNELS.saveSettings, async (event, input: unknown) => {
    authorize(event);
    return saveAndApply(input);
  });

  ipcMain.handle(DEVICE_LINK_CHANNELS.openSettings, (event) => {
    authorize(event);
    openSettings();
    return true;
  });

  const sendFileToPeers = async (
    filePath: string,
    targetClientId?: string,
  ): Promise<{ deliveredCount: number; file: DeviceLinkUploadedFile }> => {
    const ticket = await downloads.registerFile(filePath);
    const isImage = ticket.mime.startsWith("image/");
    const deliveredCount = service.broadcastJson(
      {
        type: isImage ? "image" : "file",
        id: ticket.id,
        name: ticket.name,
        mime: ticket.mime,
        size: ticket.size,
        downloadUrl: `/download/${ticket.token}`,
        expiresAt: ticket.expiresAt,
        timestamp: ticket.createdAt,
      },
      targetClientId,
    );

    const fileRecord: DeviceLinkUploadedFile = {
      id: ticket.id,
      name: ticket.name,
      size: ticket.size,
      mime: ticket.mime,
      savedPath: ticket.filePath,
      timestamp: ticket.createdAt,
      remoteAddress: targetClientId ?? "lan-broadcast",
    };

    fileRecords.unshift({
      id: ticket.id,
      direction: "outgoing",
      text: ticket.name,
      isLink: false,
      timestamp: ticket.createdAt,
      remoteAddress: fileRecord.remoteAddress,
      file: fileRecord,
    });
    fileRecords = fileRecords.slice(0, 30);
    broadcastState();
    return { deliveredCount, file: fileRecord };
  };

  ipcMain.handle(DEVICE_LINK_CHANNELS.sendText, (event, text: unknown) => {
    authorize(event);
    if (typeof text !== "string") {
      throw new Error("发送内容必须是字符串");
    }
    const { deliveredCount } = service.sendText(text);
    const state = buildStateView();
    broadcastState();
    return { deliveredCount, state };
  });

  ipcMain.handle(DEVICE_LINK_CHANNELS.sendFile, async (event, filePath: unknown) => {
    authorize(event);
    let resolvedPath = typeof filePath === "string" && filePath.trim().length > 0 ? filePath.trim() : "";
    if (!resolvedPath) {
      const parentWindow = windows.getWindowForWebContents(event.sender) ?? settingsWindow;
      const result = parentWindow
        ? await dialog.showOpenDialog(parentWindow, {
            title: "选择要投送到手机的文件",
            properties: ["openFile"],
          })
        : await dialog.showOpenDialog({
            title: "选择要投送到手机的文件",
            properties: ["openFile"],
          });
      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true, deliveredCount: 0, state: buildStateView() };
      }
      resolvedPath = result.filePaths[0];
    }

    const { deliveredCount, file } = await sendFileToPeers(resolvedPath);
    return { canceled: false, deliveredCount, file, state: buildStateView() };
  });

  ipcMain.handle(DEVICE_LINK_CHANNELS.revealFile, (event, id: unknown) => {
    authorize(event);
    const file = fileRecords.find((item) => item.id === id)?.file;
    if (!file) throw new Error("文件记录不存在或已清空");
    shell.showItemInFolder(file.savedPath);
  });

  ipcMain.handle(DEVICE_LINK_CHANNELS.clearHistory, (event) => {
    authorize(event);
    service.clearHistory();
    downloads.clear();
    fileRecords = [];
    const state = buildStateView();
    broadcastState();
    return state;
  });

  return {
    openSettings,
    start: () => applyEnabled(true),
    stop: () => applyEnabled(false),
    sendFile: (filePath: string, targetClientId?: string) => sendFileToPeers(filePath, targetClientId),
    createTextStream: (options?: Parameters<DeviceLinkService["createTextStream"]>[0]) =>
      service.createTextStream(options),
    async dispose() {
      detachAsrConfigChange();
      cancelActiveAudioCapture();
      asrService.dispose();
      downloads.dispose();
      subscribers.clear();
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.getState);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.setEnabled);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.saveSettings);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.openSettings);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.sendText);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.sendFile);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.clearHistory);
      ipcMain.removeHandler(DEVICE_LINK_CHANNELS.revealFile);
      settingsWindow?.close();
      await service.dispose();
    },
  };
}
