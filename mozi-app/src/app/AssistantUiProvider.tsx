import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useEffect, useMemo, type PropsWithChildren } from "react";
import { modelActions } from "@/agent/modelActions";
import { agentController } from "@/agent/agentController";
import { useAgentStore } from "@/agent/agentStore";
import { convertAssistantMessage } from "@/agent/assistantMessage";
import { selectChatMessages } from "@/agent/submissionState";
import { initializeVoiceInputStore } from "@/store/useVoiceInputStore";

const convertMessage = (message: ThreadMessageLike) => message;

async function onNew(message: AppendMessage) {
  const text = message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  await agentController.submit(text);
}

// The assistant-ui adapter lives for the entire app, across route changes.
// Other Agent views may use the domain store/controller directly.
export function AssistantUiProvider({ children }: PropsWithChildren) {
  useEffect(() => agentController.initialize(), []);
  useEffect(() => modelActions.initialize(), []);
  useEffect(() => initializeVoiceInputStore(), []);
  const sessionId = useAgentStore((state) => state.sessionId);
  const localSessionId = useAgentStore((state) => state.localSessionId);
  const sessions = useAgentStore((state) => state.sessions);
  const sessionsLoading = useAgentStore((state) => state.sessionsLoading);
  const sessionOperation = useAgentStore((state) => state.sessionOperation);
  const connected = useAgentStore((state) => state.runtime.state === "ready");
  const threads = useMemo(() => sessions.map((session) => ({
    id: session.sessionId, remoteId: session.sessionId, title: session.title, status: "regular" as const,
  })), [sessions]);
  const authoritativeMessages = useAgentStore((state) => state.messages);
  const pendingSubmissions = useAgentStore((state) => state.pendingSubmissions);
  const messageOrder = useAgentStore((state) => state.messageOrder);
  const tools = useAgentStore((state) => state.tools);
  const isRunning = useAgentStore((state) => state.activeRunId !== null);
  const isSubmitting = useAgentStore((state) => state.inFlightSubmissionId !== null);
  const syncing = useAgentStore((state) => state.syncStatus === "syncing");
  const messages = useMemo(() => selectChatMessages({ messages: authoritativeMessages, pendingSubmissions, messageOrder })
    .map(message => convertAssistantMessage(message, tools)),
    [authoritativeMessages, pendingSubmissions, messageOrder, tools]);
  const hasUnknownSubmission = Object.values(pendingSubmissions).some((submission) => submission.status === "unknown");
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage,
    isRunning,
    isLoading: syncing,
    isSendDisabled: isRunning || isSubmitting || syncing || hasUnknownSubmission || sessionOperation !== null || (!!sessionId && !connected),
    adapters: {
      threadList: {
        threadId: sessionId ?? localSessionId,
        threads,
        isLoading: sessionsLoading,
        onSwitchToNewThread: agentController.newSession,
        onSwitchToThread: agentController.activateSession,
        onRename: agentController.renameSession,
        onDelete: agentController.deleteSession,
      },
    },
    onNew,
    onCancel: agentController.cancel,
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      {children}
    </AssistantRuntimeProvider>
  );
}
