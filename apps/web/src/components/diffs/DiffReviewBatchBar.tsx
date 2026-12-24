import { useLocale } from "gt-react";
import {
  ChevronUpIcon,
  LoaderCircleIcon,
  MessageSquareTextIcon,
  SendHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { memo, useState } from "react";

import { cn } from "~/lib/utils";
import { ContinuityDisclosure } from "~/prismux/motion/ContinuityMotion";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { diffCommentFileBasename } from "./diffReviewBatch.logic";

export interface DiffReviewBatchBarProps {
  readonly comments: ReadonlyArray<ReviewCommentContext>;
  readonly currentSectionId: string;
  readonly canSend: boolean;
  readonly isSending: boolean;
  readonly onJumpToComment: (comment: ReviewCommentContext) => void;
  readonly onRemoveComment: (commentId: string) => void;
  readonly onClearAll: () => void;
  readonly onSendComments: (summaryNote: string) => Promise<boolean>;
}

/**
 * Sticky bottom batch-review summary bar inside `DiffPanel`.
 * Displays accumulated inline diff review comments, lets the user inspect/jump/remove them,
 * and dispatches all pending comments directly to the active agent in one click.
 */
export const DiffReviewBatchBar = memo(function DiffReviewBatchBar({
  comments,
  currentSectionId,
  canSend,
  isSending,
  onJumpToComment,
  onRemoveComment,
  onClearAll,
  onSendComments,
}: DiffReviewBatchBarProps) {
  const locale = useLocale();
  const isZh = locale.toLowerCase().startsWith("zh");
  const [expanded, setExpanded] = useState(false);
  const [summaryNote, setSummaryNote] = useState("");

  if (comments.length === 0) return null;

  const otherSectionCount = comments.filter(
    (comment) => comment.sectionId !== currentSectionId,
  ).length;

  const handleSend = async () => {
    if (!canSend || isSending || comments.length === 0) return;
    const sent = await onSendComments(summaryNote);
    if (sent) {
      setSummaryNote("");
      setExpanded(false);
    }
  };

  const countLabel = isZh
    ? `${comments.length} 条代码批注`
    : `${comments.length} review ${comments.length === 1 ? "comment" : "comments"}`;
  const otherScopeLabel = isZh
    ? `含 ${otherSectionCount} 条其他视图`
    : `${otherSectionCount} in other views`;
  const sendLabel = isZh
    ? `发送 ${comments.length} 条批注给智能体`
    : `Send ${comments.length} to Agent`;
  const clearLabel = isZh ? "清空" : "Clear";
  const notePlaceholder = isZh
    ? "补充整体修改要求（可选），按 Enter 直接发送…"
    : "Optional summary instruction, press Enter to send…";
  const jumpHint = isZh ? "定位到对应代码行" : "Jump to diff line";
  const deleteHint = isZh ? "删除此批注" : "Delete comment";

  return (
    <div
      data-testid="diff-review-batch-bar"
      className="shrink-0 border-t border-border/75 bg-card/85 backdrop-blur-md dark:bg-card/80"
    >
      <ContinuityDisclosure open={expanded}>
        <div
          data-testid="diff-review-batch-list"
          className="max-h-52 space-y-1.5 overflow-y-auto border-b border-border/55 px-3 py-2"
        >
          {comments.map((comment) => {
            const inOtherSection = comment.sectionId !== currentSectionId;
            return (
              <div
                key={comment.id}
                data-testid={`diff-review-batch-item-${comment.id}`}
                className="group/batch-item flex items-start gap-2 rounded-lg border border-border/55 bg-background/65 px-2.5 py-1.5 text-xs transition-colors hover:border-primary/40 hover:bg-background/90"
              >
                <button
                  type="button"
                  onClick={() => onJumpToComment(comment)}
                  aria-label={`${jumpHint}: ${comment.filePath} ${comment.rangeLabel}`}
                  className="min-w-0 flex-1 cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="max-w-44 truncate font-mono text-2xs font-semibold text-foreground">
                      {diffCommentFileBasename(comment.filePath)}
                    </span>
                    <span className="rounded bg-primary/12 px-1 py-0.5 font-mono text-3xs leading-none font-medium text-primary">
                      {comment.rangeLabel}
                    </span>
                    {inOtherSection ? (
                      <span className="rounded bg-muted px-1 py-0.5 text-3xs leading-none text-muted-foreground">
                        {comment.sectionTitle}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                    {comment.text}
                  </p>
                </button>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost-muted"
                        size="icon-xs"
                        aria-label={deleteHint}
                        onClick={() => onRemoveComment(comment.id)}
                      />
                    }
                  >
                    <Trash2Icon className="size-3" aria-hidden />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{deleteHint}</TooltipPopup>
                </Tooltip>
              </div>
            );
          })}

          <div className="pt-1">
            <input
              type="text"
              data-testid="diff-review-batch-note-input"
              value={summaryNote}
              disabled={isSending}
              placeholder={notePlaceholder}
              aria-label={notePlaceholder}
              onChange={(event) => setSummaryNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
              className="h-7 w-full rounded-md border border-border/70 bg-background/80 px-2.5 text-xs text-foreground placeholder:text-muted-foreground/75 outline-none focus:border-primary/55 focus:ring-1 focus:ring-inset focus:ring-primary/30"
            />
          </div>
        </div>
      </ContinuityDisclosure>

      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <button
          type="button"
          data-testid="diff-review-batch-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <MessageSquareTextIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
          <span className="truncate">{countLabel}</span>
          {otherSectionCount > 0 ? (
            <span className="rounded bg-muted/75 px-1.5 py-0.5 text-3xs leading-none text-muted-foreground">
              {otherScopeLabel}
            </span>
          ) : null}
          <ChevronUpIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
          />
        </button>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost-muted"
            size="xs"
            data-testid="diff-review-batch-clear"
            disabled={isSending}
            onClick={onClearAll}
          >
            {clearLabel}
          </Button>
          <Button
            type="button"
            variant="default"
            size="xs"
            data-testid="diff-review-batch-send"
            disabled={!canSend || isSending}
            onClick={() => {
              void handleSend();
            }}
          >
            {isSending ? (
              <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <SendHorizontalIcon className="size-3.5" aria-hidden />
            )}
            <span>{sendLabel}</span>
          </Button>
        </div>
      </div>
    </div>
  );
});
