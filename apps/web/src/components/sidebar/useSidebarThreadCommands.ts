import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { msg, useGT } from "gt-react";
import { m } from "../../i18n/messages";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@prismux/client-runtime/environment";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@prismux/core-contracts";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { AnyRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import {
  resolveShortcutCommand,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../../keybindings";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { isMacPlatform } from "~/lib/utils";
import { useSidebarPendingFileDropStore } from "../../sidebarPendingFileDropStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useThreadActions } from "../../hooks/useThreadActions";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { planPostSettleNavigation, registerSettleAndAdvance } from "../../settleAndAdvance";
import { closeWorkspaceTabsForThread } from "../../lib/ephemeralNewThread";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import {
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  resolveAdjacentThreadId,
  shouldNavigateAfterThreadPark,
  threadShortcutContext,
  useThreadJumpHintsVisible,
} from "../Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { collectDelegatedChildThreadRefs } from "./delegatedThreadTree.logic";
import type { SidebarSources } from "./useSidebarSources";
import type { SidebarThreadRows } from "./useSidebarThreadRows";

export function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  return threads.every((thread) =>
    readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

export function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  if (canOperateThreads(threads)) return true;
  toastManager.add({
    type: "error",
    title: m(msg("Thread action unavailable")),
    description: m(msg("This connection cannot change one or more selected threads.")),
  });
  return false;
}

// 异步操作完成时从路由读取最新会话。
export function readRouteThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

/** 处理会话跳转、多选、改名、搁置与恢复，保持跨渲染的操作入口稳定。 */
export function useSidebarThreadCommands(sources: SidebarSources, rows: SidebarThreadRows) {
  const gt = useGT();
  const { clearSelection, isMobile, setOpenMobile, router, newThreadContext, handleNewThread } =
    sources;
  const {
    routeThreadRef,
    readRowState,
    departRouteThread,
    stayOnRouteThread,
    keybindings,
    draftIdByRowKey,
    threadByKey,
    orderedRowKeys,
    routeRowKey,
    listedDraftIds,
    jumpLabelByKey,
  } = rows;

  const {
    settleThread,
    unsettleThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    archiveThreadsBatch,
    deleteThread,
  } = useThreadActions();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const [renamingThreadRef, setRenamingThreadRef] = useState<ScopedThreadRef | null>(null);
  const canOperateRenamingThread = useEnvironmentScope(
    renamingThreadRef?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  // 失去操作权限时取消重命名，避免权限恢复后编辑框抢走焦点。
  if (renamingThreadRef !== null && !canOperateRenamingThread) setRenamingThreadRef(null);
  const renamingThreadKey =
    renamingThreadRef !== null && canOperateRenamingThread
      ? scopedThreadKey(renamingThreadRef)
      : null;
  const [renamingTitle, setRenamingTitle] = useState("");
  const renamingOriginalTitleRef = useRef("");
  const settlingThreadKeysRef = useRef(new Set<string>());

  const navigateToThread = (threadRef: ScopedThreadRef) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
      clearSelection();
    }
    setSelectionAnchor(scopedThreadKey(threadRef));
    if (isMobile) {
      setOpenMobile(false);
    }
    // 先提交会话路由，再由分屏容器和草稿守卫回收未编辑的占位会话，避免重定向至根路由。
    return router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const handleThreadFileDrop = async (threadRef: ScopedThreadRef, files: File[]) => {
    const dropId = queuePendingFileDrop({ threadRef, files });
    const landedBefore =
      router.buildLocation({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      }).pathname === router.state.location.pathname;
    if (landedBefore) return;

    try {
      await navigateToThread(threadRef);
      const landed =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (!landed) clearPendingFileDrop(dropId);
    } catch {
      clearPendingFileDrop(dropId);
    }
  };

  const navigateToDraft = (draftId: DraftId) => {
    clearSelection();
    if (isMobile) {
      setOpenMobile(false);
    }
    void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  };

  // 所有会话行共用同一处理函数，写入 ref 时仍需保持回调引用稳定。
  const startThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    setRenamingThreadRef(threadRef);
    setRenamingTitle(title);
    renamingOriginalTitleRef.current = title;
  });
  const cancelThreadRename = () => setRenamingThreadRef(null);
  const commitThreadRename = useStableCallback((threadRef: ScopedThreadRef, title: string) => {
    const originalTitle = renamingOriginalTitleRef.current;
    void (async () => {
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      const trimmed = title.trim();
      setRenamingThreadRef(null);
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: gt("Thread title cannot be empty") });
        return;
      }
      if (trimmed === originalTitle) return;
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, title: trimmed },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to rename thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  });

  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const handleThreadClick = useStableCallback(
    (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
      if (isSidebarNestedLinkClick(event.target)) return;
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(threadKey, readRowState().orderedThreadKeys);
        return;
      }
      if (isTrailingDoubleClick(event.detail)) {
        return;
      }
      navigateToThread(threadRef);
    },
  );

  // 分组变更前记录导航计划，后台会话无需跳转。
  const planForwardNavigation = (
    threadKey: string,
    _coParkingKeys?: ReadonlySet<string>,
  ): (() => void) | null => {
    const shell = readRowState().threadByKey.get(threadKey);
    return planPostSettleNavigation({
      threadKey,
      currentRouteThreadKey: readRouteThreadKey(router),
      threadProjectRef: shell ? scopeProjectRef(shell.environmentId, shell.projectId) : null,
      fallbackProjectRef: newThreadContext.defaultProjectRef,
      closedThreadRef: shell ? scopeThreadRef(shell.environmentId, shell.id) : null,
      modelSelection: shell?.modelSelection ?? null,
      closeThreadTab: (ref) => closeWorkspaceTabsForThread(ref, { activateFallback: false }),
      handleNewThread,
      navigateToIndex: () => router.navigate({ to: "/", replace: true }),
    });
  };

  const attemptSettle = useStableCallback(
    (threadRef: ScopedThreadRef, opts: { coSettlingKeys?: ReadonlySet<string> } = {}) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (settlingThreadKeysRef.current.has(threadKey)) return;
        settlingThreadKeysRef.current.add(threadKey);
        const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
        if (navigateAfterSettle) departRouteThread(threadKey);
        const result = await settleThread(threadRef);
        settlingThreadKeysRef.current.delete(threadKey);
        if (result._tag === "Failure") {
          stayOnRouteThread(threadKey);
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt("Failed to settle thread"),
                description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
              }),
            );
          }
          return;
        }
        if (
          shouldNavigateAfterThreadPark({
            threadKey,
            currentThreadKey: readRouteThreadKey(router),
            action: "settle",
            now: new Date().toISOString(),
            thread: readThreadShell(threadRef),
          })
        ) {
          navigateAfterSettle?.();
        } else {
          stayOnRouteThread(threadKey);
        }
        const delegatedChildRefs = collectDelegatedChildThreadRefs(
          threadKey,
          readRowState().delegatedChildrenByParent,
        );
        for (const childRef of delegatedChildRefs) {
          const child =
            readRowState().delegatedChildByKey.get(scopedThreadKey(childRef)) ??
            readThreadShell(childRef);
          if (!child || child.settledOverride === "settled") continue;
          await settleThread(childRef);
        }
      })();
    },
  );
  const settleThreads = (threadKeys: readonly string[]) => {
    const coSettlingKeys = new Set(threadKeys);
    for (const threadKey of threadKeys) {
      const thread = readRowState().threadByKey.get(threadKey);
      if (!thread || thread.settledOverride === "settled") continue;
      attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
    }
  };
  const attemptUnsettle = useStableCallback((threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await unsettleThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to un-settle thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
        return;
      }
      if (result._tag === "Success") {
        const delegatedChildRefs = collectDelegatedChildThreadRefs(
          scopedThreadKey(threadRef),
          readRowState().delegatedChildrenByParent,
        );
        for (const childRef of delegatedChildRefs) {
          const child =
            readRowState().delegatedChildByKey.get(scopedThreadKey(childRef)) ??
            readThreadShell(childRef);
          if (!child || child.settledOverride !== "settled") continue;
          await unsettleThread(childRef);
        }
      }
    })();
  });
  const attemptPin = (threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await pinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to pin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  };
  const attemptUnpin = useStableCallback((threadRef: ScopedThreadRef) => {
    void (async () => {
      const result = await confirmAndUnpinThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to unpin thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
    })();
  });

  const onWindowKeyDown = useStableCallback((event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.defaultPrevented || event.repeat || isCommandPaletteOpen() || isModelPickerOpen()) {
      return;
    }
    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: threadShortcutContext(routeThreadRef),
    });
    const navigateToRowKey = (targetRowKey: string | null) => {
      if (!targetRowKey) return false;
      const targetDraftId = draftIdByRowKey.get(targetRowKey);
      const targetThread = threadByKey.get(targetRowKey);
      if (targetDraftId === undefined && !targetThread) return false;
      event.preventDefault();
      event.stopPropagation();
      if (targetDraftId !== undefined) navigateToDraft(targetDraftId);
      else if (targetThread)
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
      return true;
    };
    const traversalDirection = threadTraversalDirectionFromCommand(command);
    if (traversalDirection !== null) {
      navigateToRowKey(
        resolveAdjacentThreadId({
          threadIds: orderedRowKeys,
          currentThreadId: routeRowKey,
          direction: traversalDirection,
        }),
      );
      return;
    }
    const jumpIndex = threadJumpIndexFromCommand(command ?? "");
    if (jumpIndex === null) return;
    navigateToRowKey(orderedRowKeys[jumpIndex] ?? null);
  });
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 挂载期间注册会话快捷键及整理后跳转入口，卸载时同时注销。
  useEffect(() => {
    const unregisterSettle = registerSettleAndAdvance(attemptSettle);
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      unregisterSettle();
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [onWindowKeyDown, attemptSettle]);

  const showJumpHints = useThreadJumpHintsVisible(keybindings, routeThreadRef);
  const draftJumpLabelById = showJumpHints
    ? new Map(
        listedDraftIds.flatMap((id) => {
          const label = jumpLabelByKey.get(`draft:${id}`);
          return label ? [[id, label] as const] : [];
        }),
      )
    : null;

  return {
    settleThread,
    unsettleThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    turnThreadIntoProject,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    archiveThreadsBatch,
    deleteThread,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    settlingThreadKeysRef,
    navigateToThread,
    handleThreadFileDrop,
    navigateToDraft,
    startThreadRename,
    cancelThreadRename,
    commitThreadRename,
    readOpensPullRequestsInRightPanel,
    handleThreadClick,
    planForwardNavigation,
    attemptSettle,
    settleThreads,
    attemptUnsettle,
    attemptPin,
    attemptUnpin,
    showJumpHints,
    draftJumpLabelById,
  };
}

export type SidebarThreadCommands = ReturnType<typeof useSidebarThreadCommands>;
