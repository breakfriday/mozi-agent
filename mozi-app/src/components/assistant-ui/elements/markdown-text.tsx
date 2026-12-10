"use client";

import "@assistant-ui/react-markdown/styles/dot.css";

import {
  type CodeHeaderProps,
  MarkdownTextPrimitive,
  type MarkdownTextPrimitiveProps,
  memoizeMarkdownComponents,
  normalizeMathDelimiters,
  useIsMarkdownCodeBlock,
} from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { type FC, type ComponentPropsWithoutRef, memo, useMemo } from "react";
import type { TextMessagePartProps } from "@assistant-ui/react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { HtmlArtifactBlock } from "@/components/assistant-ui/elements/html-artifact-block";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { cn } from "@/lib/utils";

type MarkdownTextProps = Partial<TextMessagePartProps> & {
  components?: Parameters<typeof memoizeMarkdownComponents>[0];
  componentsByLanguage?: MarkdownTextPrimitiveProps["componentsByLanguage"];
};

const EmptyCodeHeader: FC<CodeHeaderProps> = () => null;

const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkMath];
const MARKDOWN_REHYPE_PLUGINS = [rehypeKatex];
const MARKDOWN_SMOOTH_OPTIONS = { minCommitMs: 120 };

const isExternalHttpUrl = (href?: string): boolean => {
  if (!href) return false;
  try {
    const parsed = new URL(href);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    // 相对路径、#anchor 等会进入这里，直接放行
    return false;
  }
};

const preprocessMarkdown = (text: string): string => {
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) {
    return text;
  }
  return normalizeMathDelimiters(text);
};

const defaultComponentsByLanguage: NonNullable<
  MarkdownTextPrimitiveProps["componentsByLanguage"]
> = {
  html: {
    CodeHeader: EmptyCodeHeader,
    SyntaxHighlighter: HtmlArtifactBlock,
  },
};

const MarkdownTextImpl: FC<MarkdownTextProps> = ({
  components,
  componentsByLanguage,
}) => {
  const markdownComponents = useMemo(() => {
    if (!components) return defaultComponents;
    return {
      ...defaultComponents,
      ...memoizeMarkdownComponents(components),
    };
  }, [components]);

  const mergedComponentsByLanguage = useMemo(() => {
    if (!componentsByLanguage) return defaultComponentsByLanguage;
    return {
      ...defaultComponentsByLanguage,
      ...componentsByLanguage,
    };
  }, [componentsByLanguage]);

  return (
    <MarkdownTextPrimitive
      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
      rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
      preprocess={preprocessMarkdown}
      smooth={MARKDOWN_SMOOTH_OPTIONS}
      className="aui-md min-w-0 max-w-full [&_.katex]:wrap-normal [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1"
      components={markdownComponents}
      componentsByLanguage={mergedComponentsByLanguage}
    />
  );
};

export const MarkdownText = memo(MarkdownTextImpl);

const CodeHeader: FC<CodeHeaderProps> = ({ language, code }) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const onCopy = () => {
    if (!code || isCopied) return;
    copyToClipboard(code);
  };

  return (
    <div className="aui-code-header-root border-border/50 bg-muted/50 mt-3 flex items-center justify-between rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs">
      <span className="aui-code-header-language text-muted-foreground font-medium lowercase">
        {language}
      </span>
      <TooltipIconButton
        tooltip={isCopied ? "已复制" : "复制代码"}
        onClick={onCopy}
      >
        {!isCopied && (
          <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
        )}
        {isCopied && (
          <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
        )}
      </TooltipIconButton>
    </div>
  );
};

const defaultComponents = {
  ...memoizeMarkdownComponents({
    h1: ({ className, ...props }) => (
      <h1
        className={cn(
          "aui-md-h1 mt-5 mb-2 scroll-m-20 text-xl font-semibold first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    h2: ({ className, ...props }) => (
      <h2
        className={cn(
          "aui-md-h2 mt-5 mb-2 scroll-m-20 text-lg font-semibold first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    h3: ({ className, ...props }) => (
      <h3
        className={cn(
          "aui-md-h3 mt-4 mb-1.5 scroll-m-20 text-base font-semibold first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    h4: ({ className, ...props }) => (
      <h4
        className={cn(
          "aui-md-h4 mt-3.5 mb-1 scroll-m-20 text-base font-medium first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    h5: ({ className, ...props }) => (
      <h5
        className={cn(
          "aui-md-h5 mt-3 mb-1 text-sm font-semibold first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    h6: ({ className, ...props }) => (
      <h6
        className={cn(
          "aui-md-h6 mt-3 mb-1 text-sm font-medium first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    p: ({ className, ...props }) => (
      <p
        className={cn(
          "aui-md-p my-3 leading-relaxed first:mt-0 last:mb-0",
          className,
        )}
        {...props}
      />
    ),
    a: ({ className, ...props }) => {
      const { href, target, rel } = props;
      const isExternal = isExternalHttpUrl(href);
      return (
        <a
          {...props}
          className={cn(
            "aui-md-a text-primary hover:text-primary/80 underline underline-offset-2",
            className,
          )}
          target={isExternal ? "_blank" : target}
          rel={isExternal ? "noopener noreferrer" : rel}
        />
      );
    },
    blockquote: ({ className, ...props }) => (
      <blockquote
        className={cn(
          "aui-md-blockquote border-muted-foreground/30 text-muted-foreground my-3 border-s-2 ps-4",
          className,
        )}
        {...props}
      />
    ),
    ul: ({ className, ...props }) => (
      <ul
        className={cn(
          "aui-md-ul marker:text-muted-foreground my-3 ms-5 list-disc [&>li]:mt-1",
          className,
        )}
        {...props}
      />
    ),
    ol: ({ className, ...props }) => (
      <ol
        className={cn(
          "aui-md-ol marker:text-muted-foreground my-3 ms-5 list-decimal [&>li]:mt-1",
          className,
        )}
        {...props}
      />
    ),
    hr: ({ className, ...props }) => (
      <hr
        className={cn("aui-md-hr border-muted-foreground/20 my-3", className)}
        {...props}
      />
    ),
    table: ({ className, ...props }) => (
      <div
        className="aui-md-table-wrapper my-3 overflow-x-auto"
        role="region"
        aria-label="表格"
        tabIndex={0}
      >
        <table
          className={cn(
            "aui-md-table w-full border-separate border-spacing-0",
            className,
          )}
          {...props}
        />
      </div>
    ),
    th: ({ className, ...props }) => (
      <th
        className={cn(
          "aui-md-th bg-muted px-3 py-1.5 text-start font-medium first:rounded-ss-lg last:rounded-se-lg [[align=center]]:text-center [[align=right]]:text-right",
          className,
        )}
        {...props}
      />
    ),
    td: ({ className, ...props }) => (
      <td
        className={cn(
          "aui-md-td border-muted-foreground/20 border-s border-b px-3 py-1.5 text-start last:border-e [[align=center]]:text-center [[align=right]]:text-right",
          className,
        )}
        {...props}
      />
    ),
    tr: ({ className, ...props }) => (
      <tr
        className={cn(
          "aui-md-tr m-0 border-b p-0 first:border-t [&:last-child>td:first-child]:rounded-es-lg [&:last-child>td:last-child]:rounded-ee-lg",
          className,
        )}
        {...props}
      />
    ),
    li: ({ className, ...props }) => (
      <li className={cn("aui-md-li leading-relaxed", className)} {...props} />
    ),
    strong: ({ className, ...props }) => (
      <strong
        className={cn("aui-md-strong font-semibold", className)}
        {...props}
      />
    ),
    sup: ({ className, ...props }) => (
      <sup
        className={cn("aui-md-sup [&>a]:text-xs [&>a]:no-underline", className)}
        {...props}
      />
    ),
    code: function Code({ className, ...props }) {
      const isCodeBlock = useIsMarkdownCodeBlock();
      return (
        <code
          className={cn(
            !isCodeBlock &&
              "aui-md-inline-code bg-muted rounded-md px-1.5 py-0.5 font-mono text-[0.85em]",
            className,
          )}
          {...props}
        />
      );
    },
    CodeHeader,
  }),
  // SDK callback refs can forward a previous pre AST; always render current children.
  pre: ({ className, children }: ComponentPropsWithoutRef<"pre">) => (
    <pre
      className={cn(
        "aui-md-pre border-border/50 bg-muted/30 overflow-x-auto rounded-t-none rounded-b-xl border border-t-0 p-3.5 text-[13px] leading-relaxed",
        className,
      )}
    >
      {children}
    </pre>
  ),
};
