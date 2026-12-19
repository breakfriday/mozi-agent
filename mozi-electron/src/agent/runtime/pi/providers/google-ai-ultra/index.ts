import type { ProviderPlugin } from "../provider-plugin";
import { failure } from "../../../../errors";
import {
  configureGoogleAiUltraRuntime,
  GOOGLE_AI_ULTRA_PROVIDER,
} from "./provider";

export const googleAiUltraPlugin: ProviderPlugin = {
  id: GOOGLE_AI_ULTRA_PROVIDER,
  source: "builtin",
  authMethods: ["oauth"],
  settingsEditable: false,
  endpointLocked: true,
  createConfig: () => ({}),
  validateRuntime: (runtime, context) =>
    configureGoogleAiUltraRuntime(runtime, context),
  oauth: {
    prompt: {
      message: "自动回调未完成时，可粘贴本次登录的完整回调 URL。",
      placeholder: "http://127.0.0.1:<端口>/oauth2callback?code=…&state=…",
    },
    normalizeInput(value) {
      let url: URL;
      try {
        url = new URL(value.trim());
      } catch {
        throw failure("INVALID_ARGUMENT", "请输入完整回调 URL。");
      }
      if (url.hostname === "localhost") {
        url.hostname = "127.0.0.1";
      }
      if (
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        !url.port ||
        url.pathname !== "/oauth2callback" ||
        url.username ||
        url.password ||
        !url.searchParams.get("code") ||
        !url.searchParams.get("state")
      ) {
        throw failure(
          "INVALID_ARGUMENT",
          "请输入本次登录的 127.0.0.1:<端口>/oauth2callback 回调 URL，不支持直接导入 token。",
        );
      }
      return url.href;
    },
    successMessage: "Google AI Ultra 授权已保存。",
    failureMessage: (error) =>
      error instanceof Error &&
      /did not grant access to the Google AI Ultra plan/.test(error.message)
        ? "未授予 Google AI Ultra 访问权限，请重新登录并勾选所需权限。"
        : "Google AI Ultra 登录未完成，请检查网络或授权状态后重试。",
  },
};
