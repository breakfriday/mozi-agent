import { create } from "zustand";
import { stripNonSpeechMarkdown } from "../agent/speechProjection";
import { bridgeApi } from "../runtime/bridge";
import { TtsAudioPlayer } from "../runtime/ttsAudioPlayer";

const AUTO_SPEAK_STORAGE_KEY = "mozi:tts-auto-speak";

function readInitialAutoSpeak(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(AUTO_SPEAK_STORAGE_KEY) === "true";
}

function createUtteranceId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `utt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 将长文本按自然句末标点拆分为短句，使首帧 TaskRequest 保持短小以降低长文首包延迟。 */
function splitIntoSentences(text: string): string[] {
  const parts = text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/gu);
  if (!parts) return text.trim() ? [text] : [];
  return parts.map((s) => s.trim()).filter(Boolean);
}

interface TtsStoreState {
  autoSpeak: boolean;
  /** 当前正在发声的目标键（自动流式为 `run:...`，单条点读为对应 `messageKey`）。 */
  speakingKey: string | null;
  errorMessage: string | null;
  setAutoSpeak: (enabled: boolean) => void;
  toggleAutoSpeak: () => void;
  clearError: () => void;
  isStreamActive: (streamKey: string) => boolean;
  isManuallyStopped: () => boolean;
  clearManualStop: () => void;
  startRunStream: (streamKey: string, sessionId: string) => void;
  appendDelta: (streamKey: string, text: string) => void;
  finishRunStream: (streamKey: string) => void;
  speakMessage: (targetKey: string, rawMarkdown: string, sessionId?: string) => void;
  stop: () => void;
}

let sharedPlayer: TtsAudioPlayer | null = null;
let ipcSubscribed = false;
let currentUtteranceId = "";
let drainingUtteranceId = "";
let currentStreamKey = "";
let manuallyStopped = false;

export const useTtsStore = create<TtsStoreState>((set, get) => {
  const ensureRuntimeBound = (): TtsAudioPlayer | null => {
    const api = bridgeApi.tts;
    if (!api || typeof window === "undefined") return null;

    if (!sharedPlayer) {
      sharedPlayer = new TtsAudioPlayer({
        onDrained: (drainedId) => {
          if (drainedId === drainingUtteranceId) {
            drainingUtteranceId = "";
            if (!currentUtteranceId) {
              set({ speakingKey: null });
            }
            return;
          }
          if (currentUtteranceId !== drainedId) return;
          currentUtteranceId = "";
          currentStreamKey = "";
          set({ speakingKey: null });
        },
      });
    }

    if (!ipcSubscribed) {
      ipcSubscribed = true;
      api.onEvent((event) => {
        if (event.utteranceId && event.utteranceId !== currentUtteranceId) return;

        switch (event.type) {
          case "audio":
            sharedPlayer?.pushPcm16Le(event.utteranceId, event.pcm, event.sampleRate);
            break;
          case "finished":
            sharedPlayer?.markNetworkFinished(event.utteranceId);
            if (event.audioBytes === 0 && currentUtteranceId === event.utteranceId) {
              currentUtteranceId = "";
              currentStreamKey = "";
              set({ speakingKey: null });
            }
            break;
          case "cancelled":
            sharedPlayer?.clearImmediate();
            currentUtteranceId = "";
            drainingUtteranceId = "";
            currentStreamKey = "";
            set({ speakingKey: null });
            break;
          case "error": {
            const shouldPauseAuto = event.code === "UNCONFIGURED" || event.code === "AUTH_FAILED";
            const isFatalInterrupt = shouldPauseAuto || event.code === "INVALID_ARGUMENT";
            const failedUtteranceId = event.utteranceId ?? currentUtteranceId;
            if (isFatalInterrupt || !failedUtteranceId) {
              sharedPlayer?.clearImmediate();
              drainingUtteranceId = "";
            } else {
              // 网络断连或超时：保留已缓冲到 AudioWorklet 的 PCM 音频让其自然播完，避免语音突然被掐断
              drainingUtteranceId = failedUtteranceId;
              sharedPlayer?.markNetworkFinished(failedUtteranceId);
            }
            currentUtteranceId = "";
            currentStreamKey = "";
            if (shouldPauseAuto && get().autoSpeak) {
              window.localStorage.setItem(AUTO_SPEAK_STORAGE_KEY, "false");
            }
            set({
              ...(isFatalInterrupt || !failedUtteranceId ? { speakingKey: null } : {}),
              ...(shouldPauseAuto ? { autoSpeak: false } : {}),
              errorMessage: event.message,
            });
            break;
          }
        }
      });
    }

    return sharedPlayer;
  };

  return {
    autoSpeak: readInitialAutoSpeak(),
    speakingKey: null,
    errorMessage: null,

    setAutoSpeak: (enabled) => {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(AUTO_SPEAK_STORAGE_KEY, String(enabled));
      }
      set({ autoSpeak: enabled, ...(enabled ? { errorMessage: null } : {}) });
      if (!enabled && currentStreamKey.startsWith("run:")) {
        get().stop();
      }
    },

    toggleAutoSpeak: () => {
      get().setAutoSpeak(!get().autoSpeak);
    },

    clearError: () => set({ errorMessage: null }),

    isStreamActive: (streamKey) =>
      Boolean(streamKey && currentStreamKey === streamKey && currentUtteranceId),

    isManuallyStopped: () => manuallyStopped,

    clearManualStop: () => {
      manuallyStopped = false;
    },

    startRunStream: (streamKey, sessionId) => {
      const api = bridgeApi.tts;
      const player = ensureRuntimeBound();
      if (!api || !player) return;

      const utteranceId = createUtteranceId();
      currentUtteranceId = utteranceId;
      drainingUtteranceId = "";
      currentStreamKey = streamKey;
      manuallyStopped = false;
      set({ speakingKey: streamKey, errorMessage: null });

      void player.prepare(utteranceId, 24000);
      api.sendCommand({
        type: "start",
        utteranceId,
        ...(sessionId ? { sessionKey: sessionId } : {}),
      });
    },

    appendDelta: (streamKey, text) => {
      const api = bridgeApi.tts;
      if (!api || !text || currentStreamKey !== streamKey || !currentUtteranceId) return;
      api.sendCommand({ type: "delta", utteranceId: currentUtteranceId, text });
    },

    finishRunStream: (streamKey) => {
      const api = bridgeApi.tts;
      if (!api || currentStreamKey !== streamKey || !currentUtteranceId) return;
      api.sendCommand({ type: "finish", utteranceId: currentUtteranceId });
    },

    speakMessage: (targetKey, rawMarkdown, sessionId) => {
      if (get().speakingKey === targetKey) {
        get().stop();
        return;
      }

      const cleaned = stripNonSpeechMarkdown(rawMarkdown);
      if (!cleaned) return;

      const api = bridgeApi.tts;
      const player = ensureRuntimeBound();
      if (!api || !player) return;

      const utteranceId = createUtteranceId();
      currentUtteranceId = utteranceId;
      drainingUtteranceId = "";
      currentStreamKey = targetKey;
      manuallyStopped = false;
      set({ speakingKey: targetKey, errorMessage: null });

      void player.prepare(utteranceId, 24000);
      api.sendCommand({
        type: "start",
        utteranceId,
        ...(sessionId ? { sessionKey: sessionId } : {}),
      });
      for (const sentence of splitIntoSentences(cleaned)) {
        api.sendCommand({ type: "delta", utteranceId, text: sentence });
      }
      api.sendCommand({ type: "finish", utteranceId });
    },

    stop: () => {
      const prevId = currentUtteranceId;
      currentUtteranceId = "";
      drainingUtteranceId = "";
      currentStreamKey = "";
      manuallyStopped = true;
      sharedPlayer?.clearImmediate();
      if (prevId) {
        bridgeApi.tts?.sendCommand({ type: "cancel", utteranceId: prevId });
      } else {
        bridgeApi.tts?.sendCommand({ type: "cancel" });
      }
      if (get().speakingKey !== null) {
        set({ speakingKey: null });
      }
    },
  };
});
