import { type RuntimeRequestId, type ScopedThreadRef } from "@prismux/core-contracts";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { useGT, useLocale } from "gt-react";
import { ArrowRightIcon, CheckIcon, ChevronLeftIcon, Clock3Icon, SparklesIcon } from "lucide-react";
import { memo, use, useEffect, useEffectEvent, useRef, useState } from "react";
import { BackgroundThreadContext } from "./backgroundThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { usePrimarySettings } from "~/hooks/useSettings";
import { type PendingUserInput } from "../../session-logic";
import type { PendingUserInputDraftAnswer } from "@prismux/client-runtime/state/pending-user-input";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible";
import { cn } from "~/lib/utils";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { ComposerBanner } from "./ComposerBanner";
import ChatMarkdown from "../ChatMarkdown";

interface PendingUserInputPanelProps {
  pendingUserInputs: PendingUserInput[];
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  canAdvance?: boolean;
  canSubmit?: boolean;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onPreviousQuestion?: () => void;
  onSubmitAnswer?: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  pendingUserInputs,
  cwd,
  threadRef,
  disabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  canAdvance,
  canSubmit,
  onToggleOption,
  onAdvance,
  onPreviousQuestion,
  onSubmitAnswer,
  onDismiss,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      prompt={activePrompt}
      cwd={cwd}
      threadRef={threadRef}
      disabled={disabled}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      {...(canAdvance !== undefined ? { canAdvance } : {})}
      {...(canSubmit !== undefined ? { canSubmit } : {})}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      {...(onPreviousQuestion !== undefined ? { onPreviousQuestion } : {})}
      {...(onSubmitAnswer !== undefined ? { onSubmitAnswer } : {})}
      onDismiss={onDismiss}
    />
  );
});

function formatWaitBudgetLabel(seconds: number, isZhLocale: boolean): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return isZhLocale ? `等待 ${hours} 小时` : `${hours}h wait`;
  }
  return isZhLocale ? `等待 ${minutes} 分钟` : `${minutes}m wait`;
}

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  canAdvance,
  canSubmit,
  onToggleOption,
  onAdvance,
  onPreviousQuestion,
  onSubmitAnswer,
  onDismiss,
}: {
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  canAdvance?: boolean;
  canSubmit?: boolean;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onPreviousQuestion?: () => void;
  onSubmitAnswer?: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const isZhLocale = locale.toLowerCase().startsWith("zh");
  const settings = usePrimarySettings();
  const waitTimeoutSeconds = settings?.userInputWaitTimeoutSeconds ?? 1800;
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const advance = useStableCallback(onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionValue: string;
  } | null>(null);
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  // Keep question identity stable for its shortcut listener.
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  const customAnswerActive = progress.customAnswer.trim().length > 0;
  // Read before later hooks to preserve the question's compiler cache.
  const draftSelectedOptions = activeQuestion?.options.map(
    (option) =>
      !customAnswerActive && progress.selectedOptionValues.includes(option.value ?? option.label),
  );
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id;

  if (
    optimisticSingleSelect &&
    activeQuestion &&
    !activeQuestion.multiSelect &&
    (optimisticSingleSelect.questionId !== activeQuestion.id ||
      (!customAnswerActive &&
        progress.selectedOptionValues.includes(optimisticSingleSelect.optionValue)))
  ) {
    setOptimisticSingleSelect(null);
  }

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears the auto-advance timer when the question changes, input is disabled, or the panel unmounts
  useEffect(() => {
    const clearAutoAdvance = () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
    if (disabled || activeQuestion?.id === undefined) clearAutoAdvance();
    return clearAutoAdvance;
  }, [activeQuestion?.id, disabled]);

  const handleOptionSelection = (questionId: string, optionValue: string) => {
    if (disabled || isResponding) return;
    if (activeQuestion?.multiSelect) {
      onToggleOption(questionId, optionValue);
      return;
    }
    setOptimisticSingleSelect({ questionId, optionValue });
    onToggleOption(questionId, optionValue);
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      advance();
    }, 110);
  };

  const selectOptionFromShortcut = useEffectEvent(handleOptionSelection);
  const backgroundThread = use(BackgroundThreadContext);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while a question is answerable
  useEffect(() => {
    if (!activeQuestion || responseDisabled || isCollapsed || backgroundThread) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (isInSideChatPane(target)) return;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      if (
        target instanceof HTMLElement &&
        target.closest(
          'select, [contenteditable]:not([contenteditable="false"]), [role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
        )
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      selectOptionFromShortcut(activeQuestion.id, option.value ?? option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, backgroundThread, isCollapsed, responseDisabled]);

  const [keepBodyMounted, setKeepBodyMounted] = useState(!isCollapsed);
  useEffect(() => {
    if (!isCollapsed) {
      setKeepBodyMounted(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setKeepBodyMounted(false);
    }, 210);
    return () => window.clearTimeout(timer);
  }, [isCollapsed]);

  if (!activeQuestion) {
    return null;
  }

  const promptDirection = markdownProseDirection(
    prompt.questions
      .flatMap((question) => [
        question.header,
        question.question,
        ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
      ])
      .join(" "),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";
  // Compact 2-column grid for short 2–4 option sets without previews so wide composers never leave huge empty gray voids.
  const useCompactOptionGrid =
    activeQuestion.options.length >= 2 &&
    activeQuestion.options.length <= 4 &&
    activeQuestion.options.every(
      (option) =>
        !option.preview &&
        option.label.trim().length <= 28 &&
        (option.description?.trim().length ?? 0) <= 44,
    );

  return (
    <Collapsible
      dir={promptDirection}
      open={!isCollapsed}
      onOpenChange={(open) => {
        setCollapsedQuestionId(open ? null : activeQuestion.id);
      }}
      data-pmx-choice-card="true"
    >
      <CollapsibleTrigger
        render={<ComposerBanner.Row render={<button type="button" />} />}
        title={
          isCollapsed
            ? gt("Show the question and its options")
            : gt("Hide the question and its options")
        }
        data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
        className="px-3.5 py-2 transition-colors hover:bg-foreground/[0.03]"
      >
        <ComposerBanner.Content className="gap-2">
          <span
            aria-hidden="true"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg border border-primary/30 bg-primary/14 text-primary shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]"
          >
            <SparklesIcon className="size-3.5" />
          </span>
          <span
            className={cn(
              "min-w-0 truncate text-[13px] font-semibold tracking-tight text-foreground",
              isCollapsed && "max-w-1/2",
            )}
            dir={textDirection(activeQuestion.header)}
          >
            {activeQuestion.header}
          </span>
          {activeQuestion.options.length > 0 ? (
            <span className="shrink-0 rounded-full border border-primary/30 bg-primary/12 px-2 py-0.5 text-[10.5px] leading-none font-medium text-primary">
              {activeQuestion.multiSelect
                ? isZhLocale
                  ? "多选"
                  : "Multi-select"
                : isZhLocale
                  ? "单选"
                  : "Single choice"}
            </span>
          ) : null}
          {!isCollapsed ? (
            <span
              className="hidden shrink-0 items-center gap-1 rounded-full border border-border/60 bg-background/40 px-2 py-0.5 text-[10.5px] leading-none text-muted-foreground sm:inline-flex"
              title={
                isZhLocale
                  ? "可在「设置 → 通用 → 通知与交互」中随时调整等待时长"
                  : "Adjustable in Settings → General → Notifications"
              }
            >
              <Clock3Icon className="size-3 opacity-80" aria-hidden="true" />
              {formatWaitBudgetLabel(waitTimeoutSeconds, isZhLocale)}
            </span>
          ) : null}
          {isCollapsed ? (
            <>
              <ComposerBanner.Separator />
              <span
                className={cn("min-w-0 flex-1 truncate text-secondary-label", questionTextAlign)}
                dir={markdownProseDirection(activeQuestion.question)}
              >
                {activeQuestion.question}
              </span>
            </>
          ) : null}
        </ComposerBanner.Content>
        <ComposerBanner.Actions className="gap-1">
          {prompt.questions.length > 1 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-background/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              <span className="inline-flex items-center gap-1" aria-hidden="true">
                {prompt.questions.map((question, idx) => (
                  <span
                    key={question.id}
                    className={cn(
                      "size-1.5 rounded-full transition-colors",
                      idx === questionIndex
                        ? "bg-primary"
                        : idx < questionIndex
                          ? "bg-primary/45"
                          : "bg-foreground/20",
                    )}
                  />
                ))}
              </span>
              <span>
                {questionIndex + 1}/{prompt.questions.length}
              </span>
            </span>
          ) : null}
          <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
          {prompt.dismissible ? (
            <ComposerBanner.Dismiss
              render={<span role="button" tabIndex={0} />}
              aria-label={gt("Dismiss question without answering")}
              title={gt("Dismiss question without answering")}
              disabled={isResponding}
              data-pending-user-input-dismiss
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onDismiss(prompt.requestId);
              }}
            />
          ) : null}
        </ComposerBanner.Actions>
      </CollapsibleTrigger>

      {/* GPU-friendly grid-row collapse avoids height layout thrash over backdrop-filter surfaces,
          and unmounts body cleanly after collapse so hidden options never trap focus or duplicate text. */}
      {keepBodyMounted ? (
        <div
          aria-hidden={isCollapsed}
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
            isCollapsed
              ? "pointer-events-none grid-rows-[0fr] opacity-0"
              : "grid-rows-[1fr] opacity-100",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <ComposerBanner.Scroll>
              <div className="border-t border-border/45 px-4 pt-2.5 pb-3 wrap-anywhere">
                <ChatMarkdown
                  text={activeQuestion.question}
                  cwd={cwd}
                  threadRef={threadRef}
                  lineBreaks
                  className={cn(
                    "text-[13.5px] leading-relaxed font-medium text-foreground",
                    questionTextAlign,
                  )}
                />

                {activeQuestion.options.length > 0 ? (
                  <div
                    data-pmx-choice-options-layout={useCompactOptionGrid ? "grid" : "stack"}
                    className={cn(
                      "mt-3",
                      useCompactOptionGrid
                        ? "grid grid-cols-1 gap-2 sm:grid-cols-2"
                        : "flex flex-col gap-2",
                    )}
                  >
                    {activeQuestion.options.map((option, index) => {
                      const optionValue = option.value ?? option.label;
                      const isOptimisticallySelected =
                        optimisticSingleSelect?.questionId === activeQuestion.id &&
                        optimisticSingleSelect.optionValue === optionValue;
                      const isSelected =
                        isOptimisticallySelected || draftSelectedOptions?.[index] === true;

                      return (
                        <div key={`${activeQuestion.id}:${optionValue}`} className="min-w-0">
                          <button
                            type="button"
                            aria-pressed={isSelected}
                            disabled={disabled || isResponding}
                            onClick={() => {
                              handleOptionSelection(activeQuestion.id, optionValue);
                            }}
                            className={cn(
                              questionTextAlign,
                              "group relative flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 outline-none transition-[transform,background-color,border-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.32,0.72,0,1)] focus-visible:ring-2 focus-visible:ring-primary/45 motion-reduce:transition-none",
                              isSelected
                                ? "border-primary/65 bg-primary/14 text-foreground shadow-[0_0_0_1px_color-mix(in_srgb,var(--primary)_26%,transparent),inset_0_1px_0_rgba(255,255,255,0.12)]"
                                : "border-border/60 bg-background/45 text-foreground/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] hover:border-primary/45 hover:bg-primary/[0.06] active:scale-[0.992]",
                              (disabled || isResponding) && "cursor-not-allowed opacity-50",
                              !disabled && !isResponding && "cursor-pointer",
                            )}
                          >
                            <span className="pointer-events-none flex h-5 shrink-0 items-center">
                              {activeQuestion.multiSelect ? (
                                <CheckboxMark checked={isSelected} variant="contrast" />
                              ) : (
                                <OptionRadio checked={isSelected} />
                              )}
                            </span>

                            <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                              <span
                                className="text-[13px] leading-snug font-semibold text-foreground"
                                dir={textDirection(option.label)}
                              >
                                {option.label}
                              </span>
                              {option.description && option.description !== option.label ? (
                                <span
                                  className="text-xs leading-relaxed text-muted-foreground"
                                  dir={textDirection(option.description)}
                                >
                                  {option.description}
                                </span>
                              ) : null}
                            </div>

                            {index < 9 ? (
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "inline-flex size-5.5 shrink-0 items-center justify-center rounded-md border font-mono text-[11px] font-medium transition-colors",
                                  isSelected
                                    ? "border-primary/55 bg-primary/20 text-primary"
                                    : "border-border/65 bg-background/55 text-muted-foreground group-hover:border-primary/40 group-hover:text-foreground",
                                )}
                              >
                                {index + 1}
                              </span>
                            ) : null}
                          </button>

                          {option.preview ? (
                            <div className="mt-1.5 rounded-lg border border-border/55 bg-background/45 px-3 py-2">
                              <ChatMarkdown
                                text={option.preview}
                                cwd={cwd}
                                threadRef={threadRef}
                                lineBreaks
                                className="text-xs text-foreground/80"
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </ComposerBanner.Scroll>

            {/* Integrated panel footer: helper hint on the left, Previous + Next/Submit actions on the right */}
            <div
              data-pending-user-input-footer="true"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-border/45 px-4 py-2"
            >
              <span className="min-w-0 flex-1 text-[11px] leading-snug text-muted-foreground">
                {activeQuestion.options.length > 0
                  ? isZhLocale
                    ? activeQuestion.multiSelect
                      ? "支持多选（按数字键 1–9 快速切换），选完后点击右侧提交或在下方输入框补充说明。"
                      : "点击选项或按数字键 1–9 立即提交，也可在下方输入框写自定义回答。"
                    : activeQuestion.multiSelect
                      ? "Select one or more options (keys 1–9), then submit on the right or add a note below."
                      : "Click an option or press 1–9 to submit, or type a custom reply below."
                  : isZhLocale
                    ? "可在下方输入框填写回答后点击右侧按钮提交。"
                    : "Type your answer below, then submit on the right."}
              </span>

              <div className="flex shrink-0 items-center gap-1.5">
                {questionIndex > 0 && onPreviousQuestion ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-pending-user-input-prev="true"
                    onClick={onPreviousQuestion}
                    disabled={isResponding}
                    className="h-7 rounded-full px-3 text-xs"
                  >
                    <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
                    <span>
                      {gt("Previous", { $context: "button that goes to the previous question" })}
                    </span>
                  </Button>
                ) : null}

                <button
                  type="button"
                  data-pending-user-input-submit="true"
                  onClick={() => {
                    if (onSubmitAnswer) {
                      onSubmitAnswer();
                    } else {
                      onAdvance();
                    }
                  }}
                  disabled={
                    responseDisabled ||
                    (progress.isLastQuestion
                      ? !(canSubmit ?? progress.canAdvance)
                      : !(canAdvance ?? progress.canAdvance))
                  }
                  style={{
                    backgroundColor: "var(--pmx-accent, var(--message-action))",
                    color: "var(--pmx-accent-ink, var(--message-action-foreground))",
                  }}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-medium whitespace-nowrap shadow-xs outline-none transition-[opacity,filter,transform] duration-150 hover:brightness-105 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-45 disabled:shadow-none"
                >
                  {isResponding ? (
                    <span>{gt("Submitting...")}</span>
                  ) : !progress.isLastQuestion ? (
                    <>
                      <span>{gt("Next question")}</span>
                      <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                    </>
                  ) : (
                    <>
                      <CheckIcon className="size-3.5" aria-hidden="true" />
                      <span>{questionIndex > 0 ? gt("Submit answers") : gt("Submit answer")}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </Collapsible>
  );
});

// Drawn with sleek concentric liquid-glass ring instead of RadioGroup so arrow keys never trip auto-advance.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border transition-[border-color,background-color,box-shadow] duration-150",
        checked
          ? "border-primary bg-primary text-primary-foreground shadow-[0_0_10px_color-mix(in_srgb,var(--primary)_45%,transparent)]"
          : "border-foreground/40 bg-background/60 group-hover:border-primary/65",
      )}
    >
      <CheckIcon
        className={cn(
          "size-2.5 stroke-[3] transition-transform duration-150",
          checked ? "scale-100 opacity-100" : "scale-0 opacity-0",
        )}
      />
    </span>
  );
}
