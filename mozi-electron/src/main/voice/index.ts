import {
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import {
  VOICE_ASR_CHANNELS,
  type VoiceAsrEvent,
  type VoiceAsrSettings,
  type VoiceAsrSettingsView,
} from "../../../../shared/voice";
import type { VolcengineRealtimeAsrConfig } from "../services/volcengine";
import type { WindowService } from "../services/window.service";
import { VoiceAsrSettingsStore } from "./asr-settings";

export type VoiceAsrChangeListener = (
  view: VoiceAsrSettingsView,
  runtimeConfig: VolcengineRealtimeAsrConfig,
) => void;

export interface VoiceAsrConfigProvider {
  getSettings(): VoiceAsrSettings;
  getView(): VoiceAsrSettingsView;
  toRealtimeAsrConfig(): VolcengineRealtimeAsrConfig;
  onChange(listener: VoiceAsrChangeListener): () => void;
}

export interface InstallVoiceAsrServiceOptions {
  windows: Pick<WindowService, "getWindowForWebContents">;
  userDataDir: string;
}

export function installVoiceAsrService({
  windows,
  userDataDir,
}: InstallVoiceAsrServiceOptions) {
  const store = new VoiceAsrSettingsStore(userDataDir);
  const subscribers = new Set<WebContents>();
  const changeListeners = new Set<VoiceAsrChangeListener>();

  const trackSubscriber = (wc: WebContents): void => {
    if (wc.isDestroyed() || subscribers.has(wc)) return;
    subscribers.add(wc);
    wc.once("destroyed", () => {
      subscribers.delete(wc);
    });
  };

  const authorize = (event: IpcMainInvokeEvent): BrowserWindow => {
    if (event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Voice ASR IPC only accepts main-frame callers");
    }
    const win = windows.getWindowForWebContents(event.sender);
    if (!win) {
      throw new Error("Untrusted Voice ASR IPC caller window");
    }
    trackSubscriber(event.sender);
    return win;
  };

  const broadcastState = (view: VoiceAsrSettingsView): void => {
    const payload: VoiceAsrEvent = { type: "stateChanged", state: view };
    for (const wc of Array.from(subscribers)) {
      if (wc.isDestroyed()) {
        subscribers.delete(wc);
        continue;
      }
      wc.send(VOICE_ASR_CHANNELS.event, payload);
    }
  };

  const notifyChanged = (view: VoiceAsrSettingsView): void => {
    const runtimeConfig = store.toRealtimeAsrConfig();
    for (const listener of Array.from(changeListeners)) {
      listener(view, runtimeConfig);
    }
    broadcastState(view);
  };

  ipcMain.handle(VOICE_ASR_CHANNELS.getState, (event) => {
    authorize(event);
    return store.getView();
  });

  ipcMain.handle(VOICE_ASR_CHANNELS.saveSettings, (event, input: unknown) => {
    authorize(event);
    const view = store.save(input);
    notifyChanged(view);
    return view;
  });

  return {
    getSettings: () => store.getSettings(),
    getView: () => store.getView(),
    toRealtimeAsrConfig: () => store.toRealtimeAsrConfig(),
    onChange(listener: VoiceAsrChangeListener): () => void {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
    /** 当 TTS 侧更新共享的豆包 API Key 时可主动触发一次状态刷新。 */
    refreshSharedCredentials(): void {
      notifyChanged(store.getView());
    },
    dispose(): void {
      ipcMain.removeHandler(VOICE_ASR_CHANNELS.getState);
      ipcMain.removeHandler(VOICE_ASR_CHANNELS.saveSettings);
      subscribers.clear();
      changeListeners.clear();
    },
  };
}

export { VoiceAsrSettingsStore } from "./asr-settings";
