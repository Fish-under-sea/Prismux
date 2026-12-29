import { createChildThreadApprovalsAtom } from "@prismux/client-runtime/state/thread-requests";
import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@prismux/client-runtime/state/connections";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@prismux/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@prismux/client-runtime/state/shell";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@prismux/client-runtime/state/threads";
import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@prismux/core-contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
);
const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

export function createThreadLineageAtoms(
  shells: Pick<
    typeof environmentThreadShells,
    "hiddenThreadKeysAtom" | "quietThreadShellsAtom" | "threadRefsAtom" | "quietThreadShellAtom"
  >,
) {
  // 关系和用量需要包含被标签隐藏的子线程，但都不依赖流式文本或时间戳。
  const allShellsAtom = Atom.make((get) => {
    if (get(shells.hiddenThreadKeysAtom).size === 0) return get(shells.quietThreadShellsAtom);
    const all: EnvironmentThreadShell[] = [];
    for (const ref of get(shells.threadRefsAtom)) {
      const shell = get(shells.quietThreadShellAtom(ref));
      if (shell !== null) all.push(shell);
    }
    return all;
  }).pipe(Atom.withLabel("web-thread-lineage-shells"));

  const directChildren = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next = get(allShellsAtom).filter(
        (shell) =>
          shell.environmentId === ref.environmentId &&
          shell.lineage.parentThreadId === ref.threadId,
      );
      if (arrayElementsEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`web-direct-child-shells:${key}`));
  });
  return {
    allShellsAtom,
    directChildrenAtom: (ref: ScopedThreadRef) => directChildren(threadKey(ref)),
  };
}

export const threadLineage = createThreadLineageAtoms(environmentThreadShells);

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("web-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
  return state;
}

// 分屏容器按最近访问顺序保留 6 个标签。重排时 React 在同一轮先清理旧列表再挂载新列表。
const openThreadMounts = new Map<
  string,
  { readonly environmentId: EnvironmentId; readonly unmount: () => void; references: number }
>();

export function mountThreadStateAtom(environmentId: EnvironmentId, threadId: ThreadId): () => void {
  const key = threadKey({ environmentId, threadId });
  const entry = openThreadMounts.get(key) ?? {
    environmentId,
    unmount: appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId)),
    references: 0,
  };
  openThreadMounts.set(key, entry);
  entry.references++;
  return () => {
    if (--entry.references !== 0) return;
    // 等当前提交内的全部标签重新认领，避免中断仍在使用的会话流。
    queueMicrotask(() => {
      if (entry.references !== 0 || openThreadMounts.get(key) !== entry) return;
      openThreadMounts.delete(key);
      entry.unmount();
    });
  };
}

const PREFETCH_THREAD_HOLD_MS = 4_000;
const MAX_PREFETCH_THREADS = 4;
const activeThreadPrefetches = new Map<
  string,
  {
    readonly environmentId: EnvironmentId;
    readonly unmount: () => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
>();

function releaseThreadPrefetch(key: string): void {
  const current = activeThreadPrefetches.get(key);
  if (!current) return;
  activeThreadPrefetches.delete(key);
  clearTimeout(current.timer);
  current.unmount();
}

export function clearThreadSnapshotsEnvironment(environmentId: EnvironmentId): void {
  for (const [key, entry] of activeThreadPrefetches) {
    if (entry.environmentId === environmentId) releaseThreadPrefetch(key);
  }
  for (const [key, entry] of openThreadMounts) {
    if (entry.environmentId !== environmentId) continue;
    openThreadMounts.delete(key);
    entry.unmount();
  }
  environmentThreads.clearRetained(appAtomRegistry, environmentId);
}

/** 连续扫过侧栏时只保留最近的预热订阅，正式视图和最近打开的标签各自持有独立引用。 */
export function prefetchThreadSnapshot(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
): void {
  if (!environmentId || !threadId) return;
  const key = threadKey({ environmentId, threadId });
  const existing = activeThreadPrefetches.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    activeThreadPrefetches.delete(key);
  } else if (activeThreadPrefetches.size >= MAX_PREFETCH_THREADS) {
    const oldest = activeThreadPrefetches.keys().next();
    if (!oldest.done) releaseThreadPrefetch(oldest.value);
  }
  const unmount =
    existing?.unmount ??
    appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  const timer = setTimeout(() => releaseThreadPrefetch(key), PREFETCH_THREAD_HOLD_MS);
  activeThreadPrefetches.set(key, { environmentId, unmount, timer });
}

export function threadPrefetchHandlers(environmentId: EnvironmentId, threadId: ThreadId) {
  const prefetch = () => prefetchThreadSnapshot(environmentId, threadId);
  return { onMouseEnter: prefetch, onPointerDown: prefetch, onFocus: prefetch };
}

const isRunning = (status: string) =>
  status === "preparing" || status === "queued" || status === "starting" || status === "running";

type KeptThreads = ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>;

function isDetailDone<E>(result: AsyncResult.AsyncResult<EnvironmentThreadState, E>): boolean {
  if (!AsyncResult.isSuccess(result)) return true;
  const { status, data, error } = result.value;
  if (status === "deleted" || Option.isSome(error)) return true;
  return (
    status === "live" &&
    !Option.exists(data, (thread) => thread.runs.some((run) => isRunning(run.status)))
  );
}

/** Keeps stopped threads mounted until their independent detail stream is live and also reports stopped. */
export function createRunningThreadKeepAliveAtom<E>(input: {
  readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly threadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "status">>>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
}) {
  const runningThreadIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ThreadId> = [];
    return Atom.make((get) => {
      const running = get(input.threadsAtom(environmentId)).flatMap((thread) =>
        isRunning(thread.status) ? [thread.id] : [],
      );
      if (arrayElementsEqual(previous, running)) return previous;
      previous = running;
      return running;
    }).pipe(Atom.withLabel(`web-running-thread-ids:${environmentId}`));
  });

  return Atom.make((get): KeptThreads => {
    const previous = Option.getOrUndefined(get.self<KeptThreads>());
    const kept = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
    for (const environmentId of get(input.environmentIdsAtom)) {
      const threadIds = new Set(get(runningThreadIdsAtom(environmentId)));
      for (const threadId of previous?.get(environmentId) ?? []) {
        if (threadIds.has(threadId)) continue;
        const stateAtom = input.stateAtom(environmentId, threadId);
        // A get dependency would hold stopped streams open until another change rebuilds this atom.
        if (isDetailDone(get.once(stateAtom))) continue;
        threadIds.add(threadId);
        get.subscribe(stateAtom, (state) => {
          if (isDetailDone(state)) get.refreshSelf();
        });
      }
      for (const threadId of threadIds) get.mount(input.stateAtom(environmentId, threadId));
      kept.set(environmentId, threadIds);
    }
    return kept;
  }).pipe(Atom.withLabel("web-running-thread-keep-alive"));
}

export const runningThreadKeepAliveAtom = createRunningThreadKeepAliveAtom({
  environmentIdsAtom: Atom.map(environmentCatalog.catalogValueAtom, (catalog) => [
    ...enabledEnvironmentIds(catalog),
  ]),
  threadsAtom: environmentThreadShells.environmentThreadsAtom,
  stateAtom: environmentThreads.stateAtom,
});
