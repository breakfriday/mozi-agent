import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import WebSocket from "ws";

export const DEFAULT_VOLC_REALTIME_ASR_ENDPOINT =
  "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime";
export const DEFAULT_VOLC_REALTIME_ASR_MODEL = "seed-asr-realtime-2.0";

/** 16kHz / 16-bit / mono PCM：1ms = 32 bytes。官方推荐每包 20~100ms（640~3200 bytes）。 */
const MIN_APPEND_PCM_BYTES = 1280; // 40ms
const MAX_APPEND_PCM_BYTES = 3200; // 100ms
const APPEND_FLUSH_INTERVAL_MS = 40;
/** 等待 session.created 期间最多预缓存 10s (320KB) 音频，防止开头丢字或网络卡死导致内存膨胀。 */
const MAX_PREBUFFER_PCM_BYTES = 320_000;
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const WS_OPEN = 1;

export type VolcengineAsrDelayMode = "low" | "medium" | "high";

export type VolcengineAsrErrorCode =
  | "UNCONFIGURED"
  | "INVALID_ARGUMENT"
  | "AUTH_FAILED"
  | "QUOTA_EXCEEDED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "PROTOCOL_ERROR"
  | "SERVER_ERROR";

export class VolcengineAsrError extends Error {
  readonly code: VolcengineAsrErrorCode;
  readonly logId?: string;
  readonly serverCode?: string | number;

  constructor(
    code: VolcengineAsrErrorCode,
    message: string,
    extra: { logId?: string; serverCode?: string | number; cause?: unknown } = {},
  ) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "VolcengineAsrError";
    this.code = code;
    this.logId = extra.logId;
    this.serverCode = extra.serverCode;
  }
}

export interface VolcengineRealtimeAsrConfig {
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly model?: string;
  readonly delay?: VolcengineAsrDelayMode;
  readonly silenceDurationMs?: number;
  readonly initialForcedSpeechDurationMs?: number;
  readonly enableItn?: boolean;
  readonly enablePunc?: boolean;
  readonly enableDdc?: boolean;
  readonly keywords?: readonly string[];
  readonly connectTimeoutMs?: number;
  readonly finishTimeoutMs?: number;
}

export interface VolcengineAsrDiagnostic {
  readonly level: "info" | "warn" | "error";
  readonly name: string;
  readonly detail?: Record<string, unknown>;
}

export interface VolcengineAsrTranscriptUpdate {
  readonly sessionId?: string;
  readonly itemId: string;
  readonly itemText: string;
  readonly isItemCompleted: boolean;
  readonly completedText: string;
  readonly partialText: string;
  readonly combinedText: string;
  readonly audioBytes: number;
  readonly audioDurationMs: number;
  readonly logId?: string;
}

export interface VolcengineAsrCompleteResult {
  readonly sessionId?: string;
  readonly completedText: string;
  readonly combinedText: string;
  readonly audioBytes: number;
  readonly audioDurationMs: number;
  readonly logId?: string;
}

export interface VolcengineRealtimeAsrSessionHandlers {
  onStarted?: (info: { sessionId?: string; logId?: string }) => void;
  onSpeechStarted?: (info: { itemId: string; audioStartMs?: number }) => void;
  onSpeechStopped?: (info: { itemId: string; audioEndMs?: number }) => void;
  onTranscript?: (update: VolcengineAsrTranscriptUpdate) => void;
  onComplete?: (result: VolcengineAsrCompleteResult) => void;
  onCancel?: () => void;
  onError?: (error: VolcengineAsrError) => void;
}

export interface VolcengineRealtimeAsrSession {
  readonly active: boolean;
  writePcm(chunk: Buffer | Uint8Array): void;
  finish(): void;
  cancel(): void;
}

export interface VolcengineAsrWebSocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: "open", listener: () => void): this;
  on(event: "upgrade", listener: (res: IncomingMessage) => void): this;
  on(
    event: "unexpected-response",
    listener: (req: unknown, res: IncomingMessage) => void,
  ): this;
  on(event: "message", listener: (data: WebSocket.RawData, isBinary: boolean) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(event?: string): this;
}

export interface VolcengineRealtimeAsrDependencies {
  createSocket?: (url: string, headers: Record<string, string>) => VolcengineAsrWebSocketLike;
  createId?: () => string;
  onDiagnostic?: (diag: VolcengineAsrDiagnostic) => void;
}

interface TranscriptItemEntry {
  itemId: string;
  text: string;
  completed: boolean;
}

function defaultCreateSocket(
  url: string,
  headers: Record<string, string>,
): VolcengineAsrWebSocketLike {
  return new WebSocket(url, {
    headers,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });
}

function headerValue(res: IncomingMessage, key: string): string | undefined {
  const val = res.headers?.[key.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveRealtimeAsrEndpoint(rawEndpoint?: string): string {
  const raw = rawEndpoint?.trim() || DEFAULT_VOLC_REALTIME_ASR_ENDPOINT;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new VolcengineAsrError("INVALID_ARGUMENT", `无效的语音识别端点 URL：${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new VolcengineAsrError("INVALID_ARGUMENT", "语音识别端点 URL 不允许内嵌凭据。");
  }
  if (parsed.protocol === "wss:") return parsed.href;
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "ws:" && isLoopback) return parsed.href;
  throw new VolcengineAsrError(
    "INVALID_ARGUMENT",
    "语音识别端点仅支持 wss://（本地调试仅允许 ws://127.0.0.1 或 ws://localhost）。",
  );
}

function classifyErrorCode(
  serverCode: string | undefined,
  httpStatus?: number,
): VolcengineAsrErrorCode {
  if (httpStatus === 401 || httpStatus === 403) return "AUTH_FAILED";
  if (httpStatus === 429) return "QUOTA_EXCEEDED";
  if (!serverCode) return "SERVER_ERROR";
  const lower = serverCode.toLowerCase();
  if (lower.includes("auth") || lower.includes("permission") || lower.includes("unauthorized") || lower.includes("apikey")) {
    return "AUTH_FAILED";
  }
  if (lower.includes("quota") || lower.includes("rate_limit") || lower.includes("limit")) {
    return "QUOTA_EXCEEDED";
  }
  if (lower.includes("invalid") || lower.includes("param")) {
    return "INVALID_ARGUMENT";
  }
  return "SERVER_ERROR";
}

function rawDataToUtf8(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

class ActiveRealtimeAsrSession implements VolcengineRealtimeAsrSession {
  private socket?: VolcengineAsrWebSocketLike;
  private state: "connecting" | "ready" | "finishing" | "settled" = "connecting";
  private connectTimer?: ReturnType<typeof setTimeout>;
  private finishTimer?: ReturnType<typeof setTimeout>;
  private flushTimer?: ReturnType<typeof setInterval>;

  private sessionId?: string;
  private logId?: string;
  private finishRequestedBeforeReady = false;

  /** 尚未发送的 PCM 字节缓冲（包含等待 session.created 期间预缓存的数据）。 */
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  private totalAudioBytes = 0;
  private audioDurationMs = 0;

  private readonly items: TranscriptItemEntry[] = [];
  private readonly itemMap = new Map<string, TranscriptItemEntry>();

  constructor(
    private readonly config: Required<
      Pick<
        VolcengineRealtimeAsrConfig,
        | "endpoint"
        | "model"
        | "delay"
        | "silenceDurationMs"
        | "enableItn"
        | "enablePunc"
        | "enableDdc"
        | "connectTimeoutMs"
        | "finishTimeoutMs"
      >
    > & {
      apiKey: string;
      initialForcedSpeechDurationMs?: number;
      keywords?: readonly string[];
    },
    private readonly handlers: VolcengineRealtimeAsrSessionHandlers,
    private readonly deps: Required<Pick<VolcengineRealtimeAsrDependencies, "createSocket" | "createId">> &
      Pick<VolcengineRealtimeAsrDependencies, "onDiagnostic">,
  ) {}

  get active(): boolean {
    return this.state !== "settled";
  }

  start(): void {
    let socket: VolcengineAsrWebSocketLike;
    try {
      socket = this.deps.createSocket(this.config.endpoint, {
        "X-Api-Key": this.config.apiKey,
      });
    } catch (err) {
      this.fail(
        new VolcengineAsrError(
          "NETWORK_ERROR",
          `创建实时语音识别 WebSocket 失败：${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        ),
      );
      return;
    }

    this.socket = socket;
    this.connectTimer = setTimeout(() => {
      this.fail(
        new VolcengineAsrError("TIMEOUT", "连接豆包实时语音识别服务超时，请检查网络或 API Key。", {
          logId: this.logId,
        }),
      );
    }, this.config.connectTimeoutMs);

    socket.on("upgrade", (res) => {
      this.logId = headerValue(res, "x-tt-logid");
    });

    socket.on("unexpected-response", (_req, res) => {
      this.handleHandshakeRejected(res);
    });

    socket.on("open", () => {
      if (this.state !== "connecting") return;
      this.sendJson({
        type: "session.create",
        event_id: this.nextEventId("create"),
        session: {
          type: "transcription",
          audio: {
            input: {
              format: {
                type: "pcm",
                rate: 16000,
              },
              transcription: {
                model: this.config.model,
                delay: this.config.delay,
                ...(this.config.keywords && this.config.keywords.length > 0
                  ? { keywords: [...this.config.keywords] }
                  : {}),
              },
              turn_detection: {
                type: "server_vad",
                silence_duration_ms: this.config.silenceDurationMs,
                ...(this.config.initialForcedSpeechDurationMs !== undefined
                  ? { initial_forced_speech_duration_ms: this.config.initialForcedSpeechDurationMs }
                  : {}),
              },
            },
          },
          extension: {
            request: {
              enable_itn: this.config.enableItn,
              enable_punc: this.config.enablePunc,
              enable_ddc: this.config.enableDdc,
            },
          },
        },
      });
    });

    socket.on("message", (raw) => {
      this.handleServerMessage(raw);
    });

    socket.on("error", (err) => {
      if (this.state === "settled") return;
      this.fail(
        new VolcengineAsrError("NETWORK_ERROR", `语音识别连接网络错误：${err.message}`, {
          logId: this.logId,
          cause: err,
        }),
      );
    });

    socket.on("close", (code, reason) => {
      if (this.state === "settled") return;
      if (this.state === "finishing" && code === 1000) {
        this.completeNow();
        return;
      }
      const reasonText = reason?.length ? ` (${reason.toString("utf8")})` : "";
      this.fail(
        new VolcengineAsrError(
          "NETWORK_ERROR",
          `语音识别连接意外断开 (code=${code})${reasonText}`,
          { logId: this.logId, serverCode: code },
        ),
      );
    });
  }

  writePcm(chunk: Buffer | Uint8Array): void {
    if (this.state !== "connecting" && this.state !== "ready") return;
    if (this.finishRequestedBeforeReady) return;
    if (chunk.byteLength === 0) return;

    const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.totalAudioBytes += buf.byteLength;

    if (this.state === "connecting") {
      // 建连与等待 session.created 期间缓存开头音频，超出上限时丢弃最早数据但保证偶数字节对齐
      this.pendingChunks.push(buf);
      this.pendingBytes += buf.byteLength;
      if (this.pendingBytes > MAX_PREBUFFER_PCM_BYTES) {
        const merged = this.consumeAllPendingBuffer();
        const keepBytes = MAX_PREBUFFER_PCM_BYTES & ~1;
        const sliced = merged.subarray(merged.byteLength - keepBytes);
        this.pendingChunks = [sliced];
        this.pendingBytes = sliced.byteLength;
        this.emitDiagnostic("warn", "volc.asr.prebuffer_overflow", {
          droppedBytes: merged.byteLength - sliced.byteLength,
        });
      }
      return;
    }

    this.pendingChunks.push(buf);
    this.pendingBytes += buf.byteLength;
    this.flushReadyChunks(false);
  }

  finish(): void {
    if (this.state === "settled" || this.state === "finishing") return;

    if (this.state === "connecting") {
      // 若尚未收到任何音频就已停止，直接安静取消关闭，避免发起空会话
      if (this.totalAudioBytes === 0) {
        this.completeNow();
        return;
      }
      this.finishRequestedBeforeReady = true;
      return;
    }

    this.enterFinishing();
  }

  cancel(): void {
    if (this.state === "settled") return;
    this.cleanup(false);
    this.handlers.onCancel?.();
  }

  private enterFinishing(): void {
    if (this.state !== "ready") return;
    this.state = "finishing";
    this.stopFlushTimer();

    // 把剩余所有偶数字节尾包发出，然后发送 session.close
    this.flushReadyChunks(true);
    this.sendJson({
      type: "session.close",
      event_id: this.nextEventId("close"),
    });

    this.finishTimer = setTimeout(() => {
      if (this.state === "finishing") {
        this.emitDiagnostic("warn", "volc.asr.finish_timeout", {
          sessionId: this.sessionId,
          logId: this.logId,
        });
        this.completeNow();
      }
    }, this.config.finishTimeoutMs);
  }

  private startFlushTimer(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.state === "ready" && this.pendingBytes >= 2) {
        this.flushReadyChunks(true);
      }
    }, APPEND_FLUSH_INTERVAL_MS);
  }

  private stopFlushTimer(): void {
    if (!this.flushTimer) return;
    clearInterval(this.flushTimer);
    this.flushTimer = undefined;
  }

  private consumeAllPendingBuffer(): Buffer {
    if (this.pendingChunks.length === 0) return Buffer.alloc(0);
    const merged =
      this.pendingChunks.length === 1 ? this.pendingChunks[0] : Buffer.concat(this.pendingChunks, this.pendingBytes);
    this.pendingChunks = [];
    this.pendingBytes = 0;
    return merged;
  }

  /**
   * 发送已累积的 PCM 帧：
   * - `forceRemainder = false`: 仅发送达到 `MIN_APPEND_PCM_BYTES` 的完整分片，末尾不足部分留待下次或定时冲刷；
   * - `forceRemainder = true`: 发送全部偶数字节（若奇数字节，保留最后 1B 对齐采样点）。
   */
  private flushReadyChunks(forceRemainder: boolean): void {
    if (this.pendingBytes < (forceRemainder ? 2 : MIN_APPEND_PCM_BYTES)) return;

    const merged = this.consumeAllPendingBuffer();
    const evenLength = merged.byteLength & ~1;
    const oddTail = merged.byteLength > evenLength ? merged.subarray(evenLength) : undefined;

    let offset = 0;
    while (evenLength - offset >= MAX_APPEND_PCM_BYTES) {
      const slice = merged.subarray(offset, offset + MAX_APPEND_PCM_BYTES);
      this.sendAudioSlice(slice);
      offset += MAX_APPEND_PCM_BYTES;
    }

    const rem = evenLength - offset;
    if (rem > 0) {
      if (forceRemainder || rem >= MIN_APPEND_PCM_BYTES) {
        this.sendAudioSlice(merged.subarray(offset, evenLength));
        offset = evenLength;
      }
    }

    const leftoverParts: Buffer[] = [];
    if (offset < evenLength) {
      leftoverParts.push(merged.subarray(offset, evenLength));
    }
    if (oddTail && oddTail.byteLength > 0) {
      leftoverParts.push(oddTail);
    }
    if (leftoverParts.length > 0) {
      const rest = leftoverParts.length === 1 ? leftoverParts[0] : Buffer.concat(leftoverParts);
      this.pendingChunks = [rest];
      this.pendingBytes = rest.byteLength;
    }
  }

  private sendAudioSlice(pcmSlice: Buffer): void {
    if (pcmSlice.byteLength === 0) return;
    this.sendJson({
      type: "input_audio_buffer.append",
      event_id: this.nextEventId("aud"),
      audio: pcmSlice.toString("base64"),
    });
  }

  private handleHandshakeRejected(res: IncomingMessage): void {
    const status = res.statusCode ?? 0;
    const logId = headerValue(res, "x-tt-logid") ?? this.logId;
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    res.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8").trim();
      const detail = body ? ` (${body.slice(0, 240)})` : "";
      const code = classifyErrorCode(undefined, status);
      const hint =
        code === "AUTH_FAILED"
          ? "豆包语音 API Key 鉴权失败或未在「豆包语音控制台」开通流式语音识别 2.0 服务"
          : `实时语音识别握手失败 HTTP ${status}`;
      this.fail(
        new VolcengineAsrError(code, `${hint}${detail}`, {
          logId,
          serverCode: status,
        }),
      );
    });
  }

  private handleServerMessage(raw: WebSocket.RawData): void {
    if (this.state === "settled") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToUtf8(raw));
    } catch (err) {
      this.fail(
        new VolcengineAsrError("PROTOCOL_ERROR", "无法解析语音识别服务端 JSON 响应。", {
          logId: this.logId,
          cause: err,
        }),
      );
      return;
    }

    if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
      this.emitDiagnostic("warn", "volc.asr.unexpected_event", { payload: parsed });
      return;
    }

    this.extractUsageDuration(parsed);

    switch (parsed.type) {
      case "session.created": {
        if (this.state !== "connecting") return;
        clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        if (isPlainObject(parsed.session) && typeof parsed.session.id === "string") {
          this.sessionId = parsed.session.id;
        }
        this.state = "ready";
        this.emitDiagnostic("info", "volc.asr.session_created", {
          sessionId: this.sessionId,
          logId: this.logId,
        });
        this.handlers.onStarted?.({ sessionId: this.sessionId, logId: this.logId });

        if (this.finishRequestedBeforeReady) {
          this.enterFinishing();
        } else {
          this.flushReadyChunks(false);
          this.startFlushTimer();
        }
        return;
      }

      case "input_audio_buffer.speech_started": {
        const itemId = typeof parsed.item_id === "string" ? parsed.item_id : "";
        if (itemId) {
          this.ensureItem(itemId);
          this.handlers.onSpeechStarted?.({
            itemId,
            audioStartMs:
              typeof parsed.audio_start_ms === "number" ? parsed.audio_start_ms : undefined,
          });
        }
        return;
      }

      case "input_audio_buffer.speech_stopped": {
        const itemId = typeof parsed.item_id === "string" ? parsed.item_id : "";
        if (itemId) {
          this.handlers.onSpeechStopped?.({
            itemId,
            audioEndMs: typeof parsed.audio_end_ms === "number" ? parsed.audio_end_ms : undefined,
          });
        }
        return;
      }

      case "conversation.item.added": {
        const item = isPlainObject(parsed.item) ? parsed.item : undefined;
        const itemId = item && typeof item.id === "string" ? item.id : "";
        const prevId =
          typeof parsed.previous_item_id === "string" ? parsed.previous_item_id : undefined;
        if (itemId) {
          this.ensureItem(itemId, prevId);
        }
        return;
      }

      case "conversation.item.input_audio_transcription.partial": {
        const itemId = typeof parsed.item_id === "string" ? parsed.item_id : "default";
        const text = typeof parsed.partial_transcript === "string" ? parsed.partial_transcript : "";
        const entry = this.ensureItem(itemId);
        if (!entry.completed) {
          entry.text = text;
          this.emitTranscriptUpdate(entry, false);
        }
        return;
      }

      case "conversation.item.input_audio_transcription.completed": {
        const itemId = typeof parsed.item_id === "string" ? parsed.item_id : "default";
        const text = typeof parsed.transcript === "string" ? parsed.transcript : "";
        const entry = this.ensureItem(itemId);
        entry.text = text;
        entry.completed = true;
        this.emitTranscriptUpdate(entry, true);
        return;
      }

      case "session.closed": {
        this.emitDiagnostic("info", "volc.asr.session_closed", {
          sessionId: this.sessionId,
          logId: this.logId,
        });
        this.completeNow();
        return;
      }

      case "session.failed": {
        const errObj = isPlainObject(parsed.error) ? parsed.error : {};
        const serverCode = typeof errObj.code === "string" ? errObj.code : undefined;
        const msg =
          typeof errObj.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : "实时语音识别会话失败。";
        this.fail(
          new VolcengineAsrError(classifyErrorCode(serverCode), msg, {
            logId: this.logId,
            serverCode,
          }),
        );
        return;
      }

      case "error": {
        const errObj = isPlainObject(parsed.error) ? parsed.error : {};
        const serverCode = typeof errObj.code === "string" ? errObj.code : undefined;
        const msg =
          typeof errObj.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : "语音识别请求被服务端拒绝。";
        this.emitDiagnostic("warn", "volc.asr.request_error", {
          code: serverCode,
          message: msg,
          logId: this.logId,
        });
        // 若仍在建连等待 session.created 阶段即报错，说明 session.create 被拒，直接终止会话
        if (this.state === "connecting") {
          this.fail(
            new VolcengineAsrError(classifyErrorCode(serverCode), msg, {
              logId: this.logId,
              serverCode,
            }),
          );
        }
        return;
      }

      default:
        // input_audio_buffer.committed / conversation.item.done 等中间事件无需额外动作
        return;
    }
  }

  private extractUsageDuration(payload: Record<string, unknown>): void {
    if (!isPlainObject(payload.usage)) return;
    const ms = payload.usage.audio_duration_ms;
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
      this.audioDurationMs = Math.max(this.audioDurationMs, Math.floor(ms));
    }
  }

  private ensureItem(itemId: string, previousItemId?: string): TranscriptItemEntry {
    const existing = this.itemMap.get(itemId);
    if (existing) return existing;

    const entry: TranscriptItemEntry = {
      itemId,
      text: "",
      completed: false,
    };
    this.itemMap.set(itemId, entry);

    if (previousItemId) {
      const prevIdx = this.items.findIndex((it) => it.itemId === previousItemId);
      if (prevIdx >= 0) {
        this.items.splice(prevIdx + 1, 0, entry);
        return entry;
      }
    }
    this.items.push(entry);
    return entry;
  }

  private computeAggregatedText(): {
    completedText: string;
    partialText: string;
    combinedText: string;
  } {
    const completedParts: string[] = [];
    const partialParts: string[] = [];
    const allParts: string[] = [];

    for (const item of this.items) {
      if (!item.text) continue;
      allParts.push(item.text);
      if (item.completed) {
        completedParts.push(item.text);
      } else {
        partialParts.push(item.text);
      }
    }

    return {
      completedText: completedParts.join(""),
      partialText: partialParts.join(""),
      combinedText: allParts.join(""),
    };
  }

  private emitTranscriptUpdate(entry: TranscriptItemEntry, isItemCompleted: boolean): void {
    const agg = this.computeAggregatedText();
    this.handlers.onTranscript?.({
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      itemId: entry.itemId,
      itemText: entry.text,
      isItemCompleted,
      completedText: agg.completedText,
      partialText: agg.partialText,
      combinedText: agg.combinedText,
      audioBytes: this.totalAudioBytes,
      audioDurationMs: this.audioDurationMs,
      ...(this.logId ? { logId: this.logId } : {}),
    });
  }

  private completeNow(): void {
    if (this.state === "settled") return;
    const agg = this.computeAggregatedText();
    this.cleanup(true);
    this.handlers.onComplete?.({
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      completedText: agg.completedText,
      combinedText: agg.combinedText,
      audioBytes: this.totalAudioBytes,
      audioDurationMs: this.audioDurationMs,
      ...(this.logId ? { logId: this.logId } : {}),
    });
  }

  private fail(error: VolcengineAsrError): void {
    if (this.state === "settled") return;
    this.emitDiagnostic("error", "volc.asr.failed", {
      code: error.code,
      message: error.message,
      logId: error.logId,
      serverCode: error.serverCode,
    });
    this.cleanup(false);
    this.handlers.onError?.(error);
  }

  private sendJson(payload: Record<string, unknown>): void {
    const sock = this.socket;
    if (!sock || this.state === "settled" || sock.readyState !== WS_OPEN) return;
    try {
      sock.send(JSON.stringify(payload), (err) => {
        if (err && this.state !== "settled") {
          this.fail(
            new VolcengineAsrError("NETWORK_ERROR", `发送语音识别事件失败：${err.message}`, {
              logId: this.logId,
              cause: err,
            }),
          );
        }
      });
    } catch (err) {
      this.fail(
        new VolcengineAsrError(
          "NETWORK_ERROR",
          `发送语音识别事件异常：${err instanceof Error ? err.message : String(err)}`,
          { logId: this.logId, cause: err },
        ),
      );
    }
  }

  private cleanup(gracefulClose: boolean): void {
    this.state = "settled";
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    clearTimeout(this.finishTimer);
    this.finishTimer = undefined;
    this.stopFlushTimer();
    this.pendingChunks = [];
    this.pendingBytes = 0;

    const sock = this.socket;
    this.socket = undefined;
    if (!sock) return;
    try {
      sock.removeAllListeners();
      // 防止底层异步残余 error 事件触发 Unhandled 'error' event 崩溃主进程
      sock.on("error", () => {});
    } catch {
      // Ignore listener detach errors.
    }
    try {
      if (gracefulClose && sock.readyState === WS_OPEN) {
        sock.close(1000);
      } else if (typeof sock.terminate === "function") {
        sock.terminate();
      } else {
        sock.close();
      }
    } catch {
      // Ignore socket close errors.
    }
  }

  private nextEventId(prefix: string): string {
    return `evt_${prefix}_${this.deps.createId().slice(0, 8)}`;
  }

  private emitDiagnostic(
    level: VolcengineAsrDiagnostic["level"],
    name: string,
    detail?: Record<string, unknown>,
  ): void {
    this.deps.onDiagnostic?.({ level, name, detail });
  }
}

const INACTIVE_SESSION: VolcengineRealtimeAsrSession = {
  active: false,
  writePcm: () => {},
  finish: () => {},
  cancel: () => {},
};

export class VolcengineRealtimeAsrService {
  private config: VolcengineRealtimeAsrConfig;
  private activeSession?: ActiveRealtimeAsrSession;
  private readonly createSocket: (
    url: string,
    headers: Record<string, string>,
  ) => VolcengineAsrWebSocketLike;
  private readonly createId: () => string;
  private readonly onDiagnostic?: (diag: VolcengineAsrDiagnostic) => void;

  constructor(
    initialConfig: VolcengineRealtimeAsrConfig = {},
    deps: VolcengineRealtimeAsrDependencies = {},
  ) {
    this.config = { ...initialConfig };
    this.createSocket = deps.createSocket ?? defaultCreateSocket;
    this.createId = deps.createId ?? (() => randomUUID());
    this.onDiagnostic = deps.onDiagnostic;
  }

  configure(nextConfig: VolcengineRealtimeAsrConfig): void {
    this.config = { ...nextConfig };
  }

  startSession(
    handlers: VolcengineRealtimeAsrSessionHandlers = {},
    overrides: Partial<VolcengineRealtimeAsrConfig> = {},
  ): VolcengineRealtimeAsrSession {
    const merged: VolcengineRealtimeAsrConfig = { ...this.config, ...overrides };

    let endpoint: string;
    try {
      endpoint = resolveRealtimeAsrEndpoint(merged.endpoint);
    } catch (err) {
      const asrErr =
        err instanceof VolcengineAsrError
          ? err
          : new VolcengineAsrError("INVALID_ARGUMENT", String(err));
      handlers.onError?.(asrErr);
      return INACTIVE_SESSION;
    }

    const apiKey = merged.apiKey?.trim() ?? "";
    if (!apiKey) {
      handlers.onError?.(
        new VolcengineAsrError(
          "UNCONFIGURED",
          "尚未配置豆包语音 API Key，请在「互联服务配置」中填写豆包语音控制台 API Key。",
        ),
      );
      return INACTIVE_SESSION;
    }

    if (this.activeSession?.active) {
      this.activeSession.cancel();
      this.activeSession = undefined;
    }

    const session = new ActiveRealtimeAsrSession(
      {
        apiKey,
        endpoint,
        model: merged.model?.trim() || DEFAULT_VOLC_REALTIME_ASR_MODEL,
        delay: merged.delay ?? "medium",
        silenceDurationMs: merged.silenceDurationMs ?? 800,
        ...(merged.initialForcedSpeechDurationMs !== undefined
          ? { initialForcedSpeechDurationMs: merged.initialForcedSpeechDurationMs }
          : {}),
        enableItn: merged.enableItn ?? true,
        enablePunc: merged.enablePunc ?? true,
        enableDdc: merged.enableDdc ?? true,
        ...(merged.keywords ? { keywords: merged.keywords } : {}),
        connectTimeoutMs: merged.connectTimeoutMs ?? 10_000,
        finishTimeoutMs: merged.finishTimeoutMs ?? 5_000,
      },
      {
        ...handlers,
        onComplete: (res) => {
          if (this.activeSession === session) this.activeSession = undefined;
          handlers.onComplete?.(res);
        },
        onCancel: () => {
          if (this.activeSession === session) this.activeSession = undefined;
          handlers.onCancel?.();
        },
        onError: (err) => {
          if (this.activeSession === session) this.activeSession = undefined;
          handlers.onError?.(err);
        },
      },
      {
        createSocket: this.createSocket,
        createId: this.createId,
        onDiagnostic: this.onDiagnostic,
      },
    );

    this.activeSession = session;
    session.start();
    return session;
  }

  dispose(): void {
    if (this.activeSession?.active) {
      this.activeSession.cancel();
      this.activeSession = undefined;
    }
  }
}
