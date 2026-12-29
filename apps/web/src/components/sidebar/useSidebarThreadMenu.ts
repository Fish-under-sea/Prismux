import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { msg, useGT } from "gt-react";
import { m } from "../../i18n/messages";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import type { AsyncResult } from "effect/reactivity";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@prismux/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@prismux/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuSource,
  type ScopedThreadRef,
  type ThreadId,
} from "@prismux/core-contracts";
import { useRef, useState } from "react";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { configuredHostedAppUrl } from "../../hostedPairing";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../../threadSelectionStore";
import { canTurnThreadIntoProject } from "../../hooks/useThreadActions";
import { useClientSettings } from "../../hooks/useSettings";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { canShareWithGuestAtom } from "../chat/guestShareAvailability";
import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  threadActionRequiresOperate,
} from "../threadActionMenu.logic";
import {
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  deleteSelectedThreadEntries,
} from "../Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { titleRegenerationToast } from "../threadTitleRegenerationToast";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { threadChipCopyTarget } from "@prismux/client-runtime/thread-reference";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { collectDelegatedChildThreadRefs } from "./delegatedThreadTree.logic";
import { isChiefProtectedThread } from "./sidebarWorkspaceGrouping";
import type { SidebarSources } from "./useSidebarSources";
import { type SidebarThreadRows, threadShellKey } from "./useSidebarThreadRows";
import {
  type SidebarThreadCommands,
  canOperateThreads,
  checkThreadOperations,
} from "./useSidebarThreadCommands";
import type { SidebarProjectMenu } from "./useSidebarProjectMenu";

/** 处理草稿、单选和多选会话的菜单及级联归档、删除。 */
export function useSidebarThreadMenu(
  sources: SidebarSources,
  rows: SidebarThreadRows,
  commands: SidebarThreadCommands,
  projectMenu: SidebarProjectMenu,
) {
  const gt = useGT();
  const {
    serverConfigs,
    clearSelection,
    projectGroups,
    projectByKey,
    copyPathToClipboard,
    projects,
    handleNewThread,
  } = sources;
  const {
    readRowState,
    searchableThreads,
    visibleSettledThreads,
    hiddenSettledCount,
    projectScopeKeys,
    setProjectScopeKeys,
  } = rows;
  const {
    attemptUnpin,
    settleThreads,
    markThreadUnread,
    deleteThread,
    archiveThread,
    archiveThreadsBatch,
    attemptSettle,
    attemptUnsettle,
    attemptPin,
    turnThreadIntoProject,
    setThreadAutoSettle,
    startThreadRename,
  } = commands;
  const { openProjectSettings } = projectMenu;

  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const regenerateThreadTitle = useOrchestrationCommand(threadEnvironment.regenerateTitle, {
    reportFailure: false,
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy branch"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy thread ID"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    },
  });
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);

  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }, source: ContextMenuSource) => {
      const api = readLocalApi();
      if (!api) return;
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        readRowState().threadByKey.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = readRowState().threadByKey.get(threadKey);
        return thread ? [thread] : [];
      });
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const titleRegenerationThreads = selectedThreads.filter((thread) =>
        serverConfigs.has(thread.environmentId),
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) => serverConfigs.has(thread.environmentId) && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            {
              id: "settle",
              label: gt("Settle ({count})", { count }),
              icon: "circle-check",
              disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads),
            },
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            {
              id: "mark-unread",
              label: gt("Mark unread ({count})", { count }),
              icon: "mail-open",
            },
            {
              id: "delete",
              label: gt("Delete ({count})", { count }),
              icon: "trash",
              destructive: true,
              separatorBefore: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = readRowState().threadByKey.get(
                    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                  );
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (clicked.value !== "mark-unread" && !checkThreadOperations(actionTargets)) return;
      if (clicked.value === "unpin") {
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        clearSelection();
        const toast = titleRegenerationToast(
          await Promise.all(
            regeneratableTitleThreads.map((thread) =>
              regenerateThreadTitle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id },
              }),
            ),
          ),
        );
        if (toast) toastManager.add(toast);
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = readRowState().threadByKey.get(threadKey);
          if (thread) markThreadUnread(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt("{count, plural, one {Delete {count} thread?} other {Delete {count} threads?}}", {
                count,
              }),
              gt("This permanently clears conversation history for these threads."),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      const cascadeEntries: Array<{ readonly threadKey: string; readonly ref: ScopedThreadRef }> =
        [];
      const seenDeleteKeys = new Set<string>();
      for (const threadKey of threadKeys) {
        for (const childRef of collectDelegatedChildThreadRefs(
          threadKey,
          readRowState().delegatedChildrenByParent,
        )) {
          const childKey = scopedThreadKey(childRef);
          if (seenDeleteKeys.has(childKey)) continue;
          seenDeleteKeys.add(childKey);
          cascadeEntries.push({ threadKey: childKey, ref: childRef });
        }
      }
      for (const threadKey of threadKeys) {
        if (seenDeleteKeys.has(threadKey)) continue;
        const thread = readRowState().threadByKey.get(threadKey);
        if (!thread) continue;
        seenDeleteKeys.add(threadKey);
        cascadeEntries.push({
          threadKey,
          ref: scopeThreadRef(thread.environmentId, thread.id),
        });
      }
      if (
        !checkThreadOperations(
          cascadeEntries.flatMap(({ threadKey }) => {
            const thread =
              readRowState().threadByKey.get(threadKey) ??
              readRowState().delegatedChildByKey.get(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: cascadeEntries,
        delete: async ({ ref }, deletedThreadKeys) =>
          deleteThread(ref, {
            deletedThreadKeys,
          }),
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete threads"),
            description: thrownErrorMessage(firstError, m) ?? gt("An error occurred."),
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }, source: ContextMenuSource) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          case "copy-branch":
            if (session.branch) copyBranchToClipboard(session.branch, { branch: session.branch });
            return;
          case "discard": {
            // 菜单打开期间草稿可能已经开始发送，此时丢弃会中断发送。
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const findSidebarThreadByKey = (threadKey: string): EnvironmentThreadShell | undefined =>
    readRowState().threadByKey.get(threadKey) ??
    readRowState().delegatedChildByKey.get(threadKey) ??
    searchableThreads.find((candidate) => threadShellKey(candidate) === threadKey);

  const performArchiveThread = useStableCallback(async (threadRef: ScopedThreadRef) => {
    const api = readLocalApi();
    const threadKey = scopedThreadKey(threadRef);
    const thread = findSidebarThreadByKey(threadKey);
    if (!thread) return;
    if (!threadRuntimeCanArchive(thread.runtime)) return;
    const delegatedChildRefs = collectDelegatedChildThreadRefs(
      threadKey,
      readRowState().delegatedChildrenByParent,
    );
    const archivableChildEntries = delegatedChildRefs.flatMap((childRef) => {
      const child =
        readRowState().delegatedChildByKey.get(scopedThreadKey(childRef)) ??
        readThreadShell(childRef);
      return child && threadRuntimeCanArchive(child.runtime)
        ? [{ ref: childRef, thread: child }]
        : [];
    });
    if (!checkThreadOperations([thread, ...archivableChildEntries.map((entry) => entry.thread)])) {
      return;
    }
    if (confirmThreadArchive && api) {
      const confirmLines = [
        gt('Archive thread "{title}"?', { title: thread.title }),
        ...(archivableChildEntries.length > 0
          ? [
              gt(
                "{count, plural, one {Also archives {count} delegated subagent thread.} other {Also archives {count} delegated subagent threads.}}",
                { count: archivableChildEntries.length },
              ),
            ]
          : []),
      ];
      const confirmed = await settlePromise(() => api.dialogs.confirm(confirmLines.join("\n")));
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    let firstChildFailure: AsyncResult.Failure<unknown, unknown> | null = null;
    for (const childEntry of archivableChildEntries) {
      const childResult = await archiveThread(childEntry.ref);
      if (childResult._tag === "Failure") {
        if (isAtomCommandInterrupted(childResult)) return;
        if (firstChildFailure === null) {
          firstChildFailure = childResult;
        }
      }
    }
    const completion = { archived: false };
    const result = await archiveThread(threadRef, {
      onArchived: () => {
        completion.archived = true;
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: completion.archived
            ? gt("Thread archived, but navigation failed")
            : gt("Failed to archive thread"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
      return;
    }
    if (firstChildFailure !== null) {
      const error = squashAtomCommandFailure(firstChildFailure);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to archive delegated subagent thread"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    }
  });

  const [archivingSettledBatch, setArchivingSettledBatch] = useState(false);
  const archivingSettledBatchRef = useRef(false);
  const settledEnvironmentRefs = [
    ...new Set(visibleSettledThreads.map((thread) => thread.environmentId)),
  ].map((environmentId) => ({ environmentId }));
  const settledOperableEnvironments = useEnvironmentsWithScope(
    settledEnvironmentRefs,
    AuthOrchestrationOperateScope,
  );
  const archivableSettledThreads = visibleSettledThreads.filter(
    (thread) =>
      threadRuntimeCanArchive(thread.runtime) &&
      settledOperableEnvironments.has(thread.environmentId),
  );
  const handleArchiveAllSettled = useStableCallback(async () => {
    if (archivingSettledBatchRef.current || archivableSettledThreads.length === 0) return;
    archivingSettledBatchRef.current = true;
    setArchivingSettledBatch(true);
    await Promise.resolve()
      .then(async () => {
        const targets = archivableSettledThreads.map((thread) =>
          scopeThreadRef(thread.environmentId, thread.id),
        );
        const childTargets = targets.flatMap((ref) =>
          collectDelegatedChildThreadRefs(
            scopedThreadKey(ref),
            readRowState().delegatedChildrenByParent,
          ),
        );
        await archiveThreadsBatch(targets, {
          hiddenSettledCount,
          childTargets,
        });
      })
      .finally(() => {
        archivingSettledBatchRef.current = false;
        setArchivingSettledBatch(false);
      });
  });

  const performDeleteThread = useStableCallback(async (threadRef: ScopedThreadRef) => {
    const api = readLocalApi();
    const threadKey = scopedThreadKey(threadRef);
    const thread = findSidebarThreadByKey(threadKey);
    if (!thread) return;
    const delegatedChildRefs = collectDelegatedChildThreadRefs(
      threadKey,
      readRowState().delegatedChildrenByParent,
    );
    const delegatedChildThreads = delegatedChildRefs.flatMap((childRef) => {
      const child =
        readRowState().delegatedChildByKey.get(scopedThreadKey(childRef)) ??
        readThreadShell(childRef);
      return child ? [child] : [];
    });
    if (!checkThreadOperations([thread, ...delegatedChildThreads])) return;
    if (confirmThreadDelete && api) {
      const confirmLines = [
        gt('Delete thread "{title}"?', { title: thread.title }),
        gt("This permanently clears conversation history for this thread."),
        ...(delegatedChildRefs.length > 0
          ? [
              gt(
                "{count, plural, one {Also permanently deletes {count} delegated subagent thread.} other {Also permanently deletes {count} delegated subagent threads.}}",
                { count: delegatedChildRefs.length },
              ),
            ]
          : []),
      ];
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(confirmLines.join("\n"), { variant: "destructive" }),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;
    }
    if (delegatedChildRefs.length === 0) {
      const result = await deleteThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to delete thread"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
      return;
    }
    // 先删除委托子会话，让工作树孤立检查只在父会话弹窗一次。
    const cascadeEntries = [
      ...delegatedChildRefs.map((ref) => ({ threadKey: scopedThreadKey(ref), ref })),
      { threadKey, ref: threadRef },
    ];
    const { firstFailure } = await deleteSelectedThreadEntries({
      entries: cascadeEntries,
      delete: async ({ ref }, deletedThreadKeys) =>
        deleteThread(ref, {
          deletedThreadKeys,
        }),
    });
    if (firstFailure !== null) {
      const error = squashAtomCommandFailure(firstFailure);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to delete thread"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    }
  });

  const attemptArchive = useStableCallback((threadRef: ScopedThreadRef) => {
    void performArchiveThread(threadRef);
  });

  const attemptDelete = useStableCallback((threadRef: ScopedThreadRef) => {
    void performDeleteThread(threadRef);
  });

  const handleThreadContextMenu = useStableCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      source: ContextMenuSource,
      fromSearch = false,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        // 搜索结果不参与多选，仅操作当前命中的会话。
        if (
          !fromSearch &&
          selectionState.hasSelection() &&
          selectionState.selectedThreadKeys.has(threadKey)
        ) {
          await handleMultiSelectContextMenu(position, source);
          return;
        }
        // 搜索结果还包括折叠分区和第二层委托子会话。
        const thread = findSidebarThreadByKey(threadKey);
        if (!thread) return;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        const configLoaded = serverConfigs.has(thread.environmentId);
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isSettled = readRowState().settledThreadKeys.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        const threadProjectGroup =
          projectGroups.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildThreadActionMenuItems({
              canOperate: readEnvironmentScope(
                threadRef.environmentId,
                AuthOrchestrationOperateScope,
              ),
              branch: thread.branch ?? null,
              // 归档项目不参与筛选。
              projectFilter:
                threadProjectGroup && !threadProjectGroup.archived
                  ? {
                      label: threadProjectGroup.displayName,
                      isActive: projectScopeKeys.includes(threadProjectGroup.projectKey),
                    }
                  : null,
              isPinned,
              isSettled,
              autoSettleEnabled: thread.autoSettleDisabledAt == null,
              isRegeneratingTitle,
              isRunning: !threadRuntimeCanArchive(thread.runtime),
              canShareWithGuest: appAtomRegistry.get(
                canShareWithGuestAtom(threadRef.environmentId),
              ),
              canTurnIntoProject: canTurnThreadIntoProject(threadRef),
              isChiefProtected: isChiefProtectedThread({
                threadId: thread.id,
                project:
                  projects.find(
                    (candidate) =>
                      candidate.environmentId === thread.environmentId &&
                      candidate.id === thread.projectId,
                  ) ?? null,
                worktreePath: thread.worktreePath,
              }),
              canRename: !fromSearch,
              supports: {
                settlement: configLoaded,
                autoSettleOptOut: supportsAutoSettleOptOut,
                pinning: configLoaded,
                titleRegeneration: configLoaded,
              },
            }),
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (threadActionRequiresOperate(clicked.value) && !checkThreadOperations([thread])) return;
        switch (clicked.value) {
          case "filter-by-project":
            if (threadProjectGroup) {
              setProjectScopeKeys(
                projectScopeKeys.includes(threadProjectGroup.projectKey)
                  ? []
                  : [threadProjectGroup.projectKey],
              );
            }
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
                ephemeral: true,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not create thread"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "turn-into-project": {
            const result = await turnThreadIntoProject(threadRef);
            if (result._tag === "Success") {
              toastManager.add({
                type: "success",
                title: gt("Project created"),
                description: thread.title,
              });
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Could not turn thread into a project"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Failed to update auto-settle"),
                  description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const toast = titleRegenerationToast([
              await regenerateThreadTitle({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId },
              }),
            ]);
            if (toast) toastManager.add(toast);
            return;
          }
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt("Path unavailable"),
                  description: gt("This thread does not have a workspace path to copy."),
                }),
              );
              return;
            }
            copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
            return;
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread":
            void copyThreadReference(
              threadChipCopyTarget(threadRef, thread.title, configuredHostedAppUrl(), m),
            );
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "archive": {
            await performArchiveThread(threadRef);
            return;
          }
          case "delete": {
            await performDeleteThread(threadRef);
            return;
          }
          default:
            return;
        }
      })();
    },
  );

  return {
    handleDraftContextMenu,
    archivingSettledBatch,
    archivableSettledThreads,
    handleArchiveAllSettled,
    attemptArchive,
    attemptDelete,
    handleThreadContextMenu,
  };
}

export type SidebarThreadMenu = ReturnType<typeof useSidebarThreadMenu>;
