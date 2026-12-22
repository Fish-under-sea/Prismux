import type { ProjectId } from "@prismux/core-contracts";
import type {
  SidebarProjectSortOrder,
  SidebarThreadSortOrder,
} from "@prismux/core-contracts/settings";
import { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "@prismux/core-shared/pinOrderKey";
import type { EnvironmentThreadShell } from "./models.ts";

export { generateSpreadPinOrderKeys, pinOrderKeyBetween } from "@prismux/core-shared/pinOrderKey";

export interface ThreadSortInput {
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly latestUserMessageAt?: string | null;
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly messages?: ReadonlyArray<{
    readonly createdAt: string;
    readonly role: string;
  }>;
}

// 不缓存无时区的本地日期。滚动两代避免满容量时整批丢失当前视图的时间戳。
const timestampsPerGeneration = 4096;
let timestamps = new Map<string, number>();
let olderTimestamps = new Map<string, number>();
export function toSortableTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const explicitUTC = iso.length <= 32 && iso.endsWith("Z");
  if (explicitUTC) {
    const cached = timestamps.get(iso);
    if (cached !== undefined) return cached;
  }
  const prior = explicitUTC ? olderTimestamps.get(iso) : undefined;
  const ms = prior ?? Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (explicitUTC) {
    if (timestamps.size >= timestampsPerGeneration) {
      olderTimestamps = timestamps;
      timestamps = new Map();
    }
    timestamps.set(iso, ms);
  }
  return ms;
}

export type SettledThreadTimestampInput = Pick<
  EnvironmentThreadShell,
  "settledAt" | "latestUserMessageAt" | "latestRun" | "updatedAt"
>;

export function resolveSettledThreadTimestamp(thread: SettledThreadTimestampInput): string | null {
  if (thread.settledAt != null && toSortableTimestamp(thread.settledAt) !== null) {
    return thread.settledAt;
  }
  return resolveThreadActivityTimestamp(thread);
}

export function resolveThreadActivityTimestamp(
  thread: Pick<EnvironmentThreadShell, "latestUserMessageAt" | "latestRun" | "updatedAt">,
): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.latestUserMessageAt,
    thread.latestRun?.requestedAt,
    thread.latestRun?.startedAt,
    thread.latestRun?.completedAt,
  ]) {
    const parsed = toSortableTimestamp(candidate ?? undefined);
    if (candidate != null && parsed !== null && parsed > latestMs) {
      latest = candidate;
      latestMs = parsed;
    }
  }
  if (latest !== null) return latest;
  return toSortableTimestamp(thread.updatedAt) === null ? null : thread.updatedAt;
}

export function sortSettledThreads<T extends SettledThreadTimestampInput & { readonly id: string }>(
  threads: readonly T[],
): T[] {
  return threads
    .map((thread) => {
      const timestamp = resolveSettledThreadTimestamp(thread);
      return { thread, timestampMs: toSortableTimestamp(timestamp ?? undefined) ?? 0 };
    })
    .sort(
      (left, right) =>
        right.timestampMs - left.timestampMs ||
        // Plain order, as the server pages ties (ids mix upper and lower case).
        (left.thread.id < right.thread.id ? -1 : left.thread.id > right.thread.id ? 1 : 0),
    )
    .map(({ thread }) => thread);
}

function getFirstSortableTimestamp(
  first: string | null | undefined,
  second: string,
  third?: string,
): number | null {
  return (
    toSortableTimestamp(first ?? undefined) ??
    toSortableTimestamp(second) ??
    toSortableTimestamp(third)
  );
}

function getLatestUserMessageTimestamp(thread: ThreadSortInput): number {
  // Agents also post in the user role; only what the user wrote counts. A thread
  // the user never wrote in counts from its creation; older servers omit the field.
  if (thread.latestUserAuthoredMessageAt !== undefined) {
    return (
      getFirstSortableTimestamp(
        thread.latestUserAuthoredMessageAt,
        thread.createdAt,
        thread.updatedAt,
      ) ?? Number.NEGATIVE_INFINITY
    );
  }

  if (thread.latestUserMessageAt) {
    const latestUserMessageTimestamp = toSortableTimestamp(thread.latestUserMessageAt);
    if (latestUserMessageTimestamp !== null) {
      return latestUserMessageTimestamp;
    }
  }

  let latestUserMessageTimestamp: number | null = null;

  for (const message of thread.messages ?? []) {
    if (message.role !== "user") continue;
    const messageTimestamp = toSortableTimestamp(message.createdAt);
    if (messageTimestamp === null) continue;
    latestUserMessageTimestamp =
      latestUserMessageTimestamp === null
        ? messageTimestamp
        : Math.max(latestUserMessageTimestamp, messageTimestamp);
  }

  if (latestUserMessageTimestamp !== null) {
    return latestUserMessageTimestamp;
  }

  return getFirstSortableTimestamp(thread.updatedAt, thread.createdAt) ?? Number.NEGATIVE_INFINITY;
}

export function getThreadSortTimestamp(
  thread: ThreadSortInput,
  sortOrder: SidebarThreadSortOrder | Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (sortOrder === "created_at") {
    return (
      getFirstSortableTimestamp(thread.createdAt, thread.updatedAt) ?? Number.NEGATIVE_INFINITY
    );
  }
  return getLatestUserMessageTimestamp(thread);
}

function activeThreadAnchorTimestampMs(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
}): number {
  return Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
  );
}

export function sortThreads<T extends { readonly id: string } & ThreadSortInput>(
  threads: readonly T[],
  sortOrder: SidebarThreadSortOrder,
): T[] {
  if (threads.length < 2) return [...threads];
  return threads
    .map((thread) => ({ thread, timestamp: getThreadSortTimestamp(thread, sortOrder) }))
    .sort(
      (left, right) =>
        right.timestamp - left.timestamp ||
        (left.thread.id < right.thread.id ? 1 : left.thread.id > right.thread.id ? -1 : 0),
    )
    .map(({ thread }) => thread);
}

export function getLatestThreadForProject<
  T extends {
    readonly id: string;
    readonly projectId: ProjectId;
    readonly archivedAt: string | null;
  } & ThreadSortInput,
>(threads: readonly T[], projectId: ProjectId, sortOrder: SidebarThreadSortOrder): T | null {
  let latest: T | null = null;
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  for (const thread of threads) {
    if (thread.projectId !== projectId || thread.archivedAt !== null) continue;
    const timestamp = getThreadSortTimestamp(thread, sortOrder);
    if (
      latest === null ||
      timestamp > latestTimestamp ||
      (timestamp === latestTimestamp && thread.id > latest.id)
    ) {
      latest = thread;
      latestTimestamp = timestamp;
    }
  }
  return latest;
}

export function planPinnedReorder(input: {
  readonly orderedIds: readonly string[];
  /** Include retained keys from hidden rows; only orderedIds receive writes. */
  readonly keysById: ReadonlyMap<string, string | null | undefined>;
  readonly movedId: string;
}): ReadonlyArray<{ readonly id: string; readonly orderKey: string }> {
  const { orderedIds, keysById, movedId } = input;
  const visibleIds = new Set(orderedIds);
  const reservedKeys = new Set(
    [...keysById].flatMap(([id, key]) => (!visibleIds.has(id) && key != null ? [key] : [])),
  );
  const movedIndex = orderedIds.indexOf(movedId);
  if (movedIndex === -1) return [];
  const beforeId = movedIndex > 0 ? orderedIds[movedIndex - 1] : null;
  const afterId = movedIndex < orderedIds.length - 1 ? orderedIds[movedIndex + 1] : null;
  const beforeKey = beforeId != null ? (keysById.get(beforeId) ?? null) : null;
  const afterKey = afterId != null ? (keysById.get(afterId) ?? null) : null;
  const beforeUsable = beforeId === null || beforeKey != null;
  const afterUsable = afterId === null || afterKey != null;
  if (beforeUsable && afterUsable) {
    let key = pinOrderKeyBetween(beforeKey, afterKey);
    while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, afterKey);
    if (key !== null) return [{ id: movedId, orderKey: key }];
  }
  const keys = generateSpreadPinOrderKeys(orderedIds.length + reservedKeys.size)
    .filter((key) => !reservedKeys.has(key))
    .slice(0, orderedIds.length);
  return orderedIds.flatMap((id, index) => {
    const key = keys[index]!;
    return keysById.get(id) === key ? [] : [{ id, orderKey: key }];
  });
}

interface OrderedThread {
  readonly id: string;
  readonly createdAt: string;
  readonly environmentId?: string | undefined;
  readonly activeOrderKey?: string | null | undefined;
  readonly pinOrderKey?: string | null | undefined;
  readonly unsettledAt?: string | null | undefined;
}

// 跨环境合并时线程 ID 可能相同，必须再比较环境 ID。
function identityTiebreak(left: OrderedThread, right: OrderedThread) {
  return (
    left.id.localeCompare(right.id) ||
    (left.environmentId ?? "").localeCompare(right.environmentId ?? "")
  );
}

function sortOrderedThreads<T extends OrderedThread>(
  threads: readonly T[],
  key: "pinOrderKey" | "activeOrderKey",
): T[] {
  if (threads.length < 2) return [...threads];
  const active = key === "activeOrderKey";
  const keyed: T[] = [];
  const keyless: { thread: T; timestamp: number }[] = [];
  for (const thread of threads) {
    if (thread[key] != null) keyed.push(thread);
    else
      keyless.push({
        thread,
        timestamp: active
          ? activeThreadAnchorTimestampMs(thread)
          : (toSortableTimestamp(thread.createdAt) ?? 0),
      });
  }
  keyed.sort((left, right) => {
    const a = left[key]!,
      b = right[key]!;
    return a < b ? -1 : a > b ? 1 : identityTiebreak(left, right);
  });
  if (!keyless.length) return keyed;
  keyless.sort(
    (left, right) =>
      right.timestamp - left.timestamp || identityTiebreak(left.thread, right.thread),
  );
  // 新建与重新打开的会话排在手动顺序之前，未排序的置顶会话排在之后。
  const result = active ? ([] as T[]) : keyed;
  for (const entry of keyless) result.push(entry.thread);
  if (active) for (const thread of keyed) result.push(thread);
  return result;
}

export function sortPinnedThreadsByOrderKey<T extends OrderedThread>(threads: readonly T[]): T[] {
  return sortOrderedThreads(threads, "pinOrderKey");
}

export function sortActiveThreadsByOrderKey<T extends OrderedThread>(threads: readonly T[]): T[] {
  return sortOrderedThreads(threads, "activeOrderKey");
}
