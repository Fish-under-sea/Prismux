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

/**
 * Keeps a server thread's live state atom mounted in `appAtomRegistry` so switching to that tab
 * reads its projection synchronously on Frame 0 (zero cold load, zero empty-frame flash).
 */
export function mountThreadStateAtom(environmentId: EnvironmentId, threadId: ThreadId): () => void {
  return appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
}

const PREFETCH_THREAD_HOLD_MS = 4_000;
const activeThreadPrefetches = new Map<
  string,
  { readonly unmount: () => void; timer: ReturnType<typeof setTimeout> }
>();

/**
 * Speculatively warms a thread's state atom & 5-minute resume cache on pointer hover / focus
 * so clicking a sidebar row or tab paints the conversation immediately ("秒切").
 */
export function prefetchThreadSnapshot(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
): void {
  if (!environmentId || !threadId) return;
  const key = `${environmentId}:${threadId}`;
  const existing = activeThreadPrefetches.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => {
      activeThreadPrefetches.delete(key);
      existing.unmount();
    }, PREFETCH_THREAD_HOLD_MS);
    return;
  }
  const unmount = appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  const timer = setTimeout(() => {
    activeThreadPrefetches.delete(key);
    unmount();
  }, PREFETCH_THREAD_HOLD_MS);
  activeThreadPrefetches.set(key, { unmount, timer });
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
