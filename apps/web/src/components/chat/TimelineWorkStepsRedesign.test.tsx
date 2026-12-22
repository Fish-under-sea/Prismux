import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type ClientSettings,
  type OrchestrationV2ProjectedTurnItem,
  type ReasoningTranslationProvider,
} from "@prismux/core-contracts";
import {
  classifyWorkEntryActivity,
  formatDshStepGroupSummary,
  resolveWorkStepsPolicy,
  type WorkStepsPresentationPolicy,
} from "./dshWorkSteps.logic";
import * as DateTime from "effect/DateTime";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_REASONING_TRANSLATION_TARGET_LANGUAGE,
  makeReasoningTranslationCacheKey,
  sharedReasoningTranslationCache,
} from "../../prismux/reasoningTranslation";
import type { WorkLogEntry } from "../../session-logic";
import { DshDisclosureLeadingSlot, SimpleWorkEntryRow } from "./TimelineWorkEntryRow";
import { ChangedFilesCard } from "./ChangedFilesTree";
import {
  LiveWorkEntryTimelineRow,
  PrtsNeuronWorkingIcon,
  ThinkingTimelineRow,
  WorkGroupSection,
  WorkGroupToggleTimelineRow,
  WorkingTimelineRow,
} from "./TimelineWorkGroupRows";
import { PRTS_NEURON_ICON_DATA_URL, PRTS_NEURON_STATIC_DATA_URL } from "./prtsNeuronIcon";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  WorkGroupViewCtx,
  type TimelineRow,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
  type WorkGroupViewState,
} from "./timelineRowContext";

const mockReasoningTranslationState: { provider: ReasoningTranslationProvider } = {
  provider: "off",
};

vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: <T = ClientSettings,>(selector?: (settings: ClientSettings) => T) => {
    const settings: ClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      reasoningTranslationProvider: mockReasoningTranslationState.provider,
    };
    return selector ? selector(settings) : (settings as unknown as T);
  },
}));

vi.mock("gt-react", () => ({
  useGT: () => (text: string) => text,
  useLocale: () => "zh-CN",
  useMessages: () => (text: string) => text,
  msg: (text: string) => text,
  T: ({ children }: { children?: unknown }) => children ?? null,
  Var: ({ children }: { children?: unknown }) => children ?? null,
}));

vi.mock("@legendapp/list/react", () => ({
  useSyncLayout: () => () => undefined,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: unknown }) => children ?? null,
}));

vi.mock("../../state/entities", () => ({
  useThreadShell: () => null,
  useServerConfigs: () => new Map(),
}));

vi.mock("../../state/queries", () => ({
  useTurnItemDetail: () => ({ data: undefined, isPending: false, error: null }),
}));

vi.mock("../../assets/assetUrls", () => ({
  useAssetUrls: () => [],
}));

vi.mock("../../hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  useTheme: () => ({ resolvedTheme: "dark" }),
}));

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <div data-mock-markdown="1">{text}</div>,
}));

vi.mock("./CommandOutputPanel", () => ({
  useCommandOutputStreaming: () => false,
  CommandOutputPanel: () => <div data-mock-command-output="1" />,
}));

vi.mock("./TimelineToolActivityIcon", () => ({
  failedToolIconClassName: "text-destructive",
  isWideToolActivityIcon: (icon: unknown, fallbackName: string | undefined) =>
    icon === undefined && fallbackName === "prismux",
  toolIconAcceptsTint: () => true,
  ToolActivityIconView: ({ fallbackName, muted }: { fallbackName: string; muted?: boolean }) => (
    <span data-mock-tool-icon={fallbackName} data-mock-tool-muted={String(Boolean(muted))} />
  ),
}));

function makeSharedState(
  workGroupViewState?: WorkGroupViewState,
  overrides?: {
    readonly workStepsPolicy?: WorkStepsPresentationPolicy;
    readonly locale?: string;
  },
): TimelineRowSharedState {
  return {
    pendingApprovals: new Map(),
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: undefined,
    citationRequest: null,
    onReplyToResponse: undefined,
    listRef: { current: null },
    timestampFormat: "24-hour",
    routeThreadKey: "env-1:thread-1",
    threadRef: {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    },
    markdownCwd: "D:\\Fish-code\\Prismux",
    resolvedTheme: "dark",
    workspaceRoot: "D:\\Fish-code\\Prismux",
    skills: [],
    runs: [],
    activeThreadEnvironmentId: EnvironmentId.make("env-1"),
    onRevertToTurnCount: () => undefined,
    onUseArtifactTemplate: () => undefined,
    onSendAppMessage: undefined,
    onAppFullscreenChange: () => undefined,
    onRunShellCommand: undefined,
    findActive: false,
    onImageExpand: () => undefined,
    onFileOpen: () => undefined,
    onFileDownload: () => undefined,
    openPullRequest: () => undefined,
    onOpenToolDiff: () => undefined,
    onOpenTurnDiff: undefined,
    renderHtmlRender: undefined,
    turnItemSource: undefined,
    onOpenThread: () => undefined,
    workflowOpening: null,
    onForkFromRun: undefined,
    onToggleTurnFold: () => undefined,
    onToggleAttemptFold: () => undefined,
    onToggleWorkGroup: () => undefined,
    onToggleWorkEntry: () => undefined,
    onCancelWorktreeSetup: null,
    retryableWorkspacePreparationRunIds: new Set(),
    onRetryWorkspacePreparation: null,
    onWorktreeSetupWorkLocally: null,
    onOpenWorktreeSetupTerminal: null,
    workGroupViewState: workGroupViewState ?? {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
    workStepsPolicy: overrides?.workStepsPolicy ?? resolveWorkStepsPolicy("standard"),
    locale: overrides?.locale ?? "zh-CN",
    turnDisclosureResetCount: 0,
  };
}

const DEFAULT_ACTIVITY: TimelineRowActivityState = {
  isWorking: false,
  isCompacting: false,
  isRevertingCheckpoint: false,
  backgroundWorktreeSetup: null,
  awaitingUser: false,
  isPreparingWorktree: false,
  providerStartingLabel: null,
  latestRunId: null,
  liveAnswerPreview: null,
};

function countDisclosureChevrons(html: string): number {
  return html.match(/data-disclosure-chevron="true"/gu)?.length ?? 0;
}

function makeProjectedBase(id: string, startedAtIso: string, completedAtIso: string) {
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: NodeId.make(`node-${id}`),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: DateTime.makeUnsafe(startedAtIso),
    completedAt: DateTime.makeUnsafe(completedAtIso),
    updatedAt: DateTime.makeUnsafe(completedAtIso),
  };
}

describe("1:1 DSH NEXT Thinking & Command/Tool hierarchy & disclosure guarantees", () => {
  it("renders leading icon hover-swap disclosure chevron on collapsed and expanded WorkGroupToggle headers without far-right duplicate chevrons or timestamps", () => {
    const shared = makeSharedState();
    for (const expanded of [false, true]) {
      const row: Extract<TimelineRow, { kind: "work-toggle" }> = {
        kind: "work-toggle",
        id: "work-toggle:group-1",
        createdAt: "2026-11-25T08:49:00.000Z",
        groupId: "work-group:group-1",
        hiddenCount: 3,
        expanded,
        summary: "已执行命令并修改文件",
        summaryKind: "mixed",
        dshPrimaryCategory: "commands",
        hasFailure: false,
      };
      const html = renderToStaticMarkup(
        <TimelineRowCtx value={shared}>
          <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
            <WorkGroupToggleTimelineRow row={row} />
          </TimelineRowActivityCtx>
        </TimelineRowCtx>,
      );
      expect(countDisclosureChevrons(html)).toBe(1);
      expect(html).toContain('data-disclosure-leading="true"');
      expect(html).toMatch(
        /data-disclosure-leading="true"[^>]*style="color:var\(--pmx-accent-text\)"/,
      );
      expect(html).toMatch(/data-disclosure-chevron="true"[^>]*text-current/);
      expect(html).toMatch(
        /data-work-group-label="true"[^>]*data-step-accent-lead="true"[^>]*style="color:var\(--pmx-accent-text\)"/,
      );
      expect(html).toContain(`data-disclosure-state="${expanded ? "open" : "closed"}"`);
      expect(html).toContain("已执行命令并修改文件");
      expect(html.includes('data-disclosure-icon-idle="true"')).toBe(!expanded);
      expect(html.includes('data-mock-tool-icon="terminal"')).toBe(!expanded);
      if (!expanded) {
        expect(html).toContain('data-mock-tool-muted="false"');
      }
    }
  });

  it("renders strictly one leading disclosure chevron on LiveWorkEntryTimelineRow even with active shimmer overlay", () => {
    const shared = makeSharedState();
    const cmdEntry: WorkLogEntry = {
      id: "cmd-live",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Run command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "inProgress",
      command: "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command 'pwd; ls -Name'",
    };
    const row: Extract<TimelineRow, { kind: "work-live" }> = {
      kind: "work-live",
      id: "live-activity-row",
      createdAt: "2026-11-25T08:49:00.000Z",
      entry: cmdEntry,
      groupedEntries: [cmdEntry],
      groupId: "work-group:live",
      expanded: false,
      active: true,
      liveProcessDetail: true,
      dshMode: "standard",
    };
    const html = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={{ ...DEFAULT_ACTIVITY, isWorking: true }}>
          <LiveWorkEntryTimelineRow row={row} />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(countDisclosureChevrons(html)).toBe(1);
    expect(html).toContain('data-disclosure-leading="true"');
    expect(html).toContain("pwd; ls -Name");
    expect(html).not.toContain("pwsh.exe");
  });

  it("renders command execution with leading hover-swap chevron, clean header without timestamp noise, and 0.5px-bordered terminal card on expand", () => {
    const rawCmd =
      "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command 'pwd; ls -Name'";
    const item: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("cmd-1", "2026-11-25T08:49:00.000Z", "2026-11-25T08:49:00.142Z"),
      type: "command_execution",
      input: rawCmd,
      output: "Path\n----\nD:\\Fish-code\\Prismux",
      exitCode: 0,
    };
    const projectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 1,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: item.id,
      item,
    };
    const entry: WorkLogEntry = {
      id: "cmd-1",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: rawCmd,
      rawCommand: rawCmd,
      structuredPayload: item,
      projectedItem,
      toolData: { cwd: "D:\\Fish-code\\Prismux" },
    };

    const collapsedShared = makeSharedState();
    const collapsedHtml = renderToStaticMarkup(
      <TimelineRowCtx value={collapsedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(countDisclosureChevrons(collapsedHtml)).toBe(1);
    expect(collapsedHtml).toContain('data-disclosure-leading="true"');
    expect(collapsedHtml).toContain('data-disclosure-state="closed"');
    expect(collapsedHtml).toContain("pwd; ls -Name");
    expect(collapsedHtml).not.toContain("08:49");

    const expandedState: WorkGroupViewState = {
      scrollPositions: new Map(),
      expandedEntries: new Set(["cmd-1"]),
    };
    const shared = makeSharedState(expandedState);
    const html = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <WorkGroupViewCtx
            value={{
              state: expandedState,
              viewedImages: [],
              onToggleEntry: () => undefined,
              onContentReady: () => undefined,
            }}
          >
            <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
          </WorkGroupViewCtx>
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );

    expect(countDisclosureChevrons(html)).toBe(1);
    expect(html).toContain('data-disclosure-state="open"');
    expect(html).toContain("pwd; ls -Name");
    expect(html).toContain('data-step-detail-card="command_execution"');
    expect(html).toContain('data-state-dot="done"');
    expect(html).toContain("Prismux");
    expect(html).toContain('data-command-copy-button="true"');
    expect(html).toContain("pmx-step-card");
    // Exit code 0 omits noisy badge; non-zero exit renders `退出码 N` with semantic `--destructive` dot
    expect(html).not.toContain('data-exit-code-badge="true"');

    const failedItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...item,
      id: TurnItemId.make("cmd-fail-1"),
      title: "检查构建脚本与依赖",
      status: "failed",
      exitCode: 1,
    };
    const failedEntry: WorkLogEntry = {
      ...entry,
      id: "cmd-fail-1",
      tone: "error",
      toolLifecycleStatus: "failed",
      structuredPayload: failedItem,
      projectedItem: {
        ...projectedItem,
        sourceItemId: failedItem.id,
        item: failedItem,
      },
    };
    const failedHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow workEntry={failedEntry} workspaceRoot="D:\\Fish-code\\Prismux" />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(failedHtml).toContain("运行命令");
    expect(failedHtml).toContain("检查构建脚本与依赖");
    expect(failedHtml).toContain('data-exit-code-badge="true"');
    expect(failedHtml).toContain('data-exit-code-dot="true"');
    expect(failedHtml).toContain("退出码 1");
    expect(failedHtml).toContain("var(--destructive)");
  });

  it("renders dynamic_tool expanded view with DSH .ioCard IN/OUT sections and 0.5px hairline divider", () => {
    const item: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("tool-1", "2026-11-25T08:49:00.000Z", "2026-11-25T08:49:00.320Z"),
      type: "dynamic_tool",
      toolName: "mcp.inspect",
      input: { query: "status" },
      output: "healthy",
    };
    const projectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 3,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: item.id,
      item,
    };
    const entry: WorkLogEntry = {
      id: "tool-1",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Inspect",
      tone: "tool",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "completed",
      structuredPayload: item,
      projectedItem,
    };
    const expandedState: WorkGroupViewState = {
      scrollPositions: new Map(),
      expandedEntries: new Set(["tool-1"]),
    };
    const shared = makeSharedState(expandedState);
    const html = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <WorkGroupViewCtx
            value={{
              state: expandedState,
              viewedImages: [],
              onToggleEntry: () => undefined,
              onContentReady: () => undefined,
            }}
          >
            <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
          </WorkGroupViewCtx>
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(countDisclosureChevrons(html)).toBe(1);
    expect(html).toContain('data-dsh-io-card="true"');
    expect(html).toContain('data-dsh-io-section="in"');
    expect(html).toContain('data-dsh-io-divider="true"');
    expect(html).toContain('data-dsh-io-section="out"');
    expect(html).toContain(">输入<");
    expect(html).toContain(">输出<");
    expect(html).toContain("healthy");

    const enShared = makeSharedState(expandedState, { locale: "en-US" });
    const enHtml = renderToStaticMarkup(
      <TimelineRowCtx value={enShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <WorkGroupViewCtx
            value={{
              state: expandedState,
              viewedImages: [],
              onToggleEntry: () => undefined,
              onContentReady: () => undefined,
            }}
          >
            <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
          </WorkGroupViewCtx>
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(enHtml).toContain(">IN<");
    expect(enHtml).toContain(">OUT<");
  });

  it("renders file_change with strictly one leading chevron, action badge, delta counts, and frosted inline diff preview", () => {
    const item: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("edit-1", "2026-11-25T08:49:01.000Z", "2026-11-25T08:49:01.250Z"),
      type: "file_change",
      fileName: "D:\\Fish-code\\Prismux\\pelican.html",
      additions: 18,
      deletions: 4,
      diffStr: "@@ -1,2 +1,3 @@\n-old line\n+new line 1\n+new line 2",
      changes: [{ path: "D:\\Fish-code\\Prismux\\pelican.html", operation: "add" }],
    };
    const projectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 2,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: item.id,
      item,
    };
    const entry: WorkLogEntry = {
      id: "edit-1",
      createdAt: "2026-11-25T08:49:01.000Z",
      label: "Changed pelican.html",
      tone: "tool",
      itemType: "file_change",
      toolLifecycleStatus: "completed",
      changedFiles: ["D:\\Fish-code\\Prismux\\pelican.html"],
      structuredPayload: item,
      projectedItem,
    };
    const expandedState: WorkGroupViewState = {
      scrollPositions: new Map(),
      expandedEntries: new Set(["edit-1"]),
    };
    const shared = makeSharedState(expandedState);
    const html = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <WorkGroupViewCtx
            value={{
              state: expandedState,
              viewedImages: [],
              onToggleEntry: () => undefined,
              onContentReady: () => undefined,
            }}
          >
            <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
          </WorkGroupViewCtx>
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );

    expect(countDisclosureChevrons(html)).toBe(1);
    expect(html).toContain("新增");
    expect(html).toContain("pelican.html");
    expect(html).toContain("+18");
    expect(html).toContain("-4");
    expect(html).toContain("Open diff");
    expect(html).toContain('data-step-detail-card="file_change"');
    expect(html).toContain("new line 1");
    expect(html).toContain("old line");
  });

  it("renders unified glass ReasoningRow: collapsed glass capsule with single-line preview, and expanded single-pass glass card with sticky header and Plain-text/Markdown format toggle", () => {
    const item: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("reason-1", "2026-11-25T08:49:00.000Z", "2026-11-25T08:49:05.100Z"),
      type: "reasoning",
      text: "**User wants me to think and inspect pwsh**\nFull second line reasoning details.",
      streaming: false,
    };
    const projectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: item.id,
      item,
    };
    const entry: WorkLogEntry = {
      id: "reason-1",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      toolLifecycleStatus: "completed",
      detail: item.text,
      structuredPayload: item,
      projectedItem,
    };
    const shared = makeSharedState();
    const collapsedHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(countDisclosureChevrons(collapsedHtml)).toBe(1);
    expect(collapsedHtml).toContain('data-reasoning-row="true"');
    expect(collapsedHtml).toContain('data-reasoning-expanded="false"');
    expect(collapsedHtml).toContain('data-reasoning-surface="pill"');
    expect(collapsedHtml).toContain("pmx-reasoning-pill");
    expect(collapsedHtml).toContain('data-disclosure-leading="true"');
    expect(collapsedHtml).toContain('data-disclosure-icon-idle="true"');
    expect(collapsedHtml).toContain("lucide-atom");
    expect(collapsedHtml).toContain('data-disclosure-state="closed"');
    expect(collapsedHtml).toMatch(
      /data-reasoning-title="true"[^>]*data-step-accent-lead="true"[^>]*style="color:var\(--pmx-accent-text\)"[^>]*>思考</,
    );
    expect(collapsedHtml).toContain('data-reasoning-separator="true"');
    expect(collapsedHtml).toMatch(
      /data-reasoning-summary-preview="true"[^>]*text-muted-foreground\/80/,
    );
    expect(collapsedHtml).toContain("User wants me to think and inspect pwsh");
    expect(collapsedHtml).not.toContain("**User");
    expect(collapsedHtml).not.toContain('data-reasoning-body="true"');
    expect(collapsedHtml).not.toContain("08:49");

    // Live streaming reasoning shows fade mask & latest completed paragraph first line inside pill wrapper
    const liveEntry: WorkLogEntry = {
      ...entry,
      id: "reason-live",
      toolLifecycleStatus: "inProgress",
      detail: "**First step**\nDone\n\n**Second step streaming**\nStill typing",
    };
    const streamingHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={{ ...DEFAULT_ACTIVITY, isWorking: true }}>
          <SimpleWorkEntryRow workEntry={liveEntry} workspaceRoot="D:\\Fish-code\\Prismux" />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(streamingHtml).toContain("pmx-reasoning-pill");
    expect(streamingHtml).toMatch(/data-reasoning-title="true"[^>]*>正在思考/);
    expect(streamingHtml).toContain('data-streaming="true"');
    expect(streamingHtml).toContain("Second step streaming");
    expect(streamingHtml).toContain("linear-gradient(to_right,black_calc(100%-48px),transparent)");

    // Expanded reasoning: unified single-pass glass card (.pmx-step-card.pmx-reasoning-card),
    // sticky header without nested backdrop-blur, 文本模式 toggle (distinct from 查看原文) + 复制 button
    const expandedHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow
            workEntry={entry}
            workspaceRoot="D:\\Fish-code\\Prismux"
            autoExpandReasoning
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(countDisclosureChevrons(expandedHtml)).toBe(1);
    expect(expandedHtml).toContain('data-reasoning-expanded="true"');
    expect(expandedHtml).toContain('data-reasoning-surface="card"');
    expect(expandedHtml).toContain("pmx-step-card pmx-reasoning-card");
    expect(expandedHtml).toContain('data-disclosure-state="open"');
    expect(expandedHtml).toContain("sticky top-0");
    expect(expandedHtml).toContain("pmx-reasoning-header");
    expect(expandedHtml).not.toContain("backdrop-blur");
    expect(expandedHtml).toContain('data-slot="reasoning-render-mode-toggle"');
    expect(expandedHtml).toContain('data-reasoning-raw-toggle="true"');
    expect(expandedHtml).toContain('aria-pressed="false"');
    expect(expandedHtml).toContain("文本模式");
    expect(expandedHtml).toContain('data-slot="reasoning-copy"');
    expect(expandedHtml).not.toContain("查看原文");
    expect(expandedHtml).not.toContain('data-reasoning-separator="true"');
    expect(expandedHtml).not.toContain('data-reasoning-summary-preview="true"');
    expect(expandedHtml).toContain('data-reasoning-body="true"');
    expect(expandedHtml).toContain("Full second line reasoning details.");
  });

  it("renders bounded ProcessGroup drawer with strict max-height: min(400px, 50vh) and Level-2 tree indentation rail", () => {
    const shared = makeSharedState();
    const cmdEntry: WorkLogEntry = {
      id: "cmd-child",
      createdAt: "2026-11-25T08:49:02.000Z",
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: "$PSVersionTable | Format-List",
    };

    const drawerHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <WorkGroupSection
            anchorKey="work-group:cmd-child"
            groupedEntries={[cmdEntry]}
            isExpandedToolGroup
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(drawerHtml).toContain('data-work-group-depth="2"');
    expect(drawerHtml).toContain('data-process-drawer-body="true"');
    expect(drawerHtml).toContain("pmx-process-drawer-body");
    expect(drawerHtml).toContain("max-height:min(400px, 50vh)");
    expect(drawerHtml).toContain("border-l");
    expect(drawerHtml).toContain("pl-3");
    expect(drawerHtml).toMatch(
      /data-step-accent-lead="true"[^>]*style="color:var\(--pmx-accent-text\)"[^>]*>运行命令</,
    );
  });

  it("wires reasoning translation into both collapsed single-line preview and expanded ReasoningTraceContent when enabled", async () => {
    const rawDetail =
      "**Inspecting settings schema**\nChecking how client settings decode defaults.";
    const translatedDetail = "检查设置模式\n正在核对客户端设置如何解码默认值。";
    const defaultTextModelKey = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection
      ? `${DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.instanceId}:${DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model}`
      : "text_model:unconfigured";
    const cacheKey = makeReasoningTranslationCacheKey({
      provider: "text_model",
      modelKey: defaultTextModelKey,
      targetLanguage: DEFAULT_REASONING_TRANSLATION_TARGET_LANGUAGE,
      fragmentText: rawDetail,
    });
    sharedReasoningTranslationCache.set(cacheKey, translatedDetail);

    const item: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("reason-zh", "2026-11-25T08:49:00.000Z", "2026-11-25T08:49:02.400Z"),
      type: "reasoning",
      text: rawDetail,
      streaming: false,
    };
    const projectedItem: OrchestrationV2ProjectedTurnItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: item.id,
      item,
    };
    const entry: WorkLogEntry = {
      id: "reason-zh",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      toolLifecycleStatus: "completed",
      detail: rawDetail,
      structuredPayload: item,
      projectedItem,
    };
    const shared = makeSharedState();

    mockReasoningTranslationState.provider = "text_model";
    try {
      const collapsedHtml = renderToStaticMarkup(
        <TimelineRowCtx value={shared}>
          <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
            <SimpleWorkEntryRow workEntry={entry} workspaceRoot="D:\\Fish-code\\Prismux" />
          </TimelineRowActivityCtx>
        </TimelineRowCtx>,
      );
      expect(collapsedHtml).toContain('data-reasoning-summary-preview="true"');
      expect(collapsedHtml).toContain("检查设置模式");

      const expandedHtml = renderToStaticMarkup(
        <TimelineRowCtx value={shared}>
          <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
            <SimpleWorkEntryRow
              workEntry={entry}
              workspaceRoot="D:\\Fish-code\\Prismux"
              autoExpandReasoning
            />
          </TimelineRowActivityCtx>
        </TimelineRowCtx>,
      );
      expect(expandedHtml).toContain("pmx-step-card pmx-reasoning-card");
      expect(expandedHtml).not.toContain("backdrop-blur");
      expect(expandedHtml).toContain('data-slot="reasoning-translation-body"');
      expect(expandedHtml).toContain('data-slot="reasoning-translation-toolbar"');
      expect(expandedHtml).toContain('data-embedded="true"');
      expect(expandedHtml).toContain('data-slot="reasoning-translation-toggle"');
      expect(expandedHtml).toContain('data-slot="reasoning-toolbar-divider"');
      expect(expandedHtml).toContain('data-slot="reasoning-render-mode-toggle"');
      expect(expandedHtml).toContain("View original");
      expect(expandedHtml).toContain("Plain text");
      expect(expandedHtml).toContain("正在核对客户端设置如何解码默认值。");
      // Strictly one language toggle and zero duplicate header format bar
      expect(expandedHtml).not.toContain('data-reasoning-header-actions="true"');
      expect(expandedHtml.match(/View original/gu)?.length).toBe(1);
    } finally {
      mockReasoningTranslationState.provider = "off";
      sharedReasoningTranslationCache.clear();
    }
  });

  it("integrates DshSearchBlock, DshWebBlock (with renderMarkdown), AgyTodoChecklist inline, and LocalizedErrorCard across turn items and fallbacks", () => {
    // 1. file_search -> DshSearchBlock
    const searchItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("search-1", "2026-11-25T08:49:00.000Z", "2026-11-25T08:49:00.200Z"),
      type: "file_search",
      pattern: "workStepsDisplay",
      results: [
        {
          fileName: "D:\\Fish-code\\Prismux\\apps\\web\\src\\a.ts",
          line: 42,
          preview: "workStepsDisplay: 'detailed'",
        },
      ],
    };
    const searchEntry: WorkLogEntry = {
      id: "search-1",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Searched",
      tone: "tool",
      itemType: "file_search",
      toolLifecycleStatus: "completed",
      structuredPayload: searchItem,
      projectedItem: {
        position: 1,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-1"),
        sourceItemId: searchItem.id,
        item: searchItem,
      },
    };

    // 2. web_search -> DshWebBlock with renderMarkdown
    const webItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("web-1", "2026-11-25T08:49:01.000Z", "2026-11-25T08:49:01.400Z"),
      type: "web_search",
      patterns: ["Prismux liquid glass"],
      results: [
        {
          title: "Prismux Appearance Docs",
          url: "https://prismux.dev/appearance",
          snippet: "8-zone Fresnel liquid glass",
        },
      ],
    };
    const webEntry: WorkLogEntry = {
      id: "web-1",
      createdAt: "2026-11-25T08:49:01.000Z",
      label: "Web search",
      tone: "tool",
      itemType: "web_search",
      toolLifecycleStatus: "completed",
      structuredPayload: webItem,
      projectedItem: {
        position: 2,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-1"),
        sourceItemId: webItem.id,
        item: webItem,
      },
    };

    // 2b. web_search workEntry fallback with markdown answer
    const webFallbackEntry: WorkLogEntry = {
      id: "web-fallback",
      createdAt: "2026-11-25T08:49:01.500Z",
      label: "Web search",
      tone: "tool",
      itemType: "web_search",
      toolLifecycleStatus: "completed",
      toolData: {
        input: { query: "React 19 disclosure" },
        output: {
          answer: "Use **CSS grid-template-rows** for smooth reveal.",
          results: [{ title: "CSS Grid Transitions", url: "https://developer.mozilla.org" }],
        },
      },
    };

    // 3. todo_list -> AgyTodoChecklist variant="inline"
    const todoItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("todo-1", "2026-11-25T08:49:02.000Z", "2026-11-25T08:49:02.100Z"),
      type: "todo_list",
      planId: PlanId.make("plan-inline"),
      steps: [
        { id: "s1", text: "接入搜索卡片", status: "completed" },
        { id: "s2", text: "校验三套主题对比度", status: "running" },
      ],
    };
    const todoEntry: WorkLogEntry = {
      id: "todo-1",
      createdAt: "2026-11-25T08:49:02.000Z",
      label: "Todo list",
      tone: "tool",
      itemType: "todo_list",
      toolLifecycleStatus: "inProgress",
      structuredPayload: todoItem,
      projectedItem: {
        position: 3,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-1"),
        sourceItemId: todoItem.id,
        item: todoItem,
      },
    };

    // 4. Inline failed error row -> LocalizedErrorCard
    const errorItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("err-1", "2026-11-25T08:49:03.000Z", "2026-11-25T08:49:03.100Z"),
      type: "error",
      status: "failed",
      failure: {
        class: "transport_error",
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1:11434",
        retryable: true,
      },
    };
    const errorEntry: WorkLogEntry = {
      id: "err-1",
      createdAt: "2026-11-25T08:49:03.000Z",
      label: "Error",
      tone: "error",
      itemType: "error",
      toolLifecycleStatus: "failed",
      structuredPayload: errorItem,
      projectedItem: {
        position: 4,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-1"),
        sourceItemId: errorItem.id,
        item: errorItem,
      },
    };

    // 5. Failed dynamic tool -> LocalizedErrorCard inside OUT section
    const failedToolItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("tool-err", "2026-11-25T08:49:04.000Z", "2026-11-25T08:49:04.200Z"),
      type: "dynamic_tool",
      status: "failed",
      toolName: "mcp.query",
      input: { endpoint: "https://api.example.com" },
      output: "401 Unauthorized: invalid api key",
    };
    const failedToolEntry: WorkLogEntry = {
      id: "tool-err",
      createdAt: "2026-11-25T08:49:04.000Z",
      label: "MCP tool",
      tone: "error",
      itemType: "dynamic_tool",
      toolLifecycleStatus: "failed",
      structuredPayload: failedToolItem,
      projectedItem: {
        position: 5,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-1"),
        sourceItemId: failedToolItem.id,
        item: failedToolItem,
      },
    };

    // Render all under `expanded` mode (`defaultExpandLongItems: true`) so every long item defaults open inline!
    const expandedShared = makeSharedState(undefined, {
      workStepsPolicy: resolveWorkStepsPolicy("expanded"),
    });
    const renderEntry = (entry: WorkLogEntry) =>
      renderToStaticMarkup(
        <TimelineRowCtx value={expandedShared}>
          <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
            <SimpleWorkEntryRow
              workEntry={entry}
              workspaceRoot="D:\\Fish-code\\Prismux"
              autoExpandDetails
            />
          </TimelineRowActivityCtx>
        </TimelineRowCtx>,
      );

    const searchHtml = renderEntry(searchEntry);
    expect(searchHtml).toContain("已搜索");
    expect(searchHtml).toContain('data-disclosure-panel="open"');
    expect(searchHtml).toContain("grid-rows-[1fr]");
    expect(searchHtml).toContain("duration-200 ease-out motion-reduce:transition-none");
    expect(searchHtml).toContain('data-dsh-search-block="matches"');
    expect(searchHtml).toContain("apps/web/src/a.ts");

    const webHtml = renderEntry(webEntry);
    expect(webHtml).toContain("网页搜索");
    expect(webHtml).toContain('data-dsh-web-block="search"');
    expect(webHtml).toContain("Prismux Appearance Docs");

    const webFallbackHtml = renderEntry(webFallbackEntry);
    expect(webFallbackHtml).toContain('data-dsh-web-block="search"');
    expect(webFallbackHtml).toContain('data-dsh-web-answer="true"');
    expect(webFallbackHtml).toContain('data-mock-markdown="1"');

    const todoHtml = renderEntry(todoEntry);
    expect(todoHtml).toContain("任务清单");
    expect(todoHtml).toContain('data-agy-todo-checklist="inline"');
    expect(todoHtml).toContain("接入搜索卡片");
    expect(todoHtml).toContain("校验三套主题对比度");

    const errorHtml = renderEntry(errorEntry);
    expect(errorHtml).toContain('data-localized-error-card="1"');
    expect(errorHtml).toContain("网络连接中断或端点/代理不可达");
    expect(errorHtml).toContain("查看原始报错");
    expect(errorHtml).not.toContain('data-localized-error-raw="1"');

    const failedToolHtml = renderEntry(failedToolEntry);
    expect(failedToolHtml).toContain("MCP 工具");
    expect(failedToolHtml).toContain('data-localized-error-card="1"');
    expect(failedToolHtml).toContain("API 密钥或登录凭证无效（401）");
    expect(failedToolHtml).not.toContain('data-localized-error-raw="1"');

    // 3-mode theme guardrails across ALL rendered cards: zero bg-black / bg-white / text-white
    for (const html of [
      searchHtml,
      webHtml,
      webFallbackHtml,
      todoHtml,
      errorHtml,
      failedToolHtml,
    ]) {
      expect(html).not.toContain("bg-black");
      expect(html).not.toContain("bg-white");
      expect(html).not.toContain("text-white");
      expect(html).toContain("[[data-pmx-glass=&#x27;1&#x27;]_&amp;]");
    }
  });

  it("renders 1-line truncated collapsed previews in detailed mode while defaulting long items open in expanded mode", () => {
    const cmdEntry: WorkLogEntry = {
      id: "cmd-detail",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "Ran command",
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: "pnpm test:scripts",
      detail: "ok 1 - scripts pass cleanly\nok 2 - zero regressions",
    };

    const detailedShared = makeSharedState(undefined, {
      workStepsPolicy: resolveWorkStepsPolicy("detailed"),
    });
    const detailedHtml = renderToStaticMarkup(
      <TimelineRowCtx value={detailedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow workEntry={cmdEntry} workspaceRoot="D:\\Fish-code\\Prismux" />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(detailedHtml).toContain('data-disclosure-state="closed"');
    expect(detailedHtml).toContain('data-step-collapsed-preview="true"');
    expect(detailedHtml).toContain("ok 1 - scripts pass cleanly");
    expect(detailedHtml).not.toContain('data-step-detail-card="command_execution"');

    const expandedShared = makeSharedState(undefined, {
      workStepsPolicy: resolveWorkStepsPolicy("expanded"),
    });
    const expandedHtml = renderToStaticMarkup(
      <TimelineRowCtx value={expandedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow
            workEntry={cmdEntry}
            workspaceRoot="D:\\Fish-code\\Prismux"
            autoExpandDetails
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(expandedHtml).toContain('data-disclosure-state="open"');
    expect(expandedHtml).toContain('data-disclosure-panel="open"');
    expect(expandedHtml).toContain('data-step-detail-card="command_execution"');
    expect(expandedHtml).not.toContain('data-step-collapsed-preview="true"');
  });

  it("enforces dynamic var(--pmx-accent-text) on live status bar while keeping calm muted tool rows and strict semantic error/success indicators, plus renders ContextInjectionRow, SkillStepRow, and SubagentStepRow", () => {
    const shared = makeSharedState();

    // 1. Bottom DSH WorkingTimelineRow binds to var(--pmx-accent-text) with 0.5px .pmx-running-divider
    const runningHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={{ ...DEFAULT_ACTIVITY, isWorking: true }}>
          <WorkingTimelineRow
            row={{
              kind: "working",
              id: "working-dsh",
              createdAt: "2026-11-25T08:49:00.000Z",
              dshStyle: true,
              showDividerAbove: true,
            }}
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(runningHtml).toContain('data-running-status="true"');
    expect(runningHtml).toContain('data-running-status-bar="true"');
    expect(runningHtml).toContain('data-running-divider="true"');
    expect(runningHtml).toContain("pmx-running-divider");
    expect(runningHtml).toContain("var(--pmx-accent-text)");
    expect(runningHtml).not.toContain("#4ade80");
    expect(runningHtml).not.toContain("text-emerald");

    // 2. Calm ThinkingTimelineRow uses AtomIcon (no noisy hardcoded green)
    const thinkingRow: Extract<TimelineRow, { kind: "thinking" }> = {
      kind: "thinking",
      id: "thinking-live-1",
      createdAt: "2026-11-25T08:49:00.000Z",
      label: "正在思考…",
      groupId: "work-group:thinking",
      expanded: false,
    };
    const thinkingHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={{ ...DEFAULT_ACTIVITY, isWorking: true }}>
          <ThinkingTimelineRow row={thinkingRow} />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(thinkingHtml).toContain("lucide-atom");
    expect(thinkingHtml).toContain("正在思考…");

    // 3. Failed WorkGroupToggle keeps semantic text-destructive
    const failedGroupHtml = renderToStaticMarkup(
      <TimelineRowCtx value={shared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <WorkGroupToggleTimelineRow
            row={{
              kind: "work-toggle",
              id: "work-toggle:failed",
              createdAt: "2026-11-25T08:49:00.000Z",
              groupId: "work-group:failed",
              hiddenCount: 2,
              expanded: false,
              summary: "命令执行失败",
              summaryKind: "command",
              hasFailure: true,
            }}
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(failedGroupHtml).toMatch(/data-disclosure-leading="true"[^>]*text-destructive/);

    // 4. ContextInjectionRow (Fig 5) renders `上下文注入 · AGENTS.md` + 141px rounded card with `<system-reminder>`
    const expandedShared = makeSharedState(undefined, {
      workStepsPolicy: resolveWorkStepsPolicy("expanded"),
    });
    const ctxHtml = renderToStaticMarkup(
      <TimelineRowCtx value={expandedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow
            workEntry={{
              id: "ctx-row-1",
              createdAt: "2026-11-25T08:49:00.000Z",
              label: "AGENTS.md",
              tone: "info",
              sourceActivityKind: "context_injection",
              toolData: {
                sourceKind: "agent-instructions",
                label: "AGENTS.md",
                sourcePath: "AGENTS.md",
                statusLabel: "已载入",
                content: "<system-reminder>\n# Agent rules\n</system-reminder>",
              },
            }}
            workspaceRoot="D:\\Fish-code\\Prismux"
            autoExpandDetails
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(ctxHtml).toContain('data-context-injection-row="true"');
    expect(ctxHtml).toContain("上下文注入");
    expect(ctxHtml).toContain("AGENTS.md");
    expect(ctxHtml).toContain("已载入");
    expect(ctxHtml).toContain("&lt;system-reminder&gt;");
    expect(ctxHtml).toContain("pmx-context-injection-card");

    // 5. SkillStepRow renders `加载技能 · systematic-debugging` + 260px card
    const skillHtml = renderToStaticMarkup(
      <TimelineRowCtx value={expandedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow
            workEntry={{
              id: "skill-row-1",
              createdAt: "2026-11-25T08:49:01.000Z",
              label: "Skill",
              tone: "tool",
              toolTitle: "skill",
              toolLifecycleStatus: "completed",
              toolData: {
                dshToolName: "skill",
                input: { name: "systematic-debugging" },
                output: "Follow four-phase root-cause debugging.",
              },
            }}
            workspaceRoot="D:\\Fish-code\\Prismux"
            autoExpandDetails
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(skillHtml).toContain('data-skill-step-row="true"');
    expect(skillHtml).toContain("加载技能");
    expect(skillHtml).toContain("systematic-debugging");
    expect(skillHtml).toContain("pmx-skill-card");

    // 6. SubagentStepRow renders compact 24px converged row + open child thread button
    const subItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("sub-row-1", "2026-11-25T08:49:02.000Z", "2026-11-25T08:49:05.000Z"),
      type: "subagent",
      subagentId: NodeId.make("sub-node-1"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("acp"),
      providerInstanceId: "acp:dsh" as never,
      childThreadId: ThreadId.make("child-sub-1"),
      prompt: "Audit CSS tokens",
      result: "All tokens verified.",
      title: "CSS 审查子代理",
    };
    const subHtml = renderToStaticMarkup(
      <TimelineRowCtx value={expandedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow
            workEntry={{
              id: "sub-row-1",
              createdAt: "2026-11-25T08:49:02.000Z",
              label: "CSS 审查子代理",
              tone: "tool",
              itemType: "subagent",
              toolLifecycleStatus: "completed",
              structuredPayload: subItem,
              projectedItem: {
                position: 5,
                visibility: "local",
                sourceThreadId: ThreadId.make("thread-1"),
                sourceItemId: subItem.id,
                item: subItem,
              },
            }}
            workspaceRoot="D:\\Fish-code\\Prismux"
            autoExpandDetails
          />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(subHtml).toContain('data-subagent-step-row="true"');
    expect(subHtml).toContain("CSS 审查子代理");
    expect(subHtml).toContain('data-open-subthread-action="true"');
    expect(subHtml).toContain("打开子会话");
    expect(subHtml).toContain("All tokens verified.");

    // 7. Task/PR monitor notifications MUST NOT be conflated with "子智能体回执"
    const prMonitorItem: OrchestrationV2ProjectedTurnItem["item"] = {
      ...makeProjectedBase("notif-pr-1", "2026-11-25T08:50:00.000Z", "2026-11-25T08:50:01.000Z"),
      type: "notification",
      source: {
        kind: "monitor",
        pullRequest: {
          host: "github.com",
          repository: "Fish-under-sea/Prismux",
          number: 541,
          watchStartedAt: "2026-11-25T08:40:00.000Z" as never,
          headSha: "abc123" as never,
        },
      },
      outcome: "completed",
      summary: "#541: checks passed",
      title: "#541: checks passed",
      detail: "All checks passed",
    };
    const prMonitorEntry: WorkLogEntry = {
      id: "notif-pr-1",
      createdAt: "2026-11-25T08:50:00.000Z",
      label: "#541: checks passed",
      tone: "info",
      itemType: "notification",
      toolLifecycleStatus: "completed",
      structuredPayload: prMonitorItem,
      projectedItem: {
        position: 6,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-1"),
        sourceItemId: prMonitorItem.id,
        item: prMonitorItem,
      },
    };
    expect(classifyWorkEntryActivity(prMonitorEntry)).toBe("taskReceipt");
    expect(formatDshStepGroupSummary([prMonitorEntry], "zh-CN")).toBe("已收到任务回执");
    const prMonitorHtml = renderToStaticMarkup(
      <TimelineRowCtx value={expandedShared}>
        <TimelineRowActivityCtx value={DEFAULT_ACTIVITY}>
          <SimpleWorkEntryRow workEntry={prMonitorEntry} workspaceRoot="D:\\Fish-code\\Prismux" />
        </TimelineRowActivityCtx>
      </TimelineRowCtx>,
    );
    expect(prMonitorHtml).toContain("PR 监控回执");
    expect(prMonitorHtml).toContain("#541: checks passed");
    expect(prMonitorHtml).not.toContain("子智能体回执");
  });

  it("left-aligns disclosure chevron at the 16px leading column on wideIcon rows when collapsed and shrinks slot to size-4 when expanded", () => {
    const collapsedWideHtml = renderToStaticMarkup(
      <DshDisclosureLeadingSlot
        icon={<span data-prismux-wordmark="true">Ciallo～(∠・ω&lt; )⌒★</span>}
        expandable
        expanded={false}
        wideIcon
        iconClassName="mr-1.5 relative flex items-center justify-center h-4 w-auto text-primary"
      />,
    );
    expect(collapsedWideHtml).toContain('data-disclosure-wide-icon="true"');
    expect(collapsedWideHtml).toMatch(/data-disclosure-leading="true"[^>]*justify-start/);
    expect(collapsedWideHtml).toMatch(/data-disclosure-leading="true"[^>]*h-4 w-auto/);
    expect(collapsedWideHtml).toMatch(/data-disclosure-chevron="true"[^>]*inset-y-0 left-0 size-4/);
    expect(collapsedWideHtml).not.toMatch(/data-disclosure-chevron="true"[^>]*\binset-0\b/);

    const expandedWideHtml = renderToStaticMarkup(
      <DshDisclosureLeadingSlot
        icon={<span data-prismux-wordmark="true">Ciallo～(∠・ω&lt; )⌒★</span>}
        expandable
        expanded
        wideIcon
        iconClassName="mr-1.5 relative flex items-center justify-center h-4 w-auto text-primary"
      />,
    );
    expect(expandedWideHtml).not.toContain('data-disclosure-icon-idle="true"');
    expect(expandedWideHtml).toMatch(/data-disclosure-leading="true"[^>]*size-4/);
    expect(expandedWideHtml).not.toMatch(/data-disclosure-leading="true"[^>]*w-auto/);
    expect(expandedWideHtml).toMatch(/data-disclosure-chevron="true"[^>]*size-4 opacity-100/);
  });

  it("renders inline PRTS neuron icon with reduced-motion static GIF, smooth shimmer across all active states, SVG decode fallback, and preserves all Prismux working copy verbatim", () => {
    // 1. Validate both GIF data URLs are strictly inline data:image/gif;base64 with 64x64 GIF89a headers (zero external URLs)
    expect(PRTS_NEURON_ICON_DATA_URL.startsWith("data:image/gif;base64,")).toBe(true);
    expect(PRTS_NEURON_STATIC_DATA_URL.startsWith("data:image/gif;base64,")).toBe(true);
    expect(PRTS_NEURON_ICON_DATA_URL).not.toContain("http://");
    expect(PRTS_NEURON_ICON_DATA_URL).not.toContain("https://");
    expect(PRTS_NEURON_STATIC_DATA_URL).not.toContain("http://");
    expect(PRTS_NEURON_STATIC_DATA_URL).not.toContain("https://");

    const animatedBytes = Buffer.from(
      PRTS_NEURON_ICON_DATA_URL.slice("data:image/gif;base64,".length),
      "base64",
    );
    const staticBytes = Buffer.from(
      PRTS_NEURON_STATIC_DATA_URL.slice("data:image/gif;base64,".length),
      "base64",
    );
    expect(animatedBytes.subarray(0, 6).toString("ascii")).toBe("GIF89a");
    expect(animatedBytes.readUInt16LE(6)).toBe(64);
    expect(animatedBytes.readUInt16LE(8)).toBe(64);
    expect(staticBytes.subarray(0, 6).toString("ascii")).toBe("GIF89a");
    expect(staticBytes.readUInt16LE(6)).toBe(64);
    expect(staticBytes.readUInt16LE(8)).toBe(64);
    expect(staticBytes.length).toBeLessThan(4096);
    expect(staticBytes.length).toBeLessThan(animatedBytes.length);
    expect(staticBytes.at(-1)).toBe(0x3b);

    const renderWorking = (
      row: Extract<TimelineRow, { kind: "working" }>,
      options?: {
        readonly locale?: string;
        readonly omitWorkStepsPolicy?: boolean;
        readonly activity?: Partial<TimelineRowActivityState>;
      },
    ) => {
      const baseShared = makeSharedState(undefined, {
        locale: options?.locale ?? "zh-CN",
      });
      const { workStepsPolicy: _omitted, ...sharedWithoutPolicy } = baseShared;
      const shared: TimelineRowSharedState = options?.omitWorkStepsPolicy
        ? sharedWithoutPolicy
        : baseShared;
      return renderToStaticMarkup(
        <TimelineRowCtx value={shared}>
          <TimelineRowActivityCtx
            value={{ ...DEFAULT_ACTIVITY, isWorking: true, ...options?.activity }}
          >
            <WorkingTimelineRow row={row} />
          </TimelineRowActivityCtx>
        </TimelineRowCtx>,
      );
    };

    // 2. DSH zh timed working state: initial fallback phrase + timer + inline <picture> + reduced-motion <source>, smooth shimmer enabled
    const stripTags = (markup: string) => markup.replace(/<[^>]+>/g, "");
    const zhTimedHtml = renderWorking({
      kind: "working",
      id: "working-zh-timed",
      createdAt: "2026-11-25T08:49:00.000Z",
      dshStyle: true,
      showDividerAbove: true,
    });
    expect(zhTimedHtml).toContain('data-thinking-phrase="true"');
    expect(stripTags(zhTimedHtml)).toContain("正在处理，用时 ");
    expect(stripTags(zhTimedHtml)).toContain(" ···");
    expect(zhTimedHtml).not.toContain("PRTS神经元");
    expect(zhTimedHtml).not.toContain("深度求索中");
    expect(zhTimedHtml).toContain("<picture");
    expect(zhTimedHtml).toContain('media="(prefers-reduced-motion: reduce)"');
    expect(zhTimedHtml).toContain(`srcSet="${PRTS_NEURON_STATIC_DATA_URL}"`);
    expect(zhTimedHtml).toContain(`src="${PRTS_NEURON_ICON_DATA_URL}"`);
    expect(zhTimedHtml).toContain('data-prts-neuron-icon="true"');
    expect(zhTimedHtml).toContain('alt=""');
    expect(zhTimedHtml).toContain('draggable="false"');
    expect(zhTimedHtml).toContain('aria-hidden="true"');
    expect(zhTimedHtml).toContain('data-running-shimmer="true"');
    expect(zhTimedHtml).toContain("pmx-running-shimmer-track");
    expect(zhTimedHtml).toContain("pmx-running-shimmer-beam");
    expect(zhTimedHtml).not.toContain("http://");
    expect(zhTimedHtml).not.toContain("https://");
    expect(zhTimedHtml).not.toContain("#4ade80");
    expect(zhTimedHtml).not.toContain("text-emerald");

    // 3. DSH zh idle working state (no createdAt)
    const zhIdleHtml = renderWorking({
      kind: "working",
      id: "working-zh-idle",
      createdAt: null,
      dshStyle: true,
    });
    expect(zhIdleHtml).toContain('data-thinking-phrase="true"');
    expect(stripTags(zhIdleHtml)).toContain("正在处理 ···");
    expect(zhIdleHtml).toContain('data-running-shimmer="true"');
    expect(zhIdleHtml).toContain('data-prts-neuron-icon="true"');

    // 4. DSH en timed & idle working states
    const enTimedHtml = renderWorking(
      {
        kind: "working",
        id: "working-en-timed",
        createdAt: "2026-11-25T08:49:00.000Z",
        dshStyle: true,
      },
      { locale: "en-US" },
    );
    expect(stripTags(enTimedHtml)).toContain("Working, ");
    expect(stripTags(enTimedHtml)).toContain(" ···");
    expect(enTimedHtml).toContain('data-running-shimmer="true"');

    const enIdleHtml = renderWorking(
      {
        kind: "working",
        id: "working-en-idle",
        createdAt: null,
        dshStyle: true,
      },
      { locale: "en-US" },
    );
    expect(stripTags(enIdleHtml)).toContain("Working ···");
    expect(enIdleHtml).toContain('data-running-shimmer="true"');

    // 5. DSH worktree setup & compacting states keep exact copy + shimmer + PRTS icon
    const worktreeHtml = renderWorking(
      {
        kind: "working",
        id: "working-worktree",
        createdAt: "2026-11-25T08:49:00.000Z",
        dshStyle: true,
      },
      { activity: { isPreparingWorktree: true } },
    );
    expect(worktreeHtml).toContain("Setting up worktree…");
    expect(worktreeHtml).toContain('data-running-shimmer="true"');
    expect(worktreeHtml).toContain('data-prts-neuron-icon="true"');

    const compactingTimedHtml = renderWorking(
      {
        kind: "working",
        id: "working-compacting-timed",
        createdAt: "2026-11-25T08:49:00.000Z",
        dshStyle: true,
        compacting: true,
      },
      { activity: { isCompacting: true } },
    );
    expect(compactingTimedHtml).toContain("Compacting for ");
    expect(compactingTimedHtml).toContain('data-running-shimmer="true"');

    const compactingIdleHtml = renderWorking(
      {
        kind: "working",
        id: "working-compacting-idle",
        createdAt: null,
        dshStyle: true,
        compacting: true,
      },
      { activity: { isCompacting: true } },
    );
    expect(compactingIdleHtml).toContain("Compacting…");
    expect(compactingIdleHtml).toContain('data-running-shimmer="true"');

    // 6. Non-DSH fallback branch mounts PRTS icon + smooth shimmer and keeps exact initial copy
    const nonDshTimedHtml = renderWorking(
      {
        kind: "working",
        id: "working-legacy-timed",
        createdAt: "2026-11-25T08:49:00.000Z",
        dshStyle: false,
      },
      { omitWorkStepsPolicy: true, locale: "en-US" },
    );
    expect(stripTags(nonDshTimedHtml)).toContain("Working for ");
    expect(nonDshTimedHtml).toContain('data-prts-neuron-icon="true"');
    expect(nonDshTimedHtml).toContain('data-running-shimmer="true"');

    const nonDshIdleHtml = renderWorking(
      {
        kind: "working",
        id: "working-legacy-idle",
        createdAt: null,
        dshStyle: false,
      },
      { omitWorkStepsPolicy: true, locale: "en-US" },
    );
    expect(stripTags(nonDshIdleHtml)).toContain("Working...");
    expect(nonDshIdleHtml).toContain('data-prts-neuron-icon="true"');
    expect(nonDshIdleHtml).toContain('data-running-shimmer="true"');

    // 7. Decode/missing-payload fallback renders inline SVG following var(--pmx-accent-text) with zero broken <img>
    const fallbackHtml = renderToStaticMarkup(<PrtsNeuronWorkingIcon animatedSrc="" />);
    expect(fallbackHtml).toContain('data-prts-neuron-fallback="true"');
    expect(fallbackHtml).toContain("var(--pmx-accent-text)");
    expect(fallbackHtml).not.toContain("<img");

    // 8. Adaptive row height (`min-h-8 py-0.5`) supports taller custom thinking GIFs without clipping
    expect(zhTimedHtml).toContain("min-h-8");
    expect(zhTimedHtml).toContain("py-0.5");
    expect(nonDshTimedHtml).toContain("min-h-8");
    expect(nonDshTimedHtml).toContain("py-0.5");
  });

  it("renders ChangedFilesCard with unified tri-mode pmx-step-card and sticky header surfaces (no transparent dark:bg-input/20 or opaque bg-secondary)", () => {
    const html = renderToStaticMarkup(
      <ChangedFilesCard
        runId={RunId.make("run-changed-files-trimode")}
        files={[
          { path: "src/client/handlers/stream.ts", kind: "modified", additions: 60, deletions: 25 },
          { path: "test/stream.test.ts", kind: "modified", additions: 35, deletions: 16 },
        ]}
        totals={{ count: 2, additions: 95, deletions: 41 }}
        allDirectoriesExpanded={false}
        resolvedTheme="dark"
        onToggleAllDirectories={() => undefined}
        onOpenTurnDiff={() => undefined}
      />,
    );
    expect(html).toContain('data-changed-files-state="tree"');
    expect(html).toContain('data-changed-files-header=""');
    // 变更文件栏有独立的玻璃背板，不能再叠加步骤卡片底色。
    expect(html).toContain("pmx-changed-files-bar");
    expect(html).not.toContain("pmx-step-card");
    expect(html).toContain("pmx-changed-files-card");
    expect(html).toContain("pmx-changed-files-header");
    expect(html).not.toContain("dark:bg-input/20");
    expect(html).not.toContain("bg-secondary");
    expect(html).not.toContain("dark:bg-background");
    expect(html).not.toContain("text-muted-foreground/90");
    expect(html).toContain("text-foreground/80");
  });

  // Reference MessageId to verify contract import stays clean if extended later
  it("keeps MessageId contract type usable in timeline fixtures", () => {
    expect(String(MessageId.make("msg-1"))).toBe("msg-1");
  });
});
