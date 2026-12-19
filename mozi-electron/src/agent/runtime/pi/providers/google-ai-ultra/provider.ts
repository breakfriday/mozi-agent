import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const GOOGLE_AI_ULTRA_PROVIDER = "google-ai-ultra";

export function configureGoogleAiUltraRuntime(
  runtime: ModelRuntime,
  context: {
    onInvalidGrant(): void;
  },
): void {
  const provider = runtime.getProvider(GOOGLE_AI_ULTRA_PROVIDER);
  const oauth = provider?.auth.oauth;
  if (!provider || !oauth) return;
  runtime.registerNativeProvider({
    ...provider,
    auth: {
      ...provider.auth,
      oauth: {
        ...oauth,
        refresh: async (credential, signal) => {
          try {
            return await oauth.refresh(credential, signal);
          } catch (error) {
            const message =
              error &&
              typeof error === "object" &&
              "message" in error &&
              typeof error.message === "string"
                ? error.message
                : String(error ?? "");
            if (
              /invalid_grant|unauthorized_client|is no longer valid/.test(
                message,
              )
            ) {
              context.onInvalidGrant();
            }
            // Provider error bodies must not escape through SDK errors or diagnostics.
            // eslint-disable-next-line preserve-caught-error
            throw new Error(
              "Google AI Ultra 凭据刷新失败，请检查网络；授权失效时请重新登录。",
            );
          }
        },
      },
    },
  });
}
