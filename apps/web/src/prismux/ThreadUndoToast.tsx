import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, Undo2Icon, XIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "../components/ui/button";
import { Kbd } from "../components/ui/kbd";
import {
  pauseThreadUndoExpiry,
  resumeThreadUndoExpiry,
  THREAD_UNDO_NOTICE_TTL_MS,
  threadUndoLabel,
  threadUndoNoticeSummary,
  useThreadUndoNotice,
  type ThreadUndoNotice,
} from "../hooks/showThreadUndoNotice";
import { shortcutLabelForCommand } from "../keybindings";
import { cn } from "../lib/utils";
import { useStableCallback } from "../hooks/useStableCallback";
import { primaryServerKeybindingsAtom } from "../state/server";
import {
  computeBottomRightQueueLayout,
  useBottomRightToastQueueStore,
  type BottomRightQueueLayoutSlot,
} from "./bottomRightToastQueue";
import { useUpdateNotifierState } from "./updates/updateNotifierStore";

export interface ThreadUndoToastCardProps {
  readonly notice: Pick<ThreadUndoNotice, "action" | "count" | "revision"> & {
    readonly paused?: boolean | undefined;
  };
  readonly summary: string;
  readonly undoHint: string;
  readonly undoButtonLabel: string;
  readonly dismissLabel: string;
  readonly shortcutLabel: string | null;
  readonly stackedAboveUpdateToast: boolean;
  readonly queueSlot?: BottomRightQueueLayoutSlot | undefined;
  readonly queueCollapseLabel?: string | undefined;
  readonly onToggleQueueExpand?: (() => void) | undefined;
  readonly onHoverChange?: ((hovering: boolean) => void) | undefined;
  readonly cardRef?: ((el: HTMLElement | null) => void) | undefined;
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
  queueCollapseLabel,
  onToggleQueueExpand,
  onHoverChange,
  cardRef,
  onUndo,
  onDismiss,
}: ThreadUndoToastCardProps) {
  const hasQueuedPeers = Boolean(queueSlot && queueSlot.total > 1);
  const isStackedBehind = Boolean(queueSlot && !queueSlot.expanded && queueSlot.index > 0);
  const showExpandedCollapsePill = Boolean(
    queueSlot &&
    queueSlot.expanded &&
    queueSlot.index === queueSlot.total - 1 &&
    queueSlot.total > 1,
  );

  const handleCardSurfaceClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (!hasQueuedPeers || !onToggleQueueExpand) return;
    if (isStackedBehind) {
      onToggleQueueExpand();
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, [role='button']")) return;
    onToggleQueueExpand();
  };

  const queueStyle: CSSProperties | undefined = queueSlot
    ? {
        bottom: `calc(var(--pmx-status-bar-height, 20px) + ${queueSlot.bottomOffsetPx}px)`,
        transform: `scale(${queueSlot.scale})`,
        transformOrigin: "top center",
        opacity: queueSlot.opacity,
        zIndex: queueSlot.zIndex,
        pointerEvents: queueSlot.visible ? "auto" : "none",
      }
    : undefined;

  return (
    <aside
      ref={cardRef}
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
      onClick={hasQueuedPeers ? handleCardSurfaceClick : undefined}
      onMouseEnter={onHoverChange ? () => onHoverChange(true) : undefined}
      onMouseLeave={onHoverChange ? () => onHoverChange(false) : undefined}
      className={cn(
        "dialog-glass fixed right-4 z-50 w-82 max-w-[calc(100vw-2rem)] overflow-visible rounded-2xl border p-3.5 text-popover-foreground shadow-2xl/45 transition-[opacity,transform,bottom] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] starting:translate-y-3 starting:scale-95 starting:opacity-0 [-webkit-app-region:no-drag] motion-reduce:transition-none",
        // 展开态在每张卡上方铺 12px 透明桥接热区，确保鼠标在卡片间隙滑动时绝不误触收起抖动
        queueSlot?.expanded &&
          "after:pointer-events-auto after:absolute after:inset-x-0 after:-top-3 after:h-3 after:content-['']",
        hasQueuedPeers && "cursor-pointer",
        !queueSlot &&
          (stackedAboveUpdateToast
            ? "bottom-[calc(var(--pmx-status-bar-height,20px)+168px)]"
            : "bottom-[calc(var(--pmx-status-bar-height,20px)+12px)]"),
      )}
    >
      {showExpandedCollapsePill && onToggleQueueExpand ? (
        <button
          type="button"
          data-testid="bottom-right-queue-collapse-pill"
          onClick={(event) => {
            event.stopPropagation();
            onToggleQueueExpand();
          }}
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

        {/* Slim 5s expiry bar anchored along the bottom edge — pauses in place without restarting on expand/hover */}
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
              animationPlayState: notice.paused ? "paused" : "running",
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
  queueCollapseLabel,
  onToggleQueueExpand,
  onHoverChange,
}: {
  readonly notice: ThreadUndoNotice;
  readonly summary: string;
  readonly undoHint: string;
  readonly undoButtonLabel: string;
  readonly dismissLabel: string;
  readonly shortcutLabel: string | null;
  readonly stackedAboveUpdateToast: boolean;
  readonly queueSlot?: BottomRightQueueLayoutSlot | undefined;
  readonly queueCollapseLabel: string;
  readonly onToggleQueueExpand: () => void;
  readonly onHoverChange: (hovering: boolean) => void;
}) {
  const register = useBottomRightToastQueueStore((s) => s.register);
  const unregister = useBottomRightToastQueueStore((s) => s.unregister);
  const cardElRef = useRef<HTMLElement | null>(null);
  const hoveredRef = useRef(false);
  const notifyHoverChange = useStableCallback(onHoverChange);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- registers this undo card inside the shared bottom-right AGYLM queue
  useEffect(() => {
    const measured = cardElRef.current?.getBoundingClientRect().height;
    register({
      id: notice.id,
      priority: 20,
      createdAt: notice.createdAt,
      heightPx: measured && measured > 40 ? Math.round(measured) : 128,
    });
    return () => {
      if (hoveredRef.current) {
        hoveredRef.current = false;
        notifyHoverChange(false);
      }
      unregister(notice.id);
    };
  }, [notice.createdAt, notice.id, notifyHoverChange, register, unregister]);

  const handleHoverChange = (hovering: boolean) => {
    if (hoveredRef.current === hovering) return;
    hoveredRef.current = hovering;
    notifyHoverChange(hovering);
  };

  return (
    <ThreadUndoToastCard
      cardRef={(el) => {
        cardElRef.current = el;
      }}
      notice={notice}
      summary={summary}
      undoHint={undoHint}
      undoButtonLabel={undoButtonLabel}
      dismissLabel={dismissLabel}
      shortcutLabel={shortcutLabel}
      stackedAboveUpdateToast={stackedAboveUpdateToast}
      queueSlot={queueSlot}
      queueCollapseLabel={queueCollapseLabel}
      onToggleQueueExpand={onToggleQueueExpand}
      onHoverChange={handleHoverChange}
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
  const setQueueHovered = useBottomRightToastQueueStore((state) => state.setHovered);
  const toggleExpanded = useBottomRightToastQueueStore((state) => state.toggleExpanded);
  const messages = useMessages();
  const gt = useGT();
  const hoverCountRef = useRef(0);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- pauses undo countdown while queue is expanded so user can inspect and undo cards calmly
  useEffect(() => {
    if (!queueExpanded) return;
    pauseThreadUndoExpiry();
    return () => {
      resumeThreadUndoExpiry();
    };
  }, [queueExpanded]);

  const handleCardHoverChange = (hovering: boolean) => {
    if (hovering) {
      hoverCountRef.current += 1;
      if (hoverCountRef.current === 1) {
        pauseThreadUndoExpiry();
        setQueueHovered(true);
      }
    } else if (hoverCountRef.current > 0) {
      hoverCountRef.current -= 1;
      if (hoverCountRef.current === 0) {
        setQueueHovered(false);
        resumeThreadUndoExpiry();
      }
    }
  };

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
          queueCollapseLabel={queueCollapseLabel}
          onToggleQueueExpand={toggleExpanded}
          onHoverChange={handleCardHoverChange}
        />
      ))}
    </>,
    document.body,
  );
});
