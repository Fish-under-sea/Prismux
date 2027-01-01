import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { observeResize } from "~/lib/observeResize";

import {
  CHAT_OVERVIEW_COLLISION_GAP_PX,
  CHAT_RAIL_HANDLE_WIDTH_PX,
  CHAT_WIDTH_KEYBOARD_STEP_PX,
  DEFAULT_CHAT_CONTENT_MAX_WIDTH_PX,
  MAX_CHAT_CONTENT_WIDTH_PX,
  MIN_CHAT_CONTENT_WIDTH_PX,
  OVERVIEW_FALLBACK_RIGHT_OCCUPANCY_PX,
  computeCollisionAwareDragWidth,
  computeRailHandleOffsets,
  resolveChatCollisionLayout,
  resolveChatContentMaxWidthCss,
  type ChatCollisionLayoutResult,
  type ChatWidthSettingMode,
} from "./chatWidthController";

export interface ChatWidthDragHandlesProps {
  /** Reference to the `[data-pmx-glass-zone="mainCanvas"]` inner stage container. */
  readonly stageRef: RefObject<HTMLDivElement | null>;
  /** Current persisted width in exact pixels (`0` = default 960px, `480..2400` = custom px). */
  readonly widthPx: number;
  /** Optional T3 `chatWidth` setting fallback (`comfortable` / `wide` / `full`). */
  readonly settingMode?: ChatWidthSettingMode;
  /** Whether the floating right-side overview panel is currently open inside this stage. */
  readonly overviewOpen?: boolean;
  /** Commits the finalized pixel width (`0` resets to default). */
  readonly onCommitWidthPx: (nextWidthPx: number) => void;
  /** Disabled for embedded split/side chats or maximized right panels. */
  readonly disabled?: boolean;
}

interface ActiveBadgeState {
  readonly left: number;
  readonly top: number;
  readonly text: string;
}

function findTrackedColumn(stage: HTMLElement): HTMLElement | null {
  return (
    stage.querySelector<HTMLElement>('[data-chat-composer-stack="true"]') ??
    stage.querySelector<HTMLElement>('[data-pmx-welcome-bottom="1"]') ??
    stage.querySelector<HTMLElement>('[data-pmx-composer-layout="agy"]')
  );
}

/**
 * Full-height invisible vertical drag rails flanking the centered conversation & composer column.
 * - Hover/focus reveals a glowing accent vertical bar aligned to the pointer's Y coordinate (`--pmx-rail-y`).
 * - Dragging symmetrically updates `--pmx-chat-content-max-width` & `--chat-content-max-width` at 60fps
 *   using exact `min(100%, <N>px)` values so nested containers never compound-shrink.
 * - Double-clicking (or pressing `Home`/`0`) restores the default elongated 960px AGY width.
 * - Automatically coordinates with left sidebar drag/collapse & right panel animations via ResizeObserver.
 */
export const ChatWidthDragHandles = memo(function ChatWidthDragHandles({
  stageRef,
  widthPx,
  settingMode,
  overviewOpen = false,
  onCommitWidthPx,
  disabled = false,
}: ChatWidthDragHandlesProps) {
  const leftHandleRef = useRef<HTMLDivElement | null>(null);
  const rightHandleRef = useRef<HTMLDivElement | null>(null);
  const draggingSideRef = useRef<"left" | "right" | null>(null);
  const liveDragWidthPxRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const resetBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trackLayoutRef = useRef<
    ((column: HTMLElement | null, overview: HTMLElement | null) => void) | null
  >(null);
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null);
  const [badge, setBadge] = useState<ActiveBadgeState | null>(null);

  const resolveStage = useCallback((): HTMLElement | null => {
    return (
      stageRef.current ??
      leftHandleRef.current?.closest<HTMLElement>(
        '[data-pmx-inner-stage="1"], [data-pmx-split-inner-stage="1"]',
      ) ??
      leftHandleRef.current?.parentElement ??
      null
    );
  }, [stageRef]);

  const measureCollisionEnvironment = useCallback(
    (
      stage: HTMLElement,
      column: HTMLElement | null,
    ): {
      readonly stageRect: DOMRect;
      readonly safeLeftMarginPx: number;
      readonly overviewEl: HTMLElement | null;
      readonly overviewLeftInStagePx: number | null;
    } => {
      const stageRect = stage.getBoundingClientRect();
      const stageW = stageRect.width || stage.clientWidth;
      // Read ONLY paddingLeft (never paddingRight) so collisionInsetEndPx never forms a feedback loop.
      let safeLeftMarginPx = stageW >= 640 ? 48 : 12;
      const laneParent = column?.parentElement;
      if (laneParent && typeof getComputedStyle === "function") {
        const padLeft = Number.parseFloat(getComputedStyle(laneParent).paddingLeft);
        if (Number.isFinite(padLeft) && padLeft >= 8) {
          safeLeftMarginPx = Math.round(padLeft);
        }
      }
      const overviewEl = overviewOpen
        ? stage.querySelector<HTMLElement>('[data-overview-floating-shell="true"]')
        : null;
      let overviewLeftInStagePx: number | null = null;
      if (overviewOpen && stageW > 0) {
        if (overviewEl) {
          const ovRect = overviewEl.getBoundingClientRect();
          if (ovRect.width > 0) {
            overviewLeftInStagePx = ovRect.left - stageRect.left;
          }
        }
        if (overviewLeftInStagePx === null) {
          overviewLeftInStagePx = Math.max(0, stageW - OVERVIEW_FALLBACK_RIGHT_OCCUPANCY_PX);
        }
      }
      return { stageRect, safeLeftMarginPx, overviewEl, overviewLeftInStagePx };
    },
    [overviewOpen],
  );

  const applyCollisionLayoutToStage = useCallback(
    (
      stage: HTMLElement,
      column: HTMLElement | null,
      preferredOverride?: number,
      env = measureCollisionEnvironment(stage, column),
    ): ChatCollisionLayoutResult => {
      const effectivePreferred =
        preferredOverride !== undefined
          ? preferredOverride
          : (liveDragWidthPxRef.current ?? widthPx);
      const layout = resolveChatCollisionLayout({
        stageWidthPx: env.stageRect.width || stage.clientWidth,
        safeLeftMarginPx: env.safeLeftMarginPx,
        preferredWidthPx: effectivePreferred,
        settingMode,
        overviewLeftInStagePx: env.overviewLeftInStagePx,
        overviewGapPx: CHAT_OVERVIEW_COLLISION_GAP_PX,
      });

      // 对话列本身用 min(100%, 偏好值) 配合两端留白限宽。压缩时再写死像素值，会使侧栏收起后的第一帧仍然过窄。
      const constrained = column?.parentElement?.classList.contains("chat-composer-lane");
      const finalWidthCss =
        layout.isCompressed && !constrained
          ? `min(100%, ${layout.effectiveWidthPx}px)`
          : resolveChatContentMaxWidthCss(effectivePreferred, settingMode);

      stage.style.setProperty("--pmx-chat-content-max-width", finalWidthCss);
      stage.style.setProperty("--chat-content-max-width", finalWidthCss);
      stage.style.setProperty("--pmx-chat-collision-inset-end", `${layout.collisionInsetEndPx}px`);
      return layout;
    },
    [measureCollisionEnvironment, settingMode, widthPx],
  );

  const syncRailPositions = useCallback(() => {
    const stage = resolveStage();
    const leftEl = leftHandleRef.current;
    const rightEl = rightHandleRef.current;
    if (!stage || !leftEl || !rightEl) return;

    const column = findTrackedColumn(stage);
    const env = measureCollisionEnvironment(stage, column);
    trackLayoutRef.current?.(column, env.overviewEl);
    const layout = applyCollisionLayoutToStage(stage, column, undefined, env);

    if (!column) {
      leftEl.style.display = "none";
      rightEl.style.display = "none";
      return;
    }
    const { stageRect } = env;
    const columnRect = column.getBoundingClientRect();
    const offsets = computeRailHandleOffsets({
      stageLeft: stageRect.left,
      stageWidth: stageRect.width,
      columnLeft: columnRect.left,
      columnRight: columnRect.right,
      handleWidth: CHAT_RAIL_HANDLE_WIDTH_PX,
    });
    if (!offsets.visible) {
      leftEl.style.display = "none";
      rightEl.style.display = "none";
      return;
    }
    leftEl.style.display = "";
    rightEl.style.display = "";
    leftEl.style.left = `${offsets.leftX}px`;
    leftEl.style.right = "auto";
    rightEl.style.left = `${offsets.rightX}px`;
    rightEl.style.right = "auto";
    if (layout.isRightBlocked) {
      rightEl.dataset.collisionBlocked = "1";
    } else {
      delete rightEl.dataset.collisionBlocked;
    }
  }, [applyCollisionLayoutToStage, measureCollisionEnvironment, resolveStage]);

  // 使用父级已经挂载的 stageRef，订阅外层尺寸和概览变化，清理时解除所有订阅。
  useEffect(() => {
    if (disabled) return;
    const stage = resolveStage();
    if (!stage) return;

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId || typeof requestAnimationFrame !== "function") return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncRailPositions();
      });
    };

    // 外层可用宽度变化时在当前绘制前更新留白，避免旧留白与新栏宽同时生效。
    const syncBeforePaint = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      syncRailPositions();
    };
    let column: HTMLElement | null = null;
    let overview: HTMLElement | null = null;
    let stopColumn: (() => void) | undefined;
    let stopOverview: (() => void) | undefined;
    const stopStage = observeResize(stage, syncBeforePaint);
    trackLayoutRef.current = (nextColumn, nextOverview) => {
      if (column !== nextColumn) {
        stopColumn?.();
        column = nextColumn;
        // 自身尺寸变化只需校准拖动柄，避免在同一轮通知里反复布局。
        const parent = column?.parentElement;
        if (column)
          stopColumn = observeResize(
            parent && parent !== stage ? [column, parent] : column,
            scheduleSync,
          );
      }
      if (overview !== nextOverview) {
        stopOverview?.();
        overview = nextOverview;
        if (overview) stopOverview = observeResize(overview, syncBeforePaint);
      }
    };

    let mutationObserver: MutationObserver | null = null;
    if (overviewOpen && typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        if (!overview?.isConnected || !column?.isConnected) {
          scheduleSync();
        }
      });
      mutationObserver.observe(stage, { childList: true, subtree: true });
    }

    syncRailPositions();
    // Catch any sibling layout inset update (e.g. ChatCanvas measuring inline Overview panel on mount).
    scheduleSync();

    // 侧栏动画和拖拽都会触发外层尺寸通知。只保留一个调度源，避免移除动画节点后仍逐帧测量。
    window.addEventListener("resize", scheduleSync);

    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      stopStage();
      stopColumn?.();
      stopOverview?.();
      mutationObserver?.disconnect();
      trackLayoutRef.current = null;
      stage.style.setProperty("--pmx-chat-collision-inset-end", "0px");
      window.removeEventListener("resize", scheduleSync);
    };
  }, [disabled, overviewOpen, resolveStage, syncRailPositions]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      if (resetBadgeTimerRef.current !== null) {
        clearTimeout(resetBadgeTimerRef.current);
      }
    };
  }, []);

  const flashResetBadge = useCallback((clientX: number, clientY: number) => {
    if (resetBadgeTimerRef.current !== null) {
      clearTimeout(resetBadgeTimerRef.current);
    }
    setBadge({
      left: clientX,
      top: Math.max(40, clientY - 12),
      text: `已还原默认宽度 (${DEFAULT_CHAT_CONTENT_MAX_WIDTH_PX}px)`,
    });
    resetBadgeTimerRef.current = setTimeout(() => {
      resetBadgeTimerRef.current = null;
      setBadge(null);
    }, 900);
  }, []);

  const handlePointerMoveHover = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingSideRef.current !== null) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    ev.currentTarget.style.setProperty("--pmx-rail-y", `${Math.round(ev.clientY - rect.top)}px`);
  }, []);

  const handleDoubleClick = useCallback(
    (ev: React.MouseEvent<HTMLDivElement>) => {
      ev.preventDefault();
      ev.stopPropagation();
      const stage = resolveStage();
      liveDragWidthPxRef.current = null;
      const defaultCss = resolveChatContentMaxWidthCss(0, settingMode);
      document.documentElement.style.setProperty("--pmx-chat-content-max-width", defaultCss);
      if (stage) {
        applyCollisionLayoutToStage(stage, findTrackedColumn(stage), 0);
      }
      onCommitWidthPx(0);
      flashResetBadge(ev.clientX, ev.clientY);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(syncRailPositions);
      }
    },
    [
      applyCollisionLayoutToStage,
      flashResetBadge,
      onCommitWidthPx,
      resolveStage,
      settingMode,
      syncRailPositions,
    ],
  );

  const handlePointerDown = useCallback(
    (side: "left" | "right", ev: ReactPointerEvent<HTMLDivElement>) => {
      if (ev.button !== 0) return;
      const stage = resolveStage();
      if (!stage) return;
      ev.preventDefault();
      ev.stopPropagation();

      dragCleanupRef.current?.();
      if (resetBadgeTimerRef.current !== null) {
        clearTimeout(resetBadgeTimerRef.current);
        resetBadgeTimerRef.current = null;
      }

      const handleEl = ev.currentTarget;
      const pointerId = ev.pointerId;
      const initialButtons = ev.buttons;
      const column = findTrackedColumn(stage);
      const startEnv = measureCollisionEnvironment(stage, column);
      const startLayout = resolveChatCollisionLayout({
        stageWidthPx: startEnv.stageRect.width || stage.clientWidth,
        safeLeftMarginPx: startEnv.safeLeftMarginPx,
        preferredWidthPx: widthPx,
        settingMode,
        overviewLeftInStagePx: startEnv.overviewLeftInStagePx,
        overviewGapPx: CHAT_OVERVIEW_COLLISION_GAP_PX,
      });
      const columnRect = column?.getBoundingClientRect() ?? null;
      const measuredColumnW = columnRect?.width ?? 0;
      const startW =
        measuredColumnW >= 240 ? Math.round(measuredColumnW) : startLayout.effectiveWidthPx;
      const startLeftInStage =
        columnRect && measuredColumnW >= 240
          ? columnRect.left - startEnv.stageRect.left
          : startLayout.leftPx;
      const startRightInStage = startLeftInStage + startW;
      const wasCompressedAtStart = startLayout.isCompressed;
      const startX = ev.clientX;
      let moveClientX = ev.clientX;
      let moveClientY = ev.clientY;
      let latestTargetPx = startW;
      let latestHitRightWall = false;
      let didMove = false;
      let moveRaf = 0;
      let finished = false;

      const prevBodyUserSelect = document.body.style.userSelect;
      const prevBodyCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "ew-resize";

      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // Synthetic test environments may not implement pointer capture.
      }

      draggingSideRef.current = side;
      setDraggingSide(side);

      const applyLiveFrame = () => {
        moveRaf = 0;
        const liveEnv = measureCollisionEnvironment(stage, column);
        const { targetPx, pct, hitRightWall } = computeCollisionAwareDragWidth({
          side,
          stageWidthPx: liveEnv.stageRect.width || stage.clientWidth,
          safeLeftMarginPx: liveEnv.safeLeftMarginPx,
          overviewLeftInStagePx: liveEnv.overviewLeftInStagePx,
          startLeftPx: startLeftInStage,
          startRightPx: startRightInStage,
          deltaX: moveClientX - startX,
          overviewGapPx: CHAT_OVERVIEW_COLLISION_GAP_PX,
        });
        latestTargetPx = targetPx;
        latestHitRightWall = hitRightWall;
        liveDragWidthPxRef.current = targetPx;
        applyCollisionLayoutToStage(stage, column, targetPx, liveEnv);
        const hr = handleEl.getBoundingClientRect();
        handleEl.style.setProperty("--pmx-rail-y", `${Math.round(moveClientY - hr.top)}px`);
        syncRailPositions();
        setBadge({
          left: moveClientX,
          top: Math.max(40, moveClientY - 12),
          text:
            hitRightWall && side === "right"
              ? `对话宽度 ${targetPx}px · 已贴近概览（可拖左侧加宽）`
              : `对话宽度 ${targetPx}px · ${pct}%`,
        });
      };

      const teardown = () => {
        if (moveRaf && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(moveRaf);
          moveRaf = 0;
        }
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("blur", onCancel);
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore pointer capture release failures.
        }
        document.body.style.userSelect = prevBodyUserSelect;
        document.body.style.cursor = prevBodyCursor;
        draggingSideRef.current = null;
        liveDragWidthPxRef.current = null;
        setDraggingSide(null);
        setBadge(null);
        dragCleanupRef.current = null;
      };

      const commitDrag = () => {
        if (finished) return;
        finished = true;
        if (didMove) {
          applyLiveFrame();
        }
        teardown();
        if (!didMove) {
          return;
        }
        // If the lane was temporarily compressed by a side panel + overview and dragging the right
        // handle hit the wall without changing width, preserve the user's original stored preference.
        if (wasCompressedAtStart && latestHitRightWall && latestTargetPx === startW) {
          applyCollisionLayoutToStage(stage, column);
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(syncRailPositions);
          }
          return;
        }
        const committedCss = resolveChatContentMaxWidthCss(latestTargetPx, settingMode);
        document.documentElement.style.setProperty("--pmx-chat-content-max-width", committedCss);
        applyCollisionLayoutToStage(stage, column, latestTargetPx);
        onCommitWidthPx(latestTargetPx);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(syncRailPositions);
        }
      };

      const onMove = (mv: PointerEvent) => {
        if (mv.pointerId !== pointerId) return;
        if (initialButtons > 0 && mv.buttons === 0) {
          commitDrag();
          return;
        }
        moveClientX = mv.clientX;
        moveClientY = mv.clientY;
        if (Math.abs(moveClientX - startX) >= 1) {
          didMove = true;
        }
        if (!moveRaf) {
          if (typeof requestAnimationFrame === "function") {
            moveRaf = requestAnimationFrame(applyLiveFrame);
          } else {
            applyLiveFrame();
          }
        }
      };

      const onUp = (up: PointerEvent) => {
        if (up.pointerId !== pointerId) return;
        if (Number.isFinite(up.clientX)) {
          moveClientX = up.clientX;
          moveClientY = up.clientY;
          if (Math.abs(moveClientX - startX) >= 1) {
            didMove = true;
          }
        }
        commitDrag();
      };

      const onCancel = () => {
        commitDrag();
      };

      dragCleanupRef.current = teardown;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("blur", onCancel);
    },
    [
      applyCollisionLayoutToStage,
      measureCollisionEnvironment,
      onCommitWidthPx,
      resolveStage,
      settingMode,
      syncRailPositions,
      widthPx,
    ],
  );

  const handleKeyDown = useCallback(
    (side: "left" | "right", ev: KeyboardEvent<HTMLDivElement>) => {
      if (ev.key === "Home" || ev.key === "0") {
        ev.preventDefault();
        onCommitWidthPx(0);
        return;
      }
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      ev.preventDefault();
      const stage = resolveStage();
      const column = stage ? findTrackedColumn(stage) : null;
      if (stage) {
        const env = measureCollisionEnvironment(stage, column);
        const layout = resolveChatCollisionLayout({
          stageWidthPx: env.stageRect.width || stage.clientWidth,
          safeLeftMarginPx: env.safeLeftMarginPx,
          preferredWidthPx: widthPx,
          settingMode,
          overviewLeftInStagePx: env.overviewLeftInStagePx,
          overviewGapPx: CHAT_OVERVIEW_COLLISION_GAP_PX,
        });
        const expand =
          (side === "right" && ev.key === "ArrowRight") ||
          (side === "left" && ev.key === "ArrowLeft");
        const deltaX =
          side === "left"
            ? expand
              ? -CHAT_WIDTH_KEYBOARD_STEP_PX
              : CHAT_WIDTH_KEYBOARD_STEP_PX
            : expand
              ? CHAT_WIDTH_KEYBOARD_STEP_PX
              : -CHAT_WIDTH_KEYBOARD_STEP_PX;
        const { targetPx, hitRightWall } = computeCollisionAwareDragWidth({
          side,
          stageWidthPx: env.stageRect.width || stage.clientWidth,
          safeLeftMarginPx: env.safeLeftMarginPx,
          overviewLeftInStagePx: env.overviewLeftInStagePx,
          startLeftPx: layout.leftPx,
          startRightPx: layout.rightPx,
          deltaX,
          overviewGapPx: CHAT_OVERVIEW_COLLISION_GAP_PX,
        });
        if (layout.isCompressed && hitRightWall && targetPx === layout.effectiveWidthPx) {
          return;
        }
        onCommitWidthPx(targetPx);
        return;
      }
      const availableW = MAX_CHAT_CONTENT_WIDTH_PX;
      const basePx =
        widthPx >= MIN_CHAT_CONTENT_WIDTH_PX ? widthPx : DEFAULT_CHAT_CONTENT_MAX_WIDTH_PX;
      const expand =
        (side === "right" && ev.key === "ArrowRight") ||
        (side === "left" && ev.key === "ArrowLeft");
      const maxPx = Math.min(MAX_CHAT_CONTENT_WIDTH_PX, availableW);
      const minPx = Math.min(MIN_CHAT_CONTENT_WIDTH_PX, maxPx);
      const nextPx = Math.max(
        minPx,
        Math.min(
          maxPx,
          basePx + (expand ? CHAT_WIDTH_KEYBOARD_STEP_PX : -CHAT_WIDTH_KEYBOARD_STEP_PX),
        ),
      );
      onCommitWidthPx(nextPx);
    },
    [measureCollisionEnvironment, onCommitWidthPx, resolveStage, settingMode, widthPx],
  );

  if (disabled) return null;

  return (
    <>
      {(["left", "right"] as const).map((side) => (
        <div
          key={side}
          ref={side === "left" ? leftHandleRef : rightHandleRef}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="左右拖动调整对话内容宽度（双击还原默认宽度）"
          aria-valuemin={MIN_CHAT_CONTENT_WIDTH_PX}
          aria-valuemax={MAX_CHAT_CONTENT_WIDTH_PX}
          aria-valuenow={
            widthPx >= MIN_CHAT_CONTENT_WIDTH_PX ? widthPx : DEFAULT_CHAT_CONTENT_MAX_WIDTH_PX
          }
          title="左右拖动调整对话宽度（双击还原默认）"
          className="[-webkit-app-region:no-drag]"
          data-pmx-chat-width-handle=""
          data-side={side}
          data-mode="rail"
          data-dragging={draggingSide === side ? "1" : undefined}
          onPointerMove={handlePointerMoveHover}
          onPointerDown={(ev) => handlePointerDown(side, ev)}
          onDoubleClick={handleDoubleClick}
          onKeyDown={(ev) => handleKeyDown(side, ev)}
        />
      ))}

      {badge && typeof document !== "undefined"
        ? createPortal(
            <div
              data-pmx-chat-width-badge="1"
              role="status"
              aria-live="polite"
              style={{
                left: `${badge.left}px`,
                top: `${badge.top}px`,
                transform: "translate(-50%, -100%)",
              }}
            >
              {badge.text}
            </div>,
            document.body,
          )
        : null}
    </>
  );
});
