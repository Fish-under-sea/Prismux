import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  occluded: false,
  getConnectionInfo: vi.fn(),
  requestJson: vi.fn(),
  fetchSystemResources: vi.fn(),
}));

vi.mock("~/prismux/PrismuxRuntimeProvider", () => ({
  useOptionalPrismuxRuntime: () => ({ occluded: mockState.occluded }),
}));

vi.mock("~/prismux/daemonClient", () => ({
  prismuxDaemonClient: {
    getConnectionInfo: (...args: unknown[]) => mockState.getConnectionInfo(...args),
    requestJson: (...args: unknown[]) => mockState.requestJson(...args),
    fetchSystemResources: (...args: unknown[]) => mockState.fetchSystemResources(...args),
  },
}));

import { useDaemonPtySessions } from "./SessionOverviewPanel";

function setupVisibilityStub(initial: DocumentVisibilityState) {
  const originalDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
  let current = initial;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => current,
  });
  return {
    set(next: DocumentVisibilityState) {
      current = next;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    [Symbol.dispose]() {
      if (originalDescriptor) {
        Object.defineProperty(Document.prototype, "visibilityState", originalDescriptor);
      }
      delete (document as { visibilityState?: unknown }).visibilityState;
    },
  };
}

describe("useDaemonPtySessions", () => {
  it("pauses 15s daemon PTY polling when document is hidden or occluded and skips re-renders on identical snapshots", async () => {
    using _timers = fakeTimers();
    using visibility = setupVisibilityStub("hidden");

    mockState.occluded = false;
    mockState.getConnectionInfo.mockReset().mockResolvedValue({
      ready: true,
      baseUrl: "http://127.0.0.1:43123",
    });
    mockState.requestJson.mockReset().mockResolvedValue({
      result: {
        sessions: [
          {
            ptyId: "pty-1",
            title: "vp dev",
            command: "pnpm dev",
            cwd: "/work/prismux",
            pid: 1001,
            alive: true,
            stale: false,
            group: "dev",
          },
        ],
      },
    });
    mockState.fetchSystemResources.mockReset().mockResolvedValue({ ptys: [] });

    let commitCount = 0;
    let latestIds: string[] = [];

    function Probe(props: { readonly occludedFlag?: boolean }) {
      void props.occludedFlag;
      const sessions = useDaemonPtySessions(undefined);
      useEffect(() => {
        commitCount += 1;
        latestIds = sessions.map((session) => session.id);
      });
      return <output data-testid="pty-count">{sessions.length}</output>;
    }

    // Start hidden: must not poll on mount or during 60s of timer ticks.
    await using screen = await render(<Probe />, { router: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockState.requestJson).toHaveBeenCalledTimes(0);

    // Becoming visible resumes polling immediately and populates sessions.
    await act(async () => {
      visibility.set("visible");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockState.requestJson).toHaveBeenCalledTimes(1);
    expect(latestIds).toEqual(["pty-1"]);

    // Subsequent 15s poll returning an identical snapshot must NOT trigger a re-render.
    const commitsAfterFirstLoad = commitCount;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await Promise.resolve();
    });
    expect(mockState.requestJson).toHaveBeenCalledTimes(2);
    expect(commitCount).toBe(commitsAfterFirstLoad);

    // Becoming occluded stops polling completely.
    mockState.occluded = true;
    await screen.rerender(<Probe occludedFlag={true} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockState.requestJson).toHaveBeenCalledTimes(2);

    // Restoring unoccluded state resumes polling and updates when payload actually changes.
    mockState.requestJson.mockResolvedValueOnce({
      result: {
        sessions: [
          {
            ptyId: "pty-1",
            title: "vp dev",
            command: "pnpm dev",
            cwd: "/work/prismux",
            pid: 1001,
            alive: true,
            stale: false,
            group: "dev",
          },
          {
            ptyId: "pty-2",
            title: "tests",
            command: "vp test",
            cwd: "/work/prismux",
            pid: 1002,
            alive: true,
            stale: false,
            group: "test",
          },
        ],
      },
    });
    mockState.occluded = false;
    await screen.rerender(<Probe occludedFlag={false} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockState.requestJson).toHaveBeenCalledTimes(3);
    expect(latestIds).toEqual(["pty-1", "pty-2"]);
  });
});
