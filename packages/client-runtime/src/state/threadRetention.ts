import type {
  EnvironmentId,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { EnvironmentSupervisor } from "../connection/supervisor.js";
import type { EnvironmentCacheStore } from "../platform/persistence.js";
import type { ThreadHistoryMeta } from "./threadHistoryMerge.js";
import type { EnvironmentThreadState, EnvironmentThreadStatus } from "./threadState.js";

export const THREAD_SNAPSHOT_IDLE_TTL_MS = 5 * 60_000;
const MAX_IDLE_SNAPSHOTS = 12;
const THREAD_CACHE_GRACE = "8 millis";

export interface ThreadResumeSnapshot {
  readonly state: EnvironmentThreadState;
  readonly sequence: number;
  readonly persisted: boolean;
  readonly acceptsBoundedSnapshots?: boolean;
  readonly pendingContextSequence?: number | undefined;
}

export interface ThreadResumeCache {
  snapshot: ThreadResumeSnapshot | undefined;
  owner: object | undefined;
}

// 每个注册表独立计数。订阅仍由视图管理，只有已经卸载的快照参与淘汰。
export function createThreadRetention() {
  const entries = new Map<ThreadResumeCache, { readonly environmentId: EnvironmentId }>();
  const idle = new Set<ThreadResumeCache>();
  const forget = (cache: ThreadResumeCache) => {
    entries.delete(cache);
    idle.delete(cache);
    cache.owner = undefined;
    cache.snapshot = undefined;
  };
  return {
    forget,
    mount(cache: ThreadResumeCache, environmentId: EnvironmentId) {
      const lease = { environmentId };
      entries.set(cache, lease);
      idle.delete(cache);
      return () => {
        if (entries.get(cache) !== lease) return;
        if (cache.snapshot === undefined) return forget(cache);
        // 删除标记没有正文，在原有有效期内保留，避免从旧磁盘记录中恢复。
        if (cache.snapshot.state.status === "deleted") return;
        if (Option.isNone(cache.snapshot.state.data)) return forget(cache);
        idle.add(cache);
        if (idle.size > MAX_IDLE_SNAPSHOTS) {
          const oldest = idle.values().next();
          if (!oldest.done) forget(oldest.value);
        }
      };
    },
    clear(environmentId: EnvironmentId) {
      for (const [cache, lease] of entries) {
        if (lease.environmentId === environmentId) forget(cache);
      }
    },
  };
}

export function statusWithoutLiveData(
  data: Option.Option<OrchestrationV2ThreadProjection>,
): EnvironmentThreadStatus {
  return Option.isSome(data) ? "cached" : "empty";
}

export function matchesThreadSnapshot(
  current: ThreadResumeSnapshot,
  projection: OrchestrationV2ThreadProjection | null,
  sequence: number,
  history: Pick<ThreadHistoryMeta, "historyCursor" | "hasMoreHistory" | "latestLocalTurnOrdinal">,
): boolean {
  if (current.sequence !== sequence || Option.getOrNull(current.state.data) !== projection)
    return false;
  const currentHistory = current.state.history;
  return (
    currentHistory.historyCursor === history.historyCursor &&
    currentHistory.hasMoreHistory === history.hasMoreHistory &&
    (!(history.hasMoreHistory || history.historyCursor !== null) ||
      currentHistory.latestLocalTurnOrdinal === history.latestLocalTurnOrdinal)
  );
}

export function cachedThreadState(value: EnvironmentThreadState): EnvironmentThreadState {
  if (
    value.status === "live" &&
    Option.isSome(value.data) &&
    Option.isNone(value.error) &&
    !value.history.loading &&
    value.history.error === null
  )
    return value;
  return {
    ...value,
    status:
      value.status === "deleted" || (value.status === "live" && Option.isSome(value.data))
        ? value.status
        : statusWithoutLiveData(value.data),
    error: Option.none(),
    history: { ...value.history, loading: false, error: null },
  };
}

function hasMissingPendingQuestionCard(projection: OrchestrationV2ThreadProjection): boolean {
  const pending = new Set(
    projection.runtimeRequests
      .filter((request) => request.kind === "user_input" && request.status === "pending")
      .map((request) => request.id),
  );
  if (pending.size === 0) return false;
  for (const item of projection.turnItems) {
    if (item.type === "user_input_request") pending.delete(item.requestId);
    if (pending.size === 0) return false;
  }
  return true;
}

// 未收到快照就取消预热时不能用空状态遮住磁盘记录。旧缓存缺失的提问卡也无法靠续传补齐。
export function resumableSnapshot(candidate: ThreadResumeSnapshot | undefined) {
  if (candidate === undefined || candidate.state.status === "deleted") return candidate;
  const { data } = candidate.state;
  return Option.isSome(data) && !hasMissingPendingQuestionCard(data.value) ? candidate : undefined;
}

export function loadCachedThread(
  cache: EnvironmentCacheStore["Service"],
  supervisor: EnvironmentSupervisor["Service"],
  threadId: ThreadId,
) {
  const { environmentId } = supervisor.target;
  // 在线给磁盘半帧时间提供续传游标；断开则停止计时，离线仍可读完缓存。
  const deadline = SubscriptionRef.changes(supervisor.session).pipe(
    Stream.switchMap((session) =>
      Option.isSome(session) ? Stream.fromEffect(Effect.sleep(THREAD_CACHE_GRACE)) : Stream.empty,
    ),
    Stream.runHead,
    Effect.as(Option.none<OrchestrationV2ThreadDetailSnapshot>()),
  );
  // 取消落败的读任务，避免迟到的缓存覆盖实时快照或推进游标。
  return cache.loadThread(environmentId, threadId).pipe(
    Effect.raceFirst(deadline),
    Effect.map(Option.filter((snapshot) => !hasMissingPendingQuestionCard(snapshot.projection))),
    Effect.catch((error) =>
      Effect.logWarning("无法读取会话缓存。").pipe(
        Effect.annotateLogs({ environmentId, threadId, error: error.message }),
        Effect.as(Option.none<OrchestrationV2ThreadDetailSnapshot>()),
      ),
    ),
  );
}
