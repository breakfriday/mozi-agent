/**
 * Seed-TTS 3.0（豆包语音合成大模型 3.0）双向流式 WebSocket 纯函数负载构造与错误分类。
 */
import {
  VolcengineTtsError,
  type VolcengineAudioFormat,
  type VolcengineSampleRate,
  type VolcengineTtsConfig,
  type VolcengineTtsErrorCode,
  type VolcengineTtsStreamOptions,
} from "./types";

export const DEFAULT_SEED_TTS3_ENDPOINT =
  "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input";
export const DEFAULT_SEED_TTS3_MODEL = "doubao-seed-tts-3.0";
export const DEFAULT_SEED_TTS3_SPEAKER = "multi_female_tuanzi_v3_uranus_bigtts";

/** 单条 `text` 事件最大 Unicode 码点数（官方文档上限 10000 字符，按 4000 码点安全切分不截断代理对）。 */
export const MAX_TEXT_CHUNK_CHARS = 4_000;
/** 等待 `ready` 期间允许暂存的最大 UTF-16 代码单元数。 */
export const MAX_BUFFERED_TEXT_CHARS = 100_000;

export interface ResolvedSeedTts3SessionParams {
  readonly url: string;
  readonly apiKey: string;
  readonly format: VolcengineAudioFormat;
  readonly sampleRate: VolcengineSampleRate;
  readonly initEvent: Record<string, unknown>;
}

function clampInt(val: number | undefined, min: number, max: number, fallback: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.round(val)));
}

function rateToMultiplier(rate: number | undefined): number {
  const clamped = clampInt(rate, -50, 100, 0);
  const ratio = 1 + clamped / 100;
  return Number(Math.min(2.0, Math.max(0.5, ratio)).toFixed(2));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveSeedTts3Endpoint(rawEndpoint: string | undefined, speaker: string): string {
  const cleanSpeaker = speaker.trim();
  if (!cleanSpeaker || [...cleanSpeaker].some((ch) => ch.charCodeAt(0) <= 32)) {
    throw new VolcengineTtsError("INVALID_ARGUMENT", "发音人音色 ID (voice_id) 不能为空或包含空白字符。");
  }
  const encodedVoice = encodeURIComponent(cleanSpeaker);

  const template = rawEndpoint?.trim() || DEFAULT_SEED_TTS3_ENDPOINT;
  const hadPlaceholder = template.includes("{voice_id}");
  const replaced = hadPlaceholder ? template.replaceAll("{voice_id}", encodedVoice) : template;

  let parsed: URL;
  try {
    parsed = new URL(replaced);
  } catch {
    throw new VolcengineTtsError("INVALID_ARGUMENT", `无效的语音合成端点 URL：${template}`);
  }

  if (parsed.username || parsed.password) {
    throw new VolcengineTtsError("INVALID_ARGUMENT", "语音合成端点 URL 不允许内嵌凭据。");
  }

  const isSecure = parsed.protocol === "wss:";
  const isLoopback =
    parsed.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (!isSecure && !isLoopback) {
    throw new VolcengineTtsError(
      "INVALID_ARGUMENT",
      "语音合成端点仅支持 wss://（本地调试仅允许 ws://127.0.0.1 或 ws://localhost）。",
    );
  }

  if (!hadPlaceholder) {
    if (!parsed.pathname || parsed.pathname === "/") {
      parsed.pathname = `/api/v3/text-to-speech/${encodedVoice}/streaming-input`;
    } else {
      parsed.pathname = parsed.pathname.replace(
        /^(\/api\/v3\/text-to-speech\/)[^/]+(\/streaming-input\/?)$/,
        `$1${encodedVoice}$2`,
      );
    }
  }

  return parsed.href;
}

export function buildSeedTts3SessionParams(
  config: VolcengineTtsConfig,
  options: VolcengineTtsStreamOptions = {},
  sessionId?: string,
): ResolvedSeedTts3SessionParams {
  const apiKey = config.apiKey?.trim() ?? "";
  if (!apiKey) {
    throw new VolcengineTtsError(
      "UNCONFIGURED",
      "尚未配置豆包语音控制台 API Key，请先在语音设置中填写密钥。",
    );
  }

  const speaker = (options.speaker ?? config.speaker ?? DEFAULT_SEED_TTS3_SPEAKER).trim();
  const url = resolveSeedTts3Endpoint(config.endpoint, speaker);

  const format: VolcengineAudioFormat = options.format ?? config.format ?? "pcm";
  const sampleRate: VolcengineSampleRate = options.sampleRate ?? config.sampleRate ?? 24000;
  if (format === "ogg_opus" && sampleRate !== 48000) {
    throw new VolcengineTtsError("INVALID_ARGUMENT", "ogg_opus 音频格式固定要求 48000Hz 采样率。");
  }

  const modelId = (options.modelId ?? config.modelId ?? DEFAULT_SEED_TTS3_MODEL).trim() || DEFAULT_SEED_TTS3_MODEL;
  const languageCode = (options.languageCode ?? config.languageCode ?? "auto").trim() || "auto";
  const speed = rateToMultiplier(options.speechRate ?? config.speechRate);
  const volume = rateToMultiplier(options.loudnessRate ?? config.loudnessRate);
  const pitch = clampInt(options.pitch ?? config.pitch, -12, 12, 0);
  const instruction = (options.contextText ?? config.defaultContextText)?.trim();
  const dialectBoost = options.dialectBoost ?? config.dialectBoost ?? false;
  const enableMarkdownFilter =
    options.enableMarkdownFilter ?? config.enableMarkdownFilter ?? true;
  const textNormalization = config.textNormalization ?? true;

  // 官方文档要求：pcm 省略 bit_rate 字段；仅 mp3 与 ogg_opus 传 bit_rate
  const outputFormat: Record<string, unknown> = {
    format,
    sample_rate: sampleRate,
    ...(format === "mp3" || format === "ogg_opus" ? { bit_rate: 64000 } : {}),
  };

  const voiceSettings: Record<string, unknown> = {
    speed,
    volume,
    pitch,
    ...(instruction ? { instructions: [instruction] } : {}),
    ...(instruction && dialectBoost ? { dialect_boost: true } : {}),
  };

  const initEvent: Record<string, unknown> = {
    event: "init",
    ...(sessionId ? { session_id: sessionId } : {}),
    model_id: modelId,
    language_code: languageCode,
    output_format: outputFormat,
    voice_settings: voiceSettings,
    text_normalization: textNormalization,
    enable_markdown_filter: enableMarkdownFilter,
    enable_subtitle: false,
  };

  return {
    url,
    apiKey,
    format,
    sampleRate,
    initEvent,
  };
}

/** 按 Unicode 码点切分长文本，确保不会把 Emoji 代理对从中间劈开。 */
export function splitTextByCodePoints(text: string, maxCodePoints = MAX_TEXT_CHUNK_CHARS): string[] {
  if (!text) return [];
  const cps = Array.from(text);
  if (cps.length <= maxCodePoints) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < cps.length; i += maxCodePoints) {
    chunks.push(cps.slice(i, i + maxCodePoints).join(""));
  }
  return chunks;
}

export function classifySeedTts3Error(
  rawPayload: unknown,
  httpStatus?: number,
  fallbackLogId?: string,
): VolcengineTtsError {
  let errType = "";
  let errCode = "";
  let errMsg = "";
  let param = "";
  let reqId = fallbackLogId;

  if (isPlainObject(rawPayload)) {
    const errObj = isPlainObject(rawPayload.error) ? rawPayload.error : rawPayload;
    if (typeof errObj.type === "string") errType = errObj.type.trim();
    if (typeof errObj.code === "string") errCode = errObj.code.trim();
    if (typeof errObj.message === "string") errMsg = errObj.message.trim();
    if (typeof errObj.param === "string" && errObj.param.trim()) param = errObj.param.trim();
    if (typeof errObj.request_id === "string" && errObj.request_id.trim()) {
      reqId = errObj.request_id.trim();
    }
  } else if (typeof rawPayload === "string" && rawPayload.trim()) {
    errMsg = rawPayload.trim();
  }

  let mappedCode: VolcengineTtsErrorCode = "PROTOCOL_ERROR";
  if (
    errType === "authentication_error" ||
    errType === "authorization_error" ||
    httpStatus === 401 ||
    httpStatus === 403
  ) {
    mappedCode = "AUTH_FAILED";
  } else if (
    errType === "payment_required" ||
    errType === "rate_limit_error" ||
    httpStatus === 402 ||
    httpStatus === 429
  ) {
    mappedCode = "QUOTA_EXCEEDED";
  } else if (
    errType === "validation_error" ||
    errType === "invalid_request" ||
    errType === "not_found" ||
    httpStatus === 400 ||
    httpStatus === 404
  ) {
    mappedCode = "INVALID_ARGUMENT";
  } else if (errType === "internal_error" || (httpStatus !== undefined && httpStatus >= 500)) {
    mappedCode = "NETWORK_ERROR";
  } else if (httpStatus !== undefined) {
    mappedCode = "NETWORK_ERROR";
  }

  const parts: string[] = [];
  if (errMsg) {
    parts.push(errMsg);
  } else if (httpStatus) {
    parts.push(`豆包语音 3.0 服务握手失败 HTTP ${httpStatus}`);
  } else {
    parts.push("豆包语音 3.0 合成请求失败");
  }
  if (errCode) parts.push(`(code=${errCode}${param ? `, param=${param}` : ""})`);

  return new VolcengineTtsError(mappedCode, parts.join(" "), {
    logId: reqId,
    serverCode: errCode || httpStatus,
  });
}
