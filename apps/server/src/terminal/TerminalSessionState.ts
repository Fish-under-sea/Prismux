import {
  TerminalResizeError,
  type TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalSummary,
} from "@prismux/core-contracts";
import type * as PtyAdapter from "@prismux/core-shared/PtyAdapter";
import { getTerminalLabel } from "@prismux/core-shared/terminalLabels";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";

import { sanitizeTerminalHistoryChunk } from "./TerminalHistorySanitizer.ts";
import type { BoundedTerminalHistory } from "./TerminalHistoryStore.ts";
import { pausePtyProcess, resumePtyProcess } from "./TerminalProcessKill.ts";
import { truncateTerminalWireLabel } from "./TerminalSubprocessMonitor.ts";

export interface TerminalStartInput {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly cols: number;
  readonly rows: number;
}

export type PendingProcessEvent =
  | { type: "output"; data: string; bytes: number }
  | { type: "exit"; event: PtyAdapter.PtyExitEvent };

export type DrainProcessEventAction =
  | { type: "idle" }
  | {
      type: "output";
      threadId: string;
      terminalId: string;
      sequence: number;
      history: BoundedTerminalHistory | null;
      data: string;
    }
  | {
      type: "exit";
      process: PtyAdapter.PtyProcess | null;
      threadId: string;
      terminalId: string;
      sequence: number;
      exitCode: number | null;
      exitSignal: number | null;
    };

export interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  closed: boolean;
  pid: number | null;
  history: BoundedTerminalHistory;
  pendingHistoryControlSequence: string;
  pendingProcessEvents: Array<PendingProcessEvent | undefined>;
  pendingProcessEventIndex: number;
  pendingOutputBytes: number;
  outputPaused: boolean;
  processEventDrainRunning: boolean;
  exitCode: number | null;
  exitSignal: number | null;
  updatedAt: string;
  eventSequence: number;
  inputCount: number;
  cols: number;
  rows: number;
  process: PtyAdapter.PtyProcess | null;
  shell: string | null;
  unsubscribeData: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  hasRunningSubprocess: boolean;
  hasUserInput: boolean;
  childCommandLabel: string | null;
  runtimeEnv: Record<string, string> | null;
  stopOnSettle: boolean;
  startupError: string | null;
}

export interface TerminalManagerState {
  sessions: Map<string, TerminalSessionState>;
  killFibers: Map<PtyAdapter.PtyProcess, Fiber.Fiber<void, never>>;
}

export const resizePtyProcess = (
  session: TerminalSessionState,
  process: PtyAdapter.PtyProcess,
  cols: number,
  rows: number,
) =>
  Effect.try({
    try: () => process.resize(cols, rows),
    catch: (cause) =>
      new TerminalResizeError({
        threadId: session.threadId,
        terminalId: session.terminalId,
        terminalPid: process.pid,
        cols,
        rows,
        cause,
      }),
  });

export function terminalWireLabel(session: TerminalSessionState): string {
  if (session.hasRunningSubprocess && session.childCommandLabel) {
    const trimmed = session.childCommandLabel.trim();
    if (trimmed.length > 0) {
      return truncateTerminalWireLabel(trimmed);
    }
  }
  return truncateTerminalWireLabel(getTerminalLabel(session.terminalId));
}

export function snapshot(session: TerminalSessionState): TerminalSessionSnapshot {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    history: session.history.value(),
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
    sequence: session.eventSequence,
    cols: session.cols,
    rows: session.rows,
    ...(session.startupError === null ? {} : { error: session.startupError }),
  };
}

export function summary(session: TerminalSessionState): TerminalSummary {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    hasRunningSubprocess: session.hasRunningSubprocess,
    hasUserInput: session.hasUserInput,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
  };
}

export function shouldPublishTerminalMetadataEvent(event: TerminalEvent): boolean {
  switch (event.type) {
    case "started":
    case "restarted":
    case "exited":
    case "closed":
    case "error":
    case "activity":
      return true;
    case "output":
    case "cleared":
      return false;
  }
}

export function terminalEventToAttachEvent(event: TerminalEvent): TerminalAttachStreamEvent {
  switch (event.type) {
    case "started":
      return {
        type: "snapshot",
        snapshot: event.snapshot,
      };
    case "output":
    case "exited":
    case "closed":
    case "error":
    case "cleared":
    case "restarted":
    case "activity":
      return event;
  }
}

export function isDuplicateAttachSnapshotEvent(
  event: TerminalEvent,
  initialSnapshot: TerminalSessionSnapshot,
) {
  return typeof event.sequence === "number" && typeof initialSnapshot.sequence === "number"
    ? event.sequence <= initialSnapshot.sequence
    : event.type === "started" &&
        event.snapshot.threadId === initialSnapshot.threadId &&
        event.snapshot.terminalId === initialSnapshot.terminalId &&
        event.snapshot.updatedAt <= initialSnapshot.updatedAt;
}

export function advanceEventSequence(session: TerminalSessionState): {
  readonly updatedAt: string;
  readonly sequence: number;
} {
  const updatedAt = DateTime.formatIso(DateTime.nowUnsafe());
  session.eventSequence += 1;
  session.updatedAt = updatedAt;
  return { updatedAt, sequence: session.eventSequence };
}

export function terminalActivityMark(session: TerminalSessionState): number {
  return session.eventSequence + session.inputCount;
}

export function cleanupProcessHandles(session: TerminalSessionState): void {
  session.unsubscribeData?.();
  session.unsubscribeData = null;
  session.unsubscribeExit?.();
  session.unsubscribeExit = null;
}

export function isSessionLiveForPid(session: TerminalSessionState, expectedPid: number): boolean {
  return (
    !session.closed &&
    session.process !== null &&
    session.status === "running" &&
    session.pid === expectedPid
  );
}

export function resetSessionQueue(session: TerminalSessionState): void {
  session.pendingHistoryControlSequence = "";
  session.pendingProcessEvents = [];
  session.pendingProcessEventIndex = 0;
  session.pendingOutputBytes = 0;
  session.outputPaused = false;
  session.processEventDrainRunning = false;
}

export function clearSessionQueuedOutput(session: TerminalSessionState): void {
  // Drop queued output while preserving lifecycle exit events and active drain ownership.
  const remainingEvents: Array<PendingProcessEvent | undefined> = [];
  for (
    let index = session.pendingProcessEventIndex;
    index < session.pendingProcessEvents.length;
    index += 1
  ) {
    const pending = session.pendingProcessEvents[index];
    if (pending !== undefined && pending.type !== "output") {
      remainingEvents.push(pending);
    }
  }
  session.pendingHistoryControlSequence = "";
  session.pendingProcessEvents = remainingEvents;
  session.pendingProcessEventIndex = 0;
  session.pendingOutputBytes = 0;
  if (session.outputPaused) {
    session.outputPaused = false;
    resumePtyProcess(session.process);
  }
}

export function detachSessionProcess(
  session: TerminalSessionState,
  nextStatus: TerminalSessionStatus,
): void {
  if (session.outputPaused) {
    session.outputPaused = false;
    resumePtyProcess(session.process);
  }
  cleanupProcessHandles(session);
  session.process = null;
  session.pid = null;
  session.hasRunningSubprocess = false;
  session.childCommandLabel = null;
  session.status = nextStatus;
  resetSessionQueue(session);
}

export function createInitialSessionState(input: {
  readonly threadId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly history: BoundedTerminalHistory;
  readonly updatedAt: string;
  readonly cols: number;
  readonly rows: number;
  readonly runtimeEnv: Record<string, string> | null;
  readonly stopOnSettle: boolean;
}): TerminalSessionState {
  return {
    threadId: input.threadId,
    terminalId: input.terminalId,
    cwd: input.cwd,
    worktreePath: input.worktreePath,
    status: "starting",
    closed: false,
    pid: null,
    history: input.history,
    pendingHistoryControlSequence: "",
    pendingProcessEvents: [],
    pendingProcessEventIndex: 0,
    pendingOutputBytes: 0,
    outputPaused: false,
    processEventDrainRunning: false,
    exitCode: null,
    exitSignal: null,
    updatedAt: input.updatedAt,
    eventSequence: 0,
    inputCount: 0,
    cols: input.cols,
    rows: input.rows,
    process: null,
    shell: null,
    unsubscribeData: null,
    unsubscribeExit: null,
    hasRunningSubprocess: false,
    hasUserInput: false,
    childCommandLabel: null,
    runtimeEnv: input.runtimeEnv,
    stopOnSettle: input.stopOnSettle,
    startupError: null,
  };
}

export function enqueueSessionProcessEvent(
  session: TerminalSessionState,
  expectedPid: number,
  event: PendingProcessEvent,
  backpressureHighWaterBytes: number,
): boolean {
  if (!isSessionLiveForPid(session, expectedPid)) {
    return false;
  }
  session.pendingProcessEvents.push(event);
  if (event.type === "output") {
    session.pendingOutputBytes += event.bytes;
    if (!session.outputPaused && session.pendingOutputBytes >= backpressureHighWaterBytes) {
      session.outputPaused = true;
      pausePtyProcess(session.process);
    }
  }
  if (session.processEventDrainRunning) {
    return false;
  }
  session.processEventDrainRunning = true;
  return true;
}

export function dequeueSessionProcessEvent(
  session: TerminalSessionState,
  expectedPid: number,
  backpressureLowWaterBytes: number,
): DrainProcessEventAction {
  // Leave queue/flag untouched if this drain fiber belongs to a stopped or restarted process.
  if (!isSessionLiveForPid(session, expectedPid)) {
    return { type: "idle" };
  }
  const nextEvent = session.pendingProcessEvents[session.pendingProcessEventIndex];
  if (!nextEvent) {
    session.pendingProcessEvents = [];
    session.pendingProcessEventIndex = 0;
    session.pendingOutputBytes = 0;
    session.processEventDrainRunning = false;
    if (session.outputPaused) {
      session.outputPaused = false;
      resumePtyProcess(session.process);
    }
    return { type: "idle" };
  }

  session.pendingProcessEvents[session.pendingProcessEventIndex] = undefined;
  session.pendingProcessEventIndex += 1;
  if (session.pendingProcessEventIndex * 2 >= session.pendingProcessEvents.length) {
    session.pendingProcessEvents = session.pendingProcessEvents.slice(
      session.pendingProcessEventIndex,
    );
    session.pendingProcessEventIndex = 0;
  }

  if (nextEvent.type === "output") {
    session.pendingOutputBytes = Math.max(0, session.pendingOutputBytes - nextEvent.bytes);
    if (session.outputPaused && session.pendingOutputBytes <= backpressureLowWaterBytes) {
      session.outputPaused = false;
      resumePtyProcess(session.process);
    }
    const sanitized = sanitizeTerminalHistoryChunk(
      session.pendingHistoryControlSequence,
      nextEvent.data,
    );
    session.pendingHistoryControlSequence = sanitized.pendingControlSequence;
    if (sanitized.visibleText.length > 0) {
      session.history.append(sanitized.visibleText);
    }
    const eventStamp = advanceEventSequence(session);
    return {
      type: "output",
      threadId: session.threadId,
      terminalId: session.terminalId,
      sequence: eventStamp.sequence,
      history: sanitized.visibleText.length > 0 ? session.history : null,
      data: nextEvent.data,
    };
  }

  const process = session.process;
  detachSessionProcess(session, "exited");
  session.exitCode = Number.isInteger(nextEvent.event.exitCode) ? nextEvent.event.exitCode : null;
  session.exitSignal = Number.isInteger(nextEvent.event.signal) ? nextEvent.event.signal : null;
  const eventStamp = advanceEventSequence(session);
  return {
    type: "exit",
    process,
    threadId: session.threadId,
    terminalId: session.terminalId,
    sequence: eventStamp.sequence,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
  };
}
