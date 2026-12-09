import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, LayersIcon, Undo2Icon, XIcon } from "lucide-react";
import { memo, useEffect, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";

import { Button } from "../components/ui/button";
import { Kbd } from "../components/ui/kbd";
import {
  THREAD_UNDO_NOTICE_TTL_MS,
  threadUndoLabel,
  threadUndoNoticeSummary,
  useThreadUndoNotice,
  type ThreadUndoNotice,
} from "../hooks/showThreadUndoNotice";
import { shortcutLabelForCommand } from "../keybindings";
import { cn } from "../lib/utils";
import { primaryServerKeybindingsAtom } from "../state/server";
import {
  computeBottomRightQueueLayout,
  useBottomRightToastQueueStore,
  type BottomRightQueueLayoutSlot,
} from "./bottomRightToastQueue";
import { useUpdateNotifierState } from "./updates/updateNotifierStore";

export interface ThreadUndoToastCardProps {
  readonly notice: Pick<ThreadUndoNotice, "action" | "count" | "revision">;
  readonly summary: string;
  readonly undoHint: string;
  readonly undoButtonLabel: string;
  readonly dismissLabel: string;
  readonly shortcutLabel: string | null;
  readonly stackedAboveUpdateToast: boolean;
  readonly queueSlot?: BottomRightQueueLayoutSlot | undefined;
  readonly queueExpandLabel?: string | undefined;
  readonly queueCollapseLabel?: string | undefined;
  readonly onToggleQueueExpand?: (() => void) | undefined;
  readonly onUndo: () => void;
  readonly onDismiss: () => void;
}

/**
 * Pure bottom-right liquid-glass floating undo card styled 1:1 with `PrismuxUpdateToastCard`.
 * Exported directly so SSR/unit tests can verify markup, copy, and glass attributes cleanly.
 */
export const ThreadUndoToastCard = memo(function ThreadUndoToastCard({
  notice,
  summary,
  undoHint,
  undoButtonLabel,
  dismissLabel,
  shortcutLabel,
  stackedAboveUpdateToast,
  queueSlot,
  queueExpandLabel,
  queueCollapseLabel,
  onToggleQueueExpand,
  onUndo,
  onDismiss,
}: ThreadUndoToastCardProps) {
  const isStackedBehind = Boolean(queueSlot && !queueSlot.expanded && queueSlot.index > 0);
  const showCollapsedQueuePill = Boolean(
    queueSlot && !queueSlot.expanded && queueSlot.index === 0 && queueSlot.total > 1,
  );
  const showExpandedCollapsePill = Boolean(
    queueSlot &&
    queueSlot.expanded &&
    queueSlot.index === queueSlot.total - 1 &&
    queueSlot.total > 1,
  );

  const queueStyle: CSSProperties | undefined = queueSlot
    ? {
        bottom: `calc(var(--pmx-status-bar-height, 20px) + ${queueSlot.bottomOffsetPx}px)`,
        transform: `scale(${queueSlot.scale})`,
        transformOrigin: "bottom center",
        opacity: queueSlot.opacity,
        zIndex: queueSlot.zIndex,
        pointerEvents: queueSlot.visible ? "auto" : "none",
      }
    : undefined;

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label={summary}
      data-testid="prismux-thread-undo-toast"
      data-undo-action={notice.action}
      data-undo-count={String(notice.count)}
      data-queue-index={queueSlot ? String(queueSlot.index) : undefined}
      data-queue-expanded={queueSlot?.expanded ? "true" : "false"}
      data-pmx-glass-zone="overlays"
      style={queueStyle}
      onClick={isStackedBehind ? onToggleQueueExpand : undefined}
      className={cn(
        "dialog-glass fixed right-4 z-50 w-82 max-w-[calc(100vw-2rem)] overflow-visible rounded-2xl border p-3.5 text-popover-foreground shadow-2xl/45 transition-[opacity,transform,bottom] duration-250 ease-out starting:translate-y-3 starting:scale-95 starting:opacity-0 [-webkit-app-region:no-drag] motion-reduce:transition-none",
        isStackedBehind && "cursor-pointer",
        !queueSlot &&
          (stackedAboveUpdateToast
            ? "bottom-[calc(var(--pmx-status-bar-height,20px)+168px)]"
            : "bottom-[calc(var(--pmx-status-bar-height,20px)+12px)]"),
      )}
    >
      {showCollapsedQueuePill && onToggleQueueExpand ? (
        <button
          type="button"
          data-testid="bottom-right-queue-expand-pill"
          onClick={onToggleQueueExpand}
          className="dialog-glass absolute -top-8 right-0 inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/75 px-2.5 py-1 text-2xs font-medium text-foreground shadow-md transition-colors hover:bg-foreground/[0.08]"
        >
          <LayersIcon className="size-3 text-primary" aria-hidden="true" />
          <span>{queueExpandLabel}</span>
        </button>
      ) : null}

      {showExpandedCollapsePill && onToggleQueueExpand ? (
        <button
          type="button"
          data-testid="bottom-right-queue-collapse-pill"
          onClick={onToggleQueueExpand}
          className="dialog-glass absolute -top-8 right-0 inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/75 px-2.5 py-1 text-2xs font-medium text-foreground shadow-md transition-colors hover:bg-foreground/[0.08]"
        >
          <ChevronDownIcon className="size-3" aria-hidden="true" />
          <span>{queueCollapseLabel}</span>
        </button>
      ) : null}

      <div className={cn("overflow-hidden rounded-xl", isStackedBehind && "pointer-events-none")}>
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary ring-1 ring-primary/25"
          >
            <Undo2Icon className="size-3.5" />
          </span>

          <div className="min-w-0 flex-1 space-y-0.5 pr-6">
            <div className="truncate text-sm font-semibold tracking-tight text-foreground">
              {summary}
            </div>
            <p className="truncate text-xs leading-relaxed text-muted-foreground">{undoHint}</p>
          </div>

          <button
            type="button"
            data-testid="prismux-thread-undo-dismiss"
            aria-label={dismissLabel}
            onClick={onDismiss}
            className="absolute top-2.5 right-2.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/10"
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border/50 pt-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
            {shortcutLabel ? <Kbd>{shortcutLabel}</Kbd> : null}
          </div>
          <Button type="button" size="xs" data-testid="prismux-thread-undo-action" onClick={onUndo}>
            <Undo2Icon className="size-3" aria-hidden="true" />
            <span>{undoButtonLabel}</span>
          </Button>
        </div>

        {/* Slim 5s expiry bar anchored along the bottom edge */}
        <div
          aria-hidden="true"
          data-testid="prismux-thread-undo-progress"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden rounded-b-2xl bg-border/35 motion-reduce:hidden"
        >
          <div
            key={notice.revision}
            className="h-full origin-left bg-primary/80"
            style={{
              animation: `prismux-undo-countdown ${THREAD_UNDO_NOTICE_TTL_MS}ms linear forwards`,
            }}
          />
        </div>
        <style>{`@keyframes prismux-undo-countdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }`}</style>
      </div>
    </aside>
  );
});

function QueuedThreadUndoCard({
  notice,
  summary,
  undoHint,
  undoButtonLabel,
  dismissLabel,
  shortcutLabel,
  stackedAboveUpdateToast,
  queueSlot,
  queueExpandLabel,
  queueCollapseLabel,
  onToggleQueueExpand,
}: {
  readonly notice: ThreadUndoNotice;
  readonly summary: string;
  readonly undoHint: string;
  readonly undoButtonLabel: string;
  readonly dismissLabel: string;
  readonly shortcutLabel: string | null;
  readonly stackedAboveUpdateToast: boolean;
  readonly queueSlot?: BottomRightQueueLayoutSlot | undefined;
  readonly queueExpandLabel: string;
  readonly queueCollapseLabel: string;
  readonly onToggleQueueExpand: () => void;
}) {
  const register = useBottomRightToastQueueStore((s) => s.register);
  const unregister = useBottomRightToastQueueStore((s) => s.unregister);
  const measuredHeightRef = useRef(114);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- registers this undo card inside the shared bottom-right AGYLM queue
  useEffect(() => {
    register({
      id: notice.id,
      priority: 20,
      createdAt: notice.createdAt,
      heightPx: measuredHeightRef.current,
    });
    return () => {
      unregister(notice.id);
    };
  }, [notice.createdAt, notice.id, register, unregister]);

  return (
    <ThreadUndoToastCard
      notice={notice}
      summary={summary}
      undoHint={undoHint}
      undoButtonLabel={undoButtonLabel}
      dismissLabel={dismissLabel}
      shortcutLabel={shortcutLabel}
      stackedAboveUpdateToast={stackedAboveUpdateToast}
      queueSlot={queueSlot}
      queueExpandLabel={queueExpandLabel}
      queueCollapseLabel={queueCollapseLabel}
      onToggleQueueExpand={onToggleQueueExpand}
      onUndo={() => {
        void notice.undo();
      }}
      onDismiss={notice.dismiss}
    />
  );
}

/**
 * Global bottom-right liquid-glass floating undo toast host mounted in `__root.tsx`.
 * Participates in the shared bottom-right AGYLM queue so multiple notices stack and expand cleanly.
 */
export const ThreadUndoToast = memo(function ThreadUndoToast() {
  const notices = useThreadUndoNotice((state) => state.notices);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const updateNotifier = useUpdateNotifierState();
  const queueItems = useBottomRightToastQueueStore((state) => state.items);
  const queueExpanded = useBottomRightToastQueueStore((state) => state.expanded);
  const toggleExpanded = useBottomRightToastQueueStore((state) => state.toggleExpanded);
  const messages = useMessages();
  const gt = useGT();

  const stackedAboveUpdateToast =
    updateNotifier.presentation === "toast" &&
    Boolean(
      updateNotifier.availableUpdate?.hasUpdate && updateNotifier.availableUpdate.latestVersion,
    );

  if (notices.length === 0 || typeof document === "undefined") {
    return null;
  }

  const queueLayout = computeBottomRightQueueLayout(queueItems, queueExpanded);
  const undoHint = threadUndoLabel(keybindings, messages);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "thread.undo");
  const totalQueued = queueItems.length;
  const queueExpandLabel = gt("+{count} queued · Click to expand", {
    count: Math.max(1, totalQueued - 1),
  });
  const queueCollapseLabel = gt("Collapse queue");

  return createPortal(
    <>
      {notices.map((notice) => (
        <QueuedThreadUndoCard
          key={notice.id}
          notice={notice}
          summary={threadUndoNoticeSummary(notice, messages)}
          undoHint={undoHint}
          undoButtonLabel={gt("Undo")}
          dismissLabel={gt("Dismiss")}
          shortcutLabel={shortcutLabel}
          stackedAboveUpdateToast={stackedAboveUpdateToast}
          queueSlot={queueLayout.get(notice.id)}
          queueExpandLabel={queueExpandLabel}
          queueCollapseLabel={queueCollapseLabel}
          onToggleQueueExpand={toggleExpanded}
        />
      ))}
    </>,
    document.body,
  );
});
