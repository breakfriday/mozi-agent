import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WORDCRAFT_GUIDELINES } from "../sessions/prompt/wordcraft-guidelines";

export { WORDCRAFT_GUIDELINES };

export const WORDCRAFT_TOOL_NAME = "wordcraft";
export const DEFAULT_WORDCRAFT_CONTROL_PORT = 17981;
export const WORDCRAFT_TIMEOUT_MS = 15_000;

export type WordcraftErrorCode =
  | "INVALID_ARGUMENT"
  | "UNAVAILABLE"
  | "NOT_FOUND"
  | "EXECUTION_FAILED"
  | "CANCELLED"
  | "TIMEOUT";

export class WordcraftFailure extends Error {
  constructor(
    readonly code: WordcraftErrorCode,
    message: string,
  ) {
    const prefix = `[${code}] `;
    super(message.startsWith(prefix) ? message : prefix + message);
    this.name = "WordcraftFailure";
  }
}

export interface WordcraftBinaries {
  appBin?: string;
  controlPort: number;
}

export interface WordcraftDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
  existsSync?: (candidate: string) => boolean;
  realpathSync?: (candidate: string) => string;
  readFileSync?: (filePath: string) => string;
  spawn?: typeof nodeSpawn;
  connect?: (host: string, port: number) => net.Socket;
  probePort?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

function getAppCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const candidates: string[] = [];
    if (env.LOCALAPPDATA) {
      candidates.push(
        path.win32.join(env.LOCALAPPDATA, "Programs", "ArtCraft", "WordCraft", "wordcraft.exe"),
      );
    }
    candidates.push("C:\\Program Files\\ArtCraft\\WordCraft\\wordcraft.exe");
    return candidates;
  }
  return [
    "/usr/bin/wordcraft",
    "/usr/local/bin/wordcraft",
    "/Applications/WordCraft.app/Contents/MacOS/wordcraft",
  ];
}

function resolveCandidate(
  explicit: string | undefined,
  candidates: readonly string[],
  existsSync: (candidate: string) => boolean,
): string | undefined {
  const trimmed = explicit?.trim();
  if (trimmed) return existsSync(trimmed) ? trimmed : undefined;
  return candidates.find((candidate) => existsSync(candidate));
}

export function resolveWordcraftBinaries(deps: WordcraftDeps = {}): WordcraftBinaries {
  const env = deps.env ?? process.env ?? {};
  const platform = deps.platform ?? process.platform;
  const check = deps.existsSync ?? fs.existsSync;
  const rawPort = Number(env.MOZI_WORDCRAFT_CONTROL_PORT ?? env.WORDCRAFT_CONTROL_PORT);
  const controlPort =
    Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
      ? rawPort
      : DEFAULT_WORDCRAFT_CONTROL_PORT;
  return {
    appBin: resolveCandidate(
      env.MOZI_WORDCRAFT_BIN,
      getAppCandidates(platform, env),
      check,
    ),
    controlPort,
  };
}

export function resolveControlKeyPath(controlPort: number, deps: WordcraftDeps = {}): string {
  const env = deps.env ?? process.env ?? {};
  const platform = deps.platform ?? process.platform;
  const home = deps.homedir ?? os.homedir();
  const fileName = `control-key.local-${controlPort}`;

  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path.win32.join(home, "AppData", "Roaming");
    return path.win32.join(appData, "WordCraft", fileName);
  }
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", "WordCraft", fileName);
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.posix.join(home, ".config");
  return path.join(configHome, "wordcraft", fileName);
}

function resolveControlKey(controlPort: number, deps: WordcraftDeps): string {
  const env = deps.env ?? process.env ?? {};
  const explicit = (env.MOZI_WORDCRAFT_CONTROL_KEY ?? env.WORDCRAFT_CONTROL_KEY)?.trim();
  if (explicit) return explicit;

  const keyPath = resolveControlKeyPath(controlPort, deps);
  const readText = deps.readFileSync ?? ((p: string) => fs.readFileSync(p, "utf8"));
  try {
    const key = readText(keyPath).trim();
    if (key) return key;
  } catch {
    /* Handled below */
  }
  throw new WordcraftFailure(
    "UNAVAILABLE",
    `未找到 WordCraft 本地控制密钥（${keyPath} 或 WORDCRAFT_CONTROL_KEY）。`,
  );
}

function defaultProbePort(host: string, port: number, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type WordcraftAction = "preview";

export const WORDCRAFT_SCHEMA = {
  type: "object",
  required: ["action", "path"],
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["preview"],
      description: "要执行的 WordCraft 操作；目前支持 preview（在桌面窗口打开或原地刷新预览文档）",
    },
    path: {
      type: "string",
      minLength: 1,
      description: "要在桌面 WordCraft 窗口中打开或原地刷新查看的文档路径（如 report.docx）",
    },
    forceReload: {
      type: "boolean",
      description:
        "当窗口中该文档存在用户未保存修改（dirty=true）时是否强制丢弃手改并重新加载（默认 false）",
    },
  },
};

interface ControlClient {
  execute<T = unknown>(command: string, params?: Record<string, unknown>): Promise<T>;
}

async function withWordcraftControlChannel<T>(
  controlPort: number,
  controlKey: string,
  signal: AbortSignal | undefined,
  deps: WordcraftDeps,
  fn: (client: ControlClient) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new WordcraftFailure("CANCELLED", "预览操作已取消。");

  const connectFn = deps.connect ?? ((host: string, port: number) => net.createConnection({ host, port }));
  const socket = connectFn("127.0.0.1", controlPort);

  let nextId = 1;
  let buffer = "";
  let closedError: Error | undefined;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  const failAll = (error: Error) => {
    if (!closedError) closedError = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  socket.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf("\n");
      if (!line) continue;
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        continue;
      }
      if (typeof msg.id !== "number") continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (msg.ok === true) {
        waiter.resolve(msg.result);
      } else {
        waiter.reject(
          new WordcraftFailure(
            "EXECUTION_FAILED",
            typeof msg.error === "string" && msg.error.trim()
              ? msg.error.trim()
              : "WordCraft 控制指令执行失败。",
          ),
        );
      }
    }
  });

  socket.once("error", (err) => {
    failAll(new WordcraftFailure("UNAVAILABLE", `无法连接 WordCraft 控制端口：${err.message}`));
  });
  socket.once("close", () => {
    failAll(new WordcraftFailure("UNAVAILABLE", "WordCraft 控制连接已关闭。"));
  });

  const onAbort = () => {
    socket.destroy();
    failAll(new WordcraftFailure("CANCELLED", "预览操作已取消。"));
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    socket.destroy();
    failAll(new WordcraftFailure("TIMEOUT", "WordCraft 窗口刷新超时。"));
  }, WORDCRAFT_TIMEOUT_MS);

  try {
    if (socket.connecting) {
      await new Promise<void>((resolve, reject) => {
        const onConnect = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(new WordcraftFailure("UNAVAILABLE", `无法连接 WordCraft 控制端口：${err.message}`));
        };
        const cleanup = () => {
          socket.off("connect", onConnect);
          socket.off("error", onError);
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
    }

    return await fn({
      execute<R = unknown>(command: string, params: Record<string, unknown> = {}): Promise<R> {
        if (closedError) return Promise.reject(closedError);
        const id = nextId++;
        const payload =
          JSON.stringify({
            id,
            key: controlKey,
            method: "engine.execute",
            params: { command, params },
          }) + "\n";

        return new Promise<R>((resolve, reject) => {
          pending.set(id, {
            resolve: resolve as (value: unknown) => void,
            reject,
          });
          socket.write(payload, (err) => {
            if (err) {
              pending.delete(id);
              reject(new WordcraftFailure("UNAVAILABLE", `发送控制指令失败：${err.message}`));
            }
          });
        });
      },
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    socket.destroy();
  }
}

function normalizeComparablePath(
  filePath: string,
  realpathSync: (candidate: string) => string,
): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export interface WordcraftPreviewResult {
  status: "launched" | "opened" | "reloaded" | "conflict_dirty";
  path: string;
  controlPort: number;
  docId?: number;
  ready?: boolean;
  message?: string;
}

export async function previewInWordcraft(options: {
  targetPath: string;
  forceReload?: boolean;
  cwd: string;
  signal?: AbortSignal;
  binaries: WordcraftBinaries;
  deps?: WordcraftDeps;
}): Promise<WordcraftPreviewResult> {
  const deps = options.deps ?? {};
  const existsSync = deps.existsSync ?? fs.existsSync;
  const realpathSync = deps.realpathSync ?? fs.realpathSync;
  const probePort = deps.probePort ?? defaultProbePort;
  const sleep = deps.sleep ?? defaultSleep;
  const spawnFn = deps.spawn ?? nodeSpawn;

  const { appBin, controlPort } = options.binaries;
  if (!appBin) {
    throw new WordcraftFailure(
      "UNAVAILABLE",
      "未找到 WordCraft 桌面应用（/usr/bin/wordcraft 或 MOZI_WORDCRAFT_BIN）。",
    );
  }
  const resolvedPath = path.resolve(options.cwd, options.targetPath);
  if (!existsSync(resolvedPath)) {
    throw new WordcraftFailure("NOT_FOUND", `预览文件不存在：${resolvedPath}`);
  }
  const canonicalTarget = normalizeComparablePath(resolvedPath, realpathSync);

  const running = await probePort("127.0.0.1", controlPort, 250);
  if (!running) {
    let launchError: Error | undefined;
    const child = spawnFn(appBin, ["--control", String(controlPort), canonicalTarget], {
      cwd: options.cwd,
      env: deps.env ?? process.env,
      detached: true,
      stdio: "ignore",
    });
    child.once("error", (err) => {
      launchError = err;
    });
    child.once("exit", (code) => {
      if (code && code !== 0) {
        launchError = new Error(`WordCraft 进程异常退出（code=${String(code)}）`);
      }
    });
    child.unref?.();

    let ready = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      if (options.signal?.aborted) {
        throw new WordcraftFailure("CANCELLED", "WordCraft 预览启动已取消。");
      }
      if (launchError) {
        throw new WordcraftFailure(
          "UNAVAILABLE",
          `启动 WordCraft 桌面端失败：${launchError.message}`,
        );
      }
      if (await probePort("127.0.0.1", controlPort, 150)) {
        ready = true;
        break;
      }
      await sleep(120);
    }
    return {
      status: "launched",
      path: canonicalTarget,
      controlPort,
      ready,
    };
  }

  const controlKey = resolveControlKey(controlPort, deps);
  return withWordcraftControlChannel(controlPort, controlKey, options.signal, deps, async (client) => {
    const switched = await client.execute<{
      documents?: Array<{
        id?: number;
        path?: string | null;
        dirty?: boolean;
      }>;
    }>("view.switchWindows");

    const docs = Array.isArray(switched?.documents) ? switched.documents : [];
    const existing = docs.find(
      (doc) =>
        typeof doc.path === "string" &&
        normalizeComparablePath(doc.path, realpathSync) === canonicalTarget,
    );

    if (!existing || typeof existing.id !== "number") {
      const opened = await client.execute<{ id?: number }>("file.open", {
        path: canonicalTarget,
        password: null,
      });
      return {
        status: "opened",
        path: canonicalTarget,
        controlPort,
        docId: typeof opened?.id === "number" ? opened.id : undefined,
      };
    }

    if (existing.dirty && !options.forceReload) {
      return {
        status: "conflict_dirty",
        path: canonicalTarget,
        controlPort,
        docId: existing.id,
        message:
          "该文档在 WordCraft 窗口中有未保存的手动修改，未覆盖刷新；请提示用户先保存，或确认后以 forceReload=true 重新加载。",
      };
    }

    await client.execute("file.closeDocument", {
      id: existing.id,
      force: Boolean(options.forceReload),
    });
    const reopened = await client.execute<{ id?: number }>("file.open", {
      path: canonicalTarget,
      password: null,
    });
    return {
      status: "reloaded",
      path: canonicalTarget,
      controlPort,
      docId: typeof reopened?.id === "number" ? reopened.id : undefined,
    };
  });
}

export function createWordcraftTool(
  sessionCwd: string,
  deps: WordcraftDeps = {},
): ToolDefinition | undefined {
  const binaries = resolveWordcraftBinaries(deps);
  if (!binaries.appBin) return undefined;

  return {
    name: WORDCRAFT_TOOL_NAME,
    label: "WordCraft",
    description:
      "操作桌面 WordCraft 应用，通过 action 选择操作（目前支持 preview：在单例窗口中打开或原地刷新查看本地 .docx/.doc/.odt/.rtf 文档）。",
    promptSnippet: "操作桌面 WordCraft 应用（目前支持在单例窗口打开或原地刷新预览本地文档）。",
    promptGuidelines: [...WORDCRAFT_GUIDELINES],
    parameters: WORDCRAFT_SCHEMA as unknown as ToolDefinition["parameters"],
    executionMode: "sequential",
    async execute(_toolCallId, rawParams, signal) {
      if (!rawParams || typeof rawParams !== "object") {
        throw new WordcraftFailure("INVALID_ARGUMENT", "请提供包含 action 和 path 的参数对象。");
      }
      const params = rawParams as Record<string, unknown>;
      const action = params.action === undefined ? "preview" : params.action;
      if (action !== "preview") {
        throw new WordcraftFailure(
          "INVALID_ARGUMENT",
          `不支持的 WordCraft 操作 action=${String(action)}，目前仅支持 "preview"。`,
        );
      }
      if (typeof params.path !== "string" || !params.path.trim()) {
        throw new WordcraftFailure("INVALID_ARGUMENT", "请提供有效的文档路径 path。");
      }
      const result = await previewInWordcraft({
        targetPath: params.path.trim(),
        forceReload: params.forceReload === true,
        cwd: sessionCwd,
        signal,
        binaries,
        deps,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
      };
    },
  };
}
