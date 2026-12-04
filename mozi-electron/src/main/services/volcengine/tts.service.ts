/**
 * 火山引擎豆包语音合成大模型 3.0（Seed-TTS 3.0 WebSocket）服务门面。
 *
 * 协议文档：https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-websocket
 * 端点模板：wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input
 * 交互流程：open -> send("init") -> wait("ready") -> send("text")* -> send("close") -> wait("final: TTS_STREAM_FINAL_REASON_CLOSED")
 */
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import {
  buildSeedTts3SessionParams,
  classifySeedTts3Error,
  MAX_BUFFERED_TEXT_CHARS,
  MAX_TEXT_CHUNK_CHARS,
  splitTextByCodePoints,
  type ResolvedSeedTts3SessionParams,
} from "./payload";
import {
  DEFAULT_TTS_TIMEOUTS,
  toTtsError,
  VolcengineTtsError,
  type VolcengineTtsConfig,
  type VolcengineTtsDependencies,
  type VolcengineTtsDiagnostic,
  type VolcengineTtsStream,
  type VolcengineTtsStreamHandlers,
  type VolcengineTtsStreamOptions,
  type VolcengineTtsTimeouts,
  type VolcWebSocketLike,
} from "./types";

const MAX_WS_PAYLOAD_BYTES = 10 * 1024 * 1024;
const MAX_SESSION_KEYS = 128;
const WS_OPEN = 1;

function createDefaultWebSocket(url: string, headers: Record<string, string>): VolcWebSocketLike {
  return new WebSocket(url, {
    headers,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  }) as unknown as VolcWebSocketLike;
}

function headerValue(res: IncomingMessage, key: string): string | undefined {
  const val = res.headers?.[key.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function rawDataToUtf8(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class ActiveSeedTts3Stream {
  private phase: "awaiting_text" | "connecting" | "streaming" | "closing" | "settled" =
    "awaiting_text";
  private socket?: VolcWebSocketLike;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private finishTimer?: ReturnType<typeof setTimeout>;

  private pendingTexts: string[] = [];
  private pendingChars = 0;
  private finishRequested = false;

  private audioBytes = 0;
  private sentCodePoints = 0;
  private volcSessionId: string;
  private logId?: string;

  constructor(
    readonly id: string,
    private readonly params: ResolvedSeedTts3SessionParams,
    private readonly handlers: VolcengineTtsStreamHandlers,
    private readonly timeouts: VolcengineTtsTimeouts,
    private readonly createSocket: (url: string, headers: Record<string, string>) => VolcWebSocketLike,
    private readonly onDiagnostic?: (diag: VolcengineTtsDiagnostic) => void,
    private readonly onSettled?: (stream: ActiveSeedTts3Stream) => void,
  ) {
    const initSid = params.initEvent.session_id;
    this.volcSessionId = typeof initSid === "string" && initSid ? initSid : randomUUID();
  }

  get active(): boolean {
    return this.phase !== "settled";
  }

  write(textDelta: string): void {
    if (this.phase === "settled" || this.phase === "closing" || this.finishRequested) return;
    if (!textDelta) return;

    if (this.phase === "awaiting_text") {
      // 纯空白字符暂不触发网络连接；一旦出现有效字符立即连同前导内容一起建连发送
      if (!textDelta.trim() && this.pendingTexts.length === 0) {
        return;
      }
      this.bufferText(textDelta);
      if (this.phase !== "awaiting_text") return; // buffer overflow failed
      this.openConnection();
      return;
    }

    if (this.phase === "connecting") {
      this.bufferText(textDelta);
      return;
    }

    // phase === "streaming"
    this.sendTextChunks(textDelta);
  }

  finish(): void {
    if (this.phase === "settled" || this.phase === "closing" || this.finishRequested) return;

    if (this.phase === "awaiting_text") {
      // 全程未写入任何有效文本：零网络连接直接短路完成
      this.settle(false);
      this.handlers.onComplete?.({
        streamId: this.id,
        audioBytes: 0,
        textWords: 0,
      });
      return;
    }

    if (this.phase === "connecting") {
      this.finishRequested = true;
      return;
    }

    this.enterClosing();
  }

  cancel(): void {
    if (this.phase === "settled") return;
    const sock = this.socket;
    if (sock && sock.readyState === WS_OPEN && (this.phase === "streaming" || this.phase === "closing")) {
      try {
        sock.send(JSON.stringify({ event: "interrupt" }));
      } catch {
        // Ignore interrupt send errors right before socket teardown.
      }
    }
    this.settle(false);
    this.handlers.onCancel?.({ streamId: this.id });
  }

  private bufferText(textDelta: string): void {
    if (this.pendingChars + textDelta.length > MAX_BUFFERED_TEXT_CHARS) {
      this.fail(
        new VolcengineTtsError(
          "INVALID_ARGUMENT",
          `待合成文本缓冲超过上限 (${MAX_BUFFERED_TEXT_CHARS} 字符)。`,
          { logId: this.logId },
        ),
      );
      return;
    }
    this.pendingTexts.push(textDelta);
    this.pendingChars += textDelta.length;
  }

  private openConnection(): void {
    const requestId = randomUUID();
    this.logId = requestId;
    this.phase = "connecting";

    let socket: VolcWebSocketLike;
    try {
      socket = this.createSocket(this.params.url, {
        "X-Api-Key": this.params.apiKey,
        "X-Request-Id": requestId,
      });
    } catch (err) {
      this.fail(toTtsError(err, "NETWORK_ERROR"));
      return;
    }

    this.socket = socket;
    this.connectTimer = setTimeout(() => {
      this.fail(
        new VolcengineTtsError("TIMEOUT", "连接豆包语音 3.0 服务超时。", {
          logId: this.logId,
        }),
      );
    }, this.timeouts.connectMs);

    socket.on("upgrade", (res) => {
      const serverLogId =
        headerValue(res, "x-tt-logid") ?? headerValue(res, "x-request-id");
      if (serverLogId) this.logId = serverLogId;
    });

    socket.on("unexpected-response", (_req, res) => {
      this.handleHandshakeRejected(res);
    });

    socket.on("open", () => {
      if (this.phase !== "connecting") return;
      this.sendJson(this.params.initEvent);
    });

    socket.on("message", (raw) => {
      this.handleMessage(raw);
    });

    socket.on("error", (err) => {
      if (this.phase === "settled") return;
      this.fail(
        new VolcengineTtsError("NETWORK_ERROR", `语音合成连接网络错误：${err.message}`, {
          logId: this.logId,
          cause: err,
        }),
      );
    });

    socket.on("close", (code, reason) => {
      if (this.phase === "settled") return;
      const reasonText = reason?.length ? `, reason=${reason.toString("utf8")}` : "";
      this.fail(
        new VolcengineTtsError(
          "NETWORK_ERROR",
          `语音合成连接在完成前意外断开 (code=${code}${reasonText})`,
          { logId: this.logId, serverCode: code },
        ),
      );
    });
  }

  private handleHandshakeRejected(res: IncomingMessage): void {
    const status = res.statusCode ?? 0;
    const logId =
      headerValue(res, "x-tt-logid") ?? headerValue(res, "x-request-id") ?? this.logId;
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    res.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8").trim();
      let parsed: unknown = bodyText;
      if (bodyText.startsWith("{")) {
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          parsed = bodyText;
        }
      }
      this.fail(classifySeedTts3Error(parsed, status, logId));
    });
  }

  private handleMessage(raw: WebSocket.RawData): void {
    if (this.phase === "settled") return;

    let msg: unknown;
    try {
      msg = JSON.parse(rawDataToUtf8(raw));
    } catch (err) {
      this.fail(
        new VolcengineTtsError("PROTOCOL_ERROR", "解析豆包语音 3.0 服务端事件 JSON 失败。", {
          logId: this.logId,
          cause: err,
        }),
      );
      return;
    }

    if (!isPlainObject(msg) || typeof msg.event !== "string") {
      this.emitDiagnostic("warn", "volc.tts3.unexpected_frame", { streamId: this.id });
      return;
    }

    switch (msg.event) {
      case "ready": {
        if (this.phase !== "connecting") return;
        clearTimeout(this.connectTimer);
        this.connectTimer = undefined;
        if (typeof msg.session_id === "string" && msg.session_id.trim()) {
          this.volcSessionId = msg.session_id.trim();
        }
        this.phase = "streaming";
        this.emitDiagnostic("info", "volc.tts3.ready", {
          streamId: this.id,
          sessionId: this.volcSessionId,
          logId: this.logId,
        });
        this.handlers.onStarted?.({
          streamId: this.id,
          volcSessionId: this.volcSessionId,
          logId: this.logId,
        });

        // 此时上层可能在 onStarted 回调中重入调用了 cancel / dispose
        if (this.phase !== "streaming") return;

        const buffered = this.pendingTexts.join("");
        this.pendingTexts = [];
        this.pendingChars = 0;
        if (buffered) {
          this.sendTextChunks(buffered);
        }
        if (this.phase !== "streaming") return;

        if (this.finishRequested) {
          this.enterClosing();
        }
        return;
      }

      case "audio": {
        if (typeof msg.audio !== "string" || !msg.audio) return;
        const pcm = Buffer.from(msg.audio, "base64");
        if (pcm.byteLength === 0) return;
        if (this.phase === "closing") {
          this.renewFinishWatchdog();
        }
        const chunk = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        this.audioBytes += chunk.byteLength;
        this.handlers.onAudio(chunk, {
          streamId: this.id,
          format: this.params.format,
          sampleRate: this.params.sampleRate,
        });
        return;
      }

      case "alignment": {
        if (this.phase === "closing") {
          this.renewFinishWatchdog();
        }
        const text = typeof msg.text === "string" && msg.text.trim() ? msg.text : undefined;
        this.handlers.onSentenceStart?.({ streamId: this.id, text });
        return;
      }

      case "final": {
        const reason = typeof msg.reason === "string" ? msg.reason : "";
        if (reason === "TTS_STREAM_FINAL_REASON_FLUSHED") {
          if (this.phase === "closing") this.renewFinishWatchdog();
          return;
        }
        if (reason === "TTS_STREAM_FINAL_REASON_CLOSED" || msg.is_final === true) {
          const summary = {
            streamId: this.id,
            audioBytes: this.audioBytes,
            ...(this.sentCodePoints > 0 ? { textWords: this.sentCodePoints } : {}),
            ...(this.logId ? { logId: this.logId } : {}),
          };
          this.emitDiagnostic("info", "volc.tts3.completed", {
            streamId: this.id,
            audioBytes: this.audioBytes,
            logId: this.logId,
          });
          this.settle(true);
          this.handlers.onComplete?.(summary);
        }
        return;
      }

      case "error": {
        this.fail(classifySeedTts3Error(msg, undefined, this.logId));
        return;
      }

      default:
        return;
    }
  }

  private sendTextChunks(rawText: string): void {
    const chunks = splitTextByCodePoints(rawText, MAX_TEXT_CHUNK_CHARS);
    for (const content of chunks) {
      if (this.phase === "settled") return;
      this.sentCodePoints += Array.from(content).length;
      this.sendJson({
        event: "text",
        content,
      });
    }
  }

  private enterClosing(): void {
    if (this.phase !== "streaming") return;
    this.phase = "closing";
    this.sendJson({ event: "close" });
    this.renewFinishWatchdog();
  }

  private renewFinishWatchdog(): void {
    clearTimeout(this.finishTimer);
    this.finishTimer = setTimeout(() => {
      if (this.phase === "closing") {
        this.fail(
          new VolcengineTtsError("TIMEOUT", "等待豆包语音 3.0 合成收尾超时。", {
            logId: this.logId,
          }),
        );
      }
    }, this.timeouts.sessionFinishMs);
  }

  private sendJson(payload: Record<string, unknown>): void {
    const sock = this.socket;
    if (!sock || this.phase === "settled" || sock.readyState !== WS_OPEN) return;
    try {
      sock.send(JSON.stringify(payload), (err) => {
        if (err && this.phase !== "settled") {
          this.fail(
            new VolcengineTtsError("NETWORK_ERROR", `发送语音合成事件失败：${err.message}`, {
              logId: this.logId,
              cause: err,
            }),
          );
        }
      });
    } catch (err) {
      this.fail(toTtsError(err, "NETWORK_ERROR"));
    }
  }

  private fail(error: VolcengineTtsError): void {
    if (this.phase === "settled") return;
    this.emitDiagnostic("error", "volc.tts3.failed", {
      streamId: this.id,
      code: error.code,
      message: error.message,
      logId: error.logId,
      serverCode: error.serverCode,
    });
    this.settle(false);
    this.handlers.onError?.(error);
  }

  private settle(graceful: boolean): void {
    if (this.phase === "settled") return;
    this.phase = "settled";
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    clearTimeout(this.finishTimer);
    this.finishTimer = undefined;
    this.pendingTexts = [];
    this.pendingChars = 0;

    const sock = this.socket;
    this.socket = undefined;
    if (sock) {
      try {
        sock.removeAllListeners();
        sock.on("error", () => {});
      } catch {
        // Ignore listener cleanup errors.
      }
      try {
        if (graceful && sock.readyState === WS_OPEN) {
          sock.close(1000);
        } else {
          sock.terminate();
        }
      } catch {
        // Ignore socket teardown errors.
      }
    }

    this.onSettled?.(this);
  }

  private emitDiagnostic(
    level: VolcengineTtsDiagnostic["level"],
    name: string,
    detail: Record<string, unknown>,
  ): void {
    this.onDiagnostic?.({ level, name, detail });
  }
}

export class VolcengineTtsService {
  private config: VolcengineTtsConfig;
  private readonly createSocket: (
    url: string,
    headers: Record<string, string>,
  ) => VolcWebSocketLike;
  private readonly timeouts: VolcengineTtsTimeouts;
  private readonly onDiagnostic?: (diagnostic: VolcengineTtsDiagnostic) => void;

  private activeStream?: ActiveSeedTts3Stream;
  private readonly sessionIds = new Map<string, string>();
  private disposed = false;

  constructor(
    config: VolcengineTtsConfig = {},
    deps: VolcengineTtsDependencies = {},
  ) {
    this.config = { ...config };
    this.createSocket = deps.createWebSocket ?? createDefaultWebSocket;
    this.timeouts = { ...DEFAULT_TTS_TIMEOUTS, ...deps.timeouts };
    this.onDiagnostic = deps.onDiagnostic;
  }

  configure(patch: Partial<VolcengineTtsConfig>): void {
    if (this.disposed) return;
    this.config = { ...this.config, ...patch };
  }

  startStream(
    options: VolcengineTtsStreamOptions = {},
    handlers: VolcengineTtsStreamHandlers,
  ): VolcengineTtsStream {
    const streamId = randomUUID();
    if (this.disposed) {
      return this.rejectStream(
        streamId,
        handlers,
        new VolcengineTtsError("NETWORK_ERROR", "语音合成服务已关闭。"),
      );
    }

    let params: ResolvedSeedTts3SessionParams;
    try {
      const sessionId = options.sessionKey ? this.sessionIdFor(options.sessionKey) : undefined;
      params = buildSeedTts3SessionParams(this.config, options, sessionId);
    } catch (err) {
      return this.rejectStream(streamId, handlers, toTtsError(err, "INVALID_ARGUMENT"));
    }

    // 新流自动抢占取消尚未结束的旧流（先解绑引用，确保旧流 onCancel 重入安全）
    const previous = this.activeStream;
    this.activeStream = undefined;
    previous?.cancel();
    if (this.disposed) {
      return this.rejectStream(
        streamId,
        handlers,
        new VolcengineTtsError("NETWORK_ERROR", "语音合成服务已关闭。"),
      );
    }

    const stream = new ActiveSeedTts3Stream(
      streamId,
      params,
      handlers,
      this.timeouts,
      this.createSocket,
      this.onDiagnostic,
      (settled) => {
        if (this.activeStream === settled) {
          this.activeStream = undefined;
        }
      },
    );
    this.activeStream = stream;

    return {
      id: streamId,
      get active(): boolean {
        return stream.active;
      },
      write: (text) => {
        if (!this.disposed) stream.write(text);
      },
      finish: () => {
        if (!this.disposed) stream.finish();
      },
      cancel: () => {
        stream.cancel();
      },
    };
  }

  speak(
    text: string,
    options: VolcengineTtsStreamOptions = {},
    handlers: VolcengineTtsStreamHandlers,
  ): VolcengineTtsStream {
    const stream = this.startStream(options, handlers);
    stream.write(text);
    stream.finish();
    return stream;
  }

  cancelCurrent(): void {
    const current = this.activeStream;
    this.activeStream = undefined;
    current?.cancel();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const current = this.activeStream;
    this.activeStream = undefined;
    current?.cancel();
    this.sessionIds.clear();
  }

  private rejectStream(
    streamId: string,
    handlers: VolcengineTtsStreamHandlers,
    error: VolcengineTtsError,
  ): VolcengineTtsStream {
    this.onDiagnostic?.({
      level: "warn",
      name: "volc.tts3.rejected",
      detail: { streamId, code: error.code, message: error.message },
    });
    handlers.onError?.(error);
    return {
      id: streamId,
      active: false,
      write: () => {},
      finish: () => {},
      cancel: () => {},
    };
  }

  private sessionIdFor(sessionKey: string): string {
    const existing = this.sessionIds.get(sessionKey);
    if (existing) {
      this.sessionIds.delete(sessionKey);
      this.sessionIds.set(sessionKey, existing);
      return existing;
    }
    if (this.sessionIds.size >= MAX_SESSION_KEYS) {
      const oldest = this.sessionIds.keys().next().value;
      if (oldest !== undefined) this.sessionIds.delete(oldest);
    }
    const created = randomUUID();
    this.sessionIds.set(sessionKey, created);
    return created;
  }
}
