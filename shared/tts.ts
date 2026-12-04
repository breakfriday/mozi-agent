export const TTS_PROVIDER_IDS = ["volcengine"] as const;
export type TtsProviderId = (typeof TTS_PROVIDER_IDS)[number];

export const TTS_VOLC_LANGUAGE_CODES = [
  "auto",
  "zh",
  "en",
  "en-GB",
  "ja",
  "ko",
  "yue",
  "zh-CN-x-sichuan",
  "zh-CN-x-dongbei",
  "zh-CN-x-shanghai",
  "zh-CN-x-beijing",
  "zh-CN-x-tianjin",
  "zh-CN-x-shaanxi",
  "zh-CN-x-henan",
  "zh-CN-x-changsha",
  "zh-CN-x-taiwan",
  "zh-CN-x-minnan",
] as const;
export type TtsVolcLanguageCode = (typeof TTS_VOLC_LANGUAGE_CODES)[number];

export type TtsErrorCode =
  | "UNCONFIGURED"
  | "INVALID_ARGUMENT"
  | "AUTH_FAILED"
  | "QUOTA_EXCEEDED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "PROTOCOL_ERROR";

export interface TtsEndpointPreset {
  id: string;
  label: string;
  endpoint: string;
}

export interface TtsModelOption {
  id: string;
  name: string;
  description: string;
}

export interface TtsSpeakerPreset {
  id: string;
  label: string;
  tag: string;
}

export interface TtsLanguageOption {
  id: TtsVolcLanguageCode;
  label: string;
}

export interface TtsProviderDescriptor {
  id: TtsProviderId;
  name: string;
  description: string;
  endpointPresets: readonly TtsEndpointPreset[];
  models: readonly TtsModelOption[];
  presetSpeakers: readonly TtsSpeakerPreset[];
  languages: readonly TtsLanguageOption[];
}

export const DEFAULT_VOLC_ENDPOINT =
  "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input";
export const DEFAULT_VOLC_MODEL_ID = "doubao-seed-tts-3.0";
export const DEFAULT_VOLC_SPEAKER = "multi_female_tuanzi_v3_uranus_bigtts";

export const TTS_PROVIDER_CATALOG: readonly TtsProviderDescriptor[] = [
  {
    id: "volcengine",
    name: "火山引擎 · 豆包语音 3.0",
    description:
      "豆包语音合成大模型 3.0（Seed-TTS 3.0）双向流式 WebSocket 服务，使用豆包语音控制台 API Key",
    endpointPresets: [
      {
        id: "seed_tts_3_beijing",
        label: "豆包语音 3.0 华北节点（默认）",
        endpoint: DEFAULT_VOLC_ENDPOINT,
      },
    ],
    models: [
      {
        id: "doubao-seed-tts-3.0",
        name: "豆包语音合成大模型 3.0 (doubao-seed-tts-3.0)",
        description:
          "最新一代 3.0 语音合成大模型，支持百余种语言与中文方言、表达指令遵循、行内情感标签及 24kHz PCM 低延迟流式输出",
      },
    ],
    presetSpeakers: [
      {
        id: "multi_female_tuanzi_v3_uranus_bigtts",
        label: "团子 3.0",
        tag: "通用灵动女声 · 指令遵循/跨语种",
      },
      {
        id: "multi_female_xiaohe_taiwan_v3_uranus_bigtts",
        label: "小何 3.0",
        tag: "亲切自然女声 · 陪聊对话",
      },
      {
        id: "multi_female_wenroushunv_v3_uranus_bigtts",
        label: "温柔淑女 3.0",
        tag: "豆包同款 · 温和舒缓女声",
      },
      {
        id: "multi_female_wenrouxiaoya_v3_uranus_bigtts",
        label: "温柔小雅 3.0",
        tag: "通用温暖女声",
      },
      {
        id: "multi_female_zhixingnv_v3_uranus_bigtts",
        label: "知性女声 3.0",
        tag: "清晰知性播报女声",
      },
      {
        id: "multi_male_taocheng_v3_uranus_bigtts",
        label: "小天 3.0",
        tag: "阳光青年男声",
      },
      {
        id: "multi_male_m191_v3_uranus_bigtts",
        label: "云舟 3.0",
        tag: "沉稳磁性男声",
      },
      {
        id: "multi_male_youyoujunzi_v3_uranus_bigtts",
        label: "悠悠君子 3.0",
        tag: "豆包同款 · 温润男声",
      },
      {
        id: "multi_male_qingcang_v3_uranus_bigtts",
        label: "擎苍 3.0",
        tag: "豆包同款 · 浑厚有声阅读男声",
      },
      {
        id: "multi_female_cantonesefemalevoicedb_4_v3_uranus_bigtts",
        label: "粤语小洁 3.0",
        tag: "粤语特色女声",
      },
      {
        id: "multi_female_sichuandialectfemalevoicedb_3_v3_uranus_bigtts",
        label: "安逸川妹 3.0",
        tag: "四川话特色女声",
      },
    ],
    languages: [
      { id: "auto", label: "自动识别语种 (auto)" },
      { id: "zh", label: "中文普通话 (zh)" },
      { id: "en", label: "英语 · 美式 (en)" },
      { id: "en-GB", label: "英语 · 英式 (en-GB)" },
      { id: "ja", label: "日语 (ja)" },
      { id: "ko", label: "韩语 (ko)" },
      { id: "yue", label: "粤语 (yue)" },
      { id: "zh-CN-x-sichuan", label: "四川话 (zh-CN-x-sichuan)" },
      { id: "zh-CN-x-dongbei", label: "东北话 (zh-CN-x-dongbei)" },
      { id: "zh-CN-x-shanghai", label: "上海话 (zh-CN-x-shanghai)" },
      { id: "zh-CN-x-beijing", label: "北京话 (zh-CN-x-beijing)" },
      { id: "zh-CN-x-tianjin", label: "天津话 (zh-CN-x-tianjin)" },
      { id: "zh-CN-x-shaanxi", label: "陕西话 (zh-CN-x-shaanxi)" },
      { id: "zh-CN-x-henan", label: "河南话 (zh-CN-x-henan)" },
      { id: "zh-CN-x-changsha", label: "长沙话 (zh-CN-x-changsha)" },
      { id: "zh-CN-x-taiwan", label: "台湾口音 (zh-CN-x-taiwan)" },
      { id: "zh-CN-x-minnan", label: "闽南语 (zh-CN-x-minnan)" },
    ],
  },
] as const;

export interface TtsVolcengineProviderSettings {
  endpoint: string;
  modelId: string;
  speaker: string;
  languageCode: TtsVolcLanguageCode;
  speechRate: number;
  loudnessRate: number;
  pitch: number;
  defaultContextText: string;
  dialectBoost: boolean;
  enableMarkdownFilter: boolean;
}

export interface TtsSettings {
  activeProviderId: TtsProviderId;
  providers: {
    volcengine: TtsVolcengineProviderSettings;
  };
}

export const DEFAULT_TTS_SETTINGS: TtsSettings = {
  activeProviderId: "volcengine",
  providers: {
    volcengine: {
      endpoint: DEFAULT_VOLC_ENDPOINT,
      modelId: DEFAULT_VOLC_MODEL_ID,
      speaker: DEFAULT_VOLC_SPEAKER,
      languageCode: "auto",
      speechRate: 0,
      loudnessRate: 0,
      pitch: 0,
      defaultContextText: "",
      dialectBoost: false,
      enableMarkdownFilter: true,
    },
  },
};

export interface TtsVolcengineCredentialStatus {
  configured: boolean;
  hasApiKey: boolean;
  sharedFromAsr?: boolean;
}

export interface TtsSettingsView {
  settings: TtsSettings;
  credentials: {
    volcengine: TtsVolcengineCredentialStatus;
  };
  catalog: readonly TtsProviderDescriptor[];
}

/**
 * 保存输入契约：
 * - `credentials.volcengine.apiKey` 为 Write-only：
 *   传 `undefined` 表示保留原密钥不变；传 `""`（空串）表示清除；传非空字符串表示覆盖更新。
 */
export interface TtsSettingsSaveInput {
  settings: TtsSettings;
  credentials?: {
    volcengine?: {
      apiKey?: string;
    };
  };
}

export type TtsCommand =
  | { type: "start"; utteranceId: string; sessionKey?: string; contextText?: string }
  | { type: "delta"; utteranceId: string; text: string }
  | { type: "finish"; utteranceId: string }
  | { type: "speak"; utteranceId: string; text: string; sessionKey?: string; contextText?: string }
  | { type: "cancel"; utteranceId?: string };

export type TtsEvent =
  | { type: "started"; utteranceId: string; logId?: string }
  | { type: "audio"; utteranceId: string; pcm: Uint8Array; sampleRate: number }
  | { type: "sentenceStart"; utteranceId: string; text?: string }
  | { type: "sentenceEnd"; utteranceId: string; text?: string }
  | { type: "finished"; utteranceId: string; audioBytes: number; textWords?: number; logId?: string }
  | { type: "cancelled"; utteranceId: string }
  | { type: "error"; utteranceId?: string; code: TtsErrorCode; message: string; logId?: string };

export interface TtsBridgeApi {
  getState(): Promise<TtsSettingsView>;
  saveSettings(input: TtsSettingsSaveInput): Promise<TtsSettingsView>;
  openSettings(): Promise<boolean>;
  sendCommand(command: TtsCommand): void;
  onEvent(listener: (event: TtsEvent) => void): () => void;
}

export const TTS_CHANNELS = {
  getState: "tts-settings:get",
  saveSettings: "tts-settings:save",
  openSettings: "tts-settings:open",
  command: "tts:command",
  event: "tts:event",
} as const;

const LEGACY_V2_SPEAKER_MAP: Readonly<Record<string, string>> = {
  zh_female_vv_uranus_bigtts: "multi_female_tuanzi_v3_uranus_bigtts",
  zh_female_xiaohe_uranus_bigtts: "multi_female_xiaohe_taiwan_v3_uranus_bigtts",
  zh_male_m191_uranus_bigtts: "multi_male_m191_v3_uranus_bigtts",
  zh_male_taocheng_uranus_bigtts: "multi_male_taocheng_v3_uranus_bigtts",
};

const LEGACY_V2_DIALECT_MAP: Readonly<Record<string, TtsVolcLanguageCode>> = {
  "": "auto",
  yue: "yue",
  sichuan: "zh-CN-x-sichuan",
  dongbei: "zh-CN-x-dongbei",
  shanghai: "zh-CN-x-shanghai",
  beijing: "zh-CN-x-beijing",
  tianjin: "zh-CN-x-tianjin",
  shaanxi: "zh-CN-x-shaanxi",
  henan: "zh-CN-x-henan",
};

/**
 * 解析并校验 TTS 设置；同时自动将磁盘上旧版 2.0（方舟 Agent Plan / openspeech V2）字段平滑升级为 3.0 配置。
 */
export function parseTtsSettings(value: unknown): TtsSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid TTS settings");
  }
  const root = value as Record<string, unknown>;
  if (!TTS_PROVIDER_IDS.includes(root.activeProviderId as TtsProviderId)) {
    throw new Error("Unsupported TTS provider");
  }
  const providers = root.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    throw new Error("Missing TTS provider settings");
  }
  const volc = (providers as Record<string, unknown>).volcengine;
  if (!volc || typeof volc !== "object" || Array.isArray(volc)) {
    throw new Error("Missing Volcengine TTS settings");
  }
  const v = volc as Record<string, unknown>;

  let endpoint = expectBoundedString(v.endpoint, "endpoint", 1, 1024).trim();
  // 自动将旧版 2.0 端点迁移至 3.0 默认端点
  if (
    endpoint.includes("openspeech.bytedance.com/api/v3/plan/tts") ||
    endpoint.includes("openspeech.bytedance.com/api/v3/tts/bidirection")
  ) {
    endpoint = DEFAULT_VOLC_ENDPOINT;
  }

  let modelId = expectBoundedString(v.modelId, "modelId", 1, 128).trim();
  if (modelId.startsWith("seed-tts-2.0") || modelId.startsWith("seed-icl-2.0")) {
    modelId = DEFAULT_VOLC_MODEL_ID;
  }

  let speaker = expectBoundedString(v.speaker, "speaker", 1, 256).trim();
  if (LEGACY_V2_SPEAKER_MAP[speaker]) {
    speaker = LEGACY_V2_SPEAKER_MAP[speaker];
  } else if (speaker.endsWith("_uranus_bigtts") && !speaker.includes("_v3_")) {
    // Seed-TTS 3.0 不支持 1.0/2.0 音色，遇到非 v3 旧预置音色时平滑回退到默认 3.0 音色
    speaker = DEFAULT_VOLC_SPEAKER;
  }

  let languageCode: TtsVolcLanguageCode = "auto";
  if (v.languageCode !== undefined) {
    if (!TTS_VOLC_LANGUAGE_CODES.includes(v.languageCode as TtsVolcLanguageCode)) {
      throw new Error("Invalid Volcengine languageCode");
    }
    languageCode = v.languageCode as TtsVolcLanguageCode;
  } else if (typeof v.dialect === "string") {
    languageCode = LEGACY_V2_DIALECT_MAP[v.dialect] ?? "auto";
  }

  const defaultContextText = expectBoundedString(
    v.defaultContextText ?? "",
    "defaultContextText",
    0,
    500,
  ).trim();
  const dialectBoost =
    v.dialectBoost === undefined ? false : expectBoolean(v.dialectBoost, "dialectBoost");
  const enableMarkdownFilter =
    v.enableMarkdownFilter === undefined
      ? true
      : expectBoolean(v.enableMarkdownFilter, "enableMarkdownFilter");
  const speechRate = expectRangeInt(v.speechRate, "speechRate", -50, 100);
  const loudnessRate = expectRangeInt(v.loudnessRate, "loudnessRate", -50, 100);
  const pitch = expectRangeInt(v.pitch, "pitch", -12, 12);

  return {
    activeProviderId: root.activeProviderId as TtsProviderId,
    providers: {
      volcengine: {
        endpoint,
        modelId,
        speaker,
        languageCode,
        speechRate,
        loudnessRate,
        pitch,
        defaultContextText,
        dialectBoost,
        enableMarkdownFilter,
      },
    },
  };
}

export function parseTtsSettingsSaveInput(value: unknown): TtsSettingsSaveInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid TTS save payload");
  }
  const raw = value as Record<string, unknown>;
  const settings = parseTtsSettings(raw.settings);
  if (raw.credentials === undefined) return { settings };

  if (!raw.credentials || typeof raw.credentials !== "object" || Array.isArray(raw.credentials)) {
    throw new Error("Invalid TTS credentials payload");
  }
  const credsObj = raw.credentials as Record<string, unknown>;
  if (credsObj.volcengine === undefined) return { settings };

  if (
    !credsObj.volcengine ||
    typeof credsObj.volcengine !== "object" ||
    Array.isArray(credsObj.volcengine)
  ) {
    throw new Error("Invalid Volcengine credentials payload");
  }
  const vc = credsObj.volcengine as Record<string, unknown>;
  const apiKey = optionalSecret(vc.apiKey, "apiKey");

  return {
    settings,
    credentials: {
      volcengine: {
        ...(apiKey !== undefined ? { apiKey } : {}),
      },
    },
  };
}

export function parseTtsCommand(value: unknown): TtsCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid TTS command");
  }
  const cmd = value as Record<string, unknown>;
  switch (cmd.type) {
    case "start": {
      const utteranceId = expectId(cmd.utteranceId, "utteranceId");
      const sessionKey =
        cmd.sessionKey === undefined ? undefined : expectId(cmd.sessionKey, "sessionKey");
      const contextText =
        cmd.contextText === undefined
          ? undefined
          : expectBoundedString(cmd.contextText, "contextText", 0, 500).trim() || undefined;
      return {
        type: "start",
        utteranceId,
        ...(sessionKey ? { sessionKey } : {}),
        ...(contextText ? { contextText } : {}),
      };
    }
    case "delta": {
      const utteranceId = expectId(cmd.utteranceId, "utteranceId");
      const text = expectBoundedString(cmd.text, "text", 0, 50_000);
      return { type: "delta", utteranceId, text };
    }
    case "finish": {
      const utteranceId = expectId(cmd.utteranceId, "utteranceId");
      return { type: "finish", utteranceId };
    }
    case "speak": {
      const utteranceId = expectId(cmd.utteranceId, "utteranceId");
      const text = expectBoundedString(cmd.text, "text", 1, 50_000);
      const sessionKey =
        cmd.sessionKey === undefined ? undefined : expectId(cmd.sessionKey, "sessionKey");
      const contextText =
        cmd.contextText === undefined
          ? undefined
          : expectBoundedString(cmd.contextText, "contextText", 0, 500).trim() || undefined;
      return {
        type: "speak",
        utteranceId,
        text,
        ...(sessionKey ? { sessionKey } : {}),
        ...(contextText ? { contextText } : {}),
      };
    }
    case "cancel": {
      const utteranceId =
        cmd.utteranceId === undefined ? undefined : expectId(cmd.utteranceId, "utteranceId");
      return { type: "cancel", ...(utteranceId ? { utteranceId } : {}) };
    }
    default:
      throw new Error(`Unsupported TTS command type: ${String(cmd.type)}`);
  }
}

function expectId(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${field}`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || [...trimmed].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new Error(`Invalid ${field}`);
  }
  return trimmed;
}

function expectBoundedString(value: unknown, field: string, minLen: number, maxLen: number): string {
  if (typeof value !== "string" || value.length < minLen || value.length > maxLen) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function expectRangeInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid ${field}`);
  }
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) {
    throw new Error(`Out of range ${field}`);
  }
  return rounded;
}

function expectBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function optionalSecret(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 4096) {
    throw new Error(`Invalid ${field}`);
  }
  return value.trim();
}
