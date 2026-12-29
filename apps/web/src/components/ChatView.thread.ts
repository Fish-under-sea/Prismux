import { useGT, useMessages } from "gt-react";
import { resolveNewThreadModelSelection } from "@prismux/core-shared/usageLimits";
import { resolveThreadErrorBanner, buildLocalDraftThread } from "./ChatView.logic";
import {
  canResumeThread,
  deriveProviderSubagentStatus,
  deriveResumableRunId,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveLatestThreadRun,
  deriveThreadStructureRuntime,
} from "@prismux/client-runtime/state/thread-execution";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@prismux/client-runtime/state/subagentRuntime";
import { threadSupportsProviderHandoff } from "@prismux/client-runtime/state/thread-workflows";
import { scopedThreadKey, scopeThreadRef } from "@prismux/client-runtime/environment";
import { resolveProjectSettings } from "@prismux/core-shared/projectSettings";
import { resolveTerminalSessionLabel } from "@prismux/core-shared/terminalLabelsCopy";
import { useState } from "react";
import { useActiveThreadRef } from "../hooks/useActiveThreadRef";
import { buildThreadRouteParams } from "../threadRoutes";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import {
  NO_PROVIDER_MODEL_SELECTION,
  resolveProjectDefaultProviderModelSelection,
} from "../providerInstances";
import { resolveProjectDefaultModelSelectionForDraft } from "../reasoningEffort";
import { useNowMinute } from "../hooks/useNowMinute";
import { useKnownTerminalSessions, useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useEnvironment } from "../state/environments";
import {
  useEnvironmentSupportsServerBrowser,
  useQuietThreadProjection,
  useQuietThreadShell,
} from "../state/entities";
import { isBtwSideThread, resolveBtwRuntimeMode } from "./chat/btwMode";
import { sideThreadComposer, sideThreadKindOf } from "@prismux/client-runtime/side-thread";
import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./chat/ThreadErrorBanner";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";

export type ChatSession = ReturnType<typeof useChatSession>;

/** 将本地草稿或服务端线程解析为当前会话，关联父会话、权限和终端。 */
export function useChatSession({
  props,
  chatRoute,
  chatDraft,
}: {
  readonly props: ChatViewProps;
  readonly chatRoute: ChatRoute;
  readonly chatDraft: ChatDraft;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { threadId, embedded: parentPanel } = props;
  const {
    embedded,
    routeThreadKey,
    canWriteSourceControl,
    providersByEnvironment,
    draftThread,
    serverProjection,
    serverThread,
    committedServerMessageIds,
    settings,
    navigate,
  } = chatRoute;
  const { composerRuntimeMode, fallbackDraftProject, localDraftError, localServerError } =
    chatDraft;

  const nowMinute = useNowMinute();
  const draftProviders = draftThread
    ? (providersByEnvironment.get(draftThread.environmentId) ?? [])
    : [];
  const draftDefaultModelSelection = draftThread
    ? resolveProjectDefaultModelSelectionForDraft(
        resolveProjectSettings(
          settings,
          fallbackDraftProject?.id ?? null,
          fallbackDraftProject ?? undefined,
        ),
        draftProviders,
      )
    : null;
  const draftModelResolution = draftThread
    ? resolveNewThreadModelSelection({
        defaultSelection:
          draftDefaultModelSelection ??
          resolveProjectDefaultProviderModelSelection(
            draftProviders,
            settings,
            draftThread.projectId,
          ),
        fallbackSelection: settings.fallbackModelSelection,
        providers: draftProviders,
        settings,
        projectId: draftThread.projectId,
        now: Date.parse(`${nowMinute}:00Z`),
      })
    : null;
  const draftFallback = draftModelResolution?.fallback ? draftModelResolution : null;
  const localDraftThread = draftThread
    ? buildLocalDraftThread(
        threadId,
        draftThread,
        (draftFallback ? draftFallback.selection : draftDefaultModelSelection) ??
          NO_PROVIDER_MODEL_SELECTION,
        messages,
      )
    : undefined;
  const isServerThread = serverThread !== null;
  const activeThread = isServerThread ? serverThread : localDraftThread;
  const serverLatestRun =
    serverProjection === null ? null : deriveLatestThreadRun(serverProjection);
  const serverActivityRun =
    serverProjection === null ? null : deriveThreadActivityRun(serverProjection);
  const serverRuntime =
    serverProjection === null ? null : deriveThreadStructureRuntime(serverProjection);
  const runlessWorkStartedAt =
    serverProjection === null ? null : deriveRunlessWorkStartedAt(serverProjection);
  const providerSubagentStatus =
    serverProjection === null ? null : deriveProviderSubagentStatus(serverProjection);
  const sideThreadKind = serverThread === null ? null : sideThreadKindOf(serverThread.source);
  const isProviderSubagent =
    sideThreadKind !== null && sideThreadComposer(sideThreadKind) === "read-only";
  const supportsProviderSwitchingViaHandoff = threadSupportsProviderHandoff(serverProjection);
  const activeLatestRun = isServerThread ? serverLatestRun : (activeThread?.latestRun ?? null);
  const activeActivityRun = isServerThread ? serverActivityRun : (activeThread?.latestRun ?? null);
  const activeRuntime = isServerThread ? serverRuntime : (activeThread?.runtime ?? null);
  const hasHeldQueuedRuns =
    isServerThread &&
    serverProjection?.runs.some((run) => run.status === "queued" && run.queueHeld === true) ===
      true;
  const resumableRunId =
    !isServerThread || serverProjection === null
      ? null
      : deriveResumableRunId(serverProjection, serverRuntime);
  const canResume =
    serverProjection !== null &&
    canResumeThread(serverProjection, resumableRunId, hasHeldQueuedRuns);
  const parentSubagentThreadId =
    activeThread?.lineage.relationshipToParent === "subagent"
      ? activeThread.lineage.parentThreadId
      : null;
  const parentSubagentEnvironmentId = activeThread?.environmentId ?? null;
  const parentSubagentThreadRef = (() => {
    if (parentSubagentEnvironmentId === null || parentSubagentThreadId === null) {
      return null;
    }
    return scopeThreadRef(parentSubagentEnvironmentId, parentSubagentThreadId);
  })();
  const parentSubagentThread = useQuietThreadShell(parentSubagentThreadRef);
  // Workflow threads open with a script; their replacement plan lives on the parent's coordinator row.
  const workflowOpeningParentId =
    serverProjection === null
      ? null
      : workflowOpeningParentThreadId({
          thread: serverProjection.thread,
          messages: serverProjection.messages,
        });
  const workflowOpeningParentProjection = useQuietThreadProjection(
    workflowOpeningParentId === null || parentSubagentEnvironmentId === null
      ? null
      : scopeThreadRef(parentSubagentEnvironmentId, workflowOpeningParentId),
  );
  const workflowOpening =
    serverProjection === null || workflowOpeningParentId === null
      ? null
      : resolveWorkflowOpening(
          {
            thread: serverProjection.thread,
            messages: serverProjection.messages,
            parentSubagents: workflowOpeningParentProjection?.projection.subagents ?? null,
          },
          messages,
        );
  // A linked environment's agent may have delegated this thread from there.
  const delegatedFrom = activeThread?.delegatedFrom ?? null;
  const delegatedFromEnvironment = useEnvironment(delegatedFrom?.environmentId ?? null);
  const delegatedFromRef =
    delegatedFrom === null
      ? null
      : scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const delegatedFromThread = useQuietThreadShell(delegatedFromRef);
  const sideChatParentRef =
    activeThread?.lineage.sideChat === true && activeThread.lineage.parentThreadId !== null
      ? scopeThreadRef(activeThread.environmentId, activeThread.lineage.parentThreadId)
      : null;
  const sideChatParent = useQuietThreadShell(sideChatParentRef);
  const parentThreadLink = (() => {
    if (sideChatParentRef !== null) {
      const title = sideChatParent?.title ?? gt("Parent thread");
      // Embedded, the parent is the view around it.
      if (embedded) return { title, sideChat: true };
      return {
        title,
        sideChat: true,
        open: (): void => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(sideChatParentRef),
          });
        },
      };
    }
    if (parentSubagentThreadRef !== null) {
      const title = parentSubagentThread?.title ?? gt("Parent thread");
      // Embedded in its parent's panel, the parent is the view around it.
      if (
        parentPanel !== undefined &&
        scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(parentSubagentThreadRef)
      ) {
        return { title };
      }
      return {
        title,
        open: (): void => {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              resolveThreadOpenRoute(parentSubagentThreadRef, parentSubagentThread),
            ),
          });
        },
      };
    }
    if (delegatedFrom === null || delegatedFromRef === null) return null;
    const parentRef = delegatedFromRef;
    return {
      title: delegatedFromThread?.title ?? delegatedFrom.title,
      environmentLabel: delegatedFromEnvironment?.label ?? activeThread?.linkOrigin?.label ?? "",
      // Only an environment this client is connected to can open the parent.
      ...(delegatedFromEnvironment === null
        ? {}
        : {
            open: (): void => {
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(parentRef),
              });
            },
          }),
    };
  })();
  // The header's breadcrumb opens a parent in this environment only.
  const headerParentThreadLink =
    parentSubagentThreadRef === null
      ? null
      : {
          threadId: parentSubagentThreadRef.threadId,
          title: parentSubagentThread?.title ?? gt("Parent thread"),
        };
  const { threadError, sessionDismissal: threadErrorSessionDismissal } = resolveThreadErrorBanner({
    isServerThread,
    localServerError,
    localDraftError,
    runtimeError: serverRuntime?.lastError ?? null,
    runtimeErrorSource: serverRuntime?.lastErrorSource ?? null,
  });
  const threadErrorBannerKey =
    threadErrorSessionDismissal === null
      ? null
      : getThreadErrorBannerKey(
          routeThreadKey,
          threadErrorSessionDismissal.error,
          threadErrorSessionDismissal.source,
        );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const threadErrorIsServerRuntimeError =
    localServerError === null && visibleThreadError === serverRuntime?.lastError;
  const isBtwThread = isBtwSideThread(activeThread);
  const defaultRuntimeMode = resolveProjectSettings(settings, activeThread?.projectId ?? null)
    .settings.defaultRuntimeMode;
  const btwParentRuntimeModeCeiling = isBtwThread
    ? (sideChatParent?.runtimeMode ?? activeThread?.runtimeMode ?? defaultRuntimeMode)
    : undefined;
  const runtimeMode = isBtwThread
    ? resolveBtwRuntimeMode(btwParentRuntimeModeCeiling, {
        requestedRuntimeMode: composerRuntimeMode ?? activeThread?.runtimeMode,
      })
    : (composerRuntimeMode ??
      (isServerThread ? activeThread?.runtimeMode : undefined) ??
      defaultRuntimeMode);
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = canWriteSourceControl && isLocalDraftThread;
  const activeThreadId = activeThread?.id ?? null;
  // Turn items can lag projection hydration; keep the environment locked through that gap.
  const activeMessageCount = isServerThread
    ? Math.max(committedServerMessageIds.size, serverProjection?.messages.length ?? 0)
    : 0;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = (() => {
    if (activeThreadId === null || activeThreadKnownSessionsRaw === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  })();
  const activeServerOrderedTerminalIds = activeThreadKnownSessions.map(
    (session) => session.target.terminalId,
  );
  const activeTerminalLabelsById = (() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary, messages),
      );
    }
    return labels;
  })();
  const activeThreadRef = useActiveThreadRef(activeThread);
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const activeEnvironmentServerBrowser = useEnvironmentSupportsServerBrowser(
    activeThreadRef?.environmentId ?? null,
  );
  const browserAvailable = isPreviewSupportedInRuntime() || activeEnvironmentServerBrowser;
  const activeThreadShell = serverThread;
  const limitRecoveryRun =
    serverRuntime?.status === "failed" && serverRuntime.lastErrorClass === "usage_limit"
      ? (activeThreadShell?.latestRun ?? null)
      : null;
  const timelineThreadError =
    limitRecoveryRun !== null && visibleThreadError === serverRuntime?.lastError
      ? null
      : visibleThreadError;

  return {
    nowMinute,
    draftProviders,
    draftDefaultModelSelection,
    draftFallback,
    isServerThread,
    activeThread,
    serverRuntime,
    runlessWorkStartedAt,
    providerSubagentStatus,
    isProviderSubagent,
    supportsProviderSwitchingViaHandoff,
    activeLatestRun,
    activeActivityRun,
    activeRuntime,
    hasHeldQueuedRuns,
    resumableRunId,
    canResume,
    workflowOpening,
    delegatedFrom,
    parentThreadLink,
    headerParentThreadLink,
    threadError,
    threadErrorBannerKey,
    setThreadErrorBannerDismissTick,
    threadErrorIsServerRuntimeError,
    isBtwThread,
    defaultRuntimeMode,
    btwParentRuntimeModeCeiling,
    runtimeMode,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    activeThreadId,
    activeMessageCount,
    runningTerminalIds,
    activeThreadKnownSessionsRaw,
    activeServerOrderedTerminalIds,
    activeTerminalLabelsById,
    activeThreadRef,
    activeThreadKey,
    activeEnvironmentServerBrowser,
    browserAvailable,
    activeThreadShell,
    limitRecoveryRun,
    timelineThreadError,
  };
}
