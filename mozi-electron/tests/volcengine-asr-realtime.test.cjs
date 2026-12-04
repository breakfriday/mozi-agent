const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { WebSocketServer } = require("ws");
const createLoader = require("./helpers/load-ts.cjs");

const load = createLoader();
const {
  VolcengineRealtimeAsrService,
  VolcengineAsrError,
} = load(path.resolve(__dirname, "../src/main/services/volcengine/index.ts"));

function startMockRealtimeServer(onUpgradeCheck) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ noServer: true });
    const receivedHeaders = [];
    const server = http.createServer();

    wss.on("headers", (headers) => {
      headers.push("X-Tt-Logid: mock-logid-20261203");
    });

    server.on("upgrade", (req, socket, head) => {
      receivedHeaders.push(req.headers);
      if (onUpgradeCheck && onUpgradeCheck(req, socket) === false) {
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `ws://127.0.0.1:${port}/api/v3/speech-to-text/realtime`,
        wss,
        receivedHeaders,
        close: () =>
          new Promise((res) => {
            wss.close(() => server.close(() => res()));
          }),
      });
    });
  });
}

test("VolcengineRealtimeAsrService buffers pre-created PCM, aligns odd bytes, aggregates multi-utterance VAD, and closes cleanly", async () => {
  const mock = await startMockRealtimeServer();
  const serverEvents = [];
  const audioPayloads = [];

  mock.wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      serverEvents.push(msg);

      if (msg.type === "session.create") {
        // Delay slightly so client prebuffers audio written before session.created
        setTimeout(() => {
          ws.send(
            JSON.stringify({
              type: "session.created",
              event_id: msg.event_id,
              session: { id: "sess_realtime_01" },
            }),
          );
        }, 20);
      } else if (msg.type === "input_audio_buffer.append") {
        const decoded = Buffer.from(msg.audio, "base64");
        // Every PCM slice must remain 2-byte sample aligned
        assert.equal(decoded.byteLength % 2, 0);
        audioPayloads.push(decoded);

        if (audioPayloads.length === 1) {
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.speech_started",
              event_id: "srv_1",
              item_id: "item_001",
              audio_start_ms: 120,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.partial",
              event_id: "srv_2",
              item_id: "item_001",
              content_index: 0,
              partial_transcript: "帮我检查",
              usage: { type: "duration", audio_duration_ms: 800 },
            }),
          );
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              event_id: "srv_3",
              item_id: "item_001",
              content_index: 0,
              transcript: "帮我检查一下，",
              usage: { type: "duration", audio_duration_ms: 1200 },
            }),
          );
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.partial",
              event_id: "srv_4",
              item_id: "item_002",
              content_index: 0,
              partial_transcript: "音频链路",
              usage: { type: "duration", audio_duration_ms: 1900 },
            }),
          );
        }
      } else if (msg.type === "session.close") {
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            event_id: "srv_5",
            item_id: "item_002",
            content_index: 0,
            transcript: "音频链路通了吗？",
            usage: { type: "duration", audio_duration_ms: 2400 },
          }),
        );
        ws.send(
          JSON.stringify({
            type: "session.closed",
            event_id: "srv_6",
          }),
        );
      }
    });
  });

  const service = new VolcengineRealtimeAsrService({
    apiKey: "doubao-voice-key-test",
    endpoint: mock.url,
    delay: "medium",
    silenceDurationMs: 900,
    enableItn: true,
    enablePunc: true,
    enableDdc: true,
  });

  try {
    const transcriptUpdates = [];
    let startedInfo = null;

    const completePromise = new Promise((resolve, reject) => {
      const session = service.startSession({
        onStarted: (info) => {
          startedInfo = info;
        },
        onTranscript: (u) => {
          transcriptUpdates.push(u);
        },
        onComplete: resolve,
        onError: reject,
      });

      // Push two odd-sized chunks before session.created arrives (641 + 639 = 1280 bytes)
      session.writePcm(Buffer.alloc(641, 0x11));
      session.writePcm(Buffer.alloc(639, 0x22));

      setTimeout(() => {
        // Push oversized chunk (4000B -> split <= 3200B) and finish
        session.writePcm(Buffer.alloc(4000, 0x33));
        session.finish();
      }, 60);
    });

    const finalRes = await completePromise;

    assert.equal(mock.receivedHeaders[0]["x-api-key"], "doubao-voice-key-test");
    assert.equal(startedInfo.sessionId, "sess_realtime_01");
    assert.equal(startedInfo.logId, "mock-logid-20261203");

    const createEvt = serverEvents[0];
    assert.equal(createEvt.type, "session.create");
    assert.equal(createEvt.session.audio.input.format.type, "pcm");
    assert.equal(createEvt.session.audio.input.format.rate, 16000);
    assert.equal(createEvt.session.audio.input.transcription.model, "seed-asr-realtime-2.0");
    assert.equal(createEvt.session.audio.input.transcription.delay, "medium");
    assert.equal(createEvt.session.audio.input.turn_detection.silence_duration_ms, 900);

    const totalSentBytes = audioPayloads.reduce((acc, b) => acc + b.byteLength, 0);
    assert.equal(totalSentBytes, 641 + 639 + 4000);

    assert.equal(transcriptUpdates[0].combinedText, "帮我检查");
    assert.equal(transcriptUpdates[1].combinedText, "帮我检查一下，");
    assert.equal(transcriptUpdates[2].completedText, "帮我检查一下，");
    assert.equal(transcriptUpdates[2].partialText, "音频链路");
    assert.equal(transcriptUpdates[2].combinedText, "帮我检查一下，音频链路");

    assert.equal(finalRes.completedText, "帮我检查一下，音频链路通了吗？");
    assert.equal(finalRes.combinedText, "帮我检查一下，音频链路通了吗？");
    assert.equal(finalRes.audioBytes, 5280);
    assert.equal(finalRes.audioDurationMs, 2400);
  } finally {
    service.dispose();
    await mock.close();
  }
});

test("VolcengineRealtimeAsrService classifies unconfigured, insecure endpoint, and HTTP 401 auth errors", async () => {
  const unconfErrors = [];
  const s1 = new VolcengineRealtimeAsrService({ endpoint: "wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime" });
  const sess1 = s1.startSession({ onError: (e) => unconfErrors.push(e) });
  assert.equal(sess1.active, false);
  assert.equal(unconfErrors.length, 1);
  assert.ok(unconfErrors[0] instanceof VolcengineAsrError);
  assert.equal(unconfErrors[0].code, "UNCONFIGURED");

  const badUrlErrors = [];
  const s2 = new VolcengineRealtimeAsrService({
    apiKey: "k",
    endpoint: "ws://192.168.1.50:8080/realtime",
  });
  const sess2 = s2.startSession({ onError: (e) => badUrlErrors.push(e) });
  assert.equal(sess2.active, false);
  assert.equal(badUrlErrors[0].code, "INVALID_ARGUMENT");

  const rejectServer = await startMockRealtimeServer((_req, socket) => {
    socket.write(
      "HTTP/1.1 401 Unauthorized\r\nX-Tt-Logid: auth-fail-log\r\nContent-Length: 11\r\n\r\ninvalid key",
    );
    socket.end();
    return false;
  });

  try {
    const authErr = await new Promise((resolve) => {
      const s3 = new VolcengineRealtimeAsrService({
        apiKey: "wrong-key",
        endpoint: rejectServer.url,
      });
      s3.startSession({ onError: resolve });
    });
    assert.equal(authErr.code, "AUTH_FAILED");
    assert.equal(authErr.logId, "auth-fail-log");
  } finally {
    await rejectServer.close();
  }
});
