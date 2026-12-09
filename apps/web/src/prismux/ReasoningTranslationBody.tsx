import type { ReasoningTranslationProvider } from "@prismux/core-contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  LanguagesIcon,
  Loader2Icon,
  PowerOffIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  readLastActiveReasoningTranslationProvider,
  rememberLastActiveReasoningTranslationProvider,
  shouldSkipReasoningTranslation,
  useReasoningTranslation,
  type ActiveReasoningTranslationProvider,
  type ReasoningTranslateFn,
  type ReasoningTranslationMemoryCache,
} from "./reasoningTranslation";

function persistReasoningTranslationProviderSetting(next: ReasoningTranslationProvider): void {
  void import("../hooks/useSettings")
    .then((mod) => mod.persistClientSettingsPatch?.({ reasoningTranslationProvider: next }))
    .catch(() => undefined);
}

export type ReasoningTranslationSettingsTarget = "reasoning" | "waiver";
export type ReasoningDisplayFormat = "markdown" | "plain";

export interface ReasoningTranslationErrorHint {
  readonly message: string;
  readonly actionLabel?: string | undefined;
  readonly settingsTarget?: ReasoningTranslationSettingsTarget | undefined;
}

export interface ReasoningTranslationBodyProps {
  readonly text: string;
  readonly running?: boolean | undefined;
  readonly provider?: ReasoningTranslationProvider | undefined;
  readonly modelKey?: string | undefined;
  readonly targetLanguage?: string | undefined;
  readonly sourceLanguage?: string | undefined;
  readonly className?: string | undefined;
  readonly renderContent?: ((text: string) => ReactNode) | undefined;
  /** Optional custom renderer for plain-text mode; defaults to a monospace `<pre>`. */
  readonly renderPlainContent?: ((text: string) => ReactNode) | undefined;
  /** Active display format for reasoning text (`"markdown"` default rich MD vs `"plain"` monospace text). */
  readonly renderMode?: ReasoningDisplayFormat | undefined;
  /** Toggles between rich Markdown (default) and plain-text display independently of translation language. */
  readonly onToggleRenderMode?: (() => void) | undefined;
  /** When embedded inside an outer glass card (`.pmx-reasoning-card` / `.pmx-step-card`), renders flush hairline toolbar & padded body without nested borders/blur. */
  readonly embedded?: boolean | undefined;
  /** Shows compact format + copy actions even when translation is off/skipped (for standalone cards without an outer header action bar). */
  readonly showOffFormatControls?: boolean | undefined;
  readonly cache?: ReasoningTranslationMemoryCache | undefined;
  readonly translate?: ReasoningTranslateFn | undefined;
  /** Renders a subtle quick toggle in thinking cards when translation is enabled or off (zero I/O when off). */
  readonly showQuickToggle?: boolean | undefined;
  readonly onOpenSettings?: ((target: ReasoningTranslationSettingsTarget) => void) | undefined;
  readonly renderSettingsLink?:
    | ((input: {
        readonly target: ReasoningTranslationSettingsTarget;
        readonly label: ReactNode;
        readonly className: string;
        readonly dataSlot: string;
      }) => ReactNode)
    | undefined;
  readonly onToggleProvider?: ((next: ReasoningTranslationProvider) => void) | undefined;
}

const PROVIDER_SHORT_LABELS: Readonly<Record<ActiveReasoningTranslationProvider, string>> = {
  local_nmt: msg("Local", { $context: "reasoning translation badge" }),
  text_model: msg("AI", { $context: "reasoning translation badge" }),
  official_api: msg("API", { $context: "reasoning translation badge" }),
};

const FORMAT_MODE_LABELS = {
  plain: msg("Plain text", { $context: "reasoning display format toggle" }),
  markdown: msg("Markdown", { $context: "reasoning display format toggle" }),
  switchToPlainTitle: msg("Switch to plain text mode", {
    $context: "reasoning display format tooltip",
  }),
  switchToMarkdownTitle: msg("Switch back to rich Markdown mode", {
    $context: "reasoning display format tooltip",
  }),
} as const;

const TRANSLATION_TOGGLE_TITLES = {
  showOriginal: msg("Show original-language reasoning", {
    $context: "reasoning translation toggle tooltip",
  }),
  showTranslation: msg("Show translated reasoning", {
    $context: "reasoning translation toggle tooltip",
  }),
} as const;

export function resolveReasoningTranslationErrorHint(
  errorCode: string | null,
): ReasoningTranslationErrorHint {
  switch (errorCode) {
    case "LOCAL_NMT_NOT_INSTALLED":
      return {
        message: msg("Offline translation pack is not installed yet."),
        actionLabel: msg("Download in Settings →"),
        settingsTarget: "reasoning",
      };
    case "LOCAL_NMT_UNSUPPORTED_LANGUAGE":
      return {
        message: msg("Offline NMT only supports Simplified Chinese output; showing original."),
      };
    case "OFFICIAL_API_NOT_CONFIGURED":
      return {
        message: msg("Official translation API is not configured yet."),
        actionLabel: msg("Configure in Settings →"),
        settingsTarget: "reasoning",
      };
    case "OFFICIAL_API_AUTH_FAILED":
      return {
        message: msg("Translation API rejected credentials. Check your key in Settings."),
        actionLabel: msg("Check API settings →"),
        settingsTarget: "reasoning",
      };
    case "INVALID_OFFICIAL_API_ENDPOINT":
      return {
        message: msg("Invalid translation API endpoint URL."),
        actionLabel: msg("Check API settings →"),
        settingsTarget: "reasoning",
      };
    case "OFFICIAL_API_RATE_LIMITED":
      return {
        message: msg("Translation API rate limit reached; showing original."),
      };
    case "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED":
      return {
        message: msg("Antigravity subscription waiver required; showing original."),
        actionLabel: msg("Review waiver →"),
        settingsTarget: "waiver",
      };
    default:
      return {
        message: msg("Translation unavailable, showing original"),
      };
  }
}

/** Reasoning translation wrapper; renders raw content with zero I/O when disabled. */
export function ReasoningTranslationBody({
  text,
  running = false,
  provider,
  modelKey,
  targetLanguage,
  sourceLanguage,
  className,
  renderContent,
  renderPlainContent,
  renderMode = "markdown",
  onToggleRenderMode,
  embedded = false,
  showOffFormatControls = false,
  cache,
  translate,
  showQuickToggle = false,
  onOpenSettings,
  renderSettingsLink,
  onToggleProvider,
}: ReasoningTranslationBodyProps) {
  const gt = useGT();
  const messages = useMessages();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isPlainMode = renderMode === "plain";
  const translation = useReasoningTranslation({
    text,
    running,
    provider,
    modelKey,
    targetLanguage,
    sourceLanguage,
    cache,
    translate,
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- Clears the transient copy-feedback timer on unmount.
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const copyDisplayedText = (content: string) => {
    if (!content || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(content)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1_500);
      })
      .catch(() => undefined);
  };

  const renderBody = (content: string) => {
    if (isPlainMode) {
      return renderPlainContent ? (
        renderPlainContent(content)
      ) : (
        <pre
          data-slot="reasoning-plain-text"
          data-reasoning-plain-text="true"
          className="m-0 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-foreground/92 select-text"
        >
          {content}
        </pre>
      );
    }
    return renderContent ? (
      renderContent(content)
    ) : (
      <div className="whitespace-pre-wrap break-words text-foreground/92">{content}</div>
    );
  };

  const renderFormatToggleButton = () => {
    if (!onToggleRenderMode) return null;
    const tooltipLabel = messages(
      isPlainMode
        ? FORMAT_MODE_LABELS.switchToMarkdownTitle
        : FORMAT_MODE_LABELS.switchToPlainTitle,
    );
    return (
      <Tooltip>
        <TooltipTrigger
          data-slot="reasoning-render-mode-toggle"
          render={
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onToggleRenderMode();
              }}
              aria-pressed={isPlainMode}
              className="pmx-reasoning-control-btn inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 motion-reduce:transition-none"
              data-slot="reasoning-render-mode-toggle"
              data-reasoning-raw-toggle="true"
              data-render-mode={renderMode}
            >
              {isPlainMode ? (
                <BookOpenIcon className="size-3 shrink-0" aria-hidden="true" />
              ) : (
                <FileTextIcon className="size-3 shrink-0" aria-hidden="true" />
              )}
              <span>
                {messages(isPlainMode ? FORMAT_MODE_LABELS.markdown : FORMAT_MODE_LABELS.plain)}
              </span>
            </button>
          }
        />
        <TooltipPopup side="top">{tooltipLabel}</TooltipPopup>
      </Tooltip>
    );
  };

  const renderCopyButton = (content: string, dataSlot: string) => (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        copyDisplayedText(content);
      }}
      data-copied={copied ? "true" : undefined}
      aria-label={copied ? gt("Copied") : gt("Copy")}
      className={cn(
        "pmx-step-copy-btn inline-flex cursor-pointer items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-2xs font-medium text-foreground/78 transition-colors duration-150 hover:border-border/55 hover:bg-background/55 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 motion-reduce:transition-none",
        "[[data-pmx-glass='1']_&]:hover:border-foreground/18 [[data-pmx-glass='1']_&]:hover:bg-foreground/8",
      )}
      data-slot={dataSlot}
    >
      {copied ? (
        <CheckIcon className="size-2.5 shrink-0 text-primary" aria-hidden="true" />
      ) : (
        <CopyIcon className="size-2.5 shrink-0" aria-hidden="true" />
      )}
      <span>{copied ? gt("Copied") : gt("Copy")}</span>
    </button>
  );

  const applyProviderToggle = (next: ReasoningTranslationProvider) => {
    if (onToggleProvider) {
      onToggleProvider(next);
      return;
    }
    persistReasoningTranslationProviderSetting(next);
  };

  const renderSettingsAction = (input: {
    readonly target: ReasoningTranslationSettingsTarget;
    readonly label: ReactNode;
    readonly className: string;
    readonly dataSlot: string;
  }): ReactNode => {
    if (onOpenSettings) {
      return (
        <button
          type="button"
          data-slot={input.dataSlot}
          onClick={(event) => {
            event.stopPropagation();
            onOpenSettings(input.target);
          }}
          className={input.className}
        >
          {input.label}
        </button>
      );
    }
    if (renderSettingsLink) {
      return renderSettingsLink(input);
    }
    return null;
  };

  if (!translation.enabled || translation.provider === "off") {
    const canShowOffQuickToggle =
      showQuickToggle &&
      translation.provider === "off" &&
      !shouldSkipReasoningTranslation(text, targetLanguage);
    const shouldRenderOffActionRow =
      showOffFormatControls && text.trim().length > 0 && Boolean(onToggleRenderMode);

    const lastActiveProvider = canShowOffQuickToggle
      ? readLastActiveReasoningTranslationProvider()
      : null;
    const quickToggleClassName =
      "inline-flex cursor-pointer items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-2xs font-medium text-foreground/78 transition-colors hover:border-border/55 hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 motion-reduce:transition-none";
    const quickToggleContent = (
      <>
        <LanguagesIcon className="size-3 shrink-0 text-primary/85" aria-hidden="true" />
        <span>{lastActiveProvider ? gt("Translate reasoning") : gt("Reasoning translation")}</span>
      </>
    );

    const quickControl = !canShowOffQuickToggle ? null : lastActiveProvider ? (
      <button
        type="button"
        data-slot="reasoning-translation-quick-toggle"
        data-quick-toggle-mode="resume"
        onClick={(event) => {
          event.stopPropagation();
          applyProviderToggle(lastActiveProvider);
        }}
        className={quickToggleClassName}
      >
        {quickToggleContent}
      </button>
    ) : (
      renderSettingsAction({
        target: "reasoning",
        label: quickToggleContent,
        className: quickToggleClassName,
        dataSlot: "reasoning-translation-quick-toggle",
      })
    );

    const contentClassName = embedded
      ? "min-w-0 px-3.5 py-2.5 text-foreground/92"
      : "min-w-0 text-foreground/92";

    if (!quickControl && !shouldRenderOffActionRow) {
      if (embedded) {
        return (
          <div
            data-slot="reasoning-translation-content"
            data-render-mode={renderMode}
            className={cn(contentClassName, className)}
          >
            {renderBody(text)}
          </div>
        );
      }
      return className ? (
        <div className={className}>{renderBody(text)}</div>
      ) : (
        <>{renderBody(text)}</>
      );
    }

    return (
      <div className={cn("flex min-w-0 flex-col", embedded ? "gap-0" : "gap-1.5", className)}>
        <div
          data-slot={shouldRenderOffActionRow ? "reasoning-format-toolbar" : undefined}
          className={cn(
            "flex flex-wrap items-center justify-end gap-1.5",
            embedded &&
              shouldRenderOffActionRow &&
              "pmx-reasoning-toolbar pmx-hairline-b px-3 py-1.5",
          )}
        >
          {quickControl}
          {shouldRenderOffActionRow ? (
            <>
              {quickControl ? (
                <span
                  aria-hidden="true"
                  data-slot="reasoning-toolbar-divider"
                  className="mx-0.5 h-3.5 w-px shrink-0 bg-border/70 [[data-pmx-glass='1']_&]:bg-foreground/18"
                />
              ) : null}
              {renderFormatToggleButton()}
              {renderCopyButton(text, "reasoning-copy")}
            </>
          ) : null}
        </div>
        <div
          data-slot="reasoning-translation-content"
          data-render-mode={renderMode}
          className={contentClassName}
        >
          {renderBody(text)}
        </div>
      </div>
    );
  }

  const activeProvider = translation.provider;
  const hasTranslatedContent = translation.translatedFragmentCount > 0;
  const hasError = translation.error !== null;
  const errorHint = hasError ? resolveReasoningTranslationErrorHint(translation.errorCode) : null;

  const handleQuickPause = () => {
    rememberLastActiveReasoningTranslationProvider(activeProvider);
    applyProviderToggle("off");
  };

  return (
    <div
      className={cn("flex min-w-0 flex-col", embedded ? "gap-0" : "gap-2", className)}
      data-slot="reasoning-translation-body"
      data-translation-status={translation.status}
      data-translation-provider={activeProvider}
      data-render-mode={renderMode}
    >
      <div
        data-slot="reasoning-translation-toolbar"
        data-embedded={embedded ? "true" : undefined}
        className={cn(
          "pmx-reasoning-toolbar flex flex-wrap items-center gap-x-2 gap-y-1.5 text-2xs leading-none text-foreground/82",
          embedded
            ? "pmx-hairline-b px-3 py-1.5"
            : "rounded-lg border border-border/55 px-2.5 py-1.5 [[data-pmx-glass='1']_&]:border-foreground/16",
        )}
      >
        <span className="inline-flex items-center gap-1.5 text-foreground/90">
          <LanguagesIcon className="size-3 shrink-0 text-primary/85" aria-hidden="true" />
          <span
            data-slot="reasoning-translation-provider-badge"
            className={cn(
              "inline-flex items-center rounded border border-border/55 bg-background/70 px-1.5 py-0.5 text-2xs font-medium tracking-tight text-foreground/90",
              "[[data-pmx-glass='1']_&]:border-foreground/16 [[data-pmx-glass='1']_&]:bg-foreground/8",
            )}
          >
            {messages(PROVIDER_SHORT_LABELS[activeProvider])}
          </span>
        </span>

        {translation.isTranslating ? (
          <span
            className="inline-flex items-center gap-1.5 text-foreground/78"
            role="status"
            aria-live="polite"
          >
            <Loader2Icon
              className="size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>{gt("Translating reasoning…")}</span>
            {translation.totalFragmentCount > 1 ? (
              <span className="tabular-nums text-foreground/70">
                {translation.translatedFragmentCount}/{translation.totalFragmentCount}
              </span>
            ) : null}
          </span>
        ) : null}

        {errorHint ? (
          <span
            data-slot="reasoning-translation-error"
            data-error-code={translation.errorCode ?? undefined}
            className="inline-flex flex-wrap items-center gap-1.5 text-warning-foreground"
          >
            <span>{messages(errorHint.message)}</span>
            {errorHint.actionLabel && errorHint.settingsTarget
              ? renderSettingsAction({
                  target: errorHint.settingsTarget,
                  label: messages(errorHint.actionLabel),
                  dataSlot: "reasoning-translation-settings-hint",
                  className:
                    "inline-flex cursor-pointer items-center font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                })
              : null}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                translation.retry();
              }}
              className="pmx-reasoning-control-btn inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 motion-reduce:transition-none"
            >
              <RotateCcwIcon className="size-2.5 shrink-0" aria-hidden="true" />
              <span>{gt("Retry")}</span>
            </button>
          </span>
        ) : null}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {hasTranslatedContent ? (
            <Tooltip>
              <TooltipTrigger
                data-slot="reasoning-translation-toggle"
                render={
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      translation.toggleShowOriginal();
                    }}
                    aria-pressed={translation.showOriginal}
                    className="pmx-reasoning-control-btn inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 motion-reduce:transition-none"
                    data-slot="reasoning-translation-toggle"
                  >
                    <LanguagesIcon className="size-3 shrink-0" aria-hidden="true" />
                    <span>
                      {translation.showOriginal ? gt("View translation") : gt("View original")}
                    </span>
                  </button>
                }
              />
              <TooltipPopup side="top">
                {messages(
                  translation.showOriginal
                    ? TRANSLATION_TOGGLE_TITLES.showTranslation
                    : TRANSLATION_TOGGLE_TITLES.showOriginal,
                )}
              </TooltipPopup>
            </Tooltip>
          ) : null}

          {hasTranslatedContent && onToggleRenderMode ? (
            <span
              aria-hidden="true"
              data-slot="reasoning-toolbar-divider"
              className="mx-0.5 h-3.5 w-px shrink-0 bg-border/70 [[data-pmx-glass='1']_&]:bg-foreground/18"
            />
          ) : null}

          {renderFormatToggleButton()}

          {showQuickToggle ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                handleQuickPause();
              }}
              aria-label={gt("Turn off reasoning translation")}
              data-slot="reasoning-translation-quick-toggle"
              data-quick-toggle-mode="pause"
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-2xs font-medium text-foreground/78 transition-colors duration-150 hover:border-border/55 hover:bg-background/55 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 motion-reduce:transition-none",
                "[[data-pmx-glass='1']_&]:hover:border-foreground/18 [[data-pmx-glass='1']_&]:hover:bg-foreground/8",
              )}
            >
              <PowerOffIcon className="size-2.5 shrink-0" aria-hidden="true" />
              <span>{gt("Off")}</span>
            </button>
          ) : null}

          {renderCopyButton(translation.displayText, "reasoning-translation-copy")}
        </div>
      </div>

      <div
        data-slot="reasoning-translation-content"
        data-render-mode={renderMode}
        className={cn("min-w-0 text-foreground/92", embedded && "px-3.5 py-2.5")}
      >
        {renderBody(translation.displayText)}
      </div>
    </div>
  );
}
