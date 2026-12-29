import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2Run,
} from "@prismux/core-contracts";
import type { WorkLogEntry } from "../../session-logic";

export type AgyTodoStepStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

export interface AgyTodoStep {
  readonly id: string;
  readonly title: string;
  readonly status: AgyTodoStepStatus;
}

export type AgyTodoRunLike = Pick<OrchestrationV2Run, "id" | "status" | "ordinal"> & {
  readonly startedAt?: OrchestrationV2Run["startedAt"] | undefined;
};

/** Structural turn-item slice accepted by `extractActiveTodoChecklist` (supports both full `OrchestrationV2TurnItem` and lightweight `ThreadStructureTurnItem`). */
export type AgyTodoTurnItemLike =
  | {
      readonly id: string;
      readonly type: "todo_list";
      readonly runId?: string | null | undefined;
      readonly status?: string | undefined;
      readonly planId: string;
      readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
      readonly explanation?: string | undefined;
    }
  | {
      readonly id: string;
      readonly type: "dynamic_tool";
      readonly runId?: string | null | undefined;
      readonly status?: string | undefined;
      readonly title?: string | null | undefined;
      readonly toolName?: string | null | undefined;
      readonly input?: unknown;
      readonly output?: unknown;
    }
  | {
      readonly id: string;
      readonly type: string;
      readonly runId?: string | null | undefined;
      readonly status?: string | undefined;
    };

export interface AgyTodoChecklistInput {
  readonly plans?: ReadonlyArray<OrchestrationV2PlanArtifact> | null | undefined;
  readonly turnItems?: ReadonlyArray<AgyTodoTurnItemLike> | null | undefined;
  readonly workEntries?: ReadonlyArray<WorkLogEntry> | null | undefined;
  readonly runs?: ReadonlyArray<AgyTodoRunLike> | null | undefined;
  readonly latestRunId?: string | null | undefined;
  readonly turnStartedAtMs?: number | null | undefined;
  readonly nowMs?: number | undefined;
  readonly isTurnWorking?: boolean | undefined;
}

export interface AgyTodoChecklistSnapshot {
  readonly source: "plan" | "turn_item" | "dynamic_tool";
  readonly planId?: string | undefined;
  readonly runId?: string | undefined;
  readonly explanation?: string | undefined;
  readonly steps: ReadonlyArray<AgyTodoStep>;
  readonly completedCount: number;
  readonly inProgressCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly pendingCount: number;
  readonly totalCount: number;
  readonly progressRatio: number;
  readonly allCompleted: boolean;
  readonly isStale: boolean;
  readonly hasActiveWork: boolean;
  readonly elapsedLabelZh: string;
  readonly stepCountLabelZh: string;
  readonly summaryPillZh: string;
}

export const AGY_TODO_COPY_ZH = {
  regionName: "任务进度清单",
  staleLabel: "计划未同步（运行已结束）",
  staleNotice: "运行已结束，模型未更新最终任务状态，以下为结束前快照",
  autoCollapseHint: "任务已结束，即将自动收起",
  autoDismissHint: "全部任务已完成，即将自动关闭回收",
  dismissLabel: "关闭任务面板",
} as const;

export const AGY_TODO_DISCLOSURE_STORAGE_KEY = "prismux.agyTodo.disclosure.v1" as const;
export const AGY_TODO_AUTO_COLLAPSE_COMPLETED_MS = 2_200;
export const AGY_TODO_AUTO_COLLAPSE_IDLE_MS = 1_600;
export const AGY_TODO_AUTO_DISMISS_COMPLETED_MS = 3_200;
export const AGY_TODO_DISMISS_ANIMATION_MS = 240;
const MAX_PERSISTED_TODO_DISCLOSURES = 80;

export interface AgyTodoDisclosureRecord {
  readonly open: boolean;
  readonly reason: "user" | "auto-collapse" | "auto-dismiss";
  readonly statusSignature: string;
  readonly dismissed?: boolean | undefined;
}

const memoryDisclosureStore = new Map<string, AgyTodoDisclosureRecord>();

function readSessionDisclosureMap(): Map<string, AgyTodoDisclosureRecord> {
  if (typeof window === "undefined") return new Map(memoryDisclosureStore);
  try {
    const raw = window.sessionStorage.getItem(AGY_TODO_DISCLOSURE_STORAGE_KEY);
    if (!raw) return new Map(memoryDisclosureStore);
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return new Map(memoryDisclosureStore);
    const merged = new Map<string, AgyTodoDisclosureRecord>();
    for (const [key, value] of Object.entries(parsed)) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as AgyTodoDisclosureRecord).open === "boolean" &&
        ((value as AgyTodoDisclosureRecord).reason === "user" ||
          (value as AgyTodoDisclosureRecord).reason === "auto-collapse" ||
          (value as AgyTodoDisclosureRecord).reason === "auto-dismiss") &&
        typeof (value as AgyTodoDisclosureRecord).statusSignature === "string" &&
        ((value as AgyTodoDisclosureRecord).dismissed === undefined ||
          typeof (value as AgyTodoDisclosureRecord).dismissed === "boolean")
      ) {
        merged.set(key, value as AgyTodoDisclosureRecord);
      }
    }
    for (const [key, value] of memoryDisclosureStore.entries()) {
      merged.set(key, value);
    }
    return merged;
  } catch {
    return new Map(memoryDisclosureStore);
  }
}

function writeSessionDisclosureMap(map: ReadonlyMap<string, AgyTodoDisclosureRecord>): void {
  if (typeof window === "undefined") return;
  try {
    const obj: Record<string, AgyTodoDisclosureRecord> = {};
    for (const [key, value] of map.entries()) {
      obj[key] = value;
    }
    window.sessionStorage.setItem(AGY_TODO_DISCLOSURE_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

/**
 * Deterministic status-only fingerprint of a checklist snapshot.
 * Deliberately excludes `elapsedLabelZh` / wall-clock ticks so timer updates never
 * trick the panel into re-expanding after the user collapsed it.
 */
export function computeTodoStatusSignature(
  snapshot: Pick<
    AgyTodoChecklistSnapshot,
    "planId" | "allCompleted" | "isStale" | "hasActiveWork" | "steps"
  >,
): string {
  const stepsSig = snapshot.steps
    .map((step) => `${step.id}:${step.status}:${step.title}`)
    .join("|");
  return [
    snapshot.planId ?? "",
    snapshot.allCompleted ? "1" : "0",
    snapshot.isStale ? "1" : "0",
    snapshot.hasActiveWork ? "1" : "0",
    stepsSig,
  ].join("::");
}

export function buildTodoDisclosureScopeKey(
  variant: "dock" | "inline",
  threadKey: string | null | undefined,
  planId: string | undefined,
  runId?: string | undefined,
): string {
  // 某些提供方每次更新步骤都会生成新计划。输入区按轮次记忆，历史卡片仍按计划独立控制。
  if (variant === "dock" && runId) return `dock::${threadKey ?? ""}::run::${runId}`;
  return `${variant}::${threadKey ?? ""}::${planId ?? ""}`;
}

export function readTodoDisclosureRecord(scopeKey: string): AgyTodoDisclosureRecord | null {
  const cached = memoryDisclosureStore.get(scopeKey);
  if (cached) return cached;
  const fromSession = readSessionDisclosureMap().get(scopeKey) ?? null;
  if (fromSession) {
    memoryDisclosureStore.set(scopeKey, fromSession);
  }
  return fromSession;
}

export function writeTodoDisclosureRecord(scopeKey: string, record: AgyTodoDisclosureRecord): void {
  const merged = readSessionDisclosureMap();
  merged.delete(scopeKey);
  merged.set(scopeKey, record);
  while (merged.size > MAX_PERSISTED_TODO_DISCLOSURES) {
    const oldest = merged.keys().next().value;
    if (oldest === undefined) break;
    merged.delete(oldest);
  }
  memoryDisclosureStore.clear();
  for (const [key, value] of merged.entries()) {
    memoryDisclosureStore.set(key, value);
  }
  writeSessionDisclosureMap(merged);
}

export function clearTodoDisclosureStoreForTests(): void {
  memoryDisclosureStore.clear();
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(AGY_TODO_DISCLOSURE_STORAGE_KEY);
    } catch {
      // Ignore.
    }
  }
}

/**
 * Pure dismissal decision for `AgyTodoChecklist`:
 * - Only applies to the composer `"dock"` surface (`"inline"` timeline cards stay inspectable in history).
 * - Once auto-dismissed on completion or manually closed by the user for the current `statusSignature`,
 *   the dock remains closed across remounts until a genuinely refreshed task snapshot arrives.
 */
export function isTodoChecklistDismissed(input: {
  readonly variant: "dock" | "inline";
  readonly snapshot: Pick<
    AgyTodoChecklistSnapshot,
    "planId" | "allCompleted" | "isStale" | "hasActiveWork" | "steps"
  >;
  readonly persisted: AgyTodoDisclosureRecord | null;
}): boolean {
  if (input.variant !== "dock") return false;
  if (!input.persisted?.dismissed) return false;
  return input.persisted.statusSignature === computeTodoStatusSignature(input.snapshot);
}

/** 输入区手动折叠持续到重新展开或下一轮。自动回收和历史卡片仍只认当前快照。 */
export function resolveTodoExpandedState(input: {
  readonly variant: "dock" | "inline";
  readonly defaultOpen?: boolean | undefined;
  readonly snapshot: Pick<
    AgyTodoChecklistSnapshot,
    "planId" | "allCompleted" | "isStale" | "hasActiveWork" | "inProgressCount" | "steps"
  >;
  readonly persisted: AgyTodoDisclosureRecord | null;
}): boolean {
  if (
    input.variant === "dock" &&
    input.persisted?.reason === "user" &&
    !input.persisted.open &&
    !input.persisted.dismissed
  )
    return false;
  if (
    input.persisted &&
    input.persisted.statusSignature === computeTodoStatusSignature(input.snapshot)
  ) {
    return input.persisted.open;
  }
  if (input.defaultOpen !== undefined) {
    return input.defaultOpen;
  }
  if (input.variant === "inline") {
    return true;
  }
  if (input.snapshot.isStale || input.snapshot.allCompleted) {
    return false;
  }
  return input.snapshot.inProgressCount > 0 || input.snapshot.hasActiveWork;
}

export type TodoPlanStaleTarget =
  | Pick<OrchestrationV2PlanArtifact, "status" | "runId">
  | {
      readonly status?: OrchestrationV2PlanArtifact["status"] | undefined;
      readonly runId?: string | null | undefined;
    }
  | string
  | null
  | undefined;

export function isRunStatusActive(status: string | null | undefined): boolean {
  return (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

export function isTodoPlanStale(
  planOrRunId: TodoPlanStaleTarget,
  runs?: ReadonlyArray<AgyTodoRunLike> | null | undefined,
  isTurnWorking?: boolean | undefined,
  allCompleted?: boolean | undefined,
): boolean {
  if (allCompleted === true) return false;
  const status =
    typeof planOrRunId === "object" && planOrRunId !== null ? planOrRunId.status : undefined;
  if (status === "stale") return true;
  if (status === "completed" || status === "superseded") return false;
  const runId =
    typeof planOrRunId === "string"
      ? planOrRunId
      : typeof planOrRunId === "object" && planOrRunId !== null
        ? (planOrRunId.runId ?? null)
        : null;
  if (runId !== null && runs && runs.length > 0) {
    const owningRun = runs.find((run) => String(run.id) === String(runId));
    if (owningRun !== undefined) {
      return !isRunStatusActive(owningRun.status);
    }
  }
  if (isTurnWorking === false) {
    return true;
  }
  if (runs && runs.length > 0 && isTurnWorking !== true) {
    const hasActiveRun = runs.some((run) => isRunStatusActive(run.status));
    if (!hasActiveRun) return true;
  }
  return false;
}

function isEffectiveRun(run: AgyTodoRunLike): boolean {
  return !(run.status === "cancelled" && run.startedAt === null);
}

function isPlanSupersededByNewerRun(input: {
  readonly runId: string | null | undefined;
  readonly runs?: ReadonlyArray<AgyTodoRunLike> | null | undefined;
  readonly latestRunId?: string | null | undefined;
  readonly isTurnWorking?: boolean | undefined;
}): boolean {
  const runs = input.runs ?? [];
  const effectiveRuns = runs.filter(isEffectiveRun);
  if (input.runId == null) {
    return input.isTurnWorking === true;
  }
  const runIdStr = String(input.runId);
  if (input.latestRunId != null && String(input.latestRunId) !== runIdStr) {
    const latestRun = runs.find((run) => String(run.id) === String(input.latestRunId));
    if (latestRun === undefined || isEffectiveRun(latestRun)) {
      return true;
    }
  }
  if (effectiveRuns.length === 0) return false;
  const owningRun = runs.find((run) => String(run.id) === runIdStr);
  if (owningRun === undefined) {
    return true;
  }
  let maxOrdinal = -1;
  for (const run of effectiveRuns) {
    if (typeof run.ordinal === "number" && run.ordinal > maxOrdinal) {
      maxOrdinal = run.ordinal;
    }
  }
  return maxOrdinal > owningRun.ordinal;
}

function areTodoStepsAllCompleted(steps: ReadonlyArray<AgyTodoStep>): boolean {
  if (steps.length === 0) return false;
  let completedCount = 0;
  for (const step of steps) {
    if (step.status === "completed") {
      completedCount += 1;
    } else if (step.status !== "skipped") {
      return false;
    }
  }
  return completedCount > 0;
}

const TODO_DYNAMIC_TOOL_NAMES = new Set([
  "todo",
  "todos",
  "todo_list",
  "todolist",
  "todowrite",
  "todo_write",
  "manage_todo_list",
  "managetodolist",
  "update_plan",
  "updateplan",
  "set_plan",
  "setplan",
  "update_steps",
  "updatesteps",
  "write_todos",
  "writetodos",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeAgyTodoToolName(raw: string): string {
  const stripped = raw
    .trim()
    .replace(/^run(?:ning)?\s+/iu, "")
    .replace(/\?+$/u, "")
    .trim();
  const tail = stripped.split(/(?:__|[./:])/u).at(-1) ?? stripped;
  return tail
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_");
}

export function isTodoDynamicToolName(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return TODO_DYNAMIC_TOOL_NAMES.has(normalizeAgyTodoToolName(raw));
}

export function normalizeAgyTodoStepStatus(raw: unknown): AgyTodoStepStatus {
  if (typeof raw !== "string") return "pending";
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_");
  switch (normalized) {
    case "completed":
    case "complete":
    case "done":
    case "finished":
    case "success":
    case "succeeded":
      return "completed";
    case "in_progress":
    case "inprogress":
    case "running":
    case "active":
    case "working":
    case "started":
      return "in_progress";
    case "failed":
    case "error":
    case "errored":
      return "failed";
    case "skipped":
    case "cancelled":
    case "canceled":
    case "omitted":
      return "skipped";
    default:
      return "pending";
  }
}

export function formatAgyElapsedZh(elapsedMs: number): string {
  const clampedMs = Math.max(0, Math.floor(elapsedMs));
  const totalSeconds = Math.floor(clampedMs / 1000);
  if (totalSeconds < 60) {
    return `已进行 ${Math.max(1, totalSeconds)}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `已进行 ${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `已进行 ${hours}h ${minutes}m` : `已进行 ${hours}h`;
}

function mapPlanSteps(steps: ReadonlyArray<OrchestrationV2PlanStep>): AgyTodoStep[] {
  const mapped: AgyTodoStep[] = [];
  for (const [index, step] of steps.entries()) {
    const title = step.text.trim();
    if (!title) continue;
    mapped.push({
      id: step.id.trim() || `step-${index + 1}`,
      title,
      status: normalizeAgyTodoStepStatus(step.status),
    });
  }
  return mapped;
}

function parseDynamicTodoStep(entry: unknown, index: number): AgyTodoStep | null {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    const checkbox = /^(?:[-*+]\s+)?\[([ xX~!/-])\]\s+(.+)$/u.exec(trimmed);
    if (checkbox) {
      const marker = checkbox[1]?.toLowerCase() ?? " ";
      const title = checkbox[2]?.trim() ?? "";
      if (!title) return null;
      const status: AgyTodoStepStatus =
        marker === "x"
          ? "completed"
          : marker === "/" || marker === "~"
            ? "in_progress"
            : marker === "!"
              ? "failed"
              : marker === "-"
                ? "skipped"
                : "pending";
      return { id: `todo-step-${index + 1}`, title, status };
    }
    return { id: `todo-step-${index + 1}`, title: trimmed, status: "pending" };
  }
  if (!isRecord(entry)) return null;
  const title =
    asNonEmptyString(entry.title) ??
    asNonEmptyString(entry.content) ??
    asNonEmptyString(entry.step) ??
    asNonEmptyString(entry.text) ??
    asNonEmptyString(entry.task) ??
    asNonEmptyString(entry.description) ??
    asNonEmptyString(entry.subject) ??
    asNonEmptyString(entry.label) ??
    asNonEmptyString(entry.activeForm);
  if (!title) return null;
  const rawStatus =
    asNonEmptyString(entry.status) ??
    asNonEmptyString(entry.state) ??
    (entry.failed === true
      ? "failed"
      : entry.skipped === true || entry.cancelled === true || entry.canceled === true
        ? "skipped"
        : entry.completed === true || entry.done === true
          ? "completed"
          : entry.inProgress === true || entry.in_progress === true
            ? "in_progress"
            : "pending");
  const id = asNonEmptyString(entry.id) ?? `todo-step-${index + 1}`;
  return {
    id,
    title,
    status: normalizeAgyTodoStepStatus(rawStatus),
  };
}

function extractDynamicTodoPayload(container: unknown): {
  readonly steps: AgyTodoStep[];
  readonly explanation?: string;
} | null {
  if (Array.isArray(container)) {
    const steps = container
      .map((entry, index) => parseDynamicTodoStep(entry, index))
      .filter((step): step is AgyTodoStep => step !== null);
    return steps.length > 0 ? { steps } : null;
  }
  if (typeof container === "string") {
    const trimmed = container.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        return extractDynamicTodoPayload(JSON.parse(trimmed));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!isRecord(container)) return null;
  const explanation =
    asNonEmptyString(container.explanation) ??
    asNonEmptyString(container.summary) ??
    asNonEmptyString(container.note);
  for (const key of ["todos", "steps", "plan", "items", "tasks", "entries"] as const) {
    const candidate = container[key];
    if (candidate === undefined) continue;
    const parsed = extractDynamicTodoPayload(candidate);
    if (parsed && parsed.steps.length > 0) {
      return explanation && !parsed.explanation ? { ...parsed, explanation } : parsed;
    }
  }
  // Check nested structuredContent / input / output envelopes
  for (const wrapperKey of ["structuredContent", "input", "args", "output", "result"] as const) {
    const wrapped = container[wrapperKey];
    if (wrapped !== undefined) {
      const parsed = extractDynamicTodoPayload(wrapped);
      if (parsed && parsed.steps.length > 0) {
        return explanation && !parsed.explanation ? { ...parsed, explanation } : parsed;
      }
    }
  }
  return null;
}

function buildSnapshot(input: {
  readonly source: AgyTodoChecklistSnapshot["source"];
  readonly planId?: string | undefined;
  readonly runId?: string | null | undefined;
  readonly explanation?: string | undefined;
  readonly steps: ReadonlyArray<AgyTodoStep>;
  readonly isStale?: boolean | undefined;
  readonly turnStartedAtMs?: number | null | undefined;
  readonly nowMs?: number | undefined;
  readonly isTurnWorking?: boolean | undefined;
}): AgyTodoChecklistSnapshot | null {
  if (input.steps.length === 0) return null;
  let completedCount = 0;
  let inProgressCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let pendingCount = 0;
  for (const step of input.steps) {
    switch (step.status) {
      case "completed":
        completedCount += 1;
        break;
      case "in_progress":
        inProgressCount += 1;
        break;
      case "failed":
        failedCount += 1;
        break;
      case "skipped":
        skippedCount += 1;
        break;
      case "pending":
        pendingCount += 1;
        break;
    }
  }
  const totalCount = input.steps.length;
  const progressRatio = Math.max(0, Math.min(1, completedCount / totalCount));
  const allCompleted =
    totalCount > 0 &&
    inProgressCount === 0 &&
    pendingCount === 0 &&
    failedCount === 0 &&
    completedCount + skippedCount === totalCount &&
    completedCount > 0;
  const isStale = input.isStale === true && !allCompleted;
  const hasActiveWork = isStale
    ? false
    : inProgressCount > 0 || (input.isTurnWorking === true && !allCompleted);

  let elapsedLabelZh: string;
  if (isStale) {
    elapsedLabelZh = AGY_TODO_COPY_ZH.staleLabel;
  } else if (hasActiveWork) {
    if (typeof input.turnStartedAtMs === "number" && Number.isFinite(input.turnStartedAtMs)) {
      const nowMs = input.nowMs ?? Date.now();
      elapsedLabelZh = formatAgyElapsedZh(Math.max(0, nowMs - input.turnStartedAtMs));
    } else {
      elapsedLabelZh = "进行中";
    }
  } else if (allCompleted) {
    elapsedLabelZh = "已完成";
  } else if (failedCount > 0) {
    elapsedLabelZh = "部分失败";
  } else {
    elapsedLabelZh = "任务清单";
  }

  const stepCountLabelZh = `${completedCount}/${totalCount} 步`;
  const summaryPillZh = `${elapsedLabelZh} · ${stepCountLabelZh}`;

  return {
    source: input.source,
    ...(input.runId == null ? {} : { runId: input.runId }),
    ...(input.planId === undefined ? {} : { planId: input.planId }),
    ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
    steps: input.steps,
    completedCount,
    inProgressCount,
    failedCount,
    skippedCount,
    pendingCount,
    totalCount,
    progressRatio,
    allCompleted,
    isStale,
    hasActiveWork,
    elapsedLabelZh,
    stepCountLabelZh,
    summaryPillZh,
  };
}

export function extractTodoChecklistFromTurnItem(
  item: AgyTodoTurnItemLike,
  options?: {
    readonly runs?: ReadonlyArray<AgyTodoRunLike> | null | undefined;
    readonly turnStartedAtMs?: number | null | undefined;
    readonly nowMs?: number | undefined;
    readonly isTurnWorking?: boolean | undefined;
  },
): AgyTodoChecklistSnapshot | null {
  if (item.type === "todo_list" && "steps" in item && Array.isArray(item.steps)) {
    const steps = mapPlanSteps(item.steps);
    if (steps.length === 0) return null;
    const stale = isTodoPlanStale(
      { runId: item.runId },
      options?.runs,
      options?.isTurnWorking,
      areTodoStepsAllCompleted(steps),
    );
    return buildSnapshot({
      source: "turn_item",
      runId: item.runId,
      planId: String(item.planId),
      explanation: item.explanation,
      steps,
      isStale: stale,
      ...options,
    });
  }
  if (item.type === "dynamic_tool") {
    const dynamicItem = item as Extract<AgyTodoTurnItemLike, { readonly type: "dynamic_tool" }>;
    const toolMatch =
      isTodoDynamicToolName(dynamicItem.toolName) || isTodoDynamicToolName(dynamicItem.title);
    if (!toolMatch) return null;
    const parsed =
      extractDynamicTodoPayload(dynamicItem.input) ?? extractDynamicTodoPayload(dynamicItem.output);
    if (!parsed) return null;
    const stale = isTodoPlanStale(
      { runId: dynamicItem.runId },
      options?.runs,
      options?.isTurnWorking,
      areTodoStepsAllCompleted(parsed.steps),
    );
    return buildSnapshot({
      source: "dynamic_tool",
      runId: dynamicItem.runId,
      planId: String(dynamicItem.id),
      explanation: parsed.explanation,
      steps: parsed.steps,
      isStale: stale,
      ...options,
    });
  }
  return null;
}

export function extractTodoChecklistFromWorkEntry(
  entry: WorkLogEntry,
  options?: {
    readonly runs?: ReadonlyArray<AgyTodoRunLike> | null | undefined;
    readonly turnStartedAtMs?: number | null | undefined;
    readonly nowMs?: number | undefined;
    readonly isTurnWorking?: boolean | undefined;
  },
): AgyTodoChecklistSnapshot | null {
  if (entry.structuredPayload) {
    const fromPayload = extractTodoChecklistFromTurnItem(entry.structuredPayload, options);
    if (fromPayload) return fromPayload;
  }
  if (entry.projectedItem?.item) {
    const fromProjected = extractTodoChecklistFromTurnItem(entry.projectedItem.item, options);
    if (fromProjected) return fromProjected;
  }
  const toolMatch =
    entry.itemType === "todo_list" ||
    isTodoDynamicToolName(entry.toolTitle) ||
    isTodoDynamicToolName(entry.label);
  if (!toolMatch) return null;
  const parsed = extractDynamicTodoPayload(entry.toolData);
  if (!parsed) return null;
  const stale = isTodoPlanStale(
    null,
    options?.runs,
    options?.isTurnWorking,
    areTodoStepsAllCompleted(parsed.steps),
  );
  return buildSnapshot({
    source: "dynamic_tool",
    planId: entry.id,
    explanation: parsed.explanation,
    steps: parsed.steps,
    isStale: stale,
    ...options,
  });
}

function selectLatestByRunOrdinal<T>(
  items: ReadonlyArray<T>,
  getRunId: (item: T) => string | null | undefined,
  runOrdinals: ReadonlyMap<string, number>,
): T | undefined {
  let best: T | undefined;
  let bestOrdinal = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const runId = getRunId(item);
    const ordinal = runId != null ? (runOrdinals.get(String(runId)) ?? -1) : -1;
    if (best === undefined || ordinal >= bestOrdinal) {
      best = item;
      bestOrdinal = ordinal;
    }
  }
  return best;
}

/**
 * Extracts the active AGY-style todo checklist snapshot with strict priority:
 * 1. Latest non-superseded `todo_list` plan in `projection.plans`
 * 2. Latest `todo_list` turn item in `projection.turnItems`
 * 3. Fallback structured `dynamic_tool` payload (`TodoWrite` / `todowrite` / `todo_write` / `todo` / `update_plan` / `update_steps` / `write_todos`)
 */
export function extractActiveTodoChecklist(
  input: AgyTodoChecklistInput,
): AgyTodoChecklistSnapshot | null {
  const timing = {
    runs: input.runs,
    turnStartedAtMs: input.turnStartedAtMs,
    nowMs: input.nowMs,
    isTurnWorking: input.isTurnWorking,
  };
  const runs = input.runs ?? [];
  const runOrdinals = new Map<string, number>();
  for (const run of runs) {
    if (typeof run.ordinal === "number") {
      runOrdinals.set(String(run.id), run.ordinal);
    }
  }

  // Priority 1: Latest non-superseded todo_list plan (strict barrier against Priority 2/3 fallthrough)
  const plans = input.plans ?? [];
  const supersededPlanIds = new Set<string>();
  const todoPlans: Array<Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>> = [];
  for (const plan of plans) {
    if (!plan || plan.kind !== "todo_list") continue;
    if (plan.status === "superseded") {
      supersededPlanIds.add(String(plan.id));
      continue;
    }
    if (plan.steps.length > 0) {
      todoPlans.push(plan);
    }
  }
  const latestPlan = selectLatestByRunOrdinal(todoPlans, (plan) => plan.runId, runOrdinals);
  if (latestPlan !== undefined) {
    const steps = mapPlanSteps(latestPlan.steps);
    if (steps.length > 0) {
      const allCompleted = areTodoStepsAllCompleted(steps);
      const stale = isTodoPlanStale(latestPlan, input.runs, input.isTurnWorking, allCompleted);
      if (
        (stale || allCompleted) &&
        isPlanSupersededByNewerRun({
          runId: latestPlan.runId,
          runs: input.runs,
          latestRunId: input.latestRunId,
          isTurnWorking: input.isTurnWorking,
        })
      ) {
        return null;
      }
      return buildSnapshot({
        source: "plan",
        runId: latestPlan.runId,
        planId: String(latestPlan.id),
        explanation: latestPlan.explanation,
        steps,
        isStale: stale,
        ...timing,
      });
    }
    return null;
  }

  // Priority 2: Latest non-superseded todo_list turn item (blocks fallthrough to Priority 3)
  const turnItems = input.turnItems ?? [];
  const todoTurnItems: Array<Extract<AgyTodoTurnItemLike, { readonly type: "todo_list" }>> = [];
  for (const item of turnItems) {
    if (
      item &&
      item.type === "todo_list" &&
      "steps" in item &&
      item.steps.length > 0 &&
      !supersededPlanIds.has(String(item.planId))
    ) {
      todoTurnItems.push(item);
    }
  }
  const latestTodoItem = selectLatestByRunOrdinal(todoTurnItems, (item) => item.runId, runOrdinals);
  if (latestTodoItem !== undefined) {
    const snapshot = extractTodoChecklistFromTurnItem(latestTodoItem, timing);
    if (!snapshot) return null;
    if (
      (snapshot.isStale || snapshot.allCompleted) &&
      isPlanSupersededByNewerRun({
        runId: latestTodoItem.runId,
        runs: input.runs,
        latestRunId: input.latestRunId,
        isTurnWorking: input.isTurnWorking,
      })
    ) {
      return null;
    }
    return snapshot;
  }

  // Priority 3: Fallback structured dynamic_tool payloads in turnItems & workEntries
  for (let index = turnItems.length - 1; index >= 0; index -= 1) {
    const item = turnItems[index];
    if (item && item.type === "dynamic_tool") {
      const snapshot = extractTodoChecklistFromTurnItem(item, timing);
      if (snapshot) {
        if (
          (snapshot.isStale || snapshot.allCompleted) &&
          isPlanSupersededByNewerRun({
            runId: item.runId,
            runs: input.runs,
            latestRunId: input.latestRunId,
            isTurnWorking: input.isTurnWorking,
          })
        ) {
          return null;
        }
        return snapshot;
      }
    }
  }

  const workEntries = input.workEntries ?? [];
  for (let index = workEntries.length - 1; index >= 0; index -= 1) {
    const entry = workEntries[index];
    if (!entry) continue;
    const snapshot = extractTodoChecklistFromWorkEntry(entry, timing);
    if (snapshot) {
      const entryRunId = entry.structuredPayload?.runId ?? entry.projectedItem?.item?.runId ?? null;
      if (
        (snapshot.isStale || snapshot.allCompleted) &&
        isPlanSupersededByNewerRun({
          runId: entryRunId,
          runs: input.runs,
          latestRunId: input.latestRunId,
          isTurnWorking: input.isTurnWorking,
        })
      ) {
        return null;
      }
      return snapshot;
    }
  }

  return null;
}
