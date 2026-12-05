const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { WebSocket, WebSocketServer } = require("ws");
const createLoader = require("./helpers/load-ts.cjs");

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function createHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mozi-device-link-"));
  const handlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  ipcMain.removeHandler = (channel) => handlers.delete(channel);

  const createdWindows = [];
  const trustedSender = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isDestroyed: () => false,
    sent: [],
    send(channel, payload) {
      this.sent.push({ channel, payload });
    },
  });

  const windows = {
    createWindow(channelId, entry, options) {
      const win = new EventEmitter();
      win.channelId = channelId;
      win.entry = entry;
      win.options = options;
      win.destroyed = false;
      win.isDestroyed = () => win.destroyed;
      win.close = () => {
        if (!win.destroyed) {
          win.destroyed = true;
          win.emit("closed");
        }
      };
      win.webContents = trustedSender;
      createdWindows.push(win);
      return win;
    },
    getWindowForWebContents(sender) {
      return sender === trustedSender ? {} : undefined;
    },
  };

  const load = createLoader({
    electron: { ipcMain },
  });

  const { installDeviceLinkService } = load(
    path.resolve(__dirname, "../src/main/device-link/index.ts"),
  );
  const { installVoiceAsrService } = load(
    path.resolve(__dirname, "../src/main/voice/index.ts"),
  );
  const { buildDeviceLinkQrPayload, pickPreferredLanIp, DEVICE_LINK_CHANNELS } = load(
    path.resolve(__dirname, "../../shared/device-link.ts"),
  );
  const { VOICE_ASR_CHANNELS } = load(
    path.resolve(__dirname, "../../shared/voice.ts"),
  );

  const event = { sender: trustedSender, senderFrame: trustedSender.mainFrame };
  const invoke = (channel, ...args) => handlers.get(channel)(event, ...args);

  return {
    tempDir,
    handlers,
    createdWindows,
    trustedSender,
    windows,
    installDeviceLinkService,
    installVoiceAsrService,
    buildDeviceLinkQrPayload,
    pickPreferredLanIp,
    DEVICE_LINK_CHANNELS,
    VOICE_ASR_CHANNELS,
    invoke,
    cleanup() {
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test("installDeviceLinkService defaults to disabled, persists port/path, toggles WS server, and opens settings window", async () => {
  const h = createHarness();
  const controller = h.installDeviceLinkService({
    windows: h.windows,
    entry: { type: "url", url: "http://127.0.0.1:5173/mozi_app/" },
    userDataDir: h.tempDir,
  });

  try {
    // 1. Default state is disabled (not listening)
    const initial = await h.invoke(h.DEVICE_LINK_CHANNELS.getState);
    assert.equal(initial.running, false);
    assert.equal(initial.settings.enabled, false);
    assert.equal(initial.settings.port, 8080);
    assert.equal(initial.settings.path, "/");

    // 2. Save custom port while disabled -> stays disabled
    const freePort = await findFreePort();
    const saved = await h.invoke(h.DEVICE_LINK_CHANNELS.saveSettings, {
      port: freePort,
      path: "/bridge",
    });
    assert.equal(saved.running, false);
    assert.equal(saved.settings.port, freePort);
    assert.equal(saved.settings.path, "/bridge");

    // 3. Enable service -> starts listening on configured port
    const started = await h.invoke(h.DEVICE_LINK_CHANNELS.setEnabled, true);
    assert.equal(started.running, true);
    assert.equal(started.activePort, freePort);
    assert.equal(started.path, "/bridge");

    // 4. QR payload matches HarmonyOS app fields
    const ip = h.pickPreferredLanIp(["198.18.0.1", "192.168.31.88"]);
    assert.equal(ip, "192.168.31.88");
    const qr = h.buildDeviceLinkQrPayload({
      host: ip,
      port: started.activePort,
      path: started.path,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(qr)), {
      app: "mozi-device-link",
      v: 1,
      host: "192.168.31.88",
      port: freePort,
      path: "/bridge",
      secure: false,
      ws: `ws://192.168.31.88:${freePort}/bridge`,
    });

    // 5. Open settings window via IPC or controller
    await h.invoke(h.DEVICE_LINK_CHANNELS.openSettings);
    assert.equal(h.createdWindows.length, 1);
    assert.equal(h.createdWindows[0].channelId, "device-link-settings");
    assert.equal(h.createdWindows[0].entry.url, "http://127.0.0.1:5173/mozi_app/deviceLinkSettings");

    // 6. Disable service -> stops server
    const stopped = await h.invoke(h.DEVICE_LINK_CHANNELS.setEnabled, false);
    assert.equal(stopped.running, false);

    // 7. Rejects untrusted IPC caller
    assert.throws(() =>
      h.handlers.get(h.DEVICE_LINK_CHANNELS.getState)({
        sender: { mainFrame: {} },
        senderFrame: {},
      }),
    );

    await controller.dispose();
    assert.equal(h.handlers.size, 0);

    // 8. Cold restart restores port/path from disk while remaining disabled by default
    const controller2 = h.installDeviceLinkService({
      windows: h.windows,
      entry: { type: "file", filePath: "/app/index.html", hash: "/" },
      userDataDir: h.tempDir,
    });
    const reloaded = await h.invoke(h.DEVICE_LINK_CHANNELS.getState);
    assert.equal(reloaded.running, false);
    assert.equal(reloaded.settings.enabled, false);
    assert.equal(reloaded.settings.port, freePort);
    assert.equal(reloaded.settings.path, "/bridge");
    await controller2.dispose();
  } finally {
    await controller.dispose();
    h.cleanup();
  }
});

test("installDeviceLinkService bridges HarmonyOS WS PCM audio stream through Realtime ASR to renderer voiceInput events", async () => {
  // 1. Spin up mock Volcengine Realtime ASR server
  const asrWss = new WebSocketServer({ noServer: true });
  const asrHttp = http.createServer();
  asrHttp.on("upgrade", (req, socket, head) => {
    assert.equal(req.headers["x-api-key"], "doubao-secret-01");
    asrWss.handleUpgrade(req, socket, head, (ws) => asrWss.emit("connection", ws, req));
  });
  await new Promise((resolve) => asrHttp.listen(0, "127.0.0.1", resolve));
  const asrPort = asrHttp.address().port;

  asrWss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const evt = JSON.parse(raw.toString("utf8"));
      if (evt.type === "session.create") {
        ws.send(JSON.stringify({ type: "session.created", session: { id: "s_e2e_1" } }));
      } else if (evt.type === "input_audio_buffer.append") {
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.partial",
            item_id: "utt_1",
            partial_transcript: "你好墨子",
            usage: { type: "duration", audio_duration_ms: 600 },
          }),
        );
      } else if (evt.type === "session.close") {
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: "utt_1",
            transcript: "你好墨子，链路已打通。",
            usage: { type: "duration", audio_duration_ms: 1200 },
          }),
        );
        ws.send(JSON.stringify({ type: "session.closed" }));
      }
    });
  });

  const h = createHarness();
  const freePort = await findFreePort();
  const voiceAsr = h.installVoiceAsrService({
    windows: h.windows,
    userDataDir: h.tempDir,
  });
  const controller = h.installDeviceLinkService({
    windows: h.windows,
    entry: { type: "url", url: "http://127.0.0.1:5173/mozi_app/" },
    userDataDir: h.tempDir,
    asrConfig: voiceAsr,
  });

  try {
    // 2. Save Doubao ASR settings & secret key via decoupled voice ASR IPC (verify 0600 permissions & no secret leakage)
    const afterAsrSave = await h.invoke(h.VOICE_ASR_CHANNELS.saveSettings, {
      settings: {
        enabled: true,
        endpoint: `ws://127.0.0.1:${asrPort}/api/v3/speech-to-text/realtime`,
        delay: "low",
        silenceDurationMs: 600,
        autoSendToChat: true,
      },
      apiKey: "doubao-secret-01",
    });
    assert.equal(afterAsrSave.credentials.configured, true);
    assert.equal("apiKey" in afterAsrSave.credentials, false);
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(h.tempDir, "asr-auth.json")).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // 3. Start Device Link WS server & connect HarmonyOS client
    await h.invoke(h.DEVICE_LINK_CHANNELS.saveSettings, { port: freePort, path: "/" });
    const runningState = await h.invoke(h.DEVICE_LINK_CHANNELS.setEnabled, true);
    assert.equal(runningState.running, true);

    const hmPhone = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${freePort}/`);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });

    const finalVoiceEventPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for final voiceInput IPC event")), 3000);
      const check = () => {
        const match = h.trustedSender.sent.find(
          (item) =>
            item.channel === h.DEVICE_LINK_CHANNELS.event &&
            item.payload.type === "voiceInput" &&
            item.payload.isSessionFinal === true,
        );
        if (match) {
          clearTimeout(timer);
          resolve(match.payload);
          return true;
        }
        return false;
      };
      const origSend = h.trustedSender.send.bind(h.trustedSender);
      h.trustedSender.send = (channel, payload) => {
        origSend(channel, payload);
        check();
      };
    });

    // 4. Simulate HarmonyOS app start capture -> stream 16kHz PCM -> stop capture
    hmPhone.send(JSON.stringify({ type: "audio_control", action: "start", sampleRate: 16000, channels: 1, bits: 16 }));
    hmPhone.send(Buffer.alloc(1600, 0x05), { binary: true });
    await new Promise((r) => setTimeout(r, 50));
    hmPhone.send(JSON.stringify({ type: "audio_control", action: "stop" }));

    const finalPayload = await finalVoiceEventPromise;
    assert.equal(finalPayload.autoSendToChat, true);
    assert.equal(finalPayload.voice.status, "idle");
    assert.equal(finalPayload.voice.audioBytes, 1600);
    assert.equal(finalPayload.voice.combinedText, "你好墨子，链路已打通。");

    const partialEvent = h.trustedSender.sent.find(
      (item) =>
        item.channel === h.DEVICE_LINK_CHANNELS.event &&
        item.payload.type === "voiceInput" &&
        item.payload.voice.partialText === "你好墨子",
    );
    assert.ok(partialEvent, "Expected incremental partial voiceInput IPC event");

    hmPhone.close();
  } finally {
    await controller.dispose();
    voiceAsr.dispose();
    await new Promise((res) => asrWss.close(() => asrHttp.close(res)));
    h.cleanup();
  }
});
