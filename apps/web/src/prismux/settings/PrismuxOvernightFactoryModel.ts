import { useAtomValue } from "@effect/atom-react";
import type { ServerProvider } from "@prismux/core-contracts";
import type { UnifiedSettings } from "@prismux/core-contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { useNavigateToMainApp } from "../../components/sidebar/mainAppLocation";
import { CHIEF_SLOT_UPDATED_EVENT, type ChiefSlotBroadcastDetail } from "../PrismuxChiefStatusPill";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  type DaemonEmailInboxRecordDto,
  type DaemonOvernightCircuitBreakerSnapshotDto,
  type DaemonOvernightConfigSnapshot,
  type DaemonOvernightMailTestResponse,
  type DaemonOvernightRunRecordDto,
  type DaemonOvernightTaskDto,
} from "../daemonClient";
import {
  SUBSCRIPTION_WAIVER_ANCHOR_ID,
  type SubscriptionWaiverState,
} from "../SubscriptionRiskWaiverSection";
import {
  buildAgentMailActionTestPayload,
  buildOvernightEmailPolicySavePayload,
  buildOvernightLiveProviderOptions,
  buildOvernightMailSavePayload,
  buildOvernightModelOptions,
  buildOvernightStrategySavePayload,
  createDefaultOvernightDraft,
  evaluateOvernightAgyCompliance,
  extractAgentMailStatusFromSnapshot,
  hydrateOvernightDraftFromSnapshot,
  isMailChannelConfigured,
  isSafeHttpsUrl,
  isValidPersistedTestRecipient,
  parseAgentMailTestResponse,
  parseAllowedSendersInput,
  resolveDefaultTestRecipient,
  resolveEffectiveTestRecipientForSave,
  resolveFallbackTestRecipient,
  resolveNextTestRecipientInputOnBackgroundSync,
  resolveNextTestRecipientInputOnSnapshot,
  resolveTestReportRecipientState,
  shouldDefaultExpandMailChannel,
  shouldDefaultExpandStrategy,
  toDaemonOvernightPatch,
  type GmailOAuthTutorialStepNumber,
  type OvernightFactoryDraft,
} from "./overnightFactory.logic";
import { useOvernightFactoryCopy } from "./PrismuxOvernightFactoryCopy";
import { ClipboardWriteError, writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  useOvernightActivity,
  readOvernightWorkspace,
  mergeOvernightMail,
  type OvernightWorkspaceSnapshot,
  type OvernightDaemonSubset,
} from "./PrismuxOvernightFactorySync";

export type OvernightWorkspaceViewMode = "factory" | "email";

export interface PrismuxOvernightFactorySettingsPageProps {
  /** 在独立工作区渲染，访问 /overnight-factory 时默认开启。 */
  readonly standalone?: boolean;
  /** 指定首次显示的面板。 */
  readonly initialViewModeOverride?: OvernightWorkspaceViewMode;
  /** 固定为工场或邮箱面板，其他入口通过路由切换。 */
  readonly lockedViewMode?: OvernightWorkspaceViewMode;
  /** 支持独立渲染时传入本地运行环境和初始快照。 */
  readonly daemonOverride?: OvernightDaemonSubset;
  readonly daemonReadyOverride?: boolean;
  readonly daemonBaseUrlOverride?: string;
  readonly serverProvidersOverride?: ReadonlyArray<ServerProvider>;
  readonly settingsOverride?: UnifiedSettings | null;
  readonly waiverOverride?: SubscriptionWaiverState;
  readonly chiefProviderOverride?: string;
  readonly initialSnapshotOverride?: DaemonOvernightConfigSnapshot;
  readonly initialRunsOverride?: readonly DaemonOvernightRunRecordDto[];
  readonly initialTasksOverride?: readonly DaemonOvernightTaskDto[];
  readonly initialMailSetupExpandedOverride?: boolean;
  readonly workspaceOptionsOverride?: ReadonlyArray<{
    readonly title: string;
    readonly cwd: string;
  }>;
  readonly onOpenExternalUrl?: (url: string) => void;
}

export interface OvernightFactoryShellProps {
  readonly standalone: boolean;
  readonly initialViewMode: OvernightWorkspaceViewMode;
  readonly routeManaged: boolean;
  readonly lockedViewMode?: OvernightWorkspaceViewMode;
  readonly daemon: OvernightDaemonSubset;
  readonly daemonReady: boolean;
  readonly daemonBaseUrl: string;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings | null;
  readonly waiver: SubscriptionWaiverState;
  readonly chiefProvider: string;
  readonly initialSnapshotOverride?: DaemonOvernightConfigSnapshot;
  readonly initialRunsOverride?: readonly DaemonOvernightRunRecordDto[];
  readonly initialTasksOverride?: readonly DaemonOvernightTaskDto[];
  readonly initialMailSetupExpandedOverride?: boolean;
  readonly workspaceOptions: ReadonlyArray<{ readonly title: string; readonly cwd: string }>;
  readonly onOpenExternalUrl: (url: string) => void;
}

const isClipboardWriteError = Schema.is(ClipboardWriteError);

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    return await writeTextToClipboard(text);
  } catch (error) {
    if (!isClipboardWriteError(error) || typeof document === "undefined") return false;
  }
  // 公共工具只在 API 缺失时回退。部分桌面 WebView 会拒绝写入，但支持原生复制命令。
  const previous = document.activeElement;
  const selection = document.createElement("textarea");
  selection.value = text;
  selection.readOnly = true;
  selection.setAttribute("aria-hidden", "true");
  selection.style.position = "fixed";
  selection.style.opacity = "0";
  document.body.appendChild(selection);
  try {
    selection.focus({ preventScroll: true });
    selection.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    selection.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

function isOvernightFactoryEscapeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName;
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true;
  }
  return target.isContentEditable || target.closest("[role='dialog']") !== null;
}

export function useOvernightFactoryModel({
  standalone,
  initialViewMode,
  routeManaged,
  lockedViewMode,
  daemon,
  daemonReady,
  daemonBaseUrl,
  serverProviders,
  settings,
  waiver,
  chiefProvider,
  initialSnapshotOverride,
  initialRunsOverride,
  initialTasksOverride,
  initialMailSetupExpandedOverride,
  workspaceOptions,
  onOpenExternalUrl,
}: OvernightFactoryShellProps) {
  const copy = useOvernightFactoryCopy();
  const navigate = useNavigate();
  const primaryEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const [chiefEnabled, setChiefEnabled] = useState<boolean>(true);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 订阅主秘书开关广播，首次查询不得覆盖较新的用户切换事件。
  useEffect(() => {
    const initial = new AbortController();
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<ChiefSlotBroadcastDetail | undefined>).detail;
      if (detail?.enabled === undefined) return;
      initial.abort();
      setChiefEnabled(detail.enabled);
    };
    window.addEventListener(CHIEF_SLOT_UPDATED_EVENT, onChange);
    if (daemonReady && daemon.requestJson) {
      void daemon
        .requestJson<{ enabled?: boolean }>("/v1/chief/status")
        .then((status) => {
          if (!initial.signal.aborted && status) setChiefEnabled(status.enabled !== false);
        })
        .catch(() => undefined);
    }
    return () => {
      initial.abort();
      window.removeEventListener(CHIEF_SLOT_UPDATED_EVENT, onChange);
    };
  }, [daemon, daemonReady]);

  const navigateToMainApp = useNavigateToMainApp();
  const [draft, setDraft] = useState<OvernightFactoryDraft>(() =>
    initialSnapshotOverride
      ? hydrateOvernightDraftFromSnapshot(initialSnapshotOverride)
      : createDefaultOvernightDraft(),
  );
  const [runs, setRuns] = useState<readonly DaemonOvernightRunRecordDto[]>(
    () => initialRunsOverride ?? [],
  );
  const [emailInbox, setEmailInbox] = useState<readonly DaemonEmailInboxRecordDto[]>([]);
  const [busyInboxId, setBusyInboxId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<readonly DaemonOvernightTaskDto[]>(
    () => initialTasksOverride ?? [],
  );
  const [credentialsFile, setCredentialsFile] = useState<string>(
    initialSnapshotOverride?.credentialsFile ?? "~/.prismux/credentials/overnight-factory.enc",
  );
  const [lastPollAt, setLastPollAt] = useState<number | null>(
    initialSnapshotOverride?.runtime.lastPollAt ?? null,
  );
  const [testResult, setTestResult] = useState<DaemonOvernightMailTestResponse | null>(
    initialSnapshotOverride?.runtime.lastTestResult ?? null,
  );
  const [testRecipientInput, setTestRecipientInput] = useState<string>(() =>
    initialSnapshotOverride
      ? resolveDefaultTestRecipient(hydrateOvernightDraftFromSnapshot(initialSnapshotOverride))
      : "",
  );
  const [oauthPendingUrl, setOauthPendingUrl] = useState<string | null>(null);

  // 已验证的 Agent 邮箱默认折叠，除非用户主动展开配置。
  const [mailExpanded, setMailExpanded] = useState<boolean>(() =>
    standalone
      ? true
      : initialSnapshotOverride
        ? shouldDefaultExpandMailChannel(initialSnapshotOverride, false)
        : false,
  );
  const [userExpandedSetup, setUserExpandedSetup] = useState<boolean>(
    () => initialMailSetupExpandedOverride ?? false,
  );
  const [strategyExpanded, setStrategyExpanded] = useState<boolean>(() =>
    initialSnapshotOverride ? shouldDefaultExpandStrategy(initialSnapshotOverride) : false,
  );

  // 未绑定 Gmail 时默认展开 OAuth2 教程。
  const [oauthTutorialOpen, setOauthTutorialOpen] = useState<boolean>(
    () => !(initialSnapshotOverride?.config.gmail.connected ?? false),
  );
  const [activeTutorialStep, setActiveTutorialStep] = useState<GmailOAuthTutorialStepNumber>(1);
  const [completedTutorialSteps, setCompletedTutorialSteps] = useState<
    GmailOAuthTutorialStepNumber[]
  >([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testRecipientSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const testRecipientInputRef = useRef<string>(testRecipientInput);
  const lastPersistedTestRecipientRef = useRef<string>(draft.testRecipient.trim());
  const testRecipientDirtyRef = useRef<boolean>(false);
  const userClearedTestRecipientRef = useRef<boolean>(false);
  const inFlightTestRecipientRef = useRef<string | null>(null);

  const [loading, setLoading] = useState<boolean>(false);
  const [detectingEnv, setDetectingEnv] = useState<boolean>(false);
  const [savingMail, setSavingMail] = useState<boolean>(false);
  const [savingEmailPolicy, setSavingEmailPolicy] = useState<boolean>(false);

  // 普通独立工作区以路由为准，嵌入视图和显式初始值允许本地切换。
  const [localMode, setLocalMode] = useState<OvernightWorkspaceViewMode>();
  const workspaceViewMode =
    lockedViewMode ?? (routeManaged ? initialViewMode : (localMode ?? initialViewMode));
  const handleSelectWorkspaceViewMode = (nextMode: OvernightWorkspaceViewMode) => {
    if (lockedViewMode === "factory" && nextMode === "email") {
      void navigate({ to: "/settings/memory", hash: "email" });
      return;
    }
    if (lockedViewMode === "email" && nextMode === "factory") {
      void navigate({ to: "/overnight-factory" });
      return;
    }
    if (!routeManaged) setLocalMode(nextMode);
    if (nextMode === "email") {
      setMailExpanded(true);
    }
    // 在 Electron 的 HashHistory 下必须由路由器写入锚点，否则会丢失 /overnight-factory。
    if (standalone) {
      void navigate({
        to: "/overnight-factory",
        hash: nextMode,
        replace: true,
        resetScroll: false,
      });
    }
  };

  const [testingMail, setTestingMail] = useState<boolean>(false);
  const [sendingReport, setSendingReport] = useState<boolean>(false);
  const [startingOAuth, setStartingOAuth] = useState<boolean>(false);
  const [disconnectingGmail, setDisconnectingGmail] = useState<boolean>(false);
  const [savingStrategy, setSavingStrategy] = useState<boolean>(false);
  const [pollingNow, setPollingNow] = useState<boolean>(false);
  const [circuitBreakerStatus, setCircuitBreakerStatus] =
    useState<DaemonOvernightCircuitBreakerSnapshotDto | null>(
      () => initialSnapshotOverride?.runtime?.circuitBreaker ?? null,
    );
  const [resettingCircuitBreaker, setResettingCircuitBreaker] = useState<boolean>(false);

  const [taskComposerOpen, setTaskComposerOpen] = useState<boolean>(true);
  const [taskAdvancedOpen, setTaskAdvancedOpen] = useState<boolean>(false);
  const [taskTitle, setTaskTitle] = useState<string>("");
  const [taskPrompt, setTaskPrompt] = useState<string>("");
  const [taskWorkspaceDir, setTaskWorkspaceDir] = useState<string>(
    () =>
      initialSnapshotOverride?.config.strategy.targetWorkspaceDir || workspaceOptions[0]?.cwd || "",
  );
  const [taskProviderOverride, setTaskProviderOverride] = useState<string>("__default__");
  const [taskVerifyCommand, setTaskVerifyCommand] = useState<string>("");
  const [taskSendReport, setTaskSendReport] = useState<boolean>(true);
  const [taskAllowNoFileChanges, setTaskAllowNoFileChanges] = useState<boolean>(false);
  const [runningNow, setRunningNow] = useState<boolean>(false);
  const [creatingTask, setCreatingTask] = useState<boolean>(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [expandedRunLogs, setExpandedRunLogs] = useState<Record<string, boolean>>({});

  const [installingAgentMail, setInstallingAgentMail] = useState<boolean>(false);
  const [loggingInAgentMail, setLoggingInAgentMail] = useState<boolean>(false);
  const [checkingAgentMail, setCheckingAgentMail] = useState<boolean>(false);
  const [agentMailPromptOpen, setAgentMailPromptOpen] = useState<boolean>(false);
  const [agentMailActionDetail, setAgentMailActionDetail] = useState<string | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 卸载时释放复制反馈及收件人防抖计时器。
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      if (testRecipientSaveTimerRef.current !== null) {
        clearTimeout(testRecipientSaveTimerRef.current);
      }
    };
  }, []);

  const updateTestRecipientInput = (nextValue: string) => {
    testRecipientInputRef.current = nextValue;
    setTestRecipientInput(nextValue);
  };

  const fillTestRecipientIfEmpty = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!trimmed || testRecipientDirtyRef.current || userClearedTestRecipientRef.current) return;
    setTestRecipientInput((prev) => {
      const next = prev.trim().length > 0 ? prev : trimmed;
      testRecipientInputRef.current = next;
      return next;
    });
  };

  const persistTestRecipient = async (
    rawValue: string,
    options: { readonly strictDomain?: boolean } = {},
  ) => {
    if (testRecipientSaveTimerRef.current !== null) {
      clearTimeout(testRecipientSaveTimerRef.current);
      testRecipientSaveTimerRef.current = null;
    }
    const trimmed = rawValue.trim();
    if (!isValidPersistedTestRecipient(trimmed, options)) {
      return;
    }
    if (trimmed === lastPersistedTestRecipientRef.current) {
      if (trimmed === testRecipientInputRef.current.trim()) {
        testRecipientDirtyRef.current = false;
      }
      return;
    }
    if (inFlightTestRecipientRef.current === trimmed) {
      return;
    }
    inFlightTestRecipientRef.current = trimmed;
    try {
      const updated = await daemon.updateOvernightConfig({ testRecipient: trimmed });
      const saved =
        typeof updated.config.testRecipient === "string"
          ? updated.config.testRecipient.trim()
          : trimmed;
      lastPersistedTestRecipientRef.current = saved;
      setDraft((prev) => ({ ...prev, testRecipient: saved }));
      if (testRecipientInputRef.current.trim() === trimmed) {
        testRecipientDirtyRef.current = false;
      }
    } catch {
      // 守护进程短暂断开时，保留手动输入。
    }
    if (inFlightTestRecipientRef.current === trimmed) {
      inFlightTestRecipientRef.current = null;
    }
  };

  const handleTestRecipientChange = (nextValue: string) => {
    testRecipientDirtyRef.current = true;
    userClearedTestRecipientRef.current = nextValue.trim().length === 0;
    updateTestRecipientInput(nextValue);
    if (testRecipientSaveTimerRef.current !== null) {
      clearTimeout(testRecipientSaveTimerRef.current);
      testRecipientSaveTimerRef.current = null;
    }
    const trimmed = nextValue.trim();
    if (
      isValidPersistedTestRecipient(trimmed, { strictDomain: true }) &&
      trimmed !== lastPersistedTestRecipientRef.current
    ) {
      testRecipientSaveTimerRef.current = setTimeout(() => {
        testRecipientSaveTimerRef.current = null;
        void persistTestRecipient(testRecipientInputRef.current, { strictDomain: true });
      }, 800);
    }
  };

  const handleTestRecipientBlur = () => {
    if (!testRecipientDirtyRef.current) return;
    void persistTestRecipient(testRecipientInputRef.current, { strictDomain: false });
  };

  const handleOpenWaiverSettings = () => {
    void navigate({
      to: "/settings/providers",
      hash: SUBSCRIPTION_WAIVER_ANCHOR_ID,
    });
  };

  const handleOpenProvidersSettings = () => {
    void navigate({
      to: "/settings/providers",
    });
  };

  const handleOpenHttpsUrl = (url: string) => {
    if (!isSafeHttpsUrl(url)) return;
    onOpenExternalUrl(url);
  };

  const handleCopyText = async (key: string, value: string, label: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        setCopiedKey(null);
        copiedTimerRef.current = null;
      }, 2000);
      setStatusMsg(copy.copiedValue(label));
    } else {
      setErrorMsg(copy.copyManually(label));
    }
  };

  const applySnapshot = (snapshot: DaemonOvernightConfigSnapshot, syncCollapse = false) => {
    const nextDraft = hydrateOvernightDraftFromSnapshot(snapshot);
    setDraft(nextDraft);
    setCredentialsFile(snapshot.credentialsFile);
    setLastPollAt(snapshot.runtime.lastPollAt);
    setCircuitBreakerStatus(snapshot.runtime.circuitBreaker ?? null);
    if (snapshot.runtime.lastTestResult) {
      setTestResult(snapshot.runtime.lastTestResult);
    }
    const persistedTestRecipient = nextDraft.testRecipient.trim();
    lastPersistedTestRecipientRef.current = persistedTestRecipient;
    const recipientResolution = resolveNextTestRecipientInputOnSnapshot({
      currentInput: testRecipientInputRef.current,
      isDirty: testRecipientDirtyRef.current,
      userCleared: userClearedTestRecipientRef.current,
      nextDraft,
    });
    if (recipientResolution.clearDirty) {
      testRecipientDirtyRef.current = false;
    }
    if (recipientResolution.clearUserCleared) {
      userClearedTestRecipientRef.current = false;
    }
    if (recipientResolution.nextInput !== testRecipientInputRef.current) {
      updateTestRecipientInput(recipientResolution.nextInput);
    }
    if (nextDraft.targetWorkspaceDir) {
      setTaskWorkspaceDir((prev) => (prev.trim().length > 0 ? prev : nextDraft.targetWorkspaceDir));
    }
    if (syncCollapse) {
      setMailExpanded(shouldDefaultExpandMailChannel(snapshot, standalone));
      setUserExpandedSetup(false);
      setStrategyExpanded(shouldDefaultExpandStrategy(snapshot));
      setOauthTutorialOpen(!snapshot.config.gmail.connected);
    }
    return nextDraft;
  };

  const applyWorkspace = useStableCallback(
    (data: OvernightWorkspaceSnapshot, syncCollapse: boolean, forceRefresh: boolean) => {
      const snap = data.snapshot;
      const nextDraft = applySnapshot(snap, syncCollapse);
      setRuns(data.runs);
      if (data.tasks) setTasks(data.tasks);
      if (data.inbox) setEmailInbox(data.inbox);
      setLastPollAt(data.lastPollAt ?? snap.runtime.lastPollAt);
      if (forceRefresh) {
        const am = extractAgentMailStatusFromSnapshot(snap);
        if (am.cliInstalled && am.authorizedEmail) {
          setStatusMsg(
            copy.detectedAgentMail(am.version ? ` v${am.version}` : "", am.authorizedEmail),
          );
        } else if (isMailChannelConfigured(nextDraft)) {
          setStatusMsg(copy.detectedMail);
        } else if (am.cliInstalled) {
          setStatusMsg(copy.detectedAgentCli(am.version ? ` v${am.version}` : ""));
        } else {
          setStatusMsg(copy.noCredentials);
        }
      }
    },
  );
  const workspaceRequest = useRef(0);
  const refreshWorkspace = useStableCallback(
    async (
      source: OvernightDaemonSubset,
      mode: "initial" | "refresh" | "detect",
      signal?: AbortSignal,
    ) => {
      const forceRefresh = mode !== "refresh";
      const id = ++workspaceRequest.current;
      if (!signal) {
        setDetectingEnv(forceRefresh);
        setLoading(!forceRefresh);
        setErrorMsg(null);
      }
      const stale = () => signal?.aborted || id !== workspaceRequest.current;
      try {
        const loaded = await readOvernightWorkspace(source, forceRefresh);
        if (stale()) return;
        applyWorkspace(loaded, mode === "initial", mode === "detect");
      } catch (err) {
        if (stale()) return;
        setErrorMsg(err instanceof Error ? err.message : copy.loadFailed);
      }
      setLoading(false);
      setDetectingEnv(false);
    },
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 初始化当前守护进程工作区，换源和卸载时忽略上一次未完成的读取。
  useEffect(() => {
    if (initialSnapshotOverride) return;
    const request = new AbortController();
    void refreshWorkspace(daemon, "initial", request.signal);
    return () => request.abort();
  }, [daemon, initialSnapshotOverride, refreshWorkspace]);
  const loadAll = (mode: "refresh" | "detect" = "refresh") => refreshWorkspace(daemon, mode);

  const hasActiveRuns = runs.some((run) => run.status === "queued" || run.status === "running");
  useOvernightActivity({
    daemon,
    enabled: !initialSnapshotOverride,
    authorizing: draft.agentMailAuthInProgress,
    running: hasActiveRuns,
    applyActivity(data) {
      setRuns(data.runs);
      if (data.tasks) setTasks(data.tasks);
    },
    applyMail(snap, authorizing) {
      const am = extractAgentMailStatusFromSnapshot(snap);
      const saved = snap.config.testRecipient?.trim();
      const canSync = !testRecipientDirtyRef.current && inFlightTestRecipientRef.current === null;
      const recipient = canSync ? saved : undefined;
      if (!authorizing && recipient !== undefined)
        lastPersistedTestRecipientRef.current = recipient;
      setDraft((prev) => mergeOvernightMail(prev, snap, am, authorizing, recipient));
      if (!authorizing || (!am.authInProgress && am.authorizedEmail)) {
        const next = resolveNextTestRecipientInputOnBackgroundSync({
          currentInput: testRecipientInputRef.current,
          isDirty: !canSync,
          userCleared: userClearedTestRecipientRef.current,
          snapshotTestRecipient: authorizing ? saved || null : (saved ?? null),
          agentMailAuthorizedEmail: am.authorizedEmail,
        });
        if (next !== testRecipientInputRef.current) updateTestRecipientInput(next);
      }
      if (authorizing && !am.authInProgress) {
        if (am.authorizedEmail) {
          setStatusMsg(copy.agentAuthorized(am.authorizedEmail));
          setErrorMsg(null);
        } else if (am.lastError) setErrorMsg(am.lastError);
      }
    },
  });

  const providerOptions = buildOvernightLiveProviderOptions({
    serverProviders,
    settings,
    waiver,
  });
  const liveConfiguredProviders = providerOptions.filter((item) => !item.isChief);
  const firstCompliantProvider = liveConfiguredProviders.find((item) => !item.isAntigravity);
  const activeProviderOption = providerOptions.find((item) => item.id === draft.agentProvider);
  const modelOptions = buildOvernightModelOptions({
    selectedProvider: activeProviderOption,
    currentModel: draft.agentModel,
    waiver,
  });
  const parsedAllowedSenders = parseAllowedSendersInput(draft.allowedSendersText);
  const agyCompliance = evaluateOvernightAgyCompliance({
    agentProvider: draft.agentProvider,
    agentModel: draft.agentModel,
    chiefProvider,
    allowedSenders: parsedAllowedSenders,
    waiver,
  });

  const handleResetCircuitBreaker = async () => {
    if (!daemon.resetOvernightCircuitBreaker) {
      setErrorMsg(copy.resetUnsupported);
      return;
    }
    setResettingCircuitBreaker(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.resetOvernightCircuitBreaker();
      if (res.circuitBreaker) {
        setCircuitBreakerStatus(res.circuitBreaker);
      }
      setStatusMsg(res.message || copy.breakerReset);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.breakerResetFailed);
    }
    setResettingCircuitBreaker(false);
  };

  const handleSaveMail = async () => {
    if (testRecipientSaveTimerRef.current !== null) {
      clearTimeout(testRecipientSaveTimerRef.current);
      testRecipientSaveTimerRef.current = null;
    }
    setSavingMail(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const trimmedRecipientInput = testRecipientInputRef.current.trim();
      const effectiveTestRecipient = resolveEffectiveTestRecipientForSave({
        currentInput: testRecipientInputRef.current,
        isDirty: testRecipientDirtyRef.current,
        userCleared: userClearedTestRecipientRef.current,
        lastPersisted: lastPersistedTestRecipientRef.current,
      });
      const payload = toDaemonOvernightPatch(
        buildOvernightMailSavePayload(draft, effectiveTestRecipient),
      );
      const updated = await daemon.updateOvernightConfig(payload);
      if (testRecipientInputRef.current.trim() === trimmedRecipientInput) {
        testRecipientDirtyRef.current = false;
      }
      applySnapshot(updated, false);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("prismux:overnight-config-updated"));
      }
      setStatusMsg(
        draft.preset === "agent_mail" ? copy.agentSettingsSaved : copy.sealedSettingsSaved,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.saveMailFailed);
    }
    setSavingMail(false);
  };

  const applyAgentMailParsedResult = (parsed: ReturnType<typeof parseAgentMailTestResponse>) => {
    setDraft((prev) => ({
      ...prev,
      ...(parsed.authorizedEmail
        ? {
            mode: "imap" as const,
            emailProvider: "agent_mail" as const,
            preset: "agent_mail" as const,
          }
        : {}),
      agentMailCliInstalled: parsed.installed || prev.agentMailCliInstalled,
      agentMailVersion: parsed.version ?? prev.agentMailVersion,
      agentMailCliPath: parsed.cliPath ?? prev.agentMailCliPath,
      agentMailLoggedIn: Boolean(parsed.loggedIn || parsed.authorizedEmail),
      agentMailConfigured: Boolean(parsed.configured || parsed.authorizedEmail),
      agentMailAuthorizedEmail: parsed.authorizedEmail ?? prev.agentMailAuthorizedEmail,
      agentMailAddress: parsed.authorizedEmail || prev.agentMailAddress,
      agentMailScopes: parsed.agentMail?.scopes
        ? [...parsed.agentMail.scopes]
        : prev.agentMailScopes,
      agentMailDailySendQuota: parsed.agentMail?.dailySendQuota ?? prev.agentMailDailySendQuota,
      agentMailAuthInProgress: parsed.authInProgress,
      agentMailPendingAuthUrl: parsed.authUrl,
      agentMailLastError: parsed.ok ? null : parsed.message,
    }));
    if (parsed.authorizedEmail) {
      fillTestRecipientIfEmpty(parsed.authorizedEmail);
    }
  };

  const handleTestMail = async () => {
    setTestingMail(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const payload = toDaemonOvernightPatch(buildOvernightMailSavePayload(draft));
      const res = await daemon.testOvernightMail(payload);
      setTestResult(res);
      if (draft.preset === "agent_mail" || draft.emailProvider === "agent_mail") {
        const parsed = parseAgentMailTestResponse(res);
        applyAgentMailParsedResult(parsed);
      }
      if (res.ok) {
        setStatusMsg(res.message);
      } else {
        setErrorMsg(res.message);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.testMailFailed);
    }
    setTestingMail(false);
  };

  const handleInstallAgentMail = async () => {
    setInstallingAgentMail(true);
    setErrorMsg(null);
    setStatusMsg(null);
    setAgentMailActionDetail(null);
    try {
      const res = await daemon.testOvernightMail(buildAgentMailActionTestPayload("install"));
      const parsed = parseAgentMailTestResponse(res);
      applyAgentMailParsedResult(parsed);
      const outputSnippet = (parsed.stdout || parsed.stderr).trim();
      if (outputSnippet) {
        setAgentMailActionDetail(outputSnippet);
      }
      if (parsed.ok) {
        setStatusMsg(parsed.message);
      } else {
        setErrorMsg(parsed.message);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.installFailed);
    }
    setInstallingAgentMail(false);
  };

  const handleStartAgentMailLogin = async () => {
    setLoggingInAgentMail(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.testOvernightMail(buildAgentMailActionTestPayload("login"));
      const parsed = parseAgentMailTestResponse(res);
      applyAgentMailParsedResult(parsed);
      if (parsed.ok) {
        setStatusMsg(parsed.message);
      } else {
        setErrorMsg(parsed.message);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.agentOAuthFailed);
    }
    setLoggingInAgentMail(false);
  };

  const handleCheckAgentMailStatus = async () => {
    setCheckingAgentMail(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.testOvernightMail(buildAgentMailActionTestPayload("status"));
      const parsed = parseAgentMailTestResponse(res);
      setTestResult(res);
      applyAgentMailParsedResult(parsed);
      if (parsed.ok) {
        setStatusMsg(parsed.message);
      } else {
        setErrorMsg(parsed.message);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.agentProbeFailed);
    }
    setCheckingAgentMail(false);
  };

  const handleSendTestReport = async () => {
    if (testRecipientSaveTimerRef.current !== null) {
      clearTimeout(testRecipientSaveTimerRef.current);
      testRecipientSaveTimerRef.current = null;
    }
    setSendingReport(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const explicitInput = testRecipientInputRef.current.trim();
      if (
        explicitInput.length === 0 &&
        userClearedTestRecipientRef.current &&
        lastPersistedTestRecipientRef.current.length > 0
      ) {
        await daemon.updateOvernightConfig({ testRecipient: "" }).catch(() => undefined);
        lastPersistedTestRecipientRef.current = "";
        setDraft((prev) => ({ ...prev, testRecipient: "" }));
        testRecipientDirtyRef.current = false;
      }

      const fallbackRecipient = resolveFallbackTestRecipient(draft);
      const hasConfiguredMailboxAddr = Boolean(
        draft.email.trim() ||
        draft.gmailBoundEmail.trim() ||
        (draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim(),
      );
      const { hasCustomRecipient, effectiveTestRecipient, recipientToPass } =
        resolveTestReportRecipientState({
          currentInput: testRecipientInputRef.current,
          isDirty: testRecipientDirtyRef.current,
          userCleared: userClearedTestRecipientRef.current,
          lastPersisted: lastPersistedTestRecipientRef.current,
          fallbackRecipient,
          hasConfiguredMailboxAddr,
        });

      const isValidCustomEmail =
        hasCustomRecipient &&
        isValidPersistedTestRecipient(explicitInput) &&
        explicitInput.length > 0;
      if (isValidCustomEmail) {
        setDraft((prev) =>
          prev.testRecipient === explicitInput ? prev : { ...prev, testRecipient: explicitInput },
        );
      }

      const payload = toDaemonOvernightPatch({
        ...buildOvernightMailSavePayload(draft, effectiveTestRecipient),
        ...(recipientToPass ? { recipient: recipientToPass } : {}),
      });
      const res = await daemon.sendOvernightTestReport(payload);
      if (isValidCustomEmail) {
        const persistedRecipient = res.testRecipient?.trim() || explicitInput;
        lastPersistedTestRecipientRef.current = persistedRecipient;
        setDraft((prev) => ({ ...prev, testRecipient: persistedRecipient }));
        if (testRecipientInputRef.current.trim() === explicitInput) {
          testRecipientDirtyRef.current = false;
        }
      }
      setStatusMsg(`${res.message}（Message-ID: ${res.messageId}）`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.reportFailed);
    }
    setSendingReport(false);
  };

  const handleStartGmailOAuth = async () => {
    setStartingOAuth(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.startOvernightGmailOAuth({
        ...(draft.gmailClientId.trim() ? { clientId: draft.gmailClientId.trim() } : {}),
        ...(draft.gmailClientSecretInput.trim()
          ? { clientSecret: draft.gmailClientSecretInput.trim() }
          : {}),
        ...(draft.gmailRedirectUri.trim() ? { redirectUri: draft.gmailRedirectUri.trim() } : {}),
      });
      setOauthPendingUrl(res.authUrl);
      setDraft((prev) => ({
        ...prev,
        gmailRedirectUri: res.redirectUri,
        gmailClientSecretInput: "",
        hasGmailClientSecret: true,
      }));
      onOpenExternalUrl(res.authUrl);
      setStatusMsg(copy.gmailAuthOpened);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.gmailAuthFailed);
    }
    setStartingOAuth(false);
  };

  const handleDisconnectGmail = async () => {
    setDisconnectingGmail(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const updated = await daemon.disconnectOvernightGmail();
      applySnapshot(updated, false);
      setOauthPendingUrl(null);
      setOauthTutorialOpen(true);
      setStatusMsg(copy.gmailDisconnected);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.gmailDisconnectFailed);
    }
    setDisconnectingGmail(false);
  };

  const handleSaveStrategy = async () => {
    if (agyCompliance.blocked) {
      setErrorMsg(agyCompliance.warningMessage);
      return;
    }
    if (agyCompliance.hasWildcardSenders && agyCompliance.senderWhitelistWarning) {
      setErrorMsg(agyCompliance.senderWhitelistWarning);
      return;
    }
    setSavingStrategy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const payload = buildOvernightStrategySavePayload(draft);
      const updated = await daemon.updateOvernightConfig(payload);
      applySnapshot(updated, false);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("prismux:overnight-config-updated"));
      }
      setStatusMsg(updated.config.enabled ? copy.strategyActivated : copy.strategyStandby);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.saveStrategyFailed);
    }
    setSavingStrategy(false);
  };

  const handleToggleMasterEnabled = async (nextEnabled: boolean) => {
    setDraft((prev) => ({ ...prev, enabled: nextEnabled }));
    if (nextEnabled) {
      setStrategyExpanded(true);
    }
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const updated = await daemon.updateOvernightConfig({ enabled: nextEnabled });
      applySnapshot(updated, false);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("prismux:overnight-config-updated"));
      }
      setStatusMsg(nextEnabled ? copy.factoryEnabled : copy.factoryDisabled);
    } catch (err) {
      setDraft((prev) => ({ ...prev, enabled: !nextEnabled }));
      setErrorMsg(err instanceof Error ? err.message : copy.toggleFactoryFailed);
    }
  };

  const handleToggleEmailEnabled = async (nextEnabled: boolean) => {
    setDraft((prev) => ({ ...prev, emailEnabled: nextEnabled }));
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      // 只切换邮箱通道，保留夜间工场的调度开关。
      const updated = await daemon.updateOvernightConfig({ emailEnabled: nextEnabled });
      applySnapshot(updated, false);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("prismux:overnight-config-updated"));
      }
      setStatusMsg(nextEnabled ? copy.emailEnabled : copy.emailPaused);
    } catch (err) {
      setDraft((prev) => ({ ...prev, emailEnabled: !nextEnabled }));
      setErrorMsg(err instanceof Error ? err.message : copy.toggleEmailFailed);
    }
  };

  const handleSaveEmailPolicy = async () => {
    setSavingEmailPolicy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const payload = buildOvernightEmailPolicySavePayload(draft);
      const updated = await daemon.updateOvernightConfig(payload);
      applySnapshot(updated, false);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("prismux:overnight-config-updated"));
      }
      setStatusMsg(updated.config.emailEnabled ? copy.policyActivated : copy.policyStandby);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.savePolicyFailed);
    }
    setSavingEmailPolicy(false);
  };

  const handlePollNow = async () => {
    setPollingNow(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res =
        workspaceViewMode === "email" && daemon.pollEmailChannelNow
          ? await daemon.pollEmailChannelNow()
          : await daemon.pollOvernightNow();
      setLastPollAt(res.polledAt);
      const [runsResp, inboxResp] = await Promise.all([
        daemon.fetchOvernightRuns(30),
        daemon.fetchEmailInbox
          ? daemon.fetchEmailInbox(30).catch(() => ({ ok: true as const, records: [] }))
          : Promise.resolve({ ok: true as const, records: [] as DaemonEmailInboxRecordDto[] }),
      ]);
      setRuns(runsResp.runs);
      setEmailInbox(inboxResp.records);
      setStatusMsg(res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : copy.pollFailed;
      setErrorMsg(msg);
    }
    setPollingNow(false);
  };

  const handleDeleteEmailInboxRecord = async (recordId: string) => {
    if (!daemon.deleteEmailInboxRecord) return;
    setBusyInboxId(recordId);
    setErrorMsg(null);
    try {
      await daemon.deleteEmailInboxRecord(recordId);
      setEmailInbox((prev) => prev.filter((item) => item.id !== recordId));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.deleteEmailFailed);
    }
    setBusyInboxId(null);
  };

  const effectiveTaskProvider =
    taskProviderOverride === "__default__" ? draft.agentProvider : taskProviderOverride;
  const taskAgyCompliance = evaluateOvernightAgyCompliance({
    agentProvider: effectiveTaskProvider,
    agentModel: draft.agentModel,
    chiefProvider,
    allowedSenders: parsedAllowedSenders,
    waiver,
  });

  const handleRunNow = async () => {
    if (!daemon.runOvernightNow) {
      setErrorMsg(copy.runUnsupported);
      return;
    }
    const workspaceDir = taskWorkspaceDir.trim() || draft.targetWorkspaceDir.trim();
    const prompt = taskPrompt.trim();
    if (!workspaceDir) {
      setErrorMsg(copy.workspaceRequired);
      return;
    }
    if (!prompt) {
      setErrorMsg(copy.runPromptRequired);
      return;
    }
    if (taskAgyCompliance.blocked) {
      setErrorMsg(taskAgyCompliance.warningMessage);
      return;
    }
    setRunningNow(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.runOvernightNow({
        title: taskTitle.trim() || prompt.slice(0, 48),
        prompt,
        workspaceDir,
        provider: effectiveTaskProvider,
        ...(draft.agentModel.trim() ? { model: draft.agentModel.trim() } : {}),
        ...(taskVerifyCommand.trim() ? { verifyCommand: taskVerifyCommand.trim() } : {}),
        sendEmailReport: taskSendReport,
        allowNoFileChanges: taskAllowNoFileChanges,
      });
      setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setExpandedRunLogs((prev) => ({ ...prev, [res.run.id]: true }));
      setStatusMsg(res.message || copy.submittedToWorktree);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.runFailed);
    }
    setRunningNow(false);
  };

  const handleCreateTask = async () => {
    if (!daemon.createOvernightTask) {
      setErrorMsg(copy.queueUnsupported);
      return;
    }
    const workspaceDir = taskWorkspaceDir.trim() || draft.targetWorkspaceDir.trim();
    const prompt = taskPrompt.trim();
    if (!workspaceDir) {
      setErrorMsg(copy.workspaceRequired);
      return;
    }
    if (!prompt) {
      setErrorMsg(copy.queuePromptRequired);
      return;
    }
    if (taskAgyCompliance.blocked) {
      setErrorMsg(taskAgyCompliance.warningMessage);
      return;
    }
    setCreatingTask(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.createOvernightTask({
        title: taskTitle.trim() || prompt.slice(0, 48),
        prompt,
        workspaceDir,
        provider: effectiveTaskProvider,
        ...(draft.agentModel.trim() ? { model: draft.agentModel.trim() } : {}),
        ...(taskVerifyCommand.trim() ? { verifyCommand: taskVerifyCommand.trim() } : {}),
        sendEmailReport: taskSendReport,
        allowNoFileChanges: taskAllowNoFileChanges,
        triggerMode: "manual",
      });
      setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);
      setTaskTitle("");
      setTaskPrompt("");
      setStatusMsg(copy.taskQueued(res.task.title));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.createTaskFailed);
    }
    setCreatingTask(false);
  };

  const handleRunSavedTask = async (task: DaemonOvernightTaskDto) => {
    if (!daemon.runOvernightTask) return;
    setBusyTaskId(task.id);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await daemon.runOvernightTask(task.id);
      setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setExpandedRunLogs((prev) => ({ ...prev, [res.run.id]: true }));
      setStatusMsg(res.message || copy.taskStarted(task.title));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.startTaskFailed(task.title));
    }
    setBusyTaskId(null);
  };

  const handleDeleteSavedTask = async (task: DaemonOvernightTaskDto) => {
    if (!daemon.deleteOvernightTask) return;
    setBusyTaskId(task.id);
    setErrorMsg(null);
    try {
      await daemon.deleteOvernightTask(task.id);
      setTasks((prev) => prev.filter((item) => item.id !== task.id));
      setStatusMsg(copy.taskDeleted(task.title));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.deleteTaskFailed(task.title));
    }
    setBusyTaskId(null);
  };

  const handleCancelRun = async (runId: string) => {
    if (!daemon.cancelOvernightRun) return;
    setBusyRunId(runId);
    setErrorMsg(null);
    try {
      const res = await daemon.cancelOvernightRun(runId);
      setRuns((prev) => prev.map((r) => (r.id === runId ? res.run : r)));
      setStatusMsg(res.message || copy.cancellationSent);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.cancelRunFailed);
    }
    setBusyRunId(null);
  };

  const handleRetryRun = async (runId: string) => {
    if (!daemon.retryOvernightRun) return;
    setBusyRunId(runId);
    setErrorMsg(null);
    try {
      const res = await daemon.retryOvernightRun(runId);
      setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setExpandedRunLogs((prev) => ({ ...prev, [res.run.id]: true }));
      setStatusMsg(res.message || copy.retrySubmitted);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.retryFailed);
    }
    setBusyRunId(null);
  };

  const handleDeleteRun = async (runId: string) => {
    if (!daemon.deleteOvernightRun) return;
    setBusyRunId(runId);
    setErrorMsg(null);
    try {
      await daemon.deleteOvernightRun(runId);
      setRuns((prev) => prev.filter((r) => r.id !== runId));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : copy.deleteRunFailed);
    }
    setBusyRunId(null);
  };

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 仅独立工作区在窗口上监听 Escape，输入法、输入框和弹窗优先。
  useEffect(() => {
    if (!standalone) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      )
        return;
      if (isOvernightFactoryEscapeTarget(event.target)) return;
      event.preventDefault();
      void navigateToMainApp();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [navigateToMainApp, standalone]);

  const mailConfigured = isMailChannelConfigured(draft);
  const isAgentMailSelected =
    draft.mode === "imap" &&
    (draft.preset === "agent_mail" || draft.emailProvider === "agent_mail");
  const activeAgentMailEmail = (draft.agentMailAuthorizedEmail || draft.agentMailAddress).trim();
  return {
    summary: {
      tasks,
      copy,
      draft,
      handleToggleMasterEnabled,
      circuitBreakerStatus,
      activeProviderOption,
      handleSelectWorkspaceViewMode,
      mailConfigured,
      setStrategyExpanded,
      strategyExpanded,
    },
    tasks: {
      standalone,
      copy,
      tasks,
      hasActiveRuns,
      setTaskComposerOpen,
      taskComposerOpen,
      workspaceOptions,
      setTaskWorkspaceDir,
      taskWorkspaceDir,
      draft,
      taskPrompt,
      setTaskPrompt,
      setTaskAdvancedOpen,
      taskAdvancedOpen,
      taskTitle,
      setTaskTitle,
      taskProviderOverride,
      setTaskProviderOverride,
      activeProviderOption,
      providerOptions,
      taskVerifyCommand,
      setTaskVerifyCommand,
      taskSendReport,
      setTaskSendReport,
      taskAllowNoFileChanges,
      setTaskAllowNoFileChanges,
      taskAgyCompliance,
      handleOpenWaiverSettings,
      creatingTask,
      daemon,
      handleCreateTask,
      runningNow,
      handleRunNow,
      busyTaskId,
      handleRunSavedTask,
      handleDeleteSavedTask,
    },
    strategy: {
      draft,
      modelOptions,
      standalone,
      copy,
      strategyExpanded,
      setStrategyExpanded,
      activeProviderOption,
      circuitBreakerStatus,
      setDraft,
      workspaceOptions,
      liveConfiguredProviders,
      providerOptions,
      handleOpenProvidersSettings,
      agyCompliance,
      firstCompliantProvider,
      handleOpenWaiverSettings,
      resettingCircuitBreaker,
      handleResetCircuitBreaker,
      savingStrategy,
      handleSaveStrategy,
    },
    history: {
      runs,
      standalone,
      copy,
      busyRunId,
      expandedRunLogs,
      daemon,
      handleCancelRun,
      handleRetryRun,
      primaryEnvironmentId,
      navigate,
      onOpenExternalUrl,
      handleDeleteRun,
      setExpandedRunLogs,
    },
    email: {
      draft,
      emailInbox,
      runs,
      isAgentMailSelected,
      activeAgentMailEmail,
      copy,
      handleToggleEmailEnabled,
      pollingNow,
      daemonReady,
      handlePollNow,
      detectingEnv,
      loadAll,
      loading,
      mailConfigured,
      lastPollAt,
      standalone,
      workspaceViewMode,
      savingEmailPolicy,
      handleSaveEmailPolicy,
      setDraft,
      agyCompliance,
      primaryEnvironmentId,
      navigate,
      daemon,
      busyInboxId,
      handleDeleteEmailInboxRecord,
    },
    mail: {
      draft,
      userExpandedSetup,
      mailExpanded,
      setMailExpanded,
      setUserExpandedSetup,
      testResult,
      savingMail,
      handleSaveMail,
      copy,
      testingMail,
      handleTestMail,
      sendingReport,
      handleSendTestReport,
      testRecipientInput,
      handleTestRecipientChange,
      handleTestRecipientBlur,
      standalone,
      workspaceViewMode,
      mailConfigured,
      isAgentMailSelected,
      activeAgentMailEmail,
      detectingEnv,
      loadAll,
      handleCopyText,
      copiedKey,
      credentialsFile,
      setDraft,
      handleOpenHttpsUrl,
    },
    gmail: {
      daemonBaseUrl,
      draft,
      activeTutorialStep,
      completedTutorialSteps,
      copy,
      setDraft,
      disconnectingGmail,
      handleDisconnectGmail,
      handleOpenHttpsUrl,
      oauthTutorialOpen,
      setOauthTutorialOpen,
      setActiveTutorialStep,
      handleCopyText,
      copiedKey,
      startingOAuth,
      handleStartGmailOAuth,
      setCompletedTutorialSteps,
      oauthPendingUrl,
      loadAll,
    },
    agent: {
      copy,
      draft,
      activeAgentMailEmail,
      handleOpenHttpsUrl,
      handleCopyText,
      copiedKey,
      installingAgentMail,
      handleInstallAgentMail,
      loggingInAgentMail,
      handleStartAgentMailLogin,
      checkingAgentMail,
      handleCheckAgentMailStatus,
      agentMailActionDetail,
      agentMailPromptOpen,
      setAgentMailPromptOpen,
    },
    shell: {
      copy,
      workspaceViewMode,
      handleSelectWorkspaceViewMode,
      draft,
      chiefEnabled,
      navigate,
      errorMsg,
      statusMsg,
      standalone,
      lockedViewMode,
      daemonReady,
      detectingEnv,
      loadAll,
      loading,
      navigateToMainApp,
    },
  };
}
export type OvernightFactoryModel = ReturnType<typeof useOvernightFactoryModel>;
