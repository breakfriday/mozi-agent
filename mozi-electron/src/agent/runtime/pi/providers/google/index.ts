import type { ProviderPlugin } from "../provider-plugin";
import { quotaRetryFetch } from "./quota-retry";

export const googlePlugin: ProviderPlugin = {
  id: "google",
  source: "builtin",
  authMethods: ["api_key"],
  createConfig: () => ({}),
  configureAgent(agent) {
    const stream = agent.streamFunction;
    agent.streamFunction = (model, context, options) => {
      if (model.provider !== "google" || model.api !== "google-generative-ai" || (options?.maxRetries ?? 0) > 0)
        return stream.call(agent, model, context, options);
      // One retry owner at the HTTP layer: do not add Pi provider retries on top.
      return stream.call(agent, model, context, {
        ...options, maxRetries: 0,
        fetch: quotaRetryFetch(options?.fetch ?? globalThis.fetch, options?.signal, options?.maxRetryDelayMs),
      });
    };
  },
};
