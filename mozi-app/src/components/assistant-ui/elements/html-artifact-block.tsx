"use client";

import { useAuiState } from "@assistant-ui/react";
import type { SyntaxHighlighterProps } from "@assistant-ui/react-markdown";
import { Modal } from "antd";
import {
  CheckIcon,
  Code2Icon,
  CopyIcon,
  EyeIcon,
  Maximize2Icon,
  RotateCwIcon,
} from "lucide-react";
import { type FC, memo, useMemo, useState } from "react";

import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { cn } from "@/lib/utils";

type ViewMode = "preview" | "code";

const COMPLETE_HTML_PATTERN =
  /<!doctype\s+html|<html[\s>]|<body[\s>]|<style[\s>]|<script[\s>]|<svg[\s>]/i;

function isPreviewableHtmlDocument(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed) return false;
  if (COMPLETE_HTML_PATTERN.test(trimmed)) return true;
  const lineCount = trimmed.split(/\r?\n/).length;
  return lineCount >= 5 && /<\/[a-z][\w-]*>/i.test(trimmed);
}

function buildSandboxedHtml(rawCode: string): string {
  const baseTag = '<base target="_blank" />';
  if (/<base[\s>]/i.test(rawCode)) {
    return rawCode;
  }
  if (/<head[^>]*>/i.test(rawCode)) {
    return rawCode.replace(/<head([^>]*)>/i, `<head$1>${baseTag}`);
  }
  if (/<html[^>]*>/i.test(rawCode)) {
    return rawCode.replace(/<html([^>]*)>/i, `<html$1><head>${baseTag}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8" />${baseTag}<style>html,body{margin:0;padding:12px;font-family:system-ui,-apple-system,sans-serif;}</style></head><body>${rawCode}</body></html>`;
}

const HtmlArtifactBlockImpl: FC<SyntaxHighlighterProps> = ({
  language,
  code,
  components: { Pre, Code },
}) => {
  const isStreaming = useAuiState((s) => s.message.status?.type === "running");
  const [userMode, setUserMode] = useState<ViewMode | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const { isCopied, copyToClipboard } = useCopyToClipboard();

  const shouldAutoPreview = useMemo(
    () => isPreviewableHtmlDocument(code),
    [code],
  );

  const effectiveMode: ViewMode = isStreaming
    ? "code"
    : (userMode ?? (shouldAutoPreview ? "preview" : "code"));

  const sandboxedHtml = useMemo(() => {
    if (effectiveMode !== "preview" && !modalOpen) return "";
    return buildSandboxedHtml(code);
  }, [code, effectiveMode, modalOpen]);

  const onCopy = () => {
    if (!code || isCopied) return;
    copyToClipboard(code);
  };

  return (
    <div className="aui-html-artifact-root mt-3">
      <div className="aui-code-header-root border-border/50 bg-muted/50 flex items-center justify-between gap-2 rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs">
        <div className="flex items-center gap-2">
          <span className="aui-code-header-language text-muted-foreground font-medium lowercase">
            {language || "html"}
          </span>
          {isStreaming && (
            <span className="text-muted-foreground/80 text-[11px]">
              生成中，完成后可预览
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <div
            className="border-border/60 bg-background/60 inline-flex items-center rounded-md border p-0.5"
            role="tablist"
            aria-label="HTML 视图切换"
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "preview"}
              disabled={isStreaming}
              onClick={() => setUserMode("preview")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                effectiveMode === "preview"
                  ? "bg-muted text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
                isStreaming && "cursor-not-allowed opacity-45",
              )}
            >
              <EyeIcon className="size-3" />
              <span>预览</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "code"}
              onClick={() => setUserMode("code")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                effectiveMode === "code"
                  ? "bg-muted text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Code2Icon className="size-3" />
              <span>源码</span>
            </button>
          </div>

          {effectiveMode === "preview" && (
            <>
              <TooltipIconButton
                tooltip="刷新预览"
                onClick={() => setRefreshKey((prev) => prev + 1)}
              >
                <RotateCwIcon />
              </TooltipIconButton>
              <TooltipIconButton
                tooltip="放大预览"
                onClick={() => setModalOpen(true)}
              >
                <Maximize2Icon />
              </TooltipIconButton>
            </>
          )}

          <TooltipIconButton
            tooltip={isCopied ? "已复制" : "复制代码"}
            onClick={onCopy}
          >
            {!isCopied ? (
              <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
            ) : (
              <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
            )}
          </TooltipIconButton>
        </div>
      </div>

      {effectiveMode === "preview" ? (
        <div className="border-border/50 overflow-hidden rounded-b-xl border bg-white">
          <iframe
            key={refreshKey}
            title="HTML 页面预览"
            sandbox="allow-scripts"
            srcDoc={sandboxedHtml}
            className="block h-[420px] min-h-[220px] w-full resize-y border-0 bg-white"
          />
        </div>
      ) : (
        <Pre>
          <Code>{code}</Code>
        </Pre>
      )}

      <Modal
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        footer={null}
        width="88vw"
        centered
        destroyOnHidden
        title={
          <div className="flex items-center justify-between pr-8">
            <span className="text-sm font-medium">HTML 页面预览</span>
            <button
              type="button"
              onClick={() => setRefreshKey((prev) => prev + 1)}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-normal"
            >
              <RotateCwIcon className="size-3.5" />
              <span>刷新</span>
            </button>
          </div>
        }
        styles={{
          body: { padding: 0 },
        }}
      >
        <div className="overflow-hidden rounded-b-lg border-t border-black/10 bg-white">
          <iframe
            key={`modal-${refreshKey}`}
            title="HTML 全屏预览"
            sandbox="allow-scripts"
            srcDoc={sandboxedHtml}
            className="block h-[76vh] w-full border-0 bg-white"
          />
        </div>
      </Modal>
    </div>
  );
};

export const HtmlArtifactBlock = memo(HtmlArtifactBlockImpl);
