export const VOICE_ASR_CHANNELS = {
  getState: "voice-asr:get-state",
  saveSettings: "voice-asr:save-settings",
  event: "voice-asr:event",
} as const;

export const DEFAULT_VOICE_ASR_ENDPOINT =
  "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime";
export const DEFAULT_VOICE_ASR_MODEL = "seed-asr-realtime-2.0";

export const VOICE_ASR_DELAY_MODES = ["low", "medium", "high"] as const;
export type VoiceAsrDelayMode = (typeof VOICE_ASR_DELAY_MODES)[number];

export interface VoiceAsrSettings {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly delay: VoiceAsrDelayMode;
  readonly silenceDurationMs: number;
  readonly enableItn: boolean;
  readonly enablePunc: boolean;
  readonly enableDdc: boolean;
  readonly autoSendToChat: boolean;
}

export const DEFAULT_VOICE_ASR_SETTINGS: VoiceAsrSettings = {
  enabled: true,
  endpoint: DEFAULT_VOICE_ASR_ENDPOINT,
  delay: "medium",
  silenceDurationMs: 800,
  enableItn: true,
  enablePunc: true,
  enableDdc: true,
  autoSendToChat: false,
};

export interface VoiceAsrSettingsSaveInput {
  readonly settings?: Partial<VoiceAsrSettings>;
  /**
   * Write-only 凭据更新：
   * - `undefined`: 保留原密钥不变
   * - `""`: 清除已保存密钥
   * - 非空字符串: 覆盖更新密钥
   */
  readonly apiKey?: string;
}

export interface VoiceAsrCredentialStatus {
  readonly configured: boolean;
  readonly hasApiKey: boolean;
  /** true 表示当前未单独配置 ASR 密钥，正自动复用 TTS 3.0 已保存的豆包语音控制台 API Key。 */
  readonly sharedFromTts?: boolean;
}

export interface VoiceAsrSettingsView {
  readonly settings: VoiceAsrSettings;
  readonly credentials: VoiceAsrCredentialStatus;
}

export type VoiceAsrEvent = {
  readonly type: "stateChanged";
  readonly state: VoiceAsrSettingsView;
};

export interface VoiceAsrBridgeApi {
  getState(): Promise<VoiceAsrSettingsView>;
  saveSettings(input: VoiceAsrSettingsSaveInput): Promise<VoiceAsrSettingsView>;
  onEvent(listener: (event: VoiceAsrEvent) => void): () => void;
}

export function validateAsrEndpointUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim() || DEFAULT_VOICE_ASR_ENDPOINT;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的语音识别端点 URL：${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("语音识别端点 URL 不允许内嵌凭据");
  }
  if (parsed.protocol === "wss:") return parsed.href;
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "ws:" && isLoopback) return parsed.href;
  throw new Error("语音识别端点仅支持 wss://（本机调试允许 ws://127.0.0.1 或 ws://localhost）");
}

export function parseVoiceAsrSettings(
  input: unknown,
  fallback: VoiceAsrSettings = DEFAULT_VOICE_ASR_SETTINGS,
): VoiceAsrSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("无效的语音识别配置格式");
  }
  const raw = input as Record<string, unknown>;

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled;

  let endpoint = fallback.endpoint;
  if (raw.endpoint !== undefined) {
    if (typeof raw.endpoint !== "string") {
      throw new Error("ASR 服务端点必须是字符串");
    }
    endpoint = validateAsrEndpointUrl(raw.endpoint);
  }

  let delay = fallback.delay;
  if (raw.delay !== undefined) {
    if (
      typeof raw.delay !== "string" ||
      !VOICE_ASR_DELAY_MODES.includes(raw.delay as VoiceAsrDelayMode)
    ) {
      throw new Error("识别延迟档位仅支持 low、medium 或 high");
    }
    delay = raw.delay as VoiceAsrDelayMode;
  }

  let silenceDurationMs = fallback.silenceDurationMs;
  if (raw.silenceDurationMs !== undefined) {
    const num =
      typeof raw.silenceDurationMs === "number"
        ? raw.silenceDurationMs
        : Number(raw.silenceDurationMs);
    if (!Number.isInteger(num) || num < 100 || num > 5000) {
      throw new Error("VAD 静音断句阈值必须是 100–5000 之间的整数（毫秒）");
    }
    silenceDurationMs = num;
  }

  const enableItn = typeof raw.enableItn === "boolean" ? raw.enableItn : fallback.enableItn;
  const enablePunc = typeof raw.enablePunc === "boolean" ? raw.enablePunc : fallback.enablePunc;
  const enableDdc = typeof raw.enableDdc === "boolean" ? raw.enableDdc : fallback.enableDdc;
  const autoSendToChat =
    typeof raw.autoSendToChat === "boolean" ? raw.autoSendToChat : fallback.autoSendToChat;

  return {
    enabled,
    endpoint,
    delay,
    silenceDurationMs,
    enableItn,
    enablePunc,
    enableDdc,
    autoSendToChat,
  };
}
