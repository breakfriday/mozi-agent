import type { ProviderPlugin } from "../provider-plugin";
import { supplementGoogleModels } from "./provider";

export const googlePlugin: ProviderPlugin = {
  id: "google",
  source: "builtin",
  authMethods: ["api_key"],
  createConfig: () => ({}),
  validateRuntime: supplementGoogleModels,
};
