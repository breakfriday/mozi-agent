const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const createLoader = require("./helpers/load-ts.cjs");

class FakeWebSocket extends EventEmitter {
  constructor(url, headers) {
    super();
    this.url = url;
    this.headers = headers;
    this.readyState = 0;
    this.sentEvents = [];
    this.terminated = false;
  }

  send(data, cb) {
    const raw = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    this.sentEvents.push(JSON.parse(raw));
    if (cb) cb();
  }

  close() {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.alloc(0));
  }

  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }
}

test("TTS 3.0 host migrates legacy 2.0 settings, ignores old Ark key, shares Doubao key with ASR, enforces main-frame auth, streams PCM and cancels on window destroy", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mozi-tts3-host-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Pre-seed legacy 2.0 Agent Plan settings + old Ark key to verify automatic migration & isolation
  fs.writeFileSync(
    path.join(tmpDir, "tts-settings.json"),
    JSON.stringify({
      activeProviderId: "volcengine",
      providers: {
        volcengine: {
          authMode: "api_key",
          endpoint: "wss://openspeech.bytedance.com/api/v3/plan/tts/bidirection",
          modelId: "seed-tts-2.0",
          speaker: "zh_female_xiaohe_uranus_bigtts",
          dialect: "sichuan",
          speechRate: 10,
          loudnessRate: 0,
          pitch: 0,
          defaultContextText: "",
          enableCache: true,
        },
      },
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(tmpDir, "tts-auth.json"),
    JSON.stringify({ volcengine: { apiKey: "legacy-ark-plan-key-must-be-ignored" } }),
    "utf8",
  );

  const handlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  ipcMain.removeHandler = (channel) => handlers.delete(channel);

  const load = createLoader({ electron: { ipcMain } });
  const { installTtsService } = load(path.resolve(__dirname, "../src/main/tts/index.ts"));
  const { TTS_CHANNELS, DEFAULT_VOLC_ENDPOINT } = load(path.resolve(__dirname, "../../shared/tts.ts"));

  const createdWindows = [];
  const makeFakeWindow = (id) => {
    const sent = [];
    const webContents = Object.assign(new EventEmitter(), {
      id,
      mainFrame: {},
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
      send(channel, payload) {
        sent.push({ channel, payload });
      },
    });
    const win = Object.assign(new EventEmitter(), {
      webContents,
      sent,
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
      close() {
        this.destroyed = true;
        this.webContents.destroyed = true;
        this.webContents.emit("destroyed");
        this.emit("closed");
      },
    });
    createdWindows.push(win);
    return win;
  };

  const mainWin = makeFakeWindow("main-win");
  const untrustedSender = Object.assign(new EventEmitter(), {
    mainFrame: {},
    isDestroyed: () => false,
    send: () => assert.fail("Must not send events to untrusted window"),
  });

  const sockets = [];
  const host = installTtsService({
    windows: {
      createWindow: (_channelId, destination, options) => {
        const w = makeFakeWindow("tts-settings-win");
        w.destination = destination;
        w.options = options;
        return w;
      },
      getWindowForWebContents: (wc) => createdWindows.find((w) => w.webContents === wc),
    },
    entry: { type: "url", url: "http://localhost:5173/mozi_app/" },
    userDataDir: tmpDir,
    ttsDependencies: {
      createWebSocket: (url, headers) => {
        const ws = new FakeWebSocket(url, headers);
        sockets.push(ws);
        return ws;
      },
    },
  });

  // 0. Zero network connection on startup
  assert.equal(sockets.length, 0);

  const trustedEvent = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  const subframeEvent = { sender: mainWin.webContents, senderFrame: {} };
  const untrustedEvent = { sender: untrustedSender, senderFrame: untrustedSender.mainFrame };

  // 1. Subframe and untrusted windows are rejected
  assert.throws(() => handlers.get(TTS_CHANNELS.getState)(subframeEvent), /main-frame/);
  assert.throws(() => handlers.get(TTS_CHANNELS.getState)(untrustedEvent), /Untrusted/);

  // 2. Legacy 2.0 config migrated cleanly to 3.0; old Ark key is NOT treated as Doubao console key
  const initialView = handlers.get(TTS_CHANNELS.getState)(trustedEvent);
  assert.equal(initialView.settings.providers.volcengine.endpoint, DEFAULT_VOLC_ENDPOINT);
  assert.equal(initialView.settings.providers.volcengine.modelId, "doubao-seed-tts-3.0");
  assert.equal(
    initialView.settings.providers.volcengine.speaker,
    "multi_female_xiaohe_taiwan_v3_uranus_bigtts",
  );
  assert.equal(initialView.settings.providers.volcengine.languageCode, "zh-CN-x-sichuan");
  assert.equal(initialView.credentials.volcengine.configured, false);

  // 2b. If ASR already saved a Doubao console key, TTS automatically recognizes & shares it
  fs.writeFileSync(
    path.join(tmpDir, "asr-auth.json"),
    JSON.stringify({ volcengineRealtime: { apiKey: "shared-doubao-key" } }),
    "utf8",
  );
  const sharedView = handlers.get(TTS_CHANNELS.getState)(trustedEvent);
  assert.equal(sharedView.credentials.volcengine.configured, true);
  assert.equal(sharedView.credentials.volcengine.sharedFromAsr, true);

  // 2c. Saving explicit TTS Doubao key writes 0600 file and redacts secret
  const updatedView = handlers.get(TTS_CHANNELS.saveSettings)(trustedEvent, {
    settings: {
      ...sharedView.settings,
      providers: {
        volcengine: {
          ...sharedView.settings.providers.volcengine,
          speaker: "multi_female_tuanzi_v3_uranus_bigtts",
          languageCode: "zh",
          loudnessRate: 25,
          dialectBoost: true,
        },
      },
    },
    credentials: {
      volcengine: { apiKey: "doubao-tts3-secret" },
    },
  });

  assert.equal(updatedView.settings.providers.volcengine.languageCode, "zh");
  assert.equal(updatedView.settings.providers.volcengine.loudnessRate, 25);
  assert.equal(updatedView.credentials.volcengine.configured, true);
  assert.equal(updatedView.credentials.volcengine.hasApiKey, true);
  assert.equal("apiKey" in updatedView.credentials.volcengine, false);

  const authFile = path.join(tmpDir, "tts-auth.json");
  if (process.platform !== "win32") {
    const mode = fs.statSync(authFile).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // 3. Open standalone settings window and run Seed-TTS 3.0 streaming synthesis
  assert.equal(handlers.get(TTS_CHANNELS.openSettings)(trustedEvent), true);
  const settingsWin = createdWindows.at(-1);
  assert.equal(settingsWin.destination.url, "http://localhost:5173/mozi_app/ttsSettings");

  const settingsEvent = {
    sender: settingsWin.webContents,
    senderFrame: settingsWin.webContents.mainFrame,
  };

  ipcMain.emit(TTS_CHANNELS.command, settingsEvent, {
    type: "start",
    utteranceId: "utt-3",
    contextText: "欢快自然",
  });
  ipcMain.emit(TTS_CHANNELS.command, settingsEvent, {
    type: "delta",
    utteranceId: "utt-3",
    text: "测试豆包语音合成三点零",
  });

  assert.equal(sockets.length, 1);
  const ws = sockets[0];
  assert.equal(
    ws.url,
    "wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_tuanzi_v3_uranus_bigtts/streaming-input",
  );
  assert.equal(ws.headers["X-Api-Key"], "doubao-tts3-secret");

  ws.readyState = 1;
  ws.emit("upgrade", { headers: { "x-tt-logid": "log-tts3-host" } });
  ws.emit("open");

  const initEvt = ws.sentEvents[0];
  assert.equal(initEvt.event, "init");
  assert.equal(initEvt.model_id, "doubao-seed-tts-3.0");
  assert.equal(initEvt.language_code, "zh");
  assert.equal(initEvt.voice_settings.volume, 1.25);
  assert.deepEqual(initEvt.voice_settings.instructions, ["欢快自然"]);
  assert.equal(initEvt.voice_settings.dialect_boost, true);

  ws.emit("message", Buffer.from(JSON.stringify({ event: "ready", session_id: "sid-host-3" })), false);
  assert.equal(ws.sentEvents[1].event, "text");
  assert.equal(ws.sentEvents[1].content, "测试豆包语音合成三点零");

  ws.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "audio", audio: Buffer.from([1, 2, 3, 4]).toString("base64") })),
    false,
  );

  assert.equal(settingsWin.sent[0].payload.type, "started");
  assert.equal(settingsWin.sent[1].payload.type, "audio");
  assert.deepEqual([...settingsWin.sent[1].payload.pcm], [1, 2, 3, 4]);

  // 4. Closing the settings window while streaming automatically sends interrupt & terminates socket
  settingsWin.close();
  assert.equal(ws.sentEvents.at(-1).event, "interrupt");
  assert.equal(ws.terminated, true);

  host.dispose();
  assert.equal(handlers.size, 0);
  assert.equal(ipcMain.listenerCount(TTS_CHANNELS.command), 0);
});
