const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const createLoader = require("../helpers/load-ts.cjs");

const wordcraftModulePath = path.resolve(
  __dirname,
  "../../src/agent/runtime/pi/tools/wordcraft-tools.ts",
);
const sessionFactoryPath = path.resolve(
  __dirname,
  "../../src/agent/runtime/pi/sessions/session-factory.ts",
);

test("wordcraft tool (action=preview) connects directly via TCP control-protocol without wordcraft-cli", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mozi-wc-preview-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const docPath = path.join(root, "report.docx");
  fs.writeFileSync(docPath, "placeholder");
  const realDocPath = fs.realpathSync(docPath);

  let openDocs = [];
  const tcpRequests = [];
  const expectedKey = "local-secret-token-xyz";

  // Start a real localhost TCP control-protocol server
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString();
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
        if (!line) continue;

        const msg = JSON.parse(line);
        tcpRequests.push(msg);

        if (msg.key !== expectedKey || msg.method !== "engine.execute") {
          socket.write(
            JSON.stringify({ id: msg.id, ok: false, error: "unauthorized or bad method" }) + "\n",
          );
          continue;
        }

        const { command, params = {} } = msg.params || {};
        if (command === "view.switchWindows") {
          socket.write(
            JSON.stringify({ id: msg.id, ok: true, result: { documents: openDocs } }) + "\n",
          );
        } else if (command === "file.open") {
          const doc = { id: 7, path: params.path, dirty: false, active: true };
          openDocs.push(doc);
          socket.write(JSON.stringify({ id: msg.id, ok: true, result: doc }) + "\n");
        } else if (command === "file.closeDocument") {
          openDocs = openDocs.filter((d) => d.id !== params.id);
          socket.write(
            JSON.stringify({
              id: msg.id,
              ok: true,
              result: { closed: params.id, documents: openDocs },
            }) + "\n",
          );
        } else {
          socket.write(
            JSON.stringify({ id: msg.id, ok: false, error: `Unknown command: ${command}` }) + "\n",
          );
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  // Write the control-key file in XDG_CONFIG_HOME/wordcraft/control-key.local-<port>
  const xdgConfig = path.join(root, "xdg-config");
  const wcConfigDir = path.join(xdgConfig, "wordcraft");
  fs.mkdirSync(wcConfigDir, { recursive: true });
  fs.writeFileSync(path.join(wcConfigDir, `control-key.local-${port}`), `${expectedKey}\n`);

  const { createWordcraftTool } = createLoader()(wordcraftModulePath);

  let windowStarted = false;
  const spawnCalls = [];
  const tool = createWordcraftTool(root, {
    platform: "linux",
    homedir: root,
    env: {
      XDG_CONFIG_HOME: xdgConfig,
      MOZI_WORDCRAFT_BIN: "/mock/wordcraft",
      MOZI_WORDCRAFT_CONTROL_PORT: String(port),
    },
    existsSync: (candidate) => candidate === "/mock/wordcraft" || fs.existsSync(candidate),
    spawn: (bin, args, options) => {
      const child = new EventEmitter();
      child.unref = () => {
        child.unreffed = true;
      };
      spawnCalls.push({ bin, args, options, child });
      windowStarted = true;
      return child;
    },
    probePort: async (host, targetPort) => {
      if (!windowStarted) return false;
      assert.equal(host, "127.0.0.1");
      assert.equal(targetPort, port);
      return true;
    },
    sleep: async () => {},
  });

  assert.ok(tool);
  assert.equal(tool.name, "wordcraft");

  await assert.rejects(
    () => tool.execute("bad", { action: "unknown", path: "report.docx" }),
    /\[INVALID_ARGUMENT\]/,
  );

  // 1. Cold launch when WordCraft window is not running (spawns only wordcraft app, never wordcraft-cli)
  const launched = await tool.execute("c1", { action: "preview", path: "report.docx" });
  assert.equal(launched.details.status, "launched");
  assert.equal(launched.details.controlPort, port);
  assert.equal(launched.details.ready, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].bin, "/mock/wordcraft");
  assert.deepEqual(Array.from(spawnCalls[0].args), ["--control", String(port), realDocPath]);
  assert.equal(spawnCalls[0].child.unreffed, true);

  // 2. Window is running, document not yet in list -> view.switchWindows + file.open over TCP
  tcpRequests.length = 0;
  const opened = await tool.execute("c2", { action: "preview", path: "report.docx" });
  assert.equal(opened.details.status, "opened");
  assert.equal(opened.details.docId, 7);
  assert.equal(spawnCalls.length, 1, "must not spawn any CLI subprocess on subsequent previews");
  assert.deepEqual(
    tcpRequests.map((r) => r.params.command),
    ["view.switchWindows", "file.open"],
  );
  assert.deepEqual(tcpRequests[1].params.params, { path: realDocPath, password: null });

  // 3. Document is already open and clean (dirty: false) -> closeDocument + file.open
  tcpRequests.length = 0;
  const reloaded = await tool.execute("c3", { action: "preview", path: "report.docx" });
  assert.equal(reloaded.details.status, "reloaded");
  assert.deepEqual(
    tcpRequests.map((r) => r.params.command),
    ["view.switchWindows", "file.closeDocument", "file.open"],
  );
  assert.deepEqual(tcpRequests[1].params.params, { id: 7, force: false });

  // 4. Document has unsaved user edits (dirty: true) -> protected unless forceReload=true
  openDocs = [{ id: 9, path: realDocPath, dirty: true, active: true }];
  tcpRequests.length = 0;
  const conflict = await tool.execute("c4", { action: "preview", path: "report.docx" });
  assert.equal(conflict.details.status, "conflict_dirty");
  assert.equal(conflict.details.docId, 9);
  assert.deepEqual(
    tcpRequests.map((r) => r.params.command),
    ["view.switchWindows"],
  );

  tcpRequests.length = 0;
  const forced = await tool.execute("c5", {
    action: "preview",
    path: "report.docx",
    forceReload: true,
  });
  assert.equal(forced.details.status, "reloaded");
  assert.deepEqual(tcpRequests[1].params.params, { id: 9, force: true });
});

test("resolveControlKeyPath resolves platform-specific WordCraft config directories", () => {
  const { resolveControlKeyPath } = createLoader()(wordcraftModulePath);

  assert.equal(
    resolveControlKeyPath(17981, { platform: "linux", homedir: "/home/alice", env: {} }),
    "/home/alice/.config/wordcraft/control-key.local-17981",
  );
  assert.equal(
    resolveControlKeyPath(17981, {
      platform: "darwin",
      homedir: "/Users/alice",
      env: {},
    }),
    "/Users/alice/Library/Application Support/WordCraft/control-key.local-17981",
  );
  assert.equal(
    resolveControlKeyPath(17981, {
      platform: "win32",
      homedir: "C:\\Users\\alice",
      env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
    }),
    "C:\\Users\\alice\\AppData\\Roaming\\WordCraft\\control-key.local-17981",
  );
});

test("session factory registers wordcraft tool only when wordcraft desktop binary exists without restricting python/docx scripting", async (t) => {
  const sdk = await import("@earendil-works/pi-coding-agent");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mozi-wc-session-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const captures = [];
  const load = createLoader({
    "@earendil-works/pi-coding-agent": {
      ...sdk,
      createAgentSession: async (options) => {
        captures.push(options);
        return { session: { agent: {} } };
      },
    },
  });
  const { PiSessionFactory } = load(sessionFactoryPath);

  const withWc = new PiSessionFactory(
    { cwd: root, piDir: root, dataDir: root },
    undefined,
    undefined,
    {
      env: { MOZI_WORDCRAFT_BIN: "/mock/wordcraft" },
      existsSync: (p) => p === "/mock/wordcraft",
    },
  );
  await withWc.create(
    { getEntries: () => [] },
    { cwd: root, sessionId: "s1" },
    { runtime: {}, model: {}, webMode: "provider" },
  );
  const enabledCapture = captures.at(-1);
  assert.ok(enabledCapture.tools.includes("wordcraft"));
  const promptText = enabledCapture.resourceLoader.getAppendSystemPrompt().join("\n");
  assert.match(promptText, /wordcraft\(action="preview"/);
  assert.doesNotMatch(promptText, /python-docx/);

  const withoutWc = new PiSessionFactory(
    { cwd: root, piDir: root, dataDir: root },
    undefined,
    undefined,
    {
      env: { MOZI_WORDCRAFT_BIN: "/missing/wordcraft" },
      existsSync: () => false,
    },
  );
  await withoutWc.create(
    { getEntries: () => [] },
    { cwd: root, sessionId: "s2" },
    { runtime: {}, model: {}, webMode: "provider" },
  );
  const disabledCapture = captures.at(-1);
  assert.ok(!disabledCapture.tools.includes("wordcraft"));
  assert.doesNotMatch(
    disabledCapture.resourceLoader.getAppendSystemPrompt().join("\n"),
    /wordcraft\(action="preview"/,
  );
});
