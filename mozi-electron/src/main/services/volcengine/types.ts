/**
 * 火山引擎豆包语音合成大模型 3.0（Seed-TTS 3.0 WebSocket）对外契约：
 * 配置、流句柄、回调与错误类型。
 */
import type { Buffer } from "node:buffer";
import type { IncomingMessage } from "node:http";
import type WebSocket from "ws";

/** 输出音频编码格式：实时流式低延迟播放默认使用裸 `pcm`（24kHz 单声道小端 16-bit）。 */
export type VolcengineAudioFormat = "pcm" | "mp3" | "ogg_opus";

/** 输出音频采样率（Hz）：`doubao-seed-tts-3.0` 默认 `24000`（`ogg_opus` 固定为 `48000`）。 */
export type VolcengineSampleRate = 8000 | 16000 | 22050 | 24000 | 32000 | 44100 | 48000;

/** Seed-TTS 3.0 支持的合成语种与方言代码（`language_code`）。 */
export type VolcengineLanguageCode =
  | "auto"
  | "zh"
  | "en"
  | "en-GB"
  | "ja"
  | "ko"
  | "yue"
  | "zh-CN-x-sichuan"
  | "zh-CN-x-dongbei"
  | "zh-CN-x-shanghai"
  | "zh-CN-x-beijing"
  | "zh-CN-x-tianjin"
  | "zh-CN-x-shaanxi"
  | "zh-CN-x-henan"
  | "zh-CN-x-changsha"
  | "zh-CN-x-taiwan"
  | "zh-CN-x-minnan"
  | (string & {});

/** 兼容旧类型别名。 */
export type VolcengineDialect = VolcengineLanguageCode;

/** 语音合成结构化错误码，供上层 UI 区分“引导配密钥 / 停自动播报 / 网络瞬断重试”。 */
export type VolcengineTtsErrorCode =
  | "UNCONFIGURED"
  | "INVALID_ARGUMENT"
  | "AUTH_FAILED"
  | "QUOTA_EXCEEDED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "PROTOCOL_ERROR";

export class VolcengineTtsError extends Error {
  readonly code: VolcengineTtsErrorCode;
  /** 请求关联 ID（`request_id` 或握手响应头 `X-Tt-Logid` / `X-Request-Id`）。 */
  readonly logId?: string;
  /** HTTP 状态码或服务端语义错误码。 */
  readonly serverCode?: number | string;

  constructor(
    code: VolcengineTtsErrorCode,
    message: string,
    options?: { logId?: string; serverCode?: number | string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "VolcengineTtsError";
    this.code = code;
    this.logId = options?.logId;
    this.serverCode = options?.serverCode;
  }
}

/** 把任意异常统一转换为 `VolcengineTtsError`。 */
export function toTtsError(
  error: unknown,
  fallbackCode: VolcengineTtsErrorCode,
): VolcengineTtsError {
  if (error instanceof VolcengineTtsError) return error;
  return new VolcengineTtsError(
    fallbackCode,
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

export interface VolcengineTtsConfig {
  /**
   * WebSocket 服务地址模板，默认：
   * `wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input`
   */
  endpoint?: string;
  /** 模型 ID，默认 `"doubao-seed-tts-3.0"`。 */
  modelId?: string;
  /** 豆包语音控制台 API Key（映射请求头 `X-Api-Key`）。 */
  apiKey?: string;
  /** 默认 3.0 音色 ID（填充至 URL `{voice_id}`），默认 `"multi_female_tuanzi_v3_uranus_bigtts"`。 */
  speaker?: string;
  /** 默认语种或方言代码，默认 `"auto"`。 */
  languageCode?: VolcengineLanguageCode;
  /** 默认输出音频编码，默认 `"pcm"`（16-bit 小端单声道）。 */
  format?: VolcengineAudioFormat;
  /** 默认输出采样率（Hz），默认 `24000`。 */
  sampleRate?: VolcengineSampleRate;
  /** 默认语速：`[-50, 100]`，`0` -> `1.0` 倍速，`-50` -> `0.5` 倍速，`100` -> `2.0` 倍速。 */
  speechRate?: number;
  /** 默认音量：`[-50, 100]`，`0` -> `1.0` 倍音量，`-50` -> `0.5` 倍音量，`100` -> `2.0` 倍音量。 */
  loudnessRate?: number;
  /** 音高偏移：`[-12, 12]` 整数，默认 `0`。 */
  pitch?: number;
  /** 默认表达指令（写入 `voice_settings.instructions`）。 */
  defaultContextText?: string;
  /** 依据 `instructions[0]` 增强方言表现（默认 `false`）。 */
  dialectBoost?: boolean;
  /** 是否开启服务端 Markdown 解析过滤（默认 `true`）。 */
  enableMarkdownFilter?: boolean;
  /** 是否开启文本归一化处理数字/日期（默认 `true`）。 */
  textNormalization?: boolean;
}

export interface VolcengineTtsStreamOptions {
  /** 业务会话键（如聊天会话 ID）：内部自动映射为稳定 UUID 传入 `init.session_id` 保持上下文连贯。 */
  sessionKey?: string;
  /** 单次覆盖 3.0 音色 ID。 */
  speaker?: string;
  /** 单次覆盖模型 ID。 */
  modelId?: string;
  /** 单次覆盖语种或方言代码。 */
  languageCode?: VolcengineLanguageCode;
  /** 单次覆盖音频编码格式。 */
  format?: VolcengineAudioFormat;
  /** 单次覆盖音频采样率。 */
  sampleRate?: VolcengineSampleRate;
  /** 单次覆盖语速 `[-50, 100]`。 */
  speechRate?: number;
  /** 单次覆盖音量 `[-50, 100]`。 */
  loudnessRate?: number;
  /** 单次覆盖音高 `[-12, 12]`。 */
  pitch?: number;
  /** 单次表达指令覆盖（写入 `voice_settings.instructions`）。 */
  contextText?: string;
  /** 单次覆盖方言增强开关。 */
  dialectBoost?: boolean;
  /** 单次覆盖 Markdown 过滤开关。 */
  enableMarkdownFilter?: boolean;
}

export interface VolcengineTtsStreamHandlers {
  /** 服务端返回 `ready` 事件、会话就绪时触发。 */
  onStarted?: (info: { streamId: string; volcSessionId: string; logId?: string }) => void;
  /** 收到 `audio` 事件音频片段时实时触发，输出 Base64 解码后的裸音频字节流。 */
  onAudio: (
    chunk: Uint8Array,
    meta: { streamId: string; format: VolcengineAudioFormat; sampleRate: VolcengineSampleRate },
  ) => void;
  /** 收到 `alignment` 字幕分句事件时触发。 */
  onSentenceStart?: (info: { streamId: string; text?: string }) => void;
  /** 分句结束钩子（保留接口兼容）。 */
  onSentenceEnd?: (info: { streamId: string; text?: string }) => void;
  /** 收到 `TTS_STREAM_FINAL_REASON_CLOSED`（或空文本流短路结算）时触发。 */
  onComplete?: (summary: {
    streamId: string;
    audioBytes: number;
    textWords?: number;
    logId?: string;
  }) => void;
  /** 流被主动调用 `cancel()` 或被新流抢占取消时触发。 */
  onCancel?: (info: { streamId: string }) => void;
  /** 鉴权、配额、网络或协议异常导致当前流终止时触发。 */
  onError?: (error: VolcengineTtsError) => void;
}

export interface VolcengineTtsStream {
  readonly id: string;
  readonly active: boolean;
  write(textDelta: string): void;
  finish(): void;
  cancel(): void;
}

export interface VolcengineTtsDiagnostic {
  level: "info" | "warn" | "error";
  name: string;
  detail: Record<string, unknown>;
}

export interface VolcWebSocketLike {
  readonly readyState: number;
  on(event: "open", listener: () => void): this;
  on(event: "upgrade", listener: (response: IncomingMessage) => void): this;
  on(
    event: "unexpected-response",
    listener: (request: unknown, response: IncomingMessage) => void,
  ): this;
  on(event: "message", listener: (data: WebSocket.RawData, isBinary: boolean) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  send(data: string | Uint8Array, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  removeAllListeners(event?: string): this;
}

export interface VolcengineTtsTimeouts {
  /** 从打开 WebSocket 到收到服务端 `ready` 事件的上限（毫秒）。 */
  connectMs: number;
  /** 发送 `close` 后等待 `TTS_STREAM_FINAL_REASON_CLOSED` 的无进展看门狗时长（收到音频自动续期）。 */
  sessionFinishMs: number;
}

export const DEFAULT_TTS_TIMEOUTS: VolcengineTtsTimeouts = {
  connectMs: 10_000,
  sessionFinishMs: 15_000,
};

export interface VolcengineTtsDependencies {
  createWebSocket?: (url: string, headers: Record<string, string>) => VolcWebSocketLike;
  timeouts?: Partial<VolcengineTtsTimeouts>;
  onDiagnostic?: (diagnostic: VolcengineTtsDiagnostic) => void;
}
