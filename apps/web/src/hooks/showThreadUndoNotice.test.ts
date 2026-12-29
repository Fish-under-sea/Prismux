import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import { announce, cancelAnnouncement } from "../lib/announce";
import {
  THREAD_UNDO_NOTICE_TTL_MS,
  dismissThreadUndoNotice,
  pauseThreadUndoExpiry,
  releaseThreadUndoShortcut,
  resumeThreadUndoExpiry,
  showThreadUndoNotice,
  threadUndoClaimsShortcut,
  threadUndoNoticeSummary,
  useThreadUndoNotice,
} from "./showThreadUndoNotice";
import * as ThreadUndo from "@prismux/client-runtime/state/thread-undo";

vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
  const undo = vi.fn(async () => AsyncResult.success(undefined));
  const claim = ThreadUndo.begin("pin", "env/thread");
  const options = { action: "Unpinned" as const, failureTitle: "Restore failed", undo, claim };
  return { add, undo, claim, options };
}

function notice() {
  const value = useThreadUndoNotice.getState().notice;
  if (!value) throw new Error("Undo notice is missing");
  return value;
}

describe("thread undo notice", () => {
  it("drops invalidated claims immediately and rejects a captured stale undo", async () => {
    const { undo, options } = setup();
    showThreadUndoNotice(options);
    const stale = notice();
    ThreadUndo.invalidate("pin", "env/thread");
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/thread") });
    await stale.undo();
    expect(undo).not.toHaveBeenCalled();
    await notice().undo();
    expect(undo).toHaveBeenCalledOnce();
  });

  it("claims mod+z from text fields until the user types, then again for a new notice", () => {
    const { options } = setup();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice(options);
    expect(threadUndoClaimsShortcut()).toBe(true);
    releaseThreadUndoShortcut();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/next") });
    expect(threadUndoClaimsShortcut()).toBe(true);
  });

  it("stops claiming mod+z once nothing is left to undo", async () => {
    const { options } = setup();
    showThreadUndoNotice(options);
    await notice().undo();
    expect(threadUndoClaimsShortcut()).toBe(false);
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/expiring") });
    vi.advanceTimersByTime(THREAD_UNDO_NOTICE_TTL_MS - 1);
    expect(threadUndoClaimsShortcut()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(threadUndoClaimsShortcut()).toBe(false);
  });

  it("announces each new summary once, and cancels it when the notice clears", async () => {
    const { options } = setup();
    vi.mocked(announce).mockClear();
    vi.mocked(cancelAnnouncement).mockClear();
    showThreadUndoNotice(options);
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Unpinned 1 thread, /),
      "thread-undo-notice",
    );
    ThreadUndo.invalidate("pin", "env/other");
    expect(announce).toHaveBeenCalledOnce();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/second") });
    expect(announce).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Unpinned 2 threads, /),
      "thread-undo-notice",
    );
    await notice().undo();
    expect(cancelAnnouncement).toHaveBeenCalledWith("thread-undo-notice");
  });

  it("announces that the undo happened, naming the undone action", async () => {
    const { options } = setup();
    showThreadUndoNotice(options);
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(announce).toHaveBeenCalledExactlyOnceWith("Undid unpin of 1 thread");
  });

  it("does not announce an undo that failed", async () => {
    const { options, add } = setup();
    showThreadUndoNotice({
      ...options,
      undo: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    });
    vi.mocked(announce).mockClear();
    await notice().undo();
    expect(add).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalled();
  });

  it("dismisses early via dismissThreadUndoNotice, commits deferred cleanup, and releases mod+z", () => {
    const { options } = setup();
    const commit = vi.fn();
    showThreadUndoNotice({ ...options, commit });
    expect(threadUndoNoticeSummary(notice())).toBe("Unpinned 1 thread");
    expect(threadUndoClaimsShortcut()).toBe(true);

    dismissThreadUndoNotice();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(threadUndoClaimsShortcut()).toBe(false);
    expect(commit).toHaveBeenCalledOnce();
    expect(cancelAnnouncement).toHaveBeenCalledWith("thread-undo-notice");
  });

  it("queues consecutive same-action undo operations separated by >50ms as separate stacked cards", () => {
    const { options } = setup();
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      claim: ThreadUndo.begin("settle", "env/first"),
    });
    vi.advanceTimersByTime(300);
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      claim: ThreadUndo.begin("settle", "env/second"),
    });
    const notices = useThreadUndoNotice.getState().notices;
    expect(notices).toHaveLength(2);
    expect(notices[0]!.count).toBe(1);
    expect(notices[1]!.count).toBe(1);
    expect(notices[0]!.id).not.toBe(notices[1]!.id);
    expect(notices[0]!.createdAt).toBeGreaterThan(notices[1]!.createdAt);
  });

  it("expires each queued card on its own independent timer without resetting older cards, and freezes exact remaining time while paused", () => {
    const { options } = setup();
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      claim: ThreadUndo.begin("settle", "env/early"),
    });
    const earlyInitialRevision = useThreadUndoNotice.getState().notices[0]!.revision;

    // 两张卡错开出现，确保首张卡的剩余时长与两次通知的时间差不同。
    const staggerMs = 2_500;
    const earlyRemainingMs = THREAD_UNDO_NOTICE_TTL_MS - staggerMs;
    vi.advanceTimersByTime(staggerMs);
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      claim: ThreadUndo.begin("settle", "env/late"),
    });
    const afterSecond = useThreadUndoNotice.getState().notices;
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond[1]!.revision).toBe(earlyInitialRevision);
    expect(afterSecond[1]!.remainingMs).toBe(earlyRemainingMs);
    expect(afterSecond[0]!.remainingMs).toBe(THREAD_UNDO_NOTICE_TTL_MS);

    pauseThreadUndoExpiry();
    vi.advanceTimersByTime(10_000);
    const paused = useThreadUndoNotice.getState().notices;
    expect(paused).toHaveLength(2);
    expect(paused[1]!.paused).toBe(true);
    expect(paused[1]!.revision).toBe(earlyInitialRevision);
    expect(paused[1]!.remainingMs).toBe(earlyRemainingMs);
    expect(paused[0]!.paused).toBe(true);
    expect(paused[0]!.revision).toBe(afterSecond[0]!.revision);
    expect(paused[0]!.remainingMs).toBe(THREAD_UNDO_NOTICE_TTL_MS);

    resumeThreadUndoExpiry();
    vi.advanceTimersByTime(earlyRemainingMs - 1);
    expect(useThreadUndoNotice.getState().notices).toHaveLength(2);
    vi.advanceTimersByTime(1);
    const remaining = useThreadUndoNotice.getState().notices;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.id).toBe(afterSecond[0]!.id);
    expect(remaining[0]!.remainingMs).toBe(staggerMs);

    vi.advanceTimersByTime(staggerMs - 1);
    expect(useThreadUndoNotice.getState().notices).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(useThreadUndoNotice.getState().notices).toHaveLength(0);
  });
});
