import {
  retainedTerminalHistory,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalError,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  type TerminalObserveInput,
  type TerminalSessionSnapshot,
  type TerminalSessionLookupError,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { terminalOutputStream } from "./OutputProtocol.ts";
import { toSessionKey } from "./TerminalHistoryStore.ts";
import {
  isDuplicateAttachSnapshotEvent,
  shouldPublishTerminalMetadataEvent,
  snapshot,
  summary,
  terminalEventToAttachEvent,
  type TerminalSessionState,
} from "./TerminalSessionState.ts";
import type { TerminalGrid, TerminalViewerRegistry } from "./TerminalViewerRegistry.ts";

export interface TerminalStreamBrokerOptions {
  readonly managerId: string;
  readonly viewers: TerminalViewerRegistry;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, never>) => unknown;
  readonly withThreadLock: <A, E, R>(
    threadId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly listSessions: Effect.Effect<ReadonlyArray<TerminalSessionState>>;
  readonly getSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<Option.Option<TerminalSessionState>>;
  readonly requireSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<TerminalSessionState, TerminalSessionLookupError>;
  readonly openOrAttachForStream: (
    input: TerminalAttachInput,
  ) => Effect.Effect<TerminalSessionSnapshot | null, TerminalError>;
  readonly applySharedGrid: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<void, TerminalError>;
}

export interface TerminalStreamBroker {
  readonly publishEvent: (event: TerminalEvent) => Effect.Effect<void>;
  readonly subscribe: (
    listener: (event: TerminalEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
  ) => Effect.Effect<() => void>;
  readonly attachStream: (
    input: TerminalAttachInput,
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
    viewerId?: string,
  ) => Effect.Effect<() => void, TerminalError>;
  readonly attachOutputStream: (
    input: TerminalAttachInput,
    viewerId: string,
  ) => Stream.Stream<TerminalAttachStreamEvent, TerminalError>;
  readonly observeStream: (
    input: TerminalObserveInput,
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
  ) => Effect.Effect<() => void, TerminalError>;
  readonly resyncStream: (
    input: TerminalObserveInput,
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
  ) => Effect.Effect<() => void, TerminalError>;
  readonly subscribeMetadata: (
    listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
  ) => Effect.Effect<() => void>;
}

export function makeTerminalStreamBroker(
  options: TerminalStreamBrokerOptions,
): TerminalStreamBroker {
  const { managerId, viewers, runFork, withThreadLock } = options;
  const terminalEventListeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();

  const publishEvent =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (event: TerminalEvent) {
      for (const listener of terminalEventListeners) {
        yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
      }
    });

  const subscribe: TerminalStreamBroker["subscribe"] = (listener, registerCleanup) =>
    Effect.sync(() => {
      terminalEventListeners.add(listener);
      const stop = () => {
        terminalEventListeners.delete(listener);
      };
      // Transfer ownership before an interrupt can discard the returned handle.
      registerCleanup?.(stop);
      return stop;
    });

  // Subscribe after taking the lock so contention cannot accumulate an unbounded replay.
  // Snapshot listeners run under that lock and must not block.
  const streamSession = (
    input: TerminalObserveInput,
    initial: Effect.Effect<TerminalSessionSnapshot | null, TerminalError>,
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup?: (stop: () => void) => void,
  ) => {
    let unsubscribe: (() => void) | null = null;
    const stop = () => {
      unsubscribe?.();
      unsubscribe = null;
    };

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;
      let snapshotFloor: number | null = null;

      yield* subscribe(
        (event) => {
          if (event.threadId !== input.threadId || event.terminalId !== input.terminalId) {
            return Effect.void;
          }

          if (!deliverLive) {
            bufferedEvents.push(event);
            return Effect.void;
          }

          // Fanout can finish after a snapshot that already includes the event.
          // Keep only its sequence, not its history, until the session changes.
          if (snapshotFloor !== null) {
            if (
              event.type === "started" ||
              event.type === "restarted" ||
              event.type === "error" ||
              event.type === "closed"
            ) {
              snapshotFloor = null;
            } else if (typeof event.sequence === "number" && event.sequence <= snapshotFloor) {
              return Effect.void;
            }
          }

          return listener(terminalEventToAttachEvent(event));
        },
        (cleanup) => {
          unsubscribe = cleanup;
          registerCleanup?.(stop);
        },
      );

      const initialSnapshot = yield* initial;

      yield* listener(
        initialSnapshot === null
          ? { type: "closed", threadId: input.threadId, terminalId: input.terminalId }
          : { type: "snapshot", snapshot: initialSnapshot },
      );

      for (const event of bufferedEvents) {
        if (initialSnapshot !== null && isDuplicateAttachSnapshotEvent(event, initialSnapshot)) {
          continue;
        }
        yield* listener(terminalEventToAttachEvent(event));
      }
      // The live listener keeps this closure, so release replayed output.
      bufferedEvents.length = 0;

      snapshotFloor = initialSnapshot?.sequence ?? null;
      deliverLive = true;
      return stop;
    }).pipe(
      (effect) => withThreadLock(input.threadId, effect),
      Effect.onError(() => Effect.sync(stop)),
    );
  };

  /** Retains `viewer` and returns its release, which runs at most once. */
  const retainViewerOnce = (
    input: TerminalObserveInput,
    viewer: string,
    grid: TerminalGrid | null,
  ) => {
    const sessionKey = toSessionKey(input.threadId, input.terminalId);
    viewers.retain(sessionKey, viewer, grid);
    let retained = true;
    return () => {
      if (!retained) return;
      retained = false;
      if (viewers.release(sessionKey, viewer)) {
        runFork(
          withThreadLock(input.threadId, options.applySharedGrid(input.threadId, input.terminalId)),
        );
      }
    };
  };

  const attachStream: TerminalStreamBroker["attachStream"] = (
    input,
    listener,
    registerCleanup,
    viewerId,
  ) => {
    const viewer = viewerId ?? viewers.nextAnonymousViewerId();
    let detach = () => {};
    const initial = Effect.suspend(() => {
      detach = retainViewerOnce(
        input,
        viewer,
        input.cols !== undefined && input.rows !== undefined
          ? { cols: input.cols, rows: input.rows }
          : null,
      );
      return options.openOrAttachForStream(input);
    });
    return streamSession(
      input,
      initial,
      listener,
      registerCleanup &&
        ((stop) =>
          registerCleanup(() => {
            stop();
            detach();
          })),
    ).pipe(
      Effect.map((stop) => () => {
        stop();
        detach();
      }),
      Effect.onError(() => Effect.sync(detach)),
    );
  };

  const observeStream: TerminalStreamBroker["observeStream"] = (input, listener, registerCleanup) =>
    streamSession(
      input,
      options.requireSession(input.threadId, input.terminalId).pipe(Effect.map(snapshot)),
      listener,
      registerCleanup,
    );

  const resyncStream: TerminalStreamBroker["resyncStream"] = (input, listener, registerCleanup) =>
    streamSession(
      input,
      options
        .getSession(input.threadId, input.terminalId)
        .pipe(Effect.map((session) => (Option.isSome(session) ? snapshot(session.value) : null))),
      listener,
      registerCleanup,
    );

  const attachOutputStream: TerminalStreamBroker["attachOutputStream"] = (input, viewerId) => {
    const { maxHistoryBytes } = input;
    const retained = (listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>) =>
      maxHistoryBytes === undefined
        ? listener
        : (event: TerminalAttachStreamEvent) =>
            listener(
              "snapshot" in event
                ? {
                    ...event,
                    snapshot: {
                      ...event.snapshot,
                      history: retainedTerminalHistory(event.snapshot.history, maxHistoryBytes),
                    },
                  }
                : event,
            );
    return Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => retainViewerOnce(input, viewerId, null)),
        (release) => Effect.sync(release),
      ).pipe(
        Effect.as(
          terminalOutputStream(
            (listener, registerCleanup) =>
              attachStream(input, retained(listener), registerCleanup, viewerId),
            (listener, registerCleanup) => resyncStream(input, retained(listener), registerCleanup),
          ),
        ),
      ),
    );
  };

  const readAllTerminalMetadata = () =>
    options.listSessions.pipe(
      Effect.map((sessions) =>
        sessions
          .map(summary)
          .sort(
            (left, right) =>
              right.updatedAt.localeCompare(left.updatedAt) ||
              left.threadId.localeCompare(right.threadId) ||
              left.terminalId.localeCompare(right.terminalId),
          ),
      ),
    );

  const readTerminalMetadata = (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) =>
    options
      .getSession(input.threadId, input.terminalId)
      .pipe(Effect.map((session) => (Option.isSome(session) ? summary(session.value) : null)));

  const metadataEventFromTerminalEvent = (
    event: TerminalEvent,
  ): Effect.Effect<TerminalMetadataStreamEvent | null> => {
    if (!shouldPublishTerminalMetadataEvent(event)) {
      return Effect.succeed(null);
    }
    if (event.type === "closed") {
      return Effect.succeed({
        type: "remove" as const,
        threadId: event.threadId,
        terminalId: event.terminalId,
      });
    }
    return readTerminalMetadata({
      threadId: event.threadId,
      terminalId: event.terminalId,
    }).pipe(
      Effect.map((terminal) =>
        terminal
          ? {
              type: "upsert" as const,
              terminal,
            }
          : null,
      ),
    );
  };

  const offerMetadataEvent = (
    listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
    event: TerminalEvent,
  ) =>
    metadataEventFromTerminalEvent(event).pipe(
      Effect.flatMap((metadataEvent) => (metadataEvent ? listener(metadataEvent) : Effect.void)),
    );

  const subscribeMetadata: TerminalStreamBroker["subscribeMetadata"] = (listener) => {
    let unsubscribe: (() => void) | null = null;

    return Effect.gen(function* () {
      const bufferedEvents: TerminalEvent[] = [];
      let deliverLive = false;

      unsubscribe = yield* subscribe((event) => {
        if (!deliverLive) {
          bufferedEvents.push(event);
          return Effect.void;
        }
        return offerMetadataEvent(listener, event);
      });

      const terminals = yield* readAllTerminalMetadata();
      yield* listener({
        type: "snapshot",
        terminals,
        managerId,
      });

      for (const event of bufferedEvents) {
        yield* offerMetadataEvent(listener, event);
      }

      deliverLive = true;
      return () => {
        unsubscribe?.();
        unsubscribe = null;
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.flatMap(
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = null;
          }),
          () => Effect.failCause(cause),
        ),
      ),
    );
  };

  return {
    publishEvent,
    subscribe,
    attachStream,
    attachOutputStream,
    observeStream,
    resyncStream,
    subscribeMetadata,
  };
}
