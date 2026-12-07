const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const createLoader = require("../helpers/load-ts.cjs");

const {
  composeProjections,
  createSpeechProjection,
  isStopSpeechCommand,
  stripCodeBlocks,
  stripNonSpeechMarkdown,
} = createLoader()(path.resolve(__dirname, "../../../mozi-app/src/agent/speechProjection.ts"));

const mkEvent = (type, data = {}, sessionId = "sess-1") => ({ sessionId, type, data });
const dummyState = { sessionId: "sess-1", messages: [], tools: [] };

function createMockSink(autoSpeak = true) {
  const actions = [];
  let enabled = autoSpeak;
  return {
    actions,
    setAutoSpeak(val) {
      enabled = val;
    },
    sink: {
      isAutoSpeakEnabled: () => enabled,
      startRunStream: (key, sessionId) => actions.push({ op: "start", key, sessionId }),
      appendDelta: (key, text) => actions.push({ op: "delta", key, text }),
      finishRunStream: (key) => actions.push({ op: "finish", key }),
      stop: () => actions.push({ op: "stop" }),
    },
  };
}

test("speaks assistant text across tool calls in one continuous stream and ignores reasoning, tools and sync", () => {
  const { actions, sink } = createMockSink(true);
  const proj = createSpeechProjection(sink);

  // Snapshot sync MUST NOT trigger any speech
  proj.sync(dummyState);
  assert.equal(actions.length, 0);

  // Reasoning and tool events MUST be ignored
  proj.receive(mkEvent("message.reasoning.delta", { messageId: "m1", partId: "r1", delta: "先思考一下" }), dummyState);
  assert.equal(actions.length, 0);

  // First assistant reply segment before tool call
  proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta: "我先检查一下" }), dummyState);
  proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta: "配置文件。" }), dummyState);
  proj.receive(mkEvent("message.completed", { messageId: "m1", content: [] }), dummyState);

  // Tool execution in the middle of the same Run -> ignored without breaking the active stream
  proj.receive(mkEvent("tool.started", { toolCallId: "t1", toolName: "read" }), dummyState);
  proj.receive(mkEvent("tool.output.delta", { toolCallId: "t1", delta: "secret file body" }), dummyState);
  proj.receive(mkEvent("tool.completed", { toolCallId: "t1", outcome: "success", tool: { toolName: "read" } }), dummyState);

  // Second assistant reply segment after tool finishes -> appended to the SAME stream!
  proj.receive(mkEvent("message.text.delta", { messageId: "m2", partId: "p2", delta: "已经修好了。" }), dummyState);
  proj.receive(mkEvent("message.completed", { messageId: "m2", content: [] }), dummyState);
  proj.receive(mkEvent("run.finished", { status: "completed" }), dummyState);

  const starts = actions.filter((a) => a.op === "start");
  const finishes = actions.filter((a) => a.op === "finish");
  assert.equal(starts.length, 1);
  assert.equal(finishes.length, 1);
  assert.equal(starts[0].key, finishes[0].key);

  const combinedText = actions
    .filter((a) => a.op === "delta")
    .map((a) => a.text)
    .join("");
  assert.equal(combinedText, "我先检查一下配置文件。\n已经修好了。\n");
});

test("strips fenced code blocks split across streaming deltas and in full markdown", () => {
  const { actions, sink } = createMockSink(true);
  const proj = createSpeechProjection(sink);

  const chunks = [
    "看下面这段代码：\n``",
    "`ts\nconst secret = 123;\nconsole.log(secret);\n`",
    "``\n代码后面继续解释原因。",
  ];
  for (const delta of chunks) {
    proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta }), dummyState);
  }
  proj.receive(mkEvent("run.finished", { status: "completed" }), dummyState);

  const spoken = actions
    .filter((a) => a.op === "delta")
    .map((a) => a.text)
    .join("");
  assert.equal(spoken.includes("secret"), false);
  assert.equal(spoken.replace(/\n+/g, "\n"), "看下面这段代码：\n代码后面继续解释原因。");

  assert.equal(
    stripCodeBlocks("前言\n```python\nprint('ignore')\n```\n结论"),
    "前言\n\n结论",
  );
});

test("stops immediately on user prompt, session reset or cancelled run; composeProjections fans out cleanly", () => {
  const { actions, sink, setAutoSpeak } = createMockSink(true);
  let secondaryResets = 0;
  const secondary = {
    user() {},
    receive() {},
    failed() {},
    sync() {},
    reset() {
      secondaryResets += 1;
    },
  };
  const composed = composeProjections(secondary, createSpeechProjection(sink));

  composed.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta: "正在说话" }), dummyState);
  composed.receive(mkEvent("run.finished", { status: "cancelled" }), dummyState);
  assert.equal(actions.at(-1).op, "stop");

  // Disabled autoSpeak produces zero commands on delta
  setAutoSpeak(false);
  const countBefore = actions.length;
  composed.receive(mkEvent("message.text.delta", { messageId: "m2", partId: "p2", delta: "静音内容" }), dummyState);
  assert.equal(actions.length, countBefore);

  // Reset fans out to all projections
  composed.reset();
  assert.equal(secondaryResets, 1);
  assert.equal(actions.at(-1).op, "stop");
});

test("strips markdown tables and URLs across streaming deltas and full markdown", () => {
  const { actions, sink } = createMockSink(true);
  const proj = createSpeechProjection(sink);

  const chunks = [
    "以下是抖音收藏结果：\n",
    "| 作者 | 标题 | 链接 |\n",
    "| --- | --- | --- |\n",
    "| 作者A | 视频1 | https://www.douyin.com/video/123456 |\n",
    "详情见 ht",
    "tps://p3-pc-sign.douyinpic.com/long-url?x=1&y=2 已经汇总完毕。",
  ];
  for (const delta of chunks) {
    proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta }), dummyState);
  }
  proj.receive(mkEvent("run.finished", { status: "completed" }), dummyState);

  const spoken = actions
    .filter((a) => a.op === "delta")
    .map((a) => a.text)
    .join("");
  assert.equal(spoken.includes("作者A"), false);
  assert.equal(spoken.includes("https://"), false);
  assert.equal(spoken.includes("douyinpic"), false);
  assert.equal(spoken.replace(/\s+/g, " ").trim(), "以下是抖音收藏结果： 详情见 已经汇总完毕。");

  const manual = stripNonSpeechMarkdown(
    "总结：\n\n| 列1 | 列2 |\n| --- | --- |\n| 数据 | https://a.com |\n\n参考 [官网](https://example.com/a) 和 https://b.com/c 结束。",
  );
  assert.equal(manual, "总结：\n\n参考 官网 和  结束。");
});

test("automatically starts a new stream when the underlying stream died mid-run", () => {
  const actions = [];
  let aliveKey = null;
  const sink = {
    isAutoSpeakEnabled: () => true,
    isStreamActive: (key) => aliveKey === key,
    startRunStream: (key, sessionId) => {
      aliveKey = key;
      actions.push({ op: "start", key, sessionId });
    },
    appendDelta: (key, text) => actions.push({ op: "delta", key, text }),
    finishRunStream: (key) => {
      if (aliveKey === key) aliveKey = null;
      actions.push({ op: "finish", key });
    },
    stop: () => {
      aliveKey = null;
      actions.push({ op: "stop" });
    },
  };

  const proj = createSpeechProjection(sink);
  proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta: "我先帮你查一下。" }), dummyState);
  proj.receive(mkEvent("message.completed", { messageId: "m1", content: [] }), dummyState);

  // Simulate upstream WebSocket disconnect during a long tool call
  aliveKey = null;

  proj.receive(mkEvent("message.text.delta", { messageId: "m2", partId: "p2", delta: "已经查完啦。" }), dummyState);
  proj.receive(mkEvent("run.finished", { status: "completed" }), dummyState);

  const starts = actions.filter((a) => a.op === "start");
  const finishes = actions.filter((a) => a.op === "finish");
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].key, starts[1].key);
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].key, starts[1].key);
});

test("isStopSpeechCommand matches mute command and manual stop stays silent until next run", () => {
  assert.equal(isStopSpeechCommand("闭嘴"), true);
  assert.equal(isStopSpeechCommand("  闭嘴！ "), true);
  assert.equal(isStopSpeechCommand("闭嘴。"), true);
  assert.equal(isStopSpeechCommand("请帮我写一句闭嘴的台词"), false);

  const actions = [];
  let aliveKey = null;
  let manuallyStopped = false;
  const sink = {
    isAutoSpeakEnabled: () => true,
    isStreamActive: (key) => aliveKey === key,
    isManuallyStopped: () => manuallyStopped,
    clearManualStop: () => {
      manuallyStopped = false;
    },
    startRunStream: (key, sessionId) => {
      aliveKey = key;
      manuallyStopped = false;
      actions.push({ op: "start", key, sessionId });
    },
    appendDelta: (key, text) => actions.push({ op: "delta", key, text }),
    finishRunStream: (key) => {
      if (aliveKey === key) aliveKey = null;
      actions.push({ op: "finish", key });
    },
    stop: () => {
      aliveKey = null;
      manuallyStopped = true;
      actions.push({ op: "stop" });
    },
  };

  const proj = createSpeechProjection(sink);
  proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta: "正在播报长内容" }), dummyState);

  // User says "闭嘴" -> sink.stop() (clearImmediate) without cancelling run
  sink.stop();

  // Remaining deltas in the SAME run must NOT re-open speech
  proj.receive(mkEvent("message.text.delta", { messageId: "m1", partId: "p1", delta: "后续内容不应继续播报" }), dummyState);
  proj.receive(mkEvent("run.finished", { status: "completed" }), dummyState);
  assert.equal(actions.filter((a) => a.op === "start").length, 1);

  // Next run resumes normal auto-speak automatically
  proj.receive(mkEvent("message.text.delta", { messageId: "m2", partId: "p2", delta: "下一轮正常播报" }), dummyState);
  proj.receive(mkEvent("run.finished", { status: "completed" }), dummyState);
  assert.equal(actions.filter((a) => a.op === "start").length, 2);
});
