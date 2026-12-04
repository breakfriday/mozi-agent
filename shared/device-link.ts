export const DEVICE_LINK_CHANNELS = {
  getState: "device-link:get-state",
  setEnabled: "device-link:set-enabled",
  saveSettings: "device-link:save-settings",
  saveAsrSettings: "device-link:save-asr-settings",
  openSettings: "device-link:open-settings",
  sendText: "device-link:send-text",
  clearHistory: "device-link:clear-history",
  revealFile: "device-link:reveal-file",
  event: "device-link:event",
} as const;

export interface DeviceLinkSettings {
  readonly enabled: boolean;
  readonly port: number;
  readonly path: string;
}

export interface DeviceLinkSettingsSaveInput {
  readonly enabled?: boolean;
  readonly port?: number;
  readonly path?: string;
}

export const DEFAULT_DEVICE_LINK_SETTINGS: DeviceLinkSettings = {
  enabled: false,
  port: 8080,
  path: "/",
};

export interface DeviceLinkPeerView {
  readonly clientId: string;
  readonly remoteAddress: string;
  readonly userAgent?: string;
  readonly connectedAt: number;
}

export interface DeviceLinkUploadedFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly mime: string;
  readonly savedPath: string;
  readonly timestamp: number;
  readonly remoteAddress: string;
}

export interface DeviceLinkMessageView {
  readonly file?: DeviceLinkUploadedFile;
  readonly id: string;
  readonly direction: "incoming" | "outgoing";
  readonly text: string;
  readonly isLink: boolean;
  readonly url?: string;
  readonly timestamp: number;
  readonly clientId?: string;
  readonly remoteAddress?: string;
}

export const DEFAULT_DEVICE_LINK_ASR_ENDPOINT =
  "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime";
export const DEFAULT_DEVICE_LINK_ASR_MODEL = "seed-asr-realtime-2.0";

export const DEVICE_LINK_ASR_DELAY_MODES = ["low", "medium", "high"] as const;
export type DeviceLinkAsrDelayMode = (typeof DEVICE_LINK_ASR_DELAY_MODES)[number];

export interface DeviceLinkAsrSettings {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly delay: DeviceLinkAsrDelayMode;
  readonly silenceDurationMs: number;
  readonly enableItn: boolean;
  readonly enablePunc: boolean;
  readonly enableDdc: boolean;
  readonly autoSendToChat: boolean;
}

export const DEFAULT_DEVICE_LINK_ASR_SETTINGS: DeviceLinkAsrSettings = {
  enabled: true,
  endpoint: DEFAULT_DEVICE_LINK_ASR_ENDPOINT,
  delay: "medium",
  silenceDurationMs: 800,
  enableItn: true,
  enablePunc: true,
  enableDdc: true,
  autoSendToChat: false,
};

export interface DeviceLinkAsrSettingsSaveInput {
  readonly settings?: Partial<DeviceLinkAsrSettings>;
  /**
   * Write-only 凭据更新：
   * - `undefined`: 保留原密钥不变
   * - `""`: 清除已保存密钥
   * - 非空字符串: 覆盖更新密钥
   */
  readonly apiKey?: string;
}

export interface DeviceLinkAsrCredentialStatus {
  readonly configured: boolean;
  readonly hasApiKey: boolean;
}

export type DeviceLinkVoiceInputStatus =
  | "idle"
  | "connecting"
  | "listening"
  | "finishing"
  | "error";

export interface DeviceLinkVoiceInputState {
  readonly status: DeviceLinkVoiceInputStatus;
  readonly sessionId?: string;
  readonly clientId?: string;
  readonly remoteAddress?: string;
  readonly audioBytes: number;
  readonly audioDurationMs: number;
  readonly completedText: string;
  readonly partialText: string;
  readonly combinedText: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly logId?: string;
  readonly updatedAt: number;
}

export const DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE: DeviceLinkVoiceInputState = {
  status: "idle",
  audioBytes: 0,
  audioDurationMs: 0,
  completedText: "",
  partialText: "",
  combinedText: "",
  updatedAt: 0,
};

export interface DeviceLinkStateView {
  readonly settings: DeviceLinkSettings;
  readonly running: boolean;
  readonly host: string;
  readonly activePort: number;
  readonly path: string;
  readonly lanAddresses: string[];
  readonly wsEndpoints: string[];
  readonly connectedClients: DeviceLinkPeerView[];
  readonly recentMessages: DeviceLinkMessageView[];
  readonly asrSettings: DeviceLinkAsrSettings;
  readonly asrCredentials: DeviceLinkAsrCredentialStatus;
  readonly voiceInput: DeviceLinkVoiceInputState;
  readonly lastError?: string;
}

export type DeviceLinkEvent =
  | {
      readonly type: "stateChanged";
      readonly state: DeviceLinkStateView;
    }
  | {
      readonly type: "voiceInput";
      readonly voice: DeviceLinkVoiceInputState;
      readonly autoSendToChat: boolean;
      readonly isSessionFinal?: boolean;
    };

export interface DeviceLinkQrPayload {
  readonly app: "mozi-device-link";
  readonly v: 1;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly secure: false;
  readonly ws: string;
}

export interface DeviceLinkBridgeApi {
  getState(): Promise<DeviceLinkStateView>;
  setEnabled(enabled: boolean): Promise<DeviceLinkStateView>;
  saveSettings(input: DeviceLinkSettingsSaveInput): Promise<DeviceLinkStateView>;
  saveAsrSettings(input: DeviceLinkAsrSettingsSaveInput): Promise<DeviceLinkStateView>;
  openSettings(): Promise<boolean>;
  sendText(text: string): Promise<{ deliveredCount: number; state: DeviceLinkStateView }>;
  clearHistory(): Promise<DeviceLinkStateView>;
  revealFile(id: string): Promise<void>;
  onEvent(listener: (event: DeviceLinkEvent) => void): () => void;
}

export function normalizeDeviceLinkPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "/") return "/";
  if (/[\s?#]/.test(trimmed)) {
    throw new Error("WebSocket 路径不能包含空格、? 或 #");
  }
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : withSlash;
}

export function parseDeviceLinkSettings(
  input: unknown,
  fallback: DeviceLinkSettings = DEFAULT_DEVICE_LINK_SETTINGS,
): DeviceLinkSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("无效的互联服务配置格式");
  }
  const raw = input as Record<string, unknown>;

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled;

  let port = fallback.port;
  if (raw.port !== undefined) {
    const num = typeof raw.port === "number" ? raw.port : Number(raw.port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      throw new Error("端口号必须是 1–65535 之间的整数");
    }
    port = num;
  }

  let wsPath = fallback.path;
  if (raw.path !== undefined) {
    if (typeof raw.path !== "string") {
      throw new Error("WebSocket 路径必须是字符串");
    }
    wsPath = normalizeDeviceLinkPath(raw.path);
  }

  return {
    enabled,
    port,
    path: wsPath,
  };
}

export function pickPreferredLanIp(addresses: readonly string[]): string {
  if (addresses.length === 0) return "127.0.0.1";
  const private192 = addresses.find((ip) => ip.startsWith("192.168."));
  if (private192) return private192;
  const private10 = addresses.find((ip) => ip.startsWith("10."));
  if (private10) return private10;
  const private172 = addresses.find((ip) => /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip));
  if (private172) return private172;
  return addresses[0];
}

export function validateAsrEndpointUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim() || DEFAULT_DEVICE_LINK_ASR_ENDPOINT;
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

export function parseDeviceLinkAsrSettings(
  input: unknown,
  fallback: DeviceLinkAsrSettings = DEFAULT_DEVICE_LINK_ASR_SETTINGS,
): DeviceLinkAsrSettings {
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
      !DEVICE_LINK_ASR_DELAY_MODES.includes(raw.delay as DeviceLinkAsrDelayMode)
    ) {
      throw new Error("识别延迟档位仅支持 low、medium 或 high");
    }
    delay = raw.delay as DeviceLinkAsrDelayMode;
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

export function buildDeviceLinkQrPayload(params: {
  host: string;
  port: number;
  path: string;
}): DeviceLinkQrPayload {
  const cleanHost = params.host.trim() || "127.0.0.1";
  const cleanPath = normalizeDeviceLinkPath(params.path || "/");
  const hostBracketed = cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  return {
    app: "mozi-device-link",
    v: 1,
    host: cleanHost,
    port: params.port,
    path: cleanPath,
    secure: false,
    ws: `ws://${hostBracketed}:${params.port}${cleanPath}`,
  };
}
