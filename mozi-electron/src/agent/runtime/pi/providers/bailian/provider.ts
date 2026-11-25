import {
  THINKING_LEVELS,
  type ModelSelection,
} from "../../../../../../../shared/agent";
import {
  ModelRuntime,
  type ProviderConfig,
  type ProviderModelConfig,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";

type RuntimeModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;
type ProviderChatModelConfig = Extract<
  ProviderModelConfig,
  { reasoning: boolean }
> & {
  samplingParamsByThinkingLevel?: RuntimeModel["samplingParamsByThinkingLevel"];
};

export const BAILIAN_PROVIDER = "bailian-tp";
export const BAILIAN_ENDPOINT =
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
export const BAILIAN_API = "openai-responses";

const BUILTIN_INDIVIDUAL_PROVIDER = "qwen-token-plan-individual-cn";
const BUILTIN_FULL_PROVIDER = "qwen-token-plan-cn";
const PI_INDIVIDUAL_CATALOG_URL = `https://pi.dev/api/models/providers/${BUILTIN_INDIVIDUAL_PROVIDER}?types=chat`;
const PI_FULL_CATALOG_URL = `https://pi.dev/api/models/providers/${BUILTIN_FULL_PROVIDER}?types=chat`;
const BAILIAN_MODELS_URL = `${BAILIAN_ENDPOINT}/models`;
const BAILIAN_CATALOG_SCHEMA_VERSION = 1;
const BAILIAN_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const BAILIAN_NON_THINKING_MAX_OUTPUT_TOKENS = 131_072;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const QWEN_IMAGE_LIMITS: ProviderChatModelConfig["inputLimits"] = {
  images: {
    resize: {
      maxWidth: 2000,
      maxHeight: 2000,
      maxBytes: 4_718_592,
      jpegQuality: 80,
    },
  },
};

const NON_CHAT_MODEL_ID =
  /-(image|audio|tts|asr|realtime|embedding|rerank|t2v|i2v|video)\b|^(wanx?|cosyvoice|sambert|paraformer|text-embedding|gte-|qwen-vl-ocr|happyhorse|decision-model|systemone|auto$)/i;

/** Supplemental Token Plan Individual models kept ahead of static SDK releases and for existing sessions. */
const SUPPLEMENTAL_INDIVIDUAL_MODELS: ProviderChatModelConfig[] = [
  {
    id: "qwen4-max",
    name: "Qwen4 Max",
    reasoning: true,
    input: ["text", "image"],
    inputLimits: QWEN_IMAGE_LIMITS,
    cost: ZERO_COST,
    contextWindow: 1_000_000,
    maxTokens: 262_144,
  },
  {
    id: "qwen3.8-max-preview",
    name: "Qwen3.8 Max Preview",
    reasoning: true,
    input: ["text", "image"],
    inputLimits: QWEN_IMAGE_LIMITS,
    cost: ZERO_COST,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    reasoning: true,
    input: ["text", "image"],
    inputLimits: QWEN_IMAGE_LIMITS,
    cost: ZERO_COST,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
  },
  {
    id: "deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    reasoning: true,
    input: ["text", "image"],
    inputLimits: QWEN_IMAGE_LIMITS,
    cost: ZERO_COST,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
  },
];

type RefreshModels = NonNullable<ProviderConfig["refreshModels"]>;
type RefreshContext = Parameters<RefreshModels>[0];

export interface BailianSeedCatalog {
  individual: ProviderChatModelConfig[];
  metadata: Map<string, ProviderChatModelConfig>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toChatModelConfig(entry: unknown): ProviderChatModelConfig | undefined {
  if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
    return undefined;
  }
  if (entry.type !== undefined && entry.type !== "chat") return undefined;
  const id = entry.id.trim();
  const input: ("text" | "image")[] = Array.isArray(entry.input)
    ? entry.input.filter(
        (item): item is "text" | "image" => item === "text" || item === "image",
      )
    : ["text"];
  const contextWindow =
    typeof entry.contextWindow === "number" && entry.contextWindow > 0
      ? entry.contextWindow
      : 1_000_000;
  const maxTokens =
    typeof entry.maxTokens === "number" && entry.maxTokens > 0
      ? entry.maxTokens
      : BAILIAN_NON_THINKING_MAX_OUTPUT_TOKENS;
  return {
    type: "chat",
    id,
    name:
      typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : id,
    reasoning: typeof entry.reasoning === "boolean" ? entry.reasoning : true,
    input: input.length > 0 ? input : ["text"],
    ...(isRecord(entry.inputLimits)
      ? {
          inputLimits:
            entry.inputLimits as ProviderChatModelConfig["inputLimits"],
        }
      : {}),
    cost: isRecord(entry.cost)
      ? {
          input: typeof entry.cost.input === "number" ? entry.cost.input : 0,
          output: typeof entry.cost.output === "number" ? entry.cost.output : 0,
          cacheRead:
            typeof entry.cost.cacheRead === "number" ? entry.cost.cacheRead : 0,
          cacheWrite:
            typeof entry.cost.cacheWrite === "number"
              ? entry.cost.cacheWrite
              : 0,
        }
      : ZERO_COST,
    contextWindow,
    maxTokens,
  };
}

function modelSortTuple(id: string): [number, number, number, number, number] {
  const lower = id.toLowerCase();
  const family = lower.startsWith("qwen")
    ? 0
    : lower.startsWith("deepseek")
      ? 1
      : lower.startsWith("glm")
        ? 2
        : 3;
  const versionMatch = /(\d+)(?:\.(\d+))?/.exec(lower);
  const major = versionMatch ? Number(versionMatch[1]) : 0;
  const minor = versionMatch?.[2] ? Number(versionMatch[2]) : 0;
  const tier = /-(max|pro)\b/.test(lower)
    ? 3
    : /-plus\b/.test(lower)
      ? 2
      : /-flash\b/.test(lower)
        ? 1
        : 0;
  const release = /-preview\b|-\d{4}$/.test(lower) ? 0 : 1;
  return [family, -major, -minor, -tier, -release];
}

export function sortBailianModels(
  models: readonly ProviderChatModelConfig[],
): ProviderChatModelConfig[] {
  return [...models].sort((a, b) => {
    const left = modelSortTuple(a.id);
    const right = modelSortTuple(b.id);
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    return a.id.localeCompare(b.id);
  });
}

export function adaptBailianModel(
  model: ProviderChatModelConfig,
): ProviderChatModelConfig {
  const compat =
    model.compat && "supportsDeveloperRole" in model.compat
      ? model.compat
      : undefined;
  return {
    ...model,
    type: "chat",
    api: BAILIAN_API,
    baseUrl: BAILIAN_ENDPOINT,
    compat: {
      supportsDeveloperRole: compat?.supportsDeveloperRole ?? false,
    },
    ...(model.reasoning
      ? {
          thinkingLevelMap: {
            xhigh: "xhigh",
            max: "max",
          },
        }
      : {}),
    samplingParams: {
      ...model.samplingParams,
      tools: [{ type: "web_search" }, { type: "web_extractor" }],
    },
    samplingParamsByThinkingLevel: {
      // off：Pi 发送 reasoning.effort: "none"，仅保留非思考模式支持的搜索工具。
      off: { tools: [{ type: "web_search" }] },
      // 非 off：显式开启思考并提供网页提取；具体强度仍由 Pi 的 reasoning.effort 控制。
      minimal: {
        enable_thinking: true,
        tools: [{ type: "web_search" }, { type: "web_extractor" }],
      },
      low: {
        enable_thinking: true,
        tools: [{ type: "web_search" }, { type: "web_extractor" }],
      },
      medium: {
        enable_thinking: true,
        tools: [{ type: "web_search" }, { type: "web_extractor" }],
      },
      high: {
        enable_thinking: true,
        tools: [{ type: "web_search" }, { type: "web_extractor" }],
      },
      xhigh: {
        enable_thinking: true,
        tools: [{ type: "web_search" }, { type: "web_extractor" }],
      },
      max: {
        enable_thinking: true,
        tools: [{ type: "web_search" }, { type: "web_extractor" }],
      },
    },
  };
}

function mergeBailianModels(
  baseline: readonly ProviderChatModelConfig[],
  updates: readonly ProviderChatModelConfig[],
): ProviderChatModelConfig[] {
  const merged = new Map<string, ProviderChatModelConfig>();
  for (const model of baseline) merged.set(model.id, model);
  for (const model of updates) merged.set(model.id, model);
  return sortBailianModels([...merged.values()]).map(adaptBailianModel);
}

function storedModels(stored: unknown): ProviderChatModelConfig[] {
  if (!isRecord(stored) || !Array.isArray(stored.models)) return [];
  return stored.models.flatMap((item) => {
    const parsed = toChatModelConfig(item);
    return parsed ? [parsed] : [];
  });
}

function fallbackBailianModel(id: string): ProviderChatModelConfig {
  const isQwenVision = /^qwen/i.test(id);
  return {
    type: "chat",
    id,
    name: id,
    reasoning: true,
    input: isQwenVision ? ["text", "image"] : ["text"],
    ...(isQwenVision ? { inputLimits: QWEN_IMAGE_LIMITS } : {}),
    cost: ZERO_COST,
    contextWindow: 1_000_000,
    maxTokens: BAILIAN_NON_THINKING_MAX_OUTPUT_TOKENS,
  };
}

async function fetchPiCatalog(
  url: string,
  signal: AbortSignal,
): Promise<ProviderChatModelConfig[]> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
  });
  if (!response.ok) {
    throw new Error(`Bailian catalog HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  const entries = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.models)
      ? payload.models
      : isRecord(payload)
        ? Object.values(payload)
        : undefined;
  if (!entries) throw new Error("Unrecognized Bailian catalog payload");
  return entries.flatMap((entry) => {
    const parsed = toChatModelConfig(entry);
    return parsed ? [parsed] : [];
  });
}

async function fetchEndpointModelIds(
  apiKey: string,
  signal: AbortSignal,
): Promise<string[]> {
  const response = await fetch(BAILIAN_MODELS_URL, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  });
  if (!response.ok) {
    throw new Error(`Bailian models endpoint HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  const list =
    isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload)
        ? payload
        : undefined;
  if (!list) throw new Error("Unrecognized Bailian /models payload");
  return list.flatMap((item) =>
    isRecord(item) &&
    typeof item.id === "string" &&
    item.id.trim() &&
    !NON_CHAT_MODEL_ID.test(item.id.trim())
      ? [item.id.trim()]
      : [],
  );
}

async function discoverBailianModels(
  seed: BailianSeedCatalog,
  apiKey: string | undefined,
  signal: AbortSignal,
): Promise<ProviderChatModelConfig[]> {
  const [individualResult, fullResult, endpointResult] =
    await Promise.allSettled([
      fetchPiCatalog(PI_INDIVIDUAL_CATALOG_URL, signal),
      fetchPiCatalog(PI_FULL_CATALOG_URL, signal),
      apiKey
        ? fetchEndpointModelIds(apiKey, signal)
        : Promise.reject(new Error("No API key")),
    ]);

  const metadata = new Map(seed.metadata);
  if (fullResult.status === "fulfilled") {
    for (const model of fullResult.value) metadata.set(model.id, model);
  }
  if (individualResult.status === "fulfilled") {
    for (const model of individualResult.value) metadata.set(model.id, model);
  }

  const discovered = new Map<string, ProviderChatModelConfig>();
  let anySourceSucceeded = false;

  if (individualResult.status === "fulfilled" && individualResult.value.length > 0) {
    anySourceSucceeded = true;
    for (const model of individualResult.value) {
      discovered.set(model.id, model);
      if (model.id.endsWith("-preview")) {
        const releaseId = model.id.slice(0, -"-preview".length);
        const releaseModel = metadata.get(releaseId);
        if (releaseModel) discovered.set(releaseId, releaseModel);
      }
    }
  }

  if (endpointResult.status === "fulfilled" && endpointResult.value.length > 0) {
    anySourceSucceeded = true;
    for (const id of endpointResult.value) {
      if (!discovered.has(id)) {
        discovered.set(id, metadata.get(id) ?? fallbackBailianModel(id));
      }
    }
  }

  if (!anySourceSucceeded) {
    throw new Error("无法同步百炼 Token Plan 最新模型目录。");
  }
  return [...discovered.values()];
}

export async function loadBailianSeedCatalog(): Promise<BailianSeedCatalog> {
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const metadata = new Map<string, ProviderChatModelConfig>();
  for (const providerId of [BUILTIN_FULL_PROVIDER, BUILTIN_INDIVIDUAL_PROVIDER]) {
    for (const model of runtime.getModels(providerId)) {
      const parsed = toChatModelConfig(model);
      if (parsed) metadata.set(parsed.id, parsed);
    }
  }
  for (const model of SUPPLEMENTAL_INDIVIDUAL_MODELS) {
    metadata.set(model.id, model);
  }
  const individualMap = new Map<string, ProviderChatModelConfig>();
  for (const model of runtime.getModels(BUILTIN_INDIVIDUAL_PROVIDER)) {
    const parsed = toChatModelConfig(model);
    if (parsed) individualMap.set(parsed.id, parsed);
  }
  for (const model of SUPPLEMENTAL_INDIVIDUAL_MODELS) {
    individualMap.set(model.id, model);
  }
  return {
    individual: sortBailianModels([...individualMap.values()]),
    metadata,
  };
}

export function createBailianRefreshModels(
  seed: BailianSeedCatalog,
): RefreshModels {
  return async (context: RefreshContext): Promise<ProviderModelConfig[]> => {
    const current = mergeBailianModels(
      seed.individual,
      storedModels(context.stored),
    );
    if (!context.allowNetwork || context.signal.aborted) {
      return current;
    }
    const rawStored: unknown = context.stored;
    const stored = isRecord(rawStored) ? rawStored : undefined;
    const checkedAt =
      typeof stored?.checkedAt === "number" ? stored.checkedAt : 0;
    if (
      !context.force &&
      stored?.schemaVersion === BAILIAN_CATALOG_SCHEMA_VERSION &&
      checkedAt > 0 &&
      Date.now() >= checkedAt &&
      Date.now() - checkedAt < BAILIAN_REFRESH_INTERVAL_MS
    ) {
      return current;
    }
    const apiKey =
      context.credential?.type === "api_key" && context.credential.key
        ? context.credential.key
        : undefined;
    try {
      const discovered = await discoverBailianModels(
        seed,
        apiKey,
        context.signal,
      );
      if (context.signal.aborted) return current;
      const next = mergeBailianModels(seed.individual, discovered);
      await context.publish({
        persist: {
          schemaVersion: BAILIAN_CATALOG_SCHEMA_VERSION,
          checkedAt: Date.now(),
          models: next,
        } as unknown as Parameters<RefreshContext["publish"]>[0]["persist"],
      });
      return next;
    } catch (error) {
      if (context.force) throw error;
      return current;
    }
  };
}

/** Build the Bailian Token Plan (Individual) provider configuration with live catalog refresh. */
export async function loadBailianProvider(): Promise<ProviderConfig> {
  const seed = await loadBailianSeedCatalog();
  return {
    name: "百炼 Token Plan",
    baseUrl: BAILIAN_ENDPOINT,
    api: BAILIAN_API,
    models: seed.individual.map(adaptBailianModel),
    refreshModels: createBailianRefreshModels(seed),
  };
}

export function supportsBailianWebTools(model: RuntimeModel): boolean {
  return model.provider === BAILIAN_PROVIDER && model.api === BAILIAN_API;
}

/** Append server tools after Pi serializes local tools; samplingParams.tools would replace them. */
export function preserveBailianLocalTools(
  agent: AgentSession["agent"],
  visualBrowser = false,
): void {
  const baseStream = agent.streamFunction;
  agent.streamFunction = (model, context, options) => {
    if (!supportsBailianWebTools(model))
      return baseStream.call(agent, model, context, options);
    const reasoningLevel = options?.reasoning ?? "off";
    const parameters = {
      ...model.samplingParams,
      ...model.samplingParamsByThinkingLevel?.[reasoningLevel],
      ...options?.samplingParams,
    };
    if (!Array.isArray(parameters.tools))
      return baseStream.call(agent, model, context, options);
    const serverTools = visualBrowser
      ? parameters.tools.filter(
          (tool) =>
            !tool ||
            typeof tool !== "object" ||
            !["web_search", "web_extractor"].includes(
              String((tool as { type?: unknown }).type),
            ),
        )
      : parameters.tools;
    const withoutTools = (params: Record<string, unknown> | undefined) => {
      const copy = { ...params };
      delete copy.tools;
      return copy;
    };
    return baseStream.call(
      agent,
      {
        ...model,
        samplingParams: withoutTools(model.samplingParams),
        samplingParamsByThinkingLevel: Object.fromEntries(
          Object.entries(model.samplingParamsByThinkingLevel ?? {}).map(
            ([level, params]) => [level, withoutTools(params)],
          ),
        ),
      },
      context,
      {
        ...options,
        samplingParams: withoutTools(options?.samplingParams),
        onPayload: async (payload, requestModel) => {
          if (payload && typeof payload === "object") {
            const body = payload as {
              tools?: unknown[];
              max_output_tokens?: unknown;
            };
            body.tools = [...(body.tools ?? []), ...serverTools];
            if (
              reasoningLevel === "off" &&
              /^qwen/i.test(requestModel.id) &&
              typeof body.max_output_tokens === "number" &&
              body.max_output_tokens > BAILIAN_NON_THINKING_MAX_OUTPUT_TOKENS
            ) {
              body.max_output_tokens = BAILIAN_NON_THINKING_MAX_OUTPUT_TOKENS;
            }
          }
          return options?.onPayload?.(payload, requestModel);
        },
      },
    );
  };
}

/** Bind tools to a session without changing the shared provider catalog. */
export function withBailianWebTools(
  model: RuntimeModel,
  selection: ModelSelection,
): RuntimeModel {
  if (!supportsBailianWebTools(model)) return model;
  const toolsFor = (thinking: boolean) => [
    ...(selection.webSearch !== false ? [{ type: "web_search" }] : []),
    ...(thinking && selection.webExtractor !== false
      ? [{ type: "web_extractor" }]
      : []),
  ];
  return {
    ...model,
    samplingParams: {
      ...model.samplingParams,
      tools: toolsFor(selection.thinkingLevel !== "off"),
    },
    samplingParamsByThinkingLevel: Object.fromEntries(
      THINKING_LEVELS.map((level) => [
        level,
        {
          ...model.samplingParamsByThinkingLevel?.[level],
          tools: toolsFor(level !== "off"),
        },
      ]),
    ),
  };
}
