import {
  deriveAvailableRevertTurnCounts,
  resolveDraftHeroState,
  recallCheckoutIsRepo,
  rememberCheckoutIsRepo,
} from "./ChatView.logic";
import { maybeShowInitialTitleBlockedToast } from "./threadTitleRegenerationToast";
import * as Schema from "effect/Schema";
import type { ServerProvider } from "@prismux/core-contracts";
import { formatModelSelectionEffort } from "@prismux/client-runtime/state/thread-execution";
import { deriveWorkspaceMutationId } from "@prismux/client-runtime/state/threads";
import { formatModelSlugName, resolveSelectableModel } from "@prismux/core-shared/model";
import { useAtomValue } from "@effect/atom-react";
import { use, useEffect, useRef, useState } from "react";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { findRevertCheckpoint } from "../session-logic";
import { useWorkspaceRevision } from "../hooks/useWorkspaceRevision";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@prismux/core-shared/keybindings";
import { shortcutLabelForCommand } from "../keybindings";
import { useEnvironmentQueryRefresh } from "../state/query";
import { revisionedQuery } from "../state/revisionedQuery";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { hostEnvironmentIdAtom } from "../state/primaryEnvironment";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "../state/vcs";
import { useThreadCheckpointSummaries } from "../state/entities";
import { getTriggerDisplayModelName } from "./chat/providerIconUtils";
import { useRemoteOpenState } from "~/remoteOpen";
import { shouldShowOpenInPicker } from "./chat/OpenInPicker.logic";
import { useOpenFavoriteEditorShortcut } from "./chat/OpenInPickerShortcut";
import { shouldShowComposerContextStrip } from "./BranchToolbar.logic";
import {
  getProviderStatusDismissalKey,
  isBlockingProviderStatus,
  shouldShowProviderStatusBanner,
  useProviderStatusBannerDismissed,
} from "./chat/ProviderStatusBanner";
import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  pushThreadErrorToast,
} from "./chat/ThreadErrorBanner";
import { hasAvailableCompactionProvider } from "./chat/compaction.logic";
import { hasDismissedResumeCompaction } from "@prismux/client-runtime/state/context-window";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { threadRuntimeIsActive } from "@prismux/client-runtime/state/shell";
import { useDraftHeroLayoutTransition } from "./chat/useDraftHeroLayoutTransition";
import type { ChatViewProps } from "./ChatView.types";
import type { ChatRoute } from "./ChatView.route";
import type { ChatDraft } from "./ChatView.draft";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";
import type { ChatActivity } from "./ChatView.activity";

const EMPTY_PROVIDER_MODELS: ServerProvider["models"] = [];

const DismissedFallbackWindowSchema = Schema.NullOr(Schema.String);

export type ChatTimeline = ReturnType<typeof useChatTimeline>;

/** 协调对话列表、工作区版本、压缩提示和状态通知。 */
export function useChatTimeline({
  props,
  chatRoute,
  chatDraft,
  chatSession,
  chatProject,
  chatActivity,
}: {
  readonly props: ChatViewProps;
  readonly chatRoute: ChatRoute;
  readonly chatDraft: ChatDraft;
  readonly chatSession: ChatSession;
  readonly chatProject: ChatProject;
  readonly chatActivity: ChatActivity;
}) {
  const { environmentId } = props;
  const {
    embedded,
    ownsGlobalSideEffects,
    routeThreadKey,
    primaryEnvironment,
    serverThreadShell,
    routeThreadDetailRef,
    serverProjection,
    reportedModelSelection,
    threadStatus,
    serverVisibleTurnItems,
    serverThreadHistory,
    settings,
  } = chatRoute;
  const { terminalUiLaunchContext, terminalUiState } = chatDraft;
  const {
    activeThread,
    serverRuntime,
    isProviderSubagent,
    activeRuntime,
    threadErrorBannerKey,
    setThreadErrorBannerDismissTick,
    threadErrorIsServerRuntimeError,
    isBtwThread,
    isLocalDraftThread,
    activeThreadId,
    activeThreadRef,
    activeThreadKey,
    activeThreadShell,
    timelineThreadError,
  } = chatSession;
  const {
    panelAnimationsActive,
    panelAnimationDurationMs,
    activeProject,
    showComposerEnvironmentIndicator,
    providerEnvironmentId,
    gitCwd,
    lockedProvider,
    providerInstanceEntries,
    selectedProviderEntry,
    selectedProvider,
    activeProviderInstanceId,
    activeProviderStatus,
  } = chatProject;
  const { setThreadError, backgroundSubmissionPending, isWorking, timelineEmpty, worktreeSetup } =
    chatActivity;

  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState = resolveDraftHeroState({
    isLocalDraftThread,
    hasTimelineEntries: !timelineEmpty,
    isWorking,
    draftHeroDockRequested,
    backgroundSubmissionPending,
    hasWorktreeSetupCard: worktreeSetup !== null,
  });
  const {
    transitionGroupRef: draftHeroTransitionGroupRef,
    composerAnchorRef: draftHeroComposerAnchorRef,
    captureComposerRect: captureDraftHeroComposerRect,
  } = useDraftHeroLayoutTransition(
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const turnDiffSummaries = useThreadCheckpointSummaries(routeThreadDetailRef);
  const availableRevertTurnCounts = deriveAvailableRevertTurnCounts(serverProjection);
  // A paged history window cannot identify the first loaded run as the thread start.
  const threadStartCheckpointAvailable =
    !serverThreadHistory.hasMoreHistory && findRevertCheckpoint(serverProjection, 0) !== undefined;

  const workspaceMutationId = deriveWorkspaceMutationId(
    serverVisibleTurnItems,
    turnDiffSummaries.at(-1)?.completedAt ?? null,
  );

  const gitStatusCwd = activeThread?.worktreePath ?? gitCwd;
  const gitStatusAtom =
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        });
  const workspaceRevision = useWorkspaceRevision({
    threadKey: activeThreadKey,
    // A running thread can change the workspace after this visit's reads began.
    unloaded:
      routeThreadDetailRef !== null &&
      threadStatus !== "live" &&
      threadStatus !== "deleted" &&
      !threadRuntimeIsActive(serverThreadShell?.runtime),
    mutationId: workspaceMutationId,
  });
  // Per thread: opening a thread with workspace changes reads a cached status again.
  const gitStatusRevision =
    workspaceRevision.revision === null
      ? undefined
      : `${activeThreadKey ?? ""}\u0000${workspaceRevision.revision}`;
  const gitStatusQuery = {
    data: useAtomValue(
      gitStatusAtom
        ? chatGitStatusAtom(
            workspaceRevision.pending
              ? revisionedQuery(gitStatusAtom, undefined, { startedUnder: gitStatusRevision })
              : revisionedQuery(
                  gitStatusAtom,
                  workspaceMutationId === null ? undefined : gitStatusRevision,
                ),
          )
        : NO_CHAT_GIT_STATUS_ATOM,
    ),
    refresh: useEnvironmentQueryRefresh(gitStatusAtom).refresh,
  };
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const scriptKeybindings =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.keybindings ??
    DEFAULT_RESOLVED_KEYBINDINGS;
  const openInEnvironmentId = activeThread?.environmentId ?? environmentId;
  const availableEditors =
    useAtomValue(serverEnvironment.configValueAtom(openInEnvironmentId))?.availableEditors ?? [];
  const hostEnvironmentId = useAtomValue(hostEnvironmentIdAtom);
  const remoteOpenState = useRemoteOpenState(openInEnvironmentId);
  const showOpenInPicker = shouldShowOpenInPicker({
    activeProjectName: activeProject?.title,
    activeThreadEnvironmentId: openInEnvironmentId,
    primaryEnvironmentId: primaryEnvironment?.environmentId ?? null,
    hostEnvironmentId,
    remoteOpenMode: remoteOpenState.mode,
  });
  useOpenFavoriteEditorShortcut({
    enabled: showOpenInPicker && !backgroundThread && ownsGlobalSideEffects,
    environmentId: openInEnvironmentId,
    keybindings,
    availableEditors,
    openInCwd: gitCwd,
  });
  const manualCompactionProviderAvailable = hasAvailableCompactionProvider({
    providers: providerInstanceEntries,
    driverKind: selectedProvider,
    instanceId: activeProviderInstanceId,
    lockedInstanceId: lockedProvider
      ? (activeRuntime?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null)
      : null,
    cwd: gitCwd,
  });
  const [resumeCompactionPermanentlyDismissed, setResumeCompactionPermanentlyDismissed] =
    useLocalStorage(
      `prismux:resume-compaction-dismissed:${environmentId}:${activeProviderInstanceId ?? "claudeAgent"}`,
      false,
      Schema.Boolean,
    );
  const nativeResumeCompactionDismissed = hasDismissedResumeCompaction(
    (serverProjection?.runtimeRequests ?? [])
      .filter((request) => request.kind === "user_input" && request.status === "resolved")
      .map((request) => ({
        kind: "user-input.resolved",
        payload: { answers: request.answers },
      })),
  );
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- persists the server-reported resume compaction dismissal to localStorage
  useEffect(() => {
    if (nativeResumeCompactionDismissed && !resumeCompactionPermanentlyDismissed) {
      setResumeCompactionPermanentlyDismissed(true);
    }
  }, [
    nativeResumeCompactionDismissed,
    resumeCompactionPermanentlyDismissed,
    setResumeCompactionPermanentlyDismissed,
  ]);
  const [dismissedFallbackWindow, setDismissedFallbackWindow] = useLocalStorage(
    `prismux:fallback-notice-dismissed:${environmentId}`,
    null,
    DismissedFallbackWindowSchema,
  );
  const providerStatusDismissalKey = getProviderStatusDismissalKey(
    providerEnvironmentId,
    activeProviderStatus,
  );
  const providerStatusDismissed = useProviderStatusBannerDismissed(providerStatusDismissalKey);
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    providerStatusDismissed,
  )
    ? activeProviderStatus
    : null;
  const blockingProviderStatus = isBlockingProviderStatus(visibleProviderStatus)
    ? visibleProviderStatus
    : null;
  const nonBlockingProviderStatus =
    visibleProviderStatus !== null && blockingProviderStatus === null
      ? visibleProviderStatus
      : null;

  // Route transient thread errors into the unified 8s bottom-right notification center
  // instead of pinning a floating overlay across the top of the conversation timeline.
  const pushedThreadErrorKeyRef = useRef<string | null>(null);
  const activeThreadErrorClass = threadErrorIsServerRuntimeError
    ? (serverRuntime?.lastErrorClass ?? null)
    : null;
  const activeThreadErrorCode = threadErrorIsServerRuntimeError
    ? (serverRuntime?.lastErrorCode ?? null)
    : null;
  // 本地发送错误也需要展示，只有来自运行时的错误才记入会话的已关闭列表。
  const threadErrorToastKey =
    threadErrorBannerKey ?? getThreadErrorBannerKey(routeThreadKey, timelineThreadError, "local");
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 将会话错误同步到全局通知中心。
  useEffect(() => {
    if (!timelineThreadError || !threadErrorToastKey || !activeThreadId) {
      pushedThreadErrorKeyRef.current = null;
      return;
    }
    if (pushedThreadErrorKeyRef.current === threadErrorToastKey) return;
    pushedThreadErrorKeyRef.current = threadErrorToastKey;
    pushThreadErrorToast({
      bannerKey: threadErrorToastKey,
      error: timelineThreadError,
      errorClass: activeThreadErrorClass,
      errorCode: activeThreadErrorCode,
      threadRef: activeThreadRef,
      onDismiss: () => {
        if (pushedThreadErrorKeyRef.current === threadErrorToastKey)
          setThreadError(activeThreadId, null);
        if (!threadErrorBannerKey) return;
        dismissThreadErrorBannerForSession(threadErrorBannerKey);
        setThreadErrorBannerDismissTick((tick) => tick + 1);
      },
    });
  }, [
    activeThreadErrorClass,
    activeThreadErrorCode,
    activeThreadId,
    activeThreadRef,
    setThreadError,
    setThreadErrorBannerDismissTick,
    threadErrorBannerKey,
    threadErrorToastKey,
    timelineThreadError,
  ]);

  // Surface gentle one-time guidance when initial automatic thread titling hits a deterministic policy block.
  const lastTitleRegeneration = activeThreadShell?.source.lastTitleRegeneration;
  const initialTitleBlockedReason =
    lastTitleRegeneration?.status === "unchanged"
      ? (lastTitleRegeneration.blockedReason ?? null)
      : null;
  const initialTitleBlockedRequestId = lastTitleRegeneration?.requestId ?? null;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- notifies user once per policy block reason when initial auto-titling is blocked
  useEffect(() => {
    if (!initialTitleBlockedReason || !initialTitleBlockedRequestId) return;
    maybeShowInitialTitleBlockedToast(initialTitleBlockedReason, initialTitleBlockedRequestId);
  }, [initialTitleBlockedReason, initialTitleBlockedRequestId]);
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  const liveIsGitRepo = gitStatusQuery.data?.isRepo;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- records live git repo status in the session cache read while the status query is unavailable
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);
  const isGitRepo = liveIsGitRepo ?? recallCheckoutIsRepo(environmentId, gitStatusCwd) ?? true;
  const arenaBranch = !embedded && !isBtwThread && isGitRepo ? gitStatusQuery.data?.refName : null;
  // A plain folder holding tracked repositories has turn diffs without being a Git repository.
  const diffAvailable =
    isGitRepo ||
    (activeProject?.trackedFolders?.length ?? 0) > 0 ||
    turnDiffSummaries.some((summary) => summary.repositories !== undefined);
  // Provider-native subagents cannot take messages; approvals and questions go to the top-level parent.
  const showProviderSubagentBar = isProviderSubagent;
  const composerMounted = !showProviderSubagentBar;
  const providerSubagentModels = selectedProviderEntry?.models ?? EMPTY_PROVIDER_MODELS;
  // Providers can report dated model ids or aliases.
  const providerSubagentModelSlug = selectedProviderEntry
    ? resolveSelectableModel(
        selectedProviderEntry.driverKind,
        activeThread?.modelSelection.model,
        providerSubagentModels,
      )
    : null;
  const providerSubagentCatalogModel = providerSubagentModels.find(
    (model) => model.slug === providerSubagentModelSlug,
  );
  const providerSubagentModelLabel = providerSubagentCatalogModel
    ? getTriggerDisplayModelName(providerSubagentCatalogModel, selectedProviderEntry?.driverKind)
    : formatModelSlugName(activeThread?.modelSelection.model ?? "");
  const providerSubagentEffortLabel =
    activeThread === undefined
      ? null
      : formatModelSelectionEffort(
          activeThread.modelSelection,
          providerSubagentModels,
          reportedModelSelection,
        );
  const showComposerContextStrip =
    !embedded &&
    shouldShowComposerContextStrip({
      isDraftHeroState,
      persistInActiveThreads: settings.persistComposerContextStrip,
      hasActiveProject: activeProject !== null && !showProviderSubagentBar,
      isGitRepo,
      showEnvironmentIndicator: showComposerEnvironmentIndicator,
    });
  const terminalShortcutLabelOptions = {
    context: {
      terminalFocus: true,
      terminalOpen: Boolean(terminalUiState.terminalOpen),
    },
  };
  const splitTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.split",
    terminalShortcutLabelOptions,
  );
  const splitTerminalVerticalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.splitVertical",
    terminalShortcutLabelOptions,
  );
  const newTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.new",
    terminalShortcutLabelOptions,
  );
  const closeTerminalShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "terminal.close",
    terminalShortcutLabelOptions,
  );

  return {
    setDockedDraftHeroThreadKey,
    isDraftHeroState,
    draftHeroTransitionGroupRef,
    draftHeroComposerAnchorRef,
    captureDraftHeroComposerRect,
    turnDiffSummaries,
    availableRevertTurnCounts,
    threadStartCheckpointAvailable,
    workspaceMutationId,
    gitStatusCwd,
    gitStatusAtom,
    workspaceRevision,
    gitStatusQuery,
    keybindings,
    backgroundThread,
    hiddenThread,
    scriptKeybindings,
    availableEditors,
    showOpenInPicker,
    manualCompactionProviderAvailable,
    resumeCompactionPermanentlyDismissed,
    nativeResumeCompactionDismissed,
    dismissedFallbackWindow,
    setDismissedFallbackWindow,
    providerStatusDismissalKey,
    blockingProviderStatus,
    nonBlockingProviderStatus,
    activeProjectCwd,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    activeTerminalLaunchContext,
    isGitRepo,
    arenaBranch,
    diffAvailable,
    showProviderSubagentBar,
    composerMounted,
    providerSubagentModelLabel,
    providerSubagentEffortLabel,
    showComposerContextStrip,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
  };
}
