import type { ModelRuntime, ProviderConfig } from "@earendil-works/pi-coding-agent";

type ModelConfig = NonNullable<ProviderConfig["models"]>[number];

/** Catalog supplement for Pi 1.5.1. Prefer SDK/user entries when already present.
 * Sources (2026-12-02): https://aistudio.google.com/docs/models
 * https://aistudio.google.com/docs/pricing (standard paid-tier USD / 1M tokens).
 * Use the synchronous output limit, not background long-decode's 1M limit.
 */
export function getGoogleSupplementalModels(): ModelConfig[] {
  return [
    { id: "gemini-4-neon", name: "Gemini 4 Neon", inputPrice: 3, outputPrice: 15, cacheRead: 0.15 },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", inputPrice: 4, outputPrice: 20, cacheRead: 0.2 },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", inputPrice: 1.5, outputPrice: 7.5, cacheRead: 0.075 },
  ].map(({ id, name, inputPrice, outputPrice, cacheRead }) => ({
    id,
    name,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    cost: { input: inputPrice, output: outputPrice, cacheRead, cacheWrite: 0 },
    // Expose the common Gemini 4 levels supported by the pinned Pi adapter.
    thinkingLevelMap: {
      off: null, minimal: null, low: "low", medium: "medium", high: "high",
      xhigh: null, max: null,
    },
  }));
}

export function supplementGoogleModels(runtime: ModelRuntime): void {
  const existing = runtime.getModels("google");
  const missing = getGoogleSupplementalModels().filter(
    (model) => !existing.some((current) => current.id === model.id),
  );
  if (!missing.length) return;
  // Runs after saved provider settings: preserve custom models, same-ID overrides,
  // and endpoint/API overrides. Extension registration replaces the model array.
  runtime.registerProvider("google", {
    models: [
      ...existing,
      ...missing.map((model) => ({
        ...model,
        api: existing[0]?.api ?? "google-generative-ai",
        baseUrl: existing[0]?.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta",
      })),
    ],
  });
}
