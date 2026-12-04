import { create } from "zustand";
import {
  DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE,
  type DeviceLinkVoiceInputState,
} from "../../../shared/device-link";
import { bridgeApi } from "../runtime/bridge";

interface VoiceInputStoreState {
  voice: DeviceLinkVoiceInputState;
  autoSendToChat: boolean;
  /** 最近一次已完成定稿且需要触发自动发送的会话 ID（消费后清空，确保单次触发）。 */
  pendingAutoSendSessionId: string | null;
  dismissedErrorSessionId: string | null;
  consumeAutoSend: (sessionId: string) => boolean;
  dismissError: () => void;
}

export const useVoiceInputStore = create<VoiceInputStoreState>((set, get) => ({
  voice: { ...DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE },
  autoSendToChat: false,
  pendingAutoSendSessionId: null,
  dismissedErrorSessionId: null,

  consumeAutoSend: (sessionId: string) => {
    if (!sessionId || get().pendingAutoSendSessionId !== sessionId) {
      return false;
    }
    set({ pendingAutoSendSessionId: null });
    return true;
  },

  dismissError: () => {
    const currentId = get().voice.sessionId ?? "__global__";
    set({ dismissedErrorSessionId: currentId });
  },
}));

let initialized = false;

export function initializeVoiceInputStore(): () => void {
  if (initialized || typeof window === "undefined") {
    return () => {};
  }
  const api = bridgeApi.deviceLink;
  if (!api) {
    return () => {};
  }

  initialized = true;
  let disposed = false;

  api
    .getState()
    .then((initial) => {
      if (disposed) return;
      useVoiceInputStore.setState({
        voice: initial.voiceInput,
        autoSendToChat: initial.asrSettings.autoSendToChat,
      });
    })
    .catch(() => {
      // Ignore initial state fetch errors before main window ready.
    });

  const unsubscribe = api.onEvent((event) => {
    if (disposed) return;

    if (event.type === "voiceInput") {
      const prev = useVoiceInputStore.getState();
      const isNewSession =
        Boolean(event.voice.sessionId) && event.voice.sessionId !== prev.voice.sessionId;
      const shouldQueueAutoSend =
        Boolean(event.isSessionFinal) &&
        event.autoSendToChat &&
        Boolean(event.voice.sessionId) &&
        event.voice.combinedText.trim().length > 0;

      useVoiceInputStore.setState({
        voice: event.voice,
        autoSendToChat: event.autoSendToChat,
        ...(isNewSession ? { dismissedErrorSessionId: null } : {}),
        ...(shouldQueueAutoSend ? { pendingAutoSendSessionId: event.voice.sessionId ?? null } : {}),
      });
      return;
    }

    if (event.type === "stateChanged") {
      useVoiceInputStore.setState({
        voice: event.state.voiceInput,
        autoSendToChat: event.state.asrSettings.autoSendToChat,
      });
    }
  });

  return () => {
    disposed = true;
    initialized = false;
    unsubscribe();
  };
}
