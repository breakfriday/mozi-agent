import type { ProviderPlugin } from "../provider-plugin";

export const googlePlugin: ProviderPlugin = {
  id: "google",
  source: "builtin",
  authMethods: ["api_key"],
  createConfig: () => ({}),
};
