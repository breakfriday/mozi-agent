import {
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  groupPartByType,
  useAui,
} from "@assistant-ui/react";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  AudioMutedOutlined,
  PaperClipOutlined,
  SoundOutlined,
  StopOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { Modal } from "antd";
import { MoziIcon } from "@/components/MoziIcon";
import { useAgentStore } from "@/agent/agentStore";
import { agentController } from "@/agent/agentController";
import { ModelControls } from "./models/ModelControls";
import { SessionSwitcher } from "./sessions/SessionSwitcher";
import { ToolCallCard } from "./tools/ToolCallCard";
import { Reasoning, ReasoningRoot, ReasoningTrigger, ReasoningContent, ReasoningText } from "@/components/assistant-ui/elements/reasoning.aui";
import styles from "./chat.module.css";
import { useEffect, useRef, useState } from "react";
import { RunUsageSummary, TokenMonitorButton } from "../angetTokenMonitor/UsageButtons";
import { bridgeApi } from "@/runtime/bridge";
import { createPageUrl } from "@/runtime/pageUrl";
import { ariaKeymap, formatKeymap, getAction, useAction } from "@/config/action-config";
import { messageKey as resolveMessageKey } from "@/agent/submissionState";
import { isStopSpeechCommand } from "@/agent/speechProjection";
import { useTtsStore } from "@/store/useTtsStore";
import { useVoiceInputStore } from "@/store/useVoiceInputStore";

const suggestions = [
  "检查播放器是否异常",
  "帮我分析一段日志",
  "整理问题排查步骤",
];
const derivedQuickPrompts = [
  {
    label: "总结工作",
    prompt:
      "基于前置会话材料，按项目分组总结完成的工作、进行中的事项和遇到的问题，每条标注来源 [S#]。仅依据材料，不需要读取文件。",
  },
  {
    label: "提炼重点",
    prompt:
      "基于前置会话材料，按投入程度提炼工作重点，指出投入大但没有收尾的事项，每条标注来源 [S#]。仅依据材料，不需要读取文件。",
  },
  {
    label: "列出待办",
    prompt:
      "基于前置会话材料，列出所有未完成、被阻塞或提到要后续处理的事项，并给出下一步动作，标注来源 [S#]。",
  },
];
const groupReasoning = groupPartByType({ reasoning: ["group-reasoning"] });

function UserMessage({ messageKey, onUsage }: { messageKey: string; onUsage: (runId: string) => void }) {
  const clientMessageId = messageKey.startsWith("client:") ? messageKey.slice("client:".length) : undefined;
  const submission = useAgentStore((state) => clientMessageId ? state.pendingSubmissions[clientMessageId] : undefined);
  const busy = useAgentStore((state) => state.inFlightSubmissionId !== null || state.syncStatus === "syncing"
    || (state.activeRunId !== null && submission?.status !== "unknown")
    || Object.values(state.pendingSubmissions).some((item) => item.status === "unknown" && item.clientMessageId !== clientMessageId));
  const canRetry = submission?.status === "rejected" || submission?.status === "unknown";
  const statusText = submission?.status === "unknown" ? "提交结果尚未确认，请重试原提交。"
    : submission?.status === "rejected" ? submission.error?.code === "RUNTIME_UNAVAILABLE"
      ? "Agent 后台尚未连接，消息已保留。" : submission.error?.message || "发送失败，消息已保留。"
      : submission?.status === "sending" ? "正在发送…"
        : submission?.status === "accepted" ? "后台已接受，正在同步…" : undefined;
  return (
    <MessagePrimitive.Root className={styles.userMessage}>
      <div className={styles.userBody}>
        <div className={styles.userBubble}>
          <MessagePrimitive.Parts />
        </div>
        {statusText && <div className={styles.submissionStatus} role={canRetry ? "alert" : "status"}>
          <span>{statusText}</span>
          {canRetry && <button type="button" disabled={busy} onClick={() => void agentController.retry(submission.clientMessageId)}>重试原提交</button>}
        </div>}
        <RunUsageSummary messageId={messageKey} onOpen={onUsage} />
      </div>
      <span className={styles.avatar} aria-label="你">
        <UserOutlined />
      </span>
    </MessagePrimitive.Root>
  );
}

function AssistantSpeakButton({ messageKey }: { messageKey: string }) {
  const hasText = useAgentStore((state) => {
    const matched = state.messages.find((m) => resolveMessageKey(m) === messageKey);
    if (!matched || matched.role !== "assistant") return false;
    return matched.content.some((p) => p.type === "text" && p.text.trim().length > 0);
  });
  const speaking = useTtsStore((state) => state.speakingKey === messageKey);
  const speakMessage = useTtsStore((state) => state.speakMessage);

  if (!bridgeApi.available || !hasText) return null;

  const handleClick = () => {
    const { messages, sessionId } = useAgentStore.getState();
    const matched = messages.find((m) => resolveMessageKey(m) === messageKey);
    if (!matched || matched.role !== "assistant") return;
    const text = matched.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (!text) return;
    speakMessage(messageKey, text, sessionId ?? undefined);
  };

  return (
    <button
      type="button"
      className={styles.speakAction}
      data-speaking={speaking}
      onClick={handleClick}
      aria-label={speaking ? "停止朗读此条回复" : "朗读此条回复"}
    >
      {speaking ? <StopOutlined /> : <SoundOutlined />}
      <span>{speaking ? "停止朗读" : "朗读"}</span>
    </button>
  );
}

function TtsHeaderControls() {
  const autoSpeak = useTtsStore((state) => state.autoSpeak);
  const speaking = useTtsStore((state) => state.speakingKey !== null);
  const toggleAutoSpeak = useTtsStore((state) => state.toggleAutoSpeak);
  const stop = useTtsStore((state) => state.stop);

  if (!bridgeApi.available) return null;

  return (
    <div className={styles.ttsHeaderGroup}>
      {speaking && (
        <button
          type="button"
          className={styles.ttsStopBtn}
          onClick={stop}
          aria-label="停止语音播报"
        >
          <StopOutlined /> 停止播报
        </button>
      )}
      <button
        type="button"
        className={styles.ttsToggleBtn}
        data-active={autoSpeak}
        onClick={toggleAutoSpeak}
        aria-pressed={autoSpeak}
        aria-label="自动语音播报开关"
        title={autoSpeak ? "已开启回复自动语音播报（点击关闭）" : "点击开启回复自动语音播报"}
      >
        {autoSpeak ? <SoundOutlined /> : <AudioMutedOutlined />}
        <span>{autoSpeak ? "自动播报" : "静音"}</span>
      </button>
    </div>
  );
}

function AssistantMessage({ responseModelId, messageKey, onUsage }: { responseModelId?: string; messageKey: string; onUsage: (runId: string) => void }) {
  return (
    <MessagePrimitive.Root className={styles.assistantMessage}>
      <MoziIcon />
      <div className={styles.assistantBody}>
        <div className={styles.messageHeading}>
          <span className={styles.messageAuthor}>Mozi</span>
          {responseModelId && <span className={styles.responseModel} aria-label="服务商返回模型" title="模型服务响应中声明的模型">{responseModelId}</span>}
        </div>
        <div className={styles.markdown}>
          <MessagePrimitive.GroupedParts groupBy={groupReasoning}>
            {({ part, children }) => {
              if (part.type === "group-reasoning") {
                const running = part.status.type === "running";
                return (
                  <ReasoningRoot streaming={running}>
                    <ReasoningTrigger active={running} />
                    <ReasoningContent aria-busy={running}>
                      <ReasoningText>{children}</ReasoningText>
                    </ReasoningContent>
                  </ReasoningRoot>
                );
              }
              if (part.type === "reasoning") return <Reasoning {...part} />;
              if (part.type === "text") return <MarkdownText />;
              if (part.type === "tool-call") return <ToolCallCard toolCallId={part.toolCallId} />;
              return null;
            }}
          </MessagePrimitive.GroupedParts>
        </div>
        <AuiIf condition={(s) => s.message.status?.type === "running"}>
          <span className={styles.messageStatus} role="status">
            正在生成回复…
          </span>
        </AuiIf>
        <AuiIf condition={(s) => s.message.status?.type === "incomplete" && s.message.status.reason === "error"}>
          <span className={styles.messageStatus}>任务未完成</span>
        </AuiIf>
        <AuiIf
          condition={(s) =>
            s.message.status?.type === "incomplete" &&
            s.message.status.reason === "cancelled"
          }
        >
          <span className={styles.messageStatus}>已停止生成</span>
        </AuiIf>
        <div className={styles.messageFooterActions}>
          <AssistantSpeakButton messageKey={messageKey} />
          <RunUsageSummary messageId={messageKey} onOpen={onUsage} />
        </div>
      </div>
    </MessagePrimitive.Root>
  );
}

function DerivedContextBar() {
  const sessionId = useAgentStore((state) => state.sessionId);
  const derivedFrom = useAgentStore((state) => state.derivedFrom);
  const disabled = useAgentStore(
    (state) =>
      state.sessionOperation !== null ||
      state.inFlightSubmissionId !== null ||
      state.activeRunId !== null ||
      state.runtime.state !== "ready",
  );
  const [expanded, setExpanded] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextText, setContextText] = useState<string>("");
  const [contextError, setContextError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  if (!sessionId || !derivedFrom || derivedFrom.length === 0) return null;

  const visibleSources = expanded ? derivedFrom : derivedFrom.slice(0, 3);
  const hiddenCount = Math.max(0, derivedFrom.length - visibleSources.length);

  const openContextModal = async () => {
    setContextOpen(true);
    setContextLoading(true);
    setContextError(null);
    try {
      const res = await agentController.getSessionContext(sessionId);
      setContextText(res.derivation?.text || "暂无前置会话上下文内容。");
    } catch (err) {
      setContextError(err instanceof Error ? err.message : "加载前置上下文失败。");
    } finally {
      setContextLoading(false);
    }
  };

  const confirmDelete = async () => {
    if (!sessionId || deleting || disabled) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await agentController.deleteSession(sessionId);
      setDeleteOpen(false);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "删除会话失败，请重试。");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <div className={styles.derivedBar} role="region" aria-label="前置会话来源">
        <div className={styles.derivedSources}>
          <span className={styles.derivedLabel}>
            <PaperClipOutlined /> 来自 {derivedFrom.length} 个会话：
          </span>
          {visibleSources.map((source) => (
            <button
              key={source.sessionId}
              type="button"
              className={styles.derivedPill}
              disabled={source.deleted || disabled}
              title={
                source.deleted
                  ? `${source.title}（已删除）`
                  : `跳转到源会话：${source.title}`
              }
              onClick={() => {
                if (!source.deleted && !disabled) {
                  void agentController.activateSession(source.sessionId);
                }
              }}
            >
              {source.title}
              {source.deleted ? "（已删除）" : ""}
            </button>
          ))}
          {hiddenCount > 0 && (
            <button
              type="button"
              className={styles.derivedMore}
              onClick={() => setExpanded(true)}
            >
              +{hiddenCount}
            </button>
          )}
        </div>
        <div className={styles.derivedActions}>
          <button
            type="button"
            className={styles.derivedActionLink}
            onClick={() => void openContextModal()}
          >
            查看上下文
          </button>
          <span className={styles.derivedDot}>·</span>
          <button
            type="button"
            className={`${styles.derivedActionLink} ${styles.derivedDangerLink}`}
            disabled={disabled}
            onClick={() => {
              setDeleteError(null);
              setDeleteOpen(true);
            }}
          >
            删除此会话
          </button>
        </div>
      </div>
      <Modal
        title={`携带的前置会话上下文（共 ${derivedFrom.length} 个会话）`}
        open={contextOpen}
        onCancel={() => setContextOpen(false)}
        footer={null}
        width={720}
        centered
      >
        {contextLoading ? (
          <p role="status">正在加载前置上下文…</p>
        ) : contextError ? (
          <p role="alert">{contextError}</p>
        ) : (
          <pre className={styles.contextPreviewPre}>{contextText}</pre>
        )}
      </Modal>
      <Modal
        title="永久删除此派生会话"
        open={deleteOpen}
        onCancel={() => {
          if (!deleting) setDeleteOpen(false);
        }}
        onOk={() => void confirmDelete()}
        okText={deleting ? "删除中…" : "确认删除"}
        cancelText="取消"
        okButtonProps={{ danger: true, disabled: deleting || disabled }}
        cancelButtonProps={{ disabled: deleting }}
        centered
      >
        <p>删除此会话将清除当前总结/讨论记录及携带的上下文副本（不影响原会话）。</p>
        {deleteError && <p role="alert">{deleteError}</p>}
      </Modal>
    </>
  );
}

function VoiceInputComposerBridge() {
  const aui = useAui();
  const voice = useVoiceInputStore((s) => s.voice);
  const pendingAutoSendSessionId = useVoiceInputStore((s) => s.pendingAutoSendSessionId);
  const dismissedErrorSessionId = useVoiceInputStore((s) => s.dismissedErrorSessionId);
  const consumeAutoSend = useVoiceInputStore((s) => s.consumeAutoSend);
  const dismissError = useVoiceInputStore((s) => s.dismissError);

  const sessionTrackRef = useRef<{
    sessionId: string;
    basePrefix: string;
    lastApplied: string;
  } | null>(null);

  useEffect(() => {
    const sid = voice.sessionId;
    if (!sid) return;

    if (!sessionTrackRef.current || sessionTrackRef.current.sessionId !== sid) {
      let existing: string;
      try {
        existing = aui.composer.getState().text ?? "";
      } catch {
        existing = "";
      }
      sessionTrackRef.current = {
        sessionId: sid,
        basePrefix: existing,
        lastApplied: existing,
      };
    }

    const track = sessionTrackRef.current;
    if (voice.combinedText.length > 0 || track.lastApplied !== track.basePrefix) {
      const nextText = `${track.basePrefix}${voice.combinedText}`;
      if (nextText !== track.lastApplied) {
        track.lastApplied = nextText;
        try {
          aui.composer.setText(nextText);
        } catch {
          // Ignore if composer is temporarily detached during session switch.
        }
      }
    }
  }, [aui, voice.sessionId, voice.combinedText]);

  useEffect(() => {
    if (!pendingAutoSendSessionId) return;
    if (!consumeAutoSend(pendingAutoSendSessionId)) return;

    try {
      const composerState = aui.composer.getState();
      const threadState = aui.thread.getState();
      const draftText = composerState.text.trim();
      if (isStopSpeechCommand(draftText)) {
        useTtsStore.getState().stop();
        aui.composer.setText("");
        sessionTrackRef.current = null;
        return;
      }
      if (!threadState.isRunning && composerState.canSend && draftText.length > 0) {
        aui.composer.send();
        sessionTrackRef.current = null;
      }
    } catch {
      // Leave recognized draft in composer if auto-send cannot fire right now.
    }
  }, [aui, consumeAutoSend, pendingAutoSendSessionId]);

  if (!bridgeApi.available) return null;

  const isStreaming =
    voice.status === "connecting" || voice.status === "listening" || voice.status === "finishing";
  const currentErrorId = voice.sessionId ?? "__global__";
  const showError =
    voice.status === "error" &&
    Boolean(voice.errorMessage) &&
    dismissedErrorSessionId !== currentErrorId;

  if (!isStreaming && !showError) return null;

  const kb = (voice.audioBytes / 1024).toFixed(1);
  const statusLabel =
    voice.status === "connecting"
      ? `声桥语音连接中… (${kb} KB)`
      : voice.status === "finishing"
        ? `声桥语音收尾定稿中… (${kb} KB)`
        : `声桥语音实时转写中 · ${kb} KB`;

  return (
    <div
      className={styles.voiceInputBanner}
      role={showError ? "alert" : "status"}
    >
      <div className={styles.voiceInputStatus}>
        <span
          className={styles.voicePulseDot}
          data-status={showError ? "error" : "active"}
          aria-hidden="true"
        />
        <span>
          {showError ? `语音输入异常：${voice.errorMessage}` : statusLabel}
        </span>
      </div>
      <div className={styles.ttsErrorActions}>
        <button
          type="button"
          onClick={() => void bridgeApi.tts?.openSettings()}
        >
          语音配置 →
        </button>
        {showError && (
          <button
            type="button"
            onClick={dismissError}
            aria-label="关闭语音输入提示"
          >
            知道了
          </button>
        )}
      </div>
    </div>
  );
}

function ChatThread({ onUsage }: { onUsage: (runId: string) => void }) {
  const aui = useAui();
  const viewportRef = useRef<HTMLDivElement>(null);
  const composerAreaRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const runtime = useAgentStore((state) => state.runtime);
  const error = useAgentStore((state) => state.error);
  const derivedFrom = useAgentStore((state) => state.derivedFrom);
  const hasDerived = Boolean(derivedFrom && derivedFrom.length > 0);
  const busy = useAgentStore((state) => state.inFlightSubmissionId !== null || state.syncStatus === "syncing");
  const errorText = error?.code === "RUNTIME_UNAVAILABLE" ? "Agent 后台尚未连接，请稍后检查连接。" : error?.message;

  const switchRegion = (direction: "next" | "previous") => {
    const active = document.activeElement;
    const inComposer = composerAreaRef.current?.contains(active);
    const inReadingMode =
      !active ||
      active === document.body ||
      active.getAttribute("aria-label") === "智能对话" ||
      viewportRef.current?.contains(active);
    if (inComposer || (!inReadingMode && direction === "next")) {
      if (active instanceof HTMLElement) active.blur();
    } else {
      inputRef.current?.focus({ preventScroll: true });
    }
  };

  const scrollPage = (direction: -1 | 1) => {
    if (!viewportRef.current) return false;
    viewportRef.current.scrollBy({
      top: viewportRef.current.clientHeight * 0.9 * direction,
      behavior: "instant",
    });
  };

  useAction({
    "chat.focus-next": () => switchRegion("next"),
    "chat.focus-previous": () => switchRegion("previous"),
    "chat.page-up": () => scrollPage(-1),
    "chat.page-down": () => scrollPage(1),
  });

  return (
    <ThreadPrimitive.Root className={styles.thread}>
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        className={styles.viewport}
        role="region"
        aria-label="聊天消息"
        aria-keyshortcuts={[ariaKeymap("chat.focus-next"), ariaKeymap("chat.focus-previous"), ariaKeymap("chat.page-up"), ariaKeymap("chat.page-down")].filter(Boolean).join(" ")}
      >
        <AuiIf condition={(s) => s.thread.isEmpty}>
          <div className={styles.welcome}>
            <MoziIcon animated />
            <h2 lang="en">Hello, I’m Mozi.</h2>
            {hasDerived ? (
              <div className={styles.suggestions}>
                {derivedQuickPrompts.map((item) => (
                  <ThreadPrimitive.Suggestion
                    key={item.label}
                    prompt={item.prompt}
                    method="replace"
                    autoSend={false}
                    className={styles.suggestion}
                    onClick={() => {
                      requestAnimationFrame(() => {
                        inputRef.current?.focus({ preventScroll: true });
                      });
                    }}
                  >
                    <span>{item.label}</span>
                    <ArrowUpOutlined />
                  </ThreadPrimitive.Suggestion>
                ))}
                <button
                  type="button"
                  className={styles.suggestion}
                  onClick={() => inputRef.current?.focus({ preventScroll: true })}
                >
                  <span>继续讨论</span>
                  <ArrowUpOutlined />
                </button>
              </div>
            ) : (
              <div className={styles.suggestions}>
                {suggestions.map((prompt) => (
                  <ThreadPrimitive.Suggestion
                    key={prompt}
                    prompt={prompt}
                    method="replace"
                    autoSend={false}
                    className={styles.suggestion}
                  >
                    {prompt}
                    <ArrowUpOutlined />
                  </ThreadPrimitive.Suggestion>
                ))}
              </div>
            )}
          </div>
        </AuiIf>
        <div className={styles.messages}>
          <ThreadPrimitive.Messages>
            {({ message }) =>
              message.role === "user" ? <UserMessage messageKey={message.id} onUsage={onUsage} /> : <AssistantMessage messageKey={message.id} onUsage={onUsage} responseModelId={typeof message.metadata.custom.responseModelId === "string" ? message.metadata.custom.responseModelId : undefined} />
            }
          </ThreadPrimitive.Messages>
        </div>
      </ThreadPrimitive.Viewport>
      <div ref={composerAreaRef} className={styles.composerArea}>
        {errorText && (
          <div className={styles.connectionError} role="alert">
            <span>{errorText}</span>
          </div>
        )}
        <ThreadPrimitive.ScrollToBottom
          className={styles.scrollToBottom}
          aria-label="滚动到底部"
        >
          <ArrowDownOutlined />
        </ThreadPrimitive.ScrollToBottom>
        <ComposerPrimitive.Root className={styles.composer}>
          <VoiceInputComposerBridge />
          <ComposerPrimitive.Input
            ref={inputRef}
            className={styles.input}
            placeholder="向 Mozi 发送消息…"
            aria-label="消息内容"
            aria-keyshortcuts={[ariaKeymap("chat.focus-next"), ariaKeymap("chat.focus-previous")].filter(Boolean).join(" ")}
            rows={2}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                if (isStopSpeechCommand(e.currentTarget.value)) {
                  e.preventDefault();
                  useTtsStore.getState().stop();
                  try {
                    aui.composer.setText("");
                  } catch {
                    // Ignore if composer is temporarily detached.
                  }
                }
              }
            }}
          />
          <div className={styles.composerToolbar}>
            <span className={styles.inputHint}>
              Enter 发送 · Shift + Enter 换行 · {formatKeymap(getAction("chat.focus-next").keymap)} / {formatKeymap(getAction("chat.focus-previous").keymap)} 切换消息区/输入框 · 消息区 {formatKeymap(getAction("chat.page-up").keymap)} / {formatKeymap(getAction("chat.page-down").keymap)} 翻页
            </span>
            <AuiIf condition={(s) => !s.thread.isRunning}>
              <ComposerPrimitive.Send
                className={styles.sendButton}
                aria-label="发送消息"
              >
                <ArrowUpOutlined />
              </ComposerPrimitive.Send>
            </AuiIf>
            <AuiIf condition={(s) => s.thread.isRunning}>
              <ComposerPrimitive.Cancel
                className={styles.sendButton}
                aria-label="停止生成"
              >
                <StopOutlined />
              </ComposerPrimitive.Cancel>
            </AuiIf>
          </div>
        </ComposerPrimitive.Root>
        <p className={styles.disclaimer}>
          {busy ? "正在连接或同步会话…" : runtime.state === "ready" ? "已连接 Agent" : "Agent 尚未连接"}
          {runtime.state !== "ready" && <button type="button" onClick={() => void agentController.refresh()}>检查连接</button>}
        </p>
      </div>
    </ThreadPrimitive.Root>
  );
}

export function ChatPage() {
  const pageRef = useRef<HTMLElement>(null);
  const sessionId = useAgentStore((state) => state.sessionId ?? state.localSessionId);
  const [monitorError, setMonitorError] = useState<string | null>(null);
  const openUsage = async (runId?: string) => {
    const currentSession = useAgentStore.getState().sessionId;
    if (!currentSession) { setMonitorError("发送消息创建会话后，即可查看用量。"); return; }
    setMonitorError(null);
    try {
      if (bridgeApi.available) {
        if (!await bridgeApi.window.openTokenMonitor({ sessionId: currentSession, runId })) setMonitorError("无法打开用量窗口，请重启桌面应用后重试。");
      } else {
        window.open(createPageUrl("/angetTokenMonitor", { sessionId: currentSession, ...(runId ? { runId } : {}) }), "_blank", "noopener,noreferrer");
      }
    } catch { setMonitorError("打开用量窗口失败，请重试。"); }
  };
  const title = useAgentStore((state) => state.sessions.find((session) => session.sessionId === state.sessionId)?.title ?? "新会话");
  const syncing = useAgentStore((state) => state.syncStatus === "syncing");
  const syncFailed = useAgentStore((state) => state.syncStatus === "error");
  const ttsError = useTtsStore((state) => state.errorMessage);
  const clearTtsError = useTtsStore((state) => state.clearError);

  return (
    <section ref={pageRef} tabIndex={-1} className={styles.page} aria-label="智能对话">
      <div className={styles.conversation}>
        <header className={styles.conversationHeader}>
          <h1 title={title}>{title}</h1>
          <SessionSwitcher getContainer={() => pageRef.current ?? document.body} />
          {syncing && <span role="status">正在加载会话…</span>}
          {syncFailed && <button type="button" onClick={() => void agentController.refresh()}>重新同步</button>}
          <TokenMonitorButton onOpen={() => openUsage()} />
          <TtsHeaderControls />
        </header>
        {monitorError && <p role="alert">{monitorError}</p>}
        {ttsError && (
          <div className={styles.ttsErrorBanner} role="alert">
            <span>语音播报：{ttsError}</span>
            <div className={styles.ttsErrorActions}>
              <button type="button" onClick={() => void bridgeApi.tts?.openSettings()}>
                语音设置 →
              </button>
              <button type="button" onClick={clearTtsError} aria-label="关闭语音提示">
                知道了
              </button>
            </div>
          </div>
        )}
        <ModelControls />
        <DerivedContextBar />
        <ChatThread key={sessionId} onUsage={openUsage} />
      </div>
    </section>
  );
}
