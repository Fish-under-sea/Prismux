import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
  type ServerProvider,
  type ServerProviderState,
  type ServerSettings,
} from "@prismux/core-contracts";
import type { ModelPreferences } from "@prismux/core-contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@prismux/core-shared/keybindings";
import { formatModelSlugName, readCustomModelEntries } from "@prismux/core-shared/model";
import { resolveProjectSettings } from "@prismux/core-shared/projectSettings";
import { resolveModelPreferences } from "@prismux/core-shared/serverSettings";
import type { DraftThreadEnvMode } from "../../../composerDraftStore";
import { resolveShortcutCommand } from "../../../keybindings";
import { sortModelsForProviderInstance } from "../../../modelOrdering";
import {
  containsUuidNoise,
  formatAgentBrandName,
  resolveProviderEntryDisplayName,
} from "../../../prismux/agentBrand";
import {
  deriveProviderInstanceEntries,
  disambiguateProviderInstanceDisplayNames,
  isProviderInstancePickerReady,
  isProviderInstancePickerVisible,
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../../providerInstances";
import { isRuntimeModelDefaultAlias } from "../../../providerModels";
import { getDisplayModelName, type ModelEsque } from "../../chat/providerIconUtils";
import {
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  type SidebarThreadStatus,
} from "../../Sidebar.logic";

export interface OrcaStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const ORCA_PROJECTS_PREFS_STORAGE_KEY = "prismux.sidebar.orca-projects-prefs:v1" as const;
export const ORCA_LAST_CLONE_DIR_STORAGE_KEY = "prismux.addProject.lastCloneDir.v1" as const;
export const ORCA_LAST_CREATE_DIR_STORAGE_KEY = "prismux.addProject.lastCreateDir.v1" as const;

export type RememberedProjectParentDirKind = "clone" | "create";

function rememberedProjectParentDirStorageKey(kind: RememberedProjectParentDirKind): string {
  return kind === "clone" ? ORCA_LAST_CLONE_DIR_STORAGE_KEY : ORCA_LAST_CREATE_DIR_STORAGE_KEY;
}

function normalizeRememberedEnvKey(environmentId: string | null | undefined): string {
  const trimmed = environmentId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "__default__";
}

function readRememberedDirMap(
  key: string,
  storage: OrcaStorageLike | null,
): Record<string, string> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [entryKey, entryValue] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entryValue === "string" && entryValue.trim().length > 0) {
        result[entryKey] = entryValue.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function readRememberedProjectParentDir(
  kind: RememberedProjectParentDirKind,
  environmentId: string | null | undefined,
  storage: OrcaStorageLike | null = getDefaultStorage(),
): string | null {
  const map = readRememberedDirMap(rememberedProjectParentDirStorageKey(kind), storage);
  const envKey = normalizeRememberedEnvKey(environmentId);
  return map[envKey] ?? null;
}

export function writeRememberedProjectParentDir(
  kind: RememberedProjectParentDirKind,
  environmentId: string | null | undefined,
  directory: string,
  storage: OrcaStorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  const trimmed = directory.trim();
  if (trimmed.length === 0) return;
  const key = rememberedProjectParentDirStorageKey(kind);
  const map = readRememberedDirMap(key, storage);
  map[normalizeRememberedEnvKey(environmentId)] = trimmed;
  try {
    storage.setItem(key, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export const ORCA_ACTIVITY_GROUP_BY_VALUES = ["status", "project", "recent"] as const;
export type OrcaActivityGroupBy = (typeof ORCA_ACTIVITY_GROUP_BY_VALUES)[number];

export interface OrcaProjectsPrefs {
  readonly unreadOnly: boolean;
  readonly showChildAgents: boolean;
  readonly hideAutomationCreated: boolean;
  readonly hideCliCreated: boolean;
  readonly groupBy: OrcaActivityGroupBy;
  readonly compactMode: boolean;
  readonly showSearch: boolean;
}

export const DEFAULT_ORCA_PROJECTS_PREFS: OrcaProjectsPrefs = {
  unreadOnly: false,
  showChildAgents: false,
  hideAutomationCreated: false,
  hideCliCreated: false,
  groupBy: "status",
  compactMode: false,
  showSearch: true,
};

function getDefaultStorage(): OrcaStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isOrcaActivityGroupBy(value: unknown): value is OrcaActivityGroupBy {
  return (
    typeof value === "string" &&
    (ORCA_ACTIVITY_GROUP_BY_VALUES as readonly string[]).includes(value)
  );
}

export function normalizeOrcaProjectsPrefs(raw: unknown): OrcaProjectsPrefs {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_ORCA_PROJECTS_PREFS;
  }
  const record = raw as Record<string, unknown>;
  return {
    unreadOnly:
      typeof record.unreadOnly === "boolean"
        ? record.unreadOnly
        : DEFAULT_ORCA_PROJECTS_PREFS.unreadOnly,
    showChildAgents:
      typeof record.showChildAgents === "boolean"
        ? record.showChildAgents
        : DEFAULT_ORCA_PROJECTS_PREFS.showChildAgents,
    hideAutomationCreated:
      typeof record.hideAutomationCreated === "boolean"
        ? record.hideAutomationCreated
        : DEFAULT_ORCA_PROJECTS_PREFS.hideAutomationCreated,
    hideCliCreated:
      typeof record.hideCliCreated === "boolean"
        ? record.hideCliCreated
        : DEFAULT_ORCA_PROJECTS_PREFS.hideCliCreated,
    groupBy: isOrcaActivityGroupBy(record.groupBy)
      ? record.groupBy
      : DEFAULT_ORCA_PROJECTS_PREFS.groupBy,
    compactMode:
      typeof record.compactMode === "boolean"
        ? record.compactMode
        : DEFAULT_ORCA_PROJECTS_PREFS.compactMode,
    showSearch:
      typeof record.showSearch === "boolean"
        ? record.showSearch
        : DEFAULT_ORCA_PROJECTS_PREFS.showSearch,
  };
}

export function readOrcaProjectsPrefs(
  storage: OrcaStorageLike | null = getDefaultStorage(),
): OrcaProjectsPrefs {
  if (!storage) return DEFAULT_ORCA_PROJECTS_PREFS;
  try {
    const raw = storage.getItem(ORCA_PROJECTS_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_ORCA_PROJECTS_PREFS;
    return normalizeOrcaProjectsPrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_ORCA_PROJECTS_PREFS;
  }
}

export function writeOrcaProjectsPrefs(
  prefs: OrcaProjectsPrefs,
  storage: OrcaStorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(ORCA_PROJECTS_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

/**
 * Counts active restricting filters for the `SlidersHorizontal` options button badge
 * (matches stablyai/orca `activity-thread-options-menu.tsx`).
 */
export function countActiveOrcaFilters(prefs: OrcaProjectsPrefs): number {
  return (
    (prefs.unreadOnly ? 1 : 0) +
    (prefs.hideAutomationCreated ? 1 : 0) +
    (prefs.hideCliCreated ? 1 : 0)
  );
}

// ---------------------------------------------------------------------------
// Global shortcut matchers (Ctrl+Shift+H, Ctrl+N, Ctrl+Enter)
// ---------------------------------------------------------------------------

export interface ShortcutKeyEventLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    readonly tagName?: string;
    readonly isContentEditable?: boolean;
    readonly getAttribute?: (name: string) => string | null;
    readonly closest?: (selector: string) => Element | null;
  };
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable === true || el.getAttribute?.("contenteditable") === "true") {
    return true;
  }
  if (el.closest?.("[data-terminal-owner], [contenteditable='true'], [role='textbox']")) {
    return true;
  }
  return false;
}

function isMacOSPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Matches the active keybinding for `sidebar.collapseAllProjects`
 * (defaults to `Ctrl+Shift+H` on Windows/Linux and `Cmd+Shift+H` on macOS).
 */
export function matchCollapseAllProjectsShortcut(
  event: ShortcutKeyEventLike,
  platform = typeof navigator !== "undefined" ? navigator.platform : "Win32",
  keybindings: ResolvedKeybindingsConfig = DEFAULT_RESOLVED_KEYBINDINGS,
): boolean {
  if (event.defaultPrevented || event.repeat) return false;
  return (
    resolveShortcutCommand(event, keybindings, {
      platform,
      context: { terminalFocus: false, previewFocus: false },
    }) === "sidebar.collapseAllProjects"
  );
}

/**
 * Matches the active keybinding for `workspace.new` to open the Create Workspace dialog
 * (defaults to `Ctrl+Shift+W` on Windows/Linux and `Cmd+Shift+W` on macOS).
 * Note: `chat.new` (`Ctrl+N`) is intentionally NOT intercepted here so it creates a new
 * session directly inside the active project and workspace.
 */
export function matchCreateWorkspaceShortcut(
  event: ShortcutKeyEventLike,
  platform = typeof navigator !== "undefined" ? navigator.platform : "Win32",
  keybindings: ResolvedKeybindingsConfig = DEFAULT_RESOLVED_KEYBINDINGS,
): boolean {
  if (event.defaultPrevented || event.repeat) return false;
  return (
    resolveShortcutCommand(event, keybindings, {
      platform,
      context: { terminalFocus: false, previewFocus: false },
    }) === "workspace.new"
  );
}

/**
 * Matches `Ctrl+Enter` (or `Cmd+Enter` on macOS) to submit the Create Workspace dialog.
 */
export function matchDialogSubmitShortcut(
  event: ShortcutKeyEventLike,
  platform = typeof navigator !== "undefined" ? navigator.platform : "Win32",
): boolean {
  if (event.defaultPrevented || event.repeat) return false;
  if (event.altKey || event.key !== "Enter") return false;
  if (isMacOSPlatform(platform)) {
    return event.metaKey || event.ctrlKey;
  }
  return event.ctrlKey && !event.metaKey;
}

export interface OrcaSidebarShortcutEventLike extends ShortcutKeyEventLike {
  readonly target: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?: () => void;
}

export interface OrcaSidebarShortcutHandlerOptions {
  readonly isCommandPaletteOpen: () => boolean;
  readonly isModelPickerOpen: () => boolean;
  readonly onToggleCollapseAllProjects: () => void;
  readonly onOpenCreateWorkspace: () => void;
  readonly getKeybindings?: () => ResolvedKeybindingsConfig;
  readonly platform?: string;
}

function isInsideTerminalOrModalDialog(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { readonly closest?: (selector: string) => Element | null };
  return Boolean(
    el.closest?.(
      '[data-terminal-owner], [data-keybinding-capture], [role="dialog"], [role="alertdialog"]',
    ),
  );
}

function isMainComposerEditorTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    readonly getAttribute?: (name: string) => string | null;
    readonly closest?: (selector: string) => Element | null;
  };
  if (el.getAttribute?.("data-testid") === "composer-editor") {
    return true;
  }
  return Boolean(el.closest?.('[data-testid="composer-editor"]'));
}

/**
 * Capture-phase keydown handler for Orca sidebar global shortcuts (`Ctrl+Shift+H` & `Ctrl+N`).
 * Returns `true` when consumed (preempting bubble-phase global commands like `chat.new` that
 * otherwise open the command palette) and `false` to let other scopes proceed untouched.
 *
 * Yields whenever a terminal, modal dialog, command palette, model picker, or form input is focused,
 * while permitting `Ctrl+N` / `Ctrl+Shift+H` from the auto-focused main chat composer (matching
 * Prismux's own `mod+n` `!terminalFocus` ergonomics so the chat composer never leaks `Ctrl+N`
 * down to T3's `chat.new` command-dialog).
 */
export function createOrcaSidebarShortcutHandler(
  options: OrcaSidebarShortcutHandlerOptions,
): (event: OrcaSidebarShortcutEventLike) => boolean {
  return (event) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      options.isCommandPaletteOpen() ||
      options.isModelPickerOpen() ||
      isInsideTerminalOrModalDialog(event.target)
    ) {
      return false;
    }
    if (isEditableKeyboardTarget(event.target) && !isMainComposerEditorTarget(event.target)) {
      return false;
    }
    const keybindings = options.getKeybindings?.() ?? DEFAULT_RESOLVED_KEYBINDINGS;
    if (matchCollapseAllProjectsShortcut(event, options.platform, keybindings)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      options.onToggleCollapseAllProjects();
      return true;
    }
    if (matchCreateWorkspaceShortcut(event, options.platform, keybindings)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      options.onOpenCreateWorkspace();
      return true;
    }
    return false;
  };
}

export function areAllProjectsCollapsed(
  folders: ReadonlyArray<{ readonly collapsed: boolean }>,
): boolean {
  return folders.length > 0 && folders.every((folder) => folder.collapsed);
}

/**
 * Computes the next expanded target for `Ctrl+Shift+H` / `↕` toggle:
 * if any folder is currently expanded -> collapse all (`false`);
 * if all folders are currently collapsed -> expand all (`true`).
 */
export function computeCollapseAllProjectsNextExpanded(
  folders: ReadonlyArray<{ readonly collapsed: boolean }>,
): boolean {
  const hasExpanded = folders.some((folder) => !folder.collapsed);
  return !hasExpanded;
}

// ---------------------------------------------------------------------------
// Thread provenance, activity classification, filtering & grouping
// ---------------------------------------------------------------------------

export type OrcaThreadProvenanceInput = Pick<
  EnvironmentThreadShell,
  "title" | "branch" | "lineage" | "delegatedFrom" | "linkOrigin"
> & {
  readonly source?: {
    readonly createdBy?: string | null;
    readonly creationSource?: string | null;
  } | null;
};

export function isSubagentThread(
  thread: Pick<OrcaThreadProvenanceInput, "lineage" | "delegatedFrom">,
): boolean {
  return thread.lineage?.relationshipToParent === "subagent" || thread.delegatedFrom != null;
}

export function isAutomationCreatedThread(thread: OrcaThreadProvenanceInput): boolean {
  if (
    thread.source?.creationSource === "server" ||
    thread.source?.createdBy === "system" ||
    thread.source?.createdBy === "agent"
  ) {
    return true;
  }
  if (
    typeof thread.branch === "string" &&
    /^(?:automation|scheduled|factory|cron)\//i.test(thread.branch)
  ) {
    return true;
  }
  return /^(?:\[?(?:automation|scheduled|cron|factory)\]?[:\s]|#factory\b)/i.test(thread.title);
}

export function isCliCreatedThread(thread: OrcaThreadProvenanceInput): boolean {
  if (
    thread.source?.creationSource === "mcp" ||
    thread.source?.creationSource === "provider" ||
    thread.linkOrigin != null
  ) {
    return true;
  }
  return /^\[?cli\]?[:\s]/i.test(thread.title);
}

export type OrcaActivityStatusBucket = "attention" | "working" | "unread" | "failed" | "completed";

export const ORCA_ACTIVITY_STATUS_ORDER: readonly OrcaActivityStatusBucket[] = [
  "attention",
  "working",
  "unread",
  "failed",
  "completed",
];

const ATTENTION_ROW_STATUSES = new Set<SidebarThreadStatus>(["approval", "input", "request"]);

export interface OrcaActivityItem {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly rowStatus: SidebarThreadStatus;
  readonly bucket: OrcaActivityStatusBucket;
  readonly isUnread: boolean;
  readonly isSubagent: boolean;
  readonly isAutomationCreated: boolean;
  readonly isCliCreated: boolean;
  readonly isCompleted: boolean;
  readonly projectKey: string;
  readonly projectName: string;
  readonly providerId: string;
  readonly providerLabel: string;
  readonly activityTimestamp: string;
  readonly activityTimestampMs: number;
}

export function resolveThreadActivityIso(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "updatedAt" | "createdAt">,
): string {
  return thread.latestRun?.completedAt ?? thread.updatedAt ?? thread.createdAt;
}

export function isThreadVisitedAfter(
  lastVisitedAt: string | null | undefined,
  referenceIso: string | null | undefined,
): boolean {
  if (!lastVisitedAt || !referenceIso) return false;
  const visitedMs = Date.parse(lastVisitedAt);
  const referenceMs = Date.parse(referenceIso);
  if (!Number.isFinite(visitedMs) || !Number.isFinite(referenceMs)) return false;
  return visitedMs >= referenceMs;
}

export function buildOrcaActivityItem(input: {
  readonly thread: EnvironmentThreadShell;
  readonly localLastVisitedAt?: string | null | undefined;
  readonly projectName: string;
  readonly providerLabel: string;
  readonly providerDriverKind?: string | null | undefined;
}): OrcaActivityItem {
  const { thread, localLastVisitedAt, projectName, providerLabel, providerDriverKind } = input;
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const lastVisitedAt = resolveThreadLastVisitedAt(
    thread.lastVisitedAt,
    localLastVisitedAt ?? undefined,
  );
  const effectiveThread = { ...thread, lastVisitedAt };
  const rowStatus = resolveSidebarRowStatus(effectiveThread);
  const activityTimestamp = resolveThreadActivityIso(thread);
  const activityTimestampMs = Number.isFinite(Date.parse(activityTimestamp))
    ? Date.parse(activityTimestamp)
    : 0;

  const isAttention = ATTENTION_ROW_STATUSES.has(rowStatus);
  const hasUnreadReady = rowStatus === "ready" && hasUnseenCompletion(effectiveThread);
  const hasUnreadAttention = isAttention && !isThreadVisitedAfter(lastVisitedAt, activityTimestamp);
  const isUnread = hasUnreadReady || hasUnreadAttention;

  let bucket: OrcaActivityStatusBucket;
  if (isAttention) {
    bucket = "attention";
  } else if (rowStatus === "working") {
    bucket = "working";
  } else if (rowStatus === "failed") {
    bucket = "failed";
  } else if (hasUnreadReady) {
    bucket = "unread";
  } else {
    bucket = "completed";
  }

  const isCompleted =
    bucket === "completed" ||
    (bucket === "unread" && thread.settledOverride !== "settled") ||
    thread.settledOverride === "settled";

  return {
    key,
    thread,
    rowStatus,
    bucket,
    isUnread,
    isSubagent: isSubagentThread(thread),
    isAutomationCreated: isAutomationCreatedThread(thread),
    isCliCreated: isCliCreatedThread(thread),
    isCompleted,
    projectKey: `${thread.environmentId}:${thread.projectId}`,
    projectName,
    providerId:
      providerDriverKind ?? thread.modelSelection?.instanceId ?? thread.providerInstanceId,
    providerLabel,
    activityTimestamp,
    activityTimestampMs,
  };
}

export type OrcaActivityBadgeTone = "attention" | "working" | "unread" | "idle";

export interface OrcaActivityBadgeSummary {
  readonly attentionCount: number;
  readonly workingCount: number;
  readonly unreadCount: number;
  readonly completedCount: number;
  readonly displayCount: number;
  readonly tone: OrcaActivityBadgeTone;
}

/**
 * Computes Orca's `SidebarActivityBadge` (`🔔•N`) summary from live activity items.
 * Prioritizes pending approvals/inputs -> active working agents -> unread completions -> 0 (idle).
 */
export function summarizeOrcaActivityBadge(
  items: ReadonlyArray<Pick<OrcaActivityItem, "bucket" | "isUnread" | "isCompleted">>,
): OrcaActivityBadgeSummary {
  let attentionCount = 0;
  let workingCount = 0;
  let unreadCount = 0;
  let completedCount = 0;

  for (const item of items) {
    if (item.bucket === "attention") attentionCount += 1;
    if (item.bucket === "working") workingCount += 1;
    if (item.isUnread) unreadCount += 1;
    if (item.isCompleted) completedCount += 1;
  }

  if (attentionCount > 0) {
    return {
      attentionCount,
      workingCount,
      unreadCount,
      completedCount,
      displayCount: attentionCount,
      tone: "attention",
    };
  }
  if (workingCount > 0) {
    return {
      attentionCount,
      workingCount,
      unreadCount,
      completedCount,
      displayCount: workingCount,
      tone: "working",
    };
  }
  if (unreadCount > 0) {
    return {
      attentionCount,
      workingCount,
      unreadCount,
      completedCount,
      displayCount: unreadCount,
      tone: "unread",
    };
  }
  return {
    attentionCount: 0,
    workingCount: 0,
    unreadCount: 0,
    completedCount,
    displayCount: 0,
    tone: "idle",
  };
}

export function filterOrcaActivityItems(
  items: ReadonlyArray<OrcaActivityItem>,
  prefs: Pick<
    OrcaProjectsPrefs,
    "unreadOnly" | "showChildAgents" | "hideAutomationCreated" | "hideCliCreated"
  >,
  searchQuery = "",
): OrcaActivityItem[] {
  const trimmedQuery = searchQuery.trim().toLowerCase();
  return items.filter((item) => {
    if (item.thread.archivedAt !== null || item.thread.deletedAt !== null) {
      return false;
    }
    if (!prefs.showChildAgents && item.isSubagent) {
      return false;
    }
    if (prefs.hideAutomationCreated && item.isAutomationCreated) {
      return false;
    }
    if (prefs.hideCliCreated && item.isCliCreated) {
      return false;
    }
    if (prefs.unreadOnly && !item.isUnread) {
      return false;
    }
    if (trimmedQuery.length > 0) {
      const haystack = [
        item.thread.title,
        item.projectName,
        item.thread.branch ?? "",
        item.providerLabel,
        item.bucket,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(trimmedQuery)) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Applies persisted Orca sidebar filter toggles (`unreadOnly`, `hideAutomationCreated`,
 * `hideCliCreated`) directly to the main Projects tree threads as well.
 */
export function filterSidebarProjectThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  prefs: Pick<
    OrcaProjectsPrefs,
    "unreadOnly" | "showChildAgents" | "hideAutomationCreated" | "hideCliCreated"
  >,
  localLastVisitedAtById: Readonly<Record<string, string | undefined>>,
): EnvironmentThreadShell[] {
  return threads.filter((thread) => {
    if (prefs.hideAutomationCreated && isAutomationCreatedThread(thread)) {
      return false;
    }
    if (prefs.hideCliCreated && isCliCreatedThread(thread)) {
      return false;
    }
    if (prefs.unreadOnly) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[key],
      );
      const effectiveThread = { ...thread, lastVisitedAt };
      const status = resolveSidebarRowStatus(effectiveThread);
      const isAttention = ATTENTION_ROW_STATUSES.has(status);
      const activityIso = resolveThreadActivityIso(thread);
      const isUnread =
        (status === "ready" && hasUnseenCompletion(effectiveThread)) ||
        (isAttention && !isThreadVisitedAfter(lastVisitedAt, activityIso));
      if (!isUnread) return false;
    }
    return true;
  });
}

export interface OrcaActivityGroup {
  readonly key: string;
  readonly label: string;
  readonly bucket?: OrcaActivityStatusBucket;
  readonly items: readonly OrcaActivityItem[];
}

export interface OrcaActivityGroupLabels {
  readonly statusLabels: Readonly<Record<OrcaActivityStatusBucket, string>>;
  readonly noProjectLabel: string;
  readonly recentLabel: string;
}

export function groupOrcaActivityItems(
  items: ReadonlyArray<OrcaActivityItem>,
  groupBy: OrcaActivityGroupBy,
  labels: OrcaActivityGroupLabels,
): OrcaActivityGroup[] {
  if (items.length === 0) return [];

  const sortedByRecency = [...items].toSorted(
    (left, right) => right.activityTimestampMs - left.activityTimestampMs,
  );

  if (groupBy === "recent") {
    return [
      {
        key: "recent",
        label: labels.recentLabel,
        items: sortedByRecency,
      },
    ];
  }

  if (groupBy === "status") {
    const byBucket = new Map<OrcaActivityStatusBucket, OrcaActivityItem[]>();
    for (const item of sortedByRecency) {
      const list = byBucket.get(item.bucket);
      if (list) {
        list.push(item);
      } else {
        byBucket.set(item.bucket, [item]);
      }
    }
    const groups: OrcaActivityGroup[] = [];
    for (const bucket of ORCA_ACTIVITY_STATUS_ORDER) {
      const bucketItems = byBucket.get(bucket);
      if (bucketItems && bucketItems.length > 0) {
        groups.push({
          key: `status:${bucket}`,
          label: labels.statusLabels[bucket],
          bucket,
          items: bucketItems,
        });
      }
    }
    return groups;
  }

  // groupBy === "project"
  const byProject = new Map<string, { label: string; items: OrcaActivityItem[] }>();
  for (const item of sortedByRecency) {
    const existing = byProject.get(item.projectKey);
    if (existing) {
      existing.items.push(item);
    } else {
      byProject.set(item.projectKey, {
        label: item.projectName || labels.noProjectLabel,
        items: [item],
      });
    }
  }
  return [...byProject.entries()].map(([projectKey, group]) => ({
    key: `project:${projectKey}`,
    label: group.label,
    items: group.items,
  }));
}

// ---------------------------------------------------------------------------
// Add Project: Clone URL & New Project validation
// ---------------------------------------------------------------------------

export type GitCloneUrlValidationResult =
  | { readonly ok: true; readonly normalizedUrl: string; readonly folderName: string }
  | { readonly ok: false; readonly reason: "empty" | "invalid" };

const SHORTHAND_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SCP_SSH_PATTERN = /^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/;

export function inferRepoFolderNameFromUrl(url: string): string {
  const cleaned = url.trim().replace(/[\\/]+$/, "");
  const lastSegment = cleaned.split(/[/:]/).filter(Boolean).at(-1) ?? "";
  const withoutGit = lastSegment.replace(/\.git$/i, "");
  return withoutGit.replace(/[^A-Za-z0-9._-]+/g, "-") || "repository";
}

export function validateAndNormalizeGitCloneUrl(rawInput: string): GitCloneUrlValidationResult {
  const trimmed = rawInput
    .trim()
    .replace(/^git\s+clone\s+/i, "")
    .trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }

  if (SHORTHAND_REPO_PATTERN.test(trimmed)) {
    const cleanShorthand = trimmed.replace(/\.git$/i, "");
    const normalizedUrl = `https://github.com/${cleanShorthand}.git`;
    return {
      ok: true,
      normalizedUrl,
      folderName: inferRepoFolderNameFromUrl(normalizedUrl),
    };
  }

  if (SCP_SSH_PATTERN.test(trimmed)) {
    return {
      ok: true,
      normalizedUrl: trimmed,
      folderName: inferRepoFolderNameFromUrl(trimmed),
    };
  }

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (
      protocol !== "https:" &&
      protocol !== "http:" &&
      protocol !== "ssh:" &&
      protocol !== "git:"
    ) {
      return { ok: false, reason: "invalid" };
    }
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    if (!parsed.hostname || pathParts.length === 0) {
      return { ok: false, reason: "invalid" };
    }
    return {
      ok: true,
      normalizedUrl: trimmed,
      folderName: inferRepoFolderNameFromUrl(trimmed),
    };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export type NewProjectNameValidationResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: "empty" | "invalid" };

export function validateNewProjectName(rawName: string): NewProjectNameValidationResult {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    /[\\/:*?"<>|]/.test(trimmed)
  ) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, name: trimmed };
}

// ---------------------------------------------------------------------------
// Create Workspace Dialog (`Ctrl+N`) payload builder & Emoji picker defaults
// ---------------------------------------------------------------------------

export const NO_PROJECT_SELECTION_VALUE = "__prismux_no_project__" as const;
export const DEFAULT_AGENT_SELECTION_VALUE = "__prismux_default_agent__" as const;

export interface OrcaWorkspaceAgentOption {
  readonly id: string;
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly model: string;
  readonly displayName: string;
  readonly hasCustomDisplayName?: boolean | undefined;
  readonly modelLabel: string;
  readonly online: boolean;
  readonly status?: ServerProviderState | undefined;
  readonly statusMessage?: string | null | undefined;
  readonly accentColor?: string | undefined;
  readonly showInstanceBadge?: boolean | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly acpCommandPath?: string | undefined;
}

export interface WorkspaceAgentSelectionCatalog {
  readonly options: readonly OrcaWorkspaceAgentOption[];
  readonly effectiveDefaultAgent: OrcaWorkspaceAgentOption | null;
}

export interface BuildWorkspaceAgentOptionsInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ServerSettings | null | undefined;
  readonly legacyModelPreferences?: Partial<ModelPreferences> | undefined;
  readonly projectId?: ProjectId | null | undefined;
}

function readEntryCustomModels(
  entry: ProviderInstanceEntry,
  settings: ServerSettings | null | undefined,
): ReadonlyArray<ModelEsque & { readonly isCustom: true }> {
  if (entry.driverKind === "antigravity") return [];
  if (!settings) {
    return entry.models
      .filter((model) => model.isCustom)
      .map((model) => ({
        slug: model.slug,
        name: model.name,
        ...(model.subProvider ? { subProvider: model.subProvider } : {}),
        ...(model.aliases ? { aliases: model.aliases } : {}),
        ...(model.isDefault ? { isDefault: true } : {}),
        ...(model.isLegacy ? { isLegacy: true } : {}),
        isCustom: true as const,
      }));
  }
  const instance = settings.providerInstances?.[entry.instanceId];
  const config = instance?.config;
  if (config === null || typeof config !== "object") return [];
  const raw = (config as Record<string, unknown>).customModels;
  if (!Array.isArray(raw)) return [];
  return readCustomModelEntries(raw).map((custom) => ({
    slug: custom.slug,
    name: custom.name,
    isCustom: true as const,
  }));
}

function matchModelBySlugOrAlias<T extends ModelEsque>(
  models: ReadonlyArray<T>,
  driverKind: ProviderDriverKind,
  targetSlug: string,
): T | undefined {
  if (driverKind === "antigravity" && targetSlug === ANTIGRAVITY_DEFAULT_MODEL) {
    return (
      models.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      models.find((model) => model.isDefault)
    );
  }
  return (
    models.find((model) => model.slug === targetSlug) ??
    models.find((model) => model.aliases?.includes(targetSlug))
  );
}

/**
 * Resolves the preferred/default model for a provider instance in the Create Workspace dialog,
 * aligned with `ModelPickerContent` and `/settings/providers` (`providerModelPreferences`,
 * `defaultModelSelection`, `favorites`, `isDefault`, and Antigravity default-alias handling).
 */
export function resolvePreferredModelForWorkspaceAgent(input: {
  readonly entry: ProviderInstanceEntry;
  readonly settings?: ServerSettings | null | undefined;
  readonly legacyModelPreferences?: Partial<ModelPreferences> | undefined;
  readonly preferredModelSelection?: ModelSelection | null | undefined;
}): { readonly slug: string; readonly label: string } {
  const { entry, settings, legacyModelPreferences, preferredModelSelection } = input;
  const preferences = settings
    ? resolveModelPreferences(settings, legacyModelPreferences)
    : {
        favorites: legacyModelPreferences?.favorites ?? [],
        providerModelPreferences: legacyModelPreferences?.providerModelPreferences ?? {},
      };
  const instancePrefs = preferences.providerModelPreferences[entry.instanceId];
  const hiddenSet = new Set(instancePrefs?.hiddenModels ?? []);
  const modelOrder = instancePrefs?.modelOrder ?? [];
  const favoriteSlugs = new Set(
    preferences.favorites
      .filter((favorite) => favorite.provider === entry.instanceId)
      .map((favorite) => favorite.model),
  );

  type CandidateModel = ModelEsque & { readonly isCustom: boolean };
  const builtInModels: CandidateModel[] = entry.models
    .filter((model) => !model.isCustom)
    .map((model) => ({
      slug: model.slug,
      name: model.name,
      ...(model.subProvider ? { subProvider: model.subProvider } : {}),
      ...(model.aliases ? { aliases: model.aliases } : {}),
      ...(model.isDefault ? { isDefault: true } : {}),
      ...(model.isLegacy ? { isLegacy: true } : {}),
      isCustom: false,
    }));
  const seen = new Set(builtInModels.map((model) => model.slug));
  const combined: CandidateModel[] = [...builtInModels];
  for (const custom of readEntryCustomModels(entry, settings)) {
    if (seen.has(custom.slug)) continue;
    seen.add(custom.slug);
    combined.push(custom);
  }

  const visibleRaw = combined.filter((model) => {
    if (entry.driverKind === "antigravity" && model.slug === ANTIGRAVITY_DEFAULT_MODEL) {
      return false;
    }
    return model.isCustom || !hiddenSet.has(model.slug);
  });

  const orderedVisible = sortModelsForProviderInstance(visibleRaw, { modelOrder });

  let picked: CandidateModel | undefined;

  if (
    preferredModelSelection &&
    preferredModelSelection.instanceId === entry.instanceId &&
    preferredModelSelection.model.trim().length > 0
  ) {
    picked = matchModelBySlugOrAlias(
      orderedVisible,
      entry.driverKind,
      preferredModelSelection.model.trim(),
    );
  }

  if (!picked && modelOrder.length > 0) {
    for (const orderedSlug of modelOrder) {
      const matched = orderedVisible.find((model) => model.slug === orderedSlug);
      if (matched) {
        picked = matched;
        break;
      }
    }
  }

  if (!picked && entry.driverKind === "antigravity") {
    picked = orderedVisible.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL));
  }

  if (!picked) {
    picked =
      orderedVisible.find((model) => model.isDefault && !model.isCustom) ??
      orderedVisible.find((model) => model.isDefault);
  }

  if (!picked && favoriteSlugs.size > 0) {
    picked = orderedVisible.find((model) => favoriteSlugs.has(model.slug));
  }

  if (!picked) {
    picked =
      orderedVisible.find((model) => !model.isCustom && !model.isLegacy) ??
      orderedVisible.find((model) => !model.isLegacy) ??
      orderedVisible[0];
  }

  if (picked) {
    return {
      slug: picked.slug,
      label: getDisplayModelName(picked),
    };
  }

  const fallbackSlug = DEFAULT_MODEL_BY_PROVIDER[entry.driverKind] ?? "";
  if (!fallbackSlug || isRuntimeModelDefaultAlias(entry.driverKind, fallbackSlug)) {
    return { slug: "", label: "" };
  }
  return {
    slug: fallbackSlug,
    label: formatModelSlugName(fallbackSlug) || fallbackSlug,
  };
}

function resolveWorkspaceEntryDisplayName(entry: ProviderInstanceEntry): string {
  const resolved = resolveProviderEntryDisplayName(entry);
  if (
    entry.driverKind === "acpRegistry" &&
    !entry.hasCustomDisplayName &&
    (resolved.trim().length === 0 ||
      resolved.trim().toLowerCase() === "acp" ||
      resolved.trim().toLowerCase() === "acp registry")
  ) {
    const brandHint = entry.acpRegistryAgentId || entry.acpCommandPath || entry.instanceId;
    if (brandHint) {
      return formatAgentBrandName(brandHint, entry.displayName);
    }
  }
  return resolved;
}

export function resolveWorkspaceAgentDisplayLabel(agent: OrcaWorkspaceAgentOption): string {
  const trimmed = agent.displayName.trim();
  if (trimmed.length > 0 && !containsUuidNoise(trimmed)) {
    return trimmed;
  }
  const brandHint =
    agent.driverKind === "acpRegistry"
      ? (agent.acpRegistryAgentId ?? agent.acpCommandPath ?? agent.providerInstanceId)
      : agent.driverKind;
  return formatAgentBrandName(brandHint, agent.displayName);
}

/**
 * Builds the 1:1 synced workspace agent dropdown catalog from live server providers and
 * `/settings/providers` configuration (`providerOrder`, `isProviderInstancePickerVisible`,
 * `disambiguateProviderInstanceDisplayNames`, `shouldShowInstanceBadge`,
 * `isProviderInstancePickerReady`, `providerModelPreferences`, and `defaultModelSelection`).
 */
export function buildWorkspaceAgentOptions(
  input: BuildWorkspaceAgentOptionsInput,
): WorkspaceAgentSelectionCatalog {
  const { providers, settings, legacyModelPreferences, projectId = null } = input;
  const effectiveSettings = settings ? resolveProjectSettings(settings, projectId).settings : null;

  const allEntries = effectiveSettings
    ? providerInstanceEntriesFor(providers, effectiveSettings, projectId)
    : disambiguateProviderInstanceDisplayNames(deriveProviderInstanceEntries(providers));
  const visibleEntries = allEntries.filter(isProviderInstancePickerVisible);

  const savedDefaultSelection = effectiveSettings?.defaultModelSelection ?? null;
  const automaticDefaultSelection =
    effectiveSettings && savedDefaultSelection === null
      ? resolveProjectDefaultProviderModelSelection(providers, effectiveSettings, projectId)
      : null;
  const effectiveDefaultSelection = savedDefaultSelection ?? automaticDefaultSelection;

  const options: OrcaWorkspaceAgentOption[] = visibleEntries.map((entry) => {
    const preferredModel = resolvePreferredModelForWorkspaceAgent({
      entry,
      settings: effectiveSettings,
      legacyModelPreferences,
      preferredModelSelection: effectiveDefaultSelection,
    });
    const displayName = resolveWorkspaceEntryDisplayName(entry);
    const online = isProviderInstancePickerReady(entry);
    const showInstanceBadge = shouldShowInstanceBadge(entry, visibleEntries);
    const statusMessage = entry.snapshot.message?.trim() || null;

    return {
      id: `${entry.instanceId}:${preferredModel.slug}`,
      providerInstanceId: entry.instanceId,
      driverKind: entry.driverKind,
      model: preferredModel.slug,
      displayName,
      ...(entry.hasCustomDisplayName !== undefined
        ? { hasCustomDisplayName: entry.hasCustomDisplayName }
        : {}),
      modelLabel: preferredModel.label,
      online,
      status: entry.status,
      ...(statusMessage ? { statusMessage } : {}),
      ...(entry.accentColor ? { accentColor: entry.accentColor } : {}),
      showInstanceBadge,
      ...(entry.acpRegistryAgentId ? { acpRegistryAgentId: entry.acpRegistryAgentId } : {}),
      ...(entry.acpRegistryIconUrl ? { acpRegistryIconUrl: entry.acpRegistryIconUrl } : {}),
      ...(entry.acpCommandPath ? { acpCommandPath: entry.acpCommandPath } : {}),
    };
  });

  const matchedDefault =
    effectiveDefaultSelection !== null
      ? (options.find(
          (option) => option.providerInstanceId === effectiveDefaultSelection.instanceId,
        ) ?? null)
      : null;
  const effectiveDefaultAgent =
    matchedDefault ?? options.find((option) => option.online) ?? options[0] ?? null;

  return {
    options,
    effectiveDefaultAgent,
  };
}

function sameWorkspaceAgentOption(
  left: OrcaWorkspaceAgentOption,
  right: OrcaWorkspaceAgentOption,
): boolean {
  return (
    left.id === right.id &&
    left.providerInstanceId === right.providerInstanceId &&
    left.driverKind === right.driverKind &&
    left.model === right.model &&
    left.displayName === right.displayName &&
    left.hasCustomDisplayName === right.hasCustomDisplayName &&
    left.modelLabel === right.modelLabel &&
    left.online === right.online &&
    left.status === right.status &&
    left.statusMessage === right.statusMessage &&
    left.accentColor === right.accentColor &&
    left.showInstanceBadge === right.showInstanceBadge &&
    left.acpRegistryAgentId === right.acpRegistryAgentId &&
    left.acpRegistryIconUrl === right.acpRegistryIconUrl &&
    left.acpCommandPath === right.acpCommandPath
  );
}

export function sameWorkspaceAgentCatalog(
  left: WorkspaceAgentSelectionCatalog,
  right: WorkspaceAgentSelectionCatalog,
): boolean {
  if (left.options.length !== right.options.length) return false;
  if (
    (left.effectiveDefaultAgent === null) !== (right.effectiveDefaultAgent === null) ||
    (left.effectiveDefaultAgent !== null &&
      right.effectiveDefaultAgent !== null &&
      !sameWorkspaceAgentOption(left.effectiveDefaultAgent, right.effectiveDefaultAgent))
  ) {
    return false;
  }
  for (let index = 0; index < left.options.length; index += 1) {
    if (!sameWorkspaceAgentOption(left.options[index]!, right.options[index]!)) {
      return false;
    }
  }
  return true;
}

export interface CreateWorkspaceFormState {
  readonly projectSelection: string;
  readonly environmentId: string | null;
  readonly workspaceName: string;
  readonly agentOptionId: string;
  readonly envMode: DraftThreadEnvMode;
  readonly branch: string;
  readonly initialPrompt: string;
  readonly createMore: boolean;
}

export interface CreateWorkspacePayload {
  readonly isScratchProject: boolean;
  readonly projectKey: string | null;
  readonly environmentId: string;
  readonly workspaceName: string | null;
  readonly agentOptionId: string | null;
  readonly envMode: DraftThreadEnvMode;
  readonly workspaceKind: "worktree" | "logical";
  readonly branch: string | null;
  readonly initialPrompt: string | null;
  readonly createMore: boolean;
}

export type BuildCreateWorkspacePayloadResult =
  | { readonly ok: true; readonly payload: CreateWorkspacePayload }
  | { readonly ok: false; readonly reason: "missing-environment" | "missing-project" };

export function buildCreateWorkspacePayload(
  state: CreateWorkspaceFormState,
): BuildCreateWorkspacePayloadResult {
  if (!state.environmentId || state.environmentId.trim().length === 0) {
    return { ok: false, reason: "missing-environment" };
  }
  const isScratchProject =
    state.projectSelection === NO_PROJECT_SELECTION_VALUE ||
    state.projectSelection.trim().length === 0;
  if (isScratchProject) {
    return { ok: false, reason: "missing-project" };
  }
  const trimmedName = state.workspaceName.trim();
  const trimmedBranch = state.branch.trim();
  const trimmedPrompt = state.initialPrompt.trim();
  const agentOptionId =
    state.agentOptionId === DEFAULT_AGENT_SELECTION_VALUE || state.agentOptionId.trim().length === 0
      ? null
      : state.agentOptionId;
  const workspaceKind: "worktree" | "logical" =
    state.envMode === "worktree" ? "worktree" : "logical";

  return {
    ok: true,
    payload: {
      isScratchProject: false,
      projectKey: state.projectSelection,
      environmentId: state.environmentId,
      workspaceName: trimmedName.length > 0 ? trimmedName : null,
      agentOptionId,
      envMode: state.envMode,
      workspaceKind,
      branch: trimmedBranch.length > 0 ? trimmedBranch : null,
      initialPrompt: trimmedPrompt.length > 0 ? trimmedPrompt : null,
      createMore: state.createMore,
    },
  };
}

export interface OrcaEmojiEntry {
  readonly emoji: string;
  readonly shortcode: string;
}

/**
 * Curated 48 workspace emojis matching stablyai/orca
 * `src/renderer/src/lib/workspace/display/workspace-emoji-picker-defaults.ts`.
 */
export const ORCA_WORKSPACE_EMOJI_DEFAULTS: readonly OrcaEmojiEntry[] = [
  { emoji: "🚀", shortcode: "rocket" },
  { emoji: "🐛", shortcode: "bug" },
  { emoji: "✨", shortcode: "sparkles" },
  { emoji: "🔥", shortcode: "fire" },
  { emoji: "⚡", shortcode: "zap" },
  { emoji: "🧪", shortcode: "test_tube" },
  { emoji: "📦", shortcode: "package" },
  { emoji: "🔧", shortcode: "wrench" },
  { emoji: "🔨", shortcode: "hammer" },
  { emoji: "🔩", shortcode: "nut_and_bolt" },
  { emoji: "🚧", shortcode: "construction" },
  { emoji: "🚨", shortcode: "rotating_light" },
  { emoji: "🔒", shortcode: "lock" },
  { emoji: "🔑", shortcode: "key" },
  { emoji: "🛡", shortcode: "shield" },
  { emoji: "🧹", shortcode: "broom" },
  { emoji: "📝", shortcode: "memo" },
  { emoji: "📚", shortcode: "books" },
  { emoji: "🔖", shortcode: "bookmark" },
  { emoji: "📌", shortcode: "pushpin" },
  { emoji: "📎", shortcode: "paperclip" },
  { emoji: "🔗", shortcode: "link" },
  { emoji: "📋", shortcode: "clipboard" },
  { emoji: "📆", shortcode: "calendar" },
  { emoji: "💡", shortcode: "bulb" },
  { emoji: "🔍", shortcode: "mag" },
  { emoji: "👀", shortcode: "eyes" },
  { emoji: "💬", shortcode: "speech_balloon" },
  { emoji: "🔔", shortcode: "bell" },
  { emoji: "🛟", shortcode: "lifebuoy" },
  { emoji: "🤖", shortcode: "robot" },
  { emoji: "🔬", shortcode: "microscope" },
  { emoji: "✅", shortcode: "white_check_mark" },
  { emoji: "⛔", shortcode: "no_entry" },
  { emoji: "⌛", shortcode: "hourglass" },
  { emoji: "🏆", shortcode: "trophy" },
  { emoji: "⭐", shortcode: "star" },
  { emoji: "🎉", shortcode: "tada" },
  { emoji: "🎯", shortcode: "dart" },
  { emoji: "🧩", shortcode: "puzzle_piece" },
  { emoji: "🌱", shortcode: "seedling" },
  { emoji: "🌸", shortcode: "cherry_blossom" },
  { emoji: "🌈", shortcode: "rainbow" },
  { emoji: "🌻", shortcode: "sunflower" },
  { emoji: "🌙", shortcode: "crescent_moon" },
  { emoji: "💜", shortcode: "purple_heart" },
  { emoji: "☕", shortcode: "coffee" },
  { emoji: "👻", shortcode: "ghost" },
] as const;

export function insertEmojiAtSelection(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  emoji: string,
): { readonly value: string; readonly cursor: number } {
  const safeStart = Math.max(0, Math.min(selectionStart, value.length));
  const safeEnd = Math.max(safeStart, Math.min(selectionEnd, value.length));
  const before = value.slice(0, safeStart);
  const after = value.slice(safeEnd);
  const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
  const insertion = needsTrailingSpace ? `${emoji} ` : emoji;
  const nextValue = `${before}${insertion}${after}`;
  return {
    value: nextValue,
    cursor: before.length + insertion.length,
  };
}

const WSL_LABEL_DISTRO_PATTERN = /\bWSL\s*\(([^)]+)\)/i;

export function formatLocalEnvironmentDisplayLabel(input: {
  readonly rawLabel: string;
  readonly platformOs?: string | null;
  readonly isPrimary: boolean;
  readonly isWsl?: boolean;
  readonly isZh: boolean;
}): string {
  if (!input.isPrimary) {
    return input.rawLabel;
  }
  const trimmedRaw = input.rawLabel.trim();
  const wslDistroMatch = WSL_LABEL_DISTRO_PATTERN.exec(trimmedRaw);
  if (wslDistroMatch?.[1]?.trim()) {
    return `WSL (${wslDistroMatch[1].trim()})`;
  }
  if (input.isWsl || /\bwsl\b/i.test(trimmedRaw)) {
    return input.isZh ? "本地 WSL" : "Local WSL";
  }
  const os = (
    input.platformOs ?? (typeof navigator !== "undefined" ? navigator.platform : "")
  ).toLowerCase();
  if (os.includes("darwin") || os.includes("mac")) {
    return input.isZh ? "本地 macOS" : "Local macOS";
  }
  if (os.includes("win")) {
    return input.isZh ? "本地 Windows" : "Local Windows";
  }
  if (os.includes("linux")) {
    return input.isZh ? "本地 Linux" : "Local Linux";
  }
  return input.rawLabel || (input.isZh ? "本地环境" : "Local");
}
