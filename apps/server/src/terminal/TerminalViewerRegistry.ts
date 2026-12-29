export interface TerminalGrid {
  readonly cols: number;
  readonly rows: number;
}

/** One client connection attached to a terminal, possibly through several streams. */
export interface TerminalViewer {
  streams: number;
  grid: TerminalGrid | null;
  answersQueries: boolean;
}

export interface TerminalViewerRegistry {
  readonly nextAnonymousViewerId: () => string;
  readonly retain: (sessionKey: string, viewerId: string, grid: TerminalGrid | null) => void;
  /** Returns whether the viewer left, which can grow the shared grid. */
  readonly release: (sessionKey: string, viewerId: string) => boolean;
  /** Updates an attached viewer's reported grid; returns false if the viewer is not attached. */
  readonly updateGrid: (sessionKey: string, viewerId: string, grid: TerminalGrid) => boolean;
  // The first attached viewer to answer a query keeps answering until it detaches.
  readonly acceptsQueryReply: (sessionKey: string, viewerId: string | undefined) => boolean;
  // The smallest attached viewer bounds each axis, so every viewer can draw the whole grid.
  readonly sharedGrid: (sessionKey: string) => TerminalGrid | null;
  /** Attached viewers own the size; a caller's own size only applies when none has reported one. */
  readonly withSharedGrid: <
    A extends { readonly cols?: number | undefined; readonly rows?: number | undefined },
  >(
    sessionKey: string,
    input: A,
  ) => A;
}

export function makeTerminalViewerRegistry(): TerminalViewerRegistry {
  const terminalViewers = new Map<string, Map<string, TerminalViewer>>();
  let anonymousViewerCount = 0;

  const nextAnonymousViewerId = () => `stream:${++anonymousViewerCount}`;

  const retain = (sessionKey: string, viewerId: string, grid: TerminalGrid | null) => {
    let viewers = terminalViewers.get(sessionKey);
    if (!viewers) {
      viewers = new Map();
      terminalViewers.set(sessionKey, viewers);
    }
    const viewer = viewers.get(viewerId);
    if (viewer) {
      viewer.streams += 1;
      // After a viewer's first size, resizes own it; attach retries resend the original size.
      viewer.grid ??= grid;
    } else {
      viewers.set(viewerId, { streams: 1, grid, answersQueries: false });
    }
  };

  const release = (sessionKey: string, viewerId: string): boolean => {
    const viewers = terminalViewers.get(sessionKey);
    const viewer = viewers?.get(viewerId);
    if (!viewers || !viewer) return false;
    viewer.streams -= 1;
    if (viewer.streams > 0) return false;
    viewers.delete(viewerId);
    if (viewers.size === 0) terminalViewers.delete(sessionKey);
    return true;
  };

  const updateGrid = (sessionKey: string, viewerId: string, grid: TerminalGrid): boolean => {
    const viewer = terminalViewers.get(sessionKey)?.get(viewerId);
    if (!viewer) return false;
    viewer.grid = grid;
    return true;
  };

  const acceptsQueryReply = (sessionKey: string, viewerId: string | undefined): boolean => {
    const viewers = terminalViewers.get(sessionKey);
    const viewer = viewerId === undefined ? undefined : viewers?.get(viewerId);
    if (viewerId !== undefined && !viewer) return false;
    if (viewer?.answersQueries) return true;
    for (const other of viewers?.values() ?? []) {
      if (other.answersQueries) return false;
    }
    if (viewer) viewer.answersQueries = true;
    return true;
  };

  const sharedGrid = (sessionKey: string): TerminalGrid | null => {
    let shared: TerminalGrid | null = null;
    for (const viewer of terminalViewers.get(sessionKey)?.values() ?? []) {
      if (!viewer.grid) continue;
      shared = shared
        ? {
            cols: Math.min(shared.cols, viewer.grid.cols),
            rows: Math.min(shared.rows, viewer.grid.rows),
          }
        : viewer.grid;
    }
    return shared;
  };

  const withSharedGrid = <
    A extends { readonly cols?: number | undefined; readonly rows?: number | undefined },
  >(
    sessionKey: string,
    input: A,
  ): A => {
    const shared = sharedGrid(sessionKey);
    return shared ? { ...input, cols: shared.cols, rows: shared.rows } : input;
  };

  return {
    nextAnonymousViewerId,
    retain,
    release,
    updateGrid,
    acceptsQueryReply,
    sharedGrid,
    withSharedGrid,
  };
}
