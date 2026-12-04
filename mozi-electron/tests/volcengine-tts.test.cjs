const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const createLoader = require("./helpers/load-ts.cjs");

const load = createLoader();
const {
  VolcengineTtsService,
  VolcengineTtsError,
  resolveSeedTts3Endpoint,
  buildSeedTts3SessionParams,
  classifySeedTts3Error,
  splitTextByCodePoints,
} = load(path.resolve(__dirname, "../src/main/services/volcengine/index.ts"));

class FakeSeedTts3Socket extends EventEmitter {
  constructor(url, headers) {
    super();
    this.url = url;
    this.headers = headers;
    this.readyState = 0;
    this.sentEvents = [];
    this.closed = false;
    this.terminated = false;
  }

  send(data, cb) {
    const raw = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    this.sentEvents.push(JSON.parse(raw));
    if (cb) cb();
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit("close", 1000, Buffer.alloc(0));
  }

  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }
}

test("Seed-TTS 3.0 payload builder formats {voice_id} URL, omits pcm bit_rate, maps speed/volume/instructions, and splits Unicode safely", () => {
  const url = resolveSeedTts3Endpoint(
    "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming-input",
    "multi_female_tuanzi_v3_uranus_bigtts",
  );
  assert.equal(
    url,
    "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input",
  );

  // Also replaces existing voice segment if full URL was pasted
  const replaced = resolveSeedTts3Endpoint(
    "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/old_voice/streaming-input",
    "multi_male_m191_v3_uranus_bigtts",
  );
  assert.equal(
    replaced,
    "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_male_m191_v3_uranus_bigtts/streaming-input",
  );

  const params = buildSeedTts3SessionParams(
    {
      apiKey: "doubao-key",
      speaker: "multi_female_xiaohe_taiwan_v3_uranus_bigtts",
      languageCode: "zh-CN-x-sichuan",
      speechRate: 25,
      loudnessRate: -20,
      pitch: 2,
      defaultContextText: "温柔亲切",
      dialectBoost: true,
      enableMarkdownFilter: true,
    },
    {},
    "sess_stable_uuid",
  );

  const initPlain = JSON.parse(JSON.stringify(params.initEvent));
  assert.equal(initPlain.event, "init");
  assert.equal(initPlain.session_id, "sess_stable_uuid");
  assert.equal(initPlain.model_id, "doubao-seed-tts-3.0");
  assert.equal(initPlain.language_code, "zh-CN-x-sichuan");
  assert.deepEqual(initPlain.output_format, {
    format: "pcm",
    sample_rate: 24000,
  });
  assert.deepEqual(initPlain.voice_settings, {
    speed: 1.25,
    volume: 0.8,
    pitch: 2,
    instructions: ["温柔亲切"],
    dialect_boost: true,
  });
  assert.equal(initPlain.enable_markdown_filter, true);
  assert.equal(initPlain.text_normalization, true);

  // Emoji surrogate pairs must never be split in the middle
  const emojiChunks = JSON.parse(JSON.stringify(splitTextByCodePoints("😀😁😂😃😄", 2)));
  assert.deepEqual(emojiChunks, ["😀😁", "😂😃", "😄"]);
});

test("VolcengineTtsService (Seed-TTS 3.0) buffers pre-ready deltas, decodes base64 PCM, preserves session_id across turns, and handles preemption", () => {
  const sockets = [];
  const service = new VolcengineTtsService(
    {
      apiKey: "doubao-3-key",
      speaker: "multi_female_tuanzi_v3_uranus_bigtts",
    },
    {
      createWebSocket: (url, headers) => {
        const ws = new FakeSeedTts3Socket(url, headers);
        sockets.push(ws);
        return ws;
      },
    },
  );

  // Turn 1: write deltas before ready, then stream audio and close
  const turn1Audio = [];
  let turn1Started = null;
  let turn1Completed = null;

  const s1 = service.startStream(
    { sessionKey: "chat_thread_1", contextText: "自然轻快" },
    {
      onStarted: (info) => {
        turn1Started = info;
      },
      onAudio: (chunk) => {
        turn1Audio.push(...chunk);
      },
      onComplete: (summary) => {
        turn1Completed = summary;
      },
    },
  );

  // Before first non-empty write, zero WebSocket connection opened
  assert.equal(sockets.length, 0);

  s1.write("你好，");
  s1.write("豆包语音 3.0！");
  assert.equal(sockets.length, 1);

  const ws1 = sockets[0];
  assert.equal(ws1.headers["X-Api-Key"], "doubao-3-key");
  assert.ok(ws1.headers["X-Request-Id"]);

  ws1.readyState = 1;
  ws1.emit("upgrade", { headers: { "x-tt-logid": "log-tts3-01" } });
  ws1.emit("open");

  assert.equal(ws1.sentEvents.length, 1);
  assert.equal(ws1.sentEvents[0].event, "init");
  const mappedSessionId = ws1.sentEvents[0].session_id;
  assert.ok(mappedSessionId);

  // Server emits ready -> buffered deltas flush immediately as text event
  ws1.emit("message", Buffer.from(JSON.stringify({ event: "ready", session_id: mappedSessionId })), false);
  assert.equal(turn1Started.volcSessionId, mappedSessionId);
  assert.equal(turn1Started.logId, "log-tts3-01");
  assert.equal(ws1.sentEvents[1].event, "text");
  assert.equal(ws1.sentEvents[1].content, "你好，豆包语音 3.0！");

  // Stream finishes input -> sends close
  s1.finish();
  assert.equal(ws1.sentEvents[2].event, "close");

  // Server sends FLUSHED final (must not prematurely complete) + base64 audio + CLOSED final
  ws1.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "audio", audio: Buffer.from([10, 20, 30, 40]).toString("base64") })),
    false,
  );
  ws1.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "final", is_final: true, reason: "TTS_STREAM_FINAL_REASON_FLUSHED" })),
    false,
  );
  assert.equal(turn1Completed, null);

  ws1.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "audio", audio: Buffer.from([50, 60]).toString("base64") })),
    false,
  );
  ws1.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "final", is_final: true, reason: "TTS_STREAM_FINAL_REASON_CLOSED" })),
    false,
  );

  assert.deepEqual(turn1Audio, [10, 20, 30, 40, 50, 60]);
  assert.equal(turn1Completed.audioBytes, 6);
  assert.equal(turn1Completed.textWords, Array.from("你好，豆包语音 3.0！").length);

  // Turn 2 with same sessionKey reuses the exact same session_id; preemption sends interrupt
  let turn2Cancelled = false;
  const s2 = service.startStream(
    { sessionKey: "chat_thread_1" },
    {
      onAudio: () => {},
      onCancel: () => {
        turn2Cancelled = true;
      },
    },
  );
  s2.write("第一段话");
  const ws2 = sockets[1];
  ws2.readyState = 1;
  ws2.emit("open");
  assert.equal(ws2.sentEvents[0].session_id, mappedSessionId);
  ws2.emit("message", Buffer.from(JSON.stringify({ event: "ready", session_id: mappedSessionId })), false);

  // Starting Turn 3 preempts Turn 2 and sends interrupt
  const s3 = service.startStream({}, { onAudio: () => {} });
  assert.equal(turn2Cancelled, true);
  assert.equal(ws2.sentEvents.at(-1).event, "interrupt");
  assert.equal(s2.active, false);
  assert.equal(s3.active, true);

  service.dispose();
});

test("Seed-TTS 3.0 short-circuits empty stream, renews finish watchdog on audio, and classifies 3.0 error payloads", async () => {
  const sockets = [];
  const service = new VolcengineTtsService(
    { apiKey: "k-test" },
    {
      timeouts: { connectMs: 80, sessionFinishMs: 60 },
      createWebSocket: (url, headers) => {
        const ws = new FakeSeedTts3Socket(url, headers);
        sockets.push(ws);
        return ws;
      },
    },
  );

  // 1. Empty / whitespace stream completes with zero WebSocket connections
  let emptyDone = null;
  const emptyStream = service.startStream({}, {
    onAudio: () => {},
    onComplete: (res) => {
      emptyDone = res;
    },
  });
  emptyStream.write("   \n ");
  emptyStream.finish();
  assert.equal(sockets.length, 0);
  assert.equal(emptyDone.audioBytes, 0);

  // 2. Finish inactivity watchdog renews on audio progress and times out when stalled
  const timeoutErrPromise = new Promise((resolve) => {
    const s = service.speak("测试超时看门狗", {}, {
      onAudio: () => {},
      onError: resolve,
    });
    assert.equal(s.active, true);
  });

  const ws = sockets[0];
  ws.readyState = 1;
  ws.emit("open");
  ws.emit("message", Buffer.from(JSON.stringify({ event: "ready", session_id: "sid_wd" })), false);

  await new Promise((r) => setTimeout(r, 35));
  ws.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "audio", audio: Buffer.from([1, 2]).toString("base64") })),
    false,
  );
  await new Promise((r) => setTimeout(r, 35));
  // Still alive at 70ms (> 60ms) because audio at 35ms renewed the watchdog!
  assert.equal(ws.terminated, false);

  const timeoutErr = await timeoutErrPromise;
  assert.ok(timeoutErr instanceof VolcengineTtsError);
  assert.equal(timeoutErr.code, "TIMEOUT");

  // 3. Classify Seed-TTS 3.0 structured error events
  const authErr = classifySeedTts3Error({
    event: "error",
    error: {
      type: "authentication_error",
      code: "invalid_api_key",
      message: "Invalid X-Api-Key",
      request_id: "req_401",
    },
  });
  assert.equal(authErr.code, "AUTH_FAILED");
  assert.equal(authErr.logId, "req_401");

  const quotaErr = classifySeedTts3Error({
    event: "error",
    error: {
      type: "payment_required",
      code: "insufficient_credits",
      message: "Quota exhausted",
    },
  });
  assert.equal(quotaErr.code, "QUOTA_EXCEEDED");

  const voiceErr = classifySeedTts3Error({
    event: "error",
    error: {
      type: "not_found",
      code: "voice_not_found",
      message: "Voice not found",
    },
  });
  assert.equal(voiceErr.code, "INVALID_ARGUMENT");

  service.dispose();
});
