import type { ScopedProjectRef, ScopedThreadRef, ThreadId } from "@prismux/core-contracts";

import type { DraftId } from "./composerDraftStore";

type SettleAndAdvance = (threadRef: ScopedThreadRef) => void;

let registeredSettleAndAdvance: SettleAndAdvance | null = null;

export function registerSettleAndAdvance(handler: SettleAndAdvance): () => void {
  registeredSettleAndAdvance = handler;
  return () => {
    if (registeredSettleAndAdvance === handler) registeredSettleAndAdvance = null;
  };
}

/** False means no sidebar is mounted; settle in place. */
export function settleAndAdvance(threadRef: ScopedThreadRef): boolean {
  if (!registeredSettleAndAdvance) return false;
  registeredSettleAndAdvance(threadRef);
  return true;
}

export type PostSettleNavigationTarget =
  | {
      readonly kind: "stay";
    }
  | {
      readonly kind: "ephemeral-new-session";
      readonly projectRef: ScopedProjectRef;
    }
  | {
      readonly kind: "index";
    };

export interface PlanPostSettleTargetInput {
  /** Scoped thread key of the thread being settled, snoozed, archived, or deleted. */
  readonly threadKey: string;
  /** Scoped thread key currently active in the router, or null if not viewing a server thread. */
  readonly currentRouteThreadKey: string | null;
  /** Project context of the wrapped-up thread (preserved for quick follow-up chat). */
  readonly threadProjectRef: ScopedProjectRef | null;
  /** Optional fallback project ref when the wrapped-up thread's project is unavailable. */
  readonly fallbackProjectRef?: ScopedProjectRef | null | undefined;
}

/**
 * Pure post-settle / post-archive / post-delete target planner:
 * - Background operations (`currentRouteThreadKey !== threadKey`) stay put (`kind: "stay"`).
 * - Wrapping up the currently viewed thread NEVER auto-jumps into another old thread; it lands
 *   on a pure UI-only ephemeral new-session view preserving project context (or `/` if none).
 */
export function planPostSettleTarget(input: PlanPostSettleTargetInput): PostSettleNavigationTarget {
  if (input.currentRouteThreadKey !== input.threadKey) {
    return { kind: "stay" };
  }
  const projectRef = input.threadProjectRef ?? input.fallbackProjectRef ?? null;
  if (projectRef) {
    return { kind: "ephemeral-new-session", projectRef };
  }
  return { kind: "index" };
}

export interface NavigateToEphemeralNewSessionDeps {
  readonly handleNewThread: (
    projectRef: ScopedProjectRef,
    options?: {
      readonly replace?: boolean;
      readonly ephemeral?: boolean;
    },
  ) => Promise<{ readonly draftId: DraftId; readonly threadId: ThreadId } | null>;
  readonly navigateToIndex: () => unknown;
  /** Optional hook to close the wrapped-up thread's workspace tab after landing on the new session. */
  readonly closeThreadTab?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

export async function navigateToEphemeralNewSession(
  target: Exclude<PostSettleNavigationTarget, { readonly kind: "stay" }>,
  deps: NavigateToEphemeralNewSessionDeps,
  options?: {
    readonly replace?: boolean | undefined;
    readonly closedThreadRef?: ScopedThreadRef | null | undefined;
  },
): Promise<void> {
  if (target.kind === "ephemeral-new-session") {
    const opened = await deps
      .handleNewThread(target.projectRef, {
        replace: options?.replace ?? true,
        ephemeral: true,
      })
      .catch(() => null);
    if (opened !== null) {
      if (options?.closedThreadRef) {
        deps.closeThreadTab?.(options.closedThreadRef);
      }
      return;
    }
  }
  if (options?.closedThreadRef) {
    deps.closeThreadTab?.(options.closedThreadRef);
  }
  await deps.navigateToIndex();
}

export interface PlanPostSettleNavigationInput
  extends PlanPostSettleTargetInput, NavigateToEphemeralNewSessionDeps {
  readonly replace?: boolean | undefined;
  readonly closedThreadRef?: ScopedThreadRef | null | undefined;
}

/**
 * Convenience adapter matching Sidebar's `planForwardNavigation` signature (`(() => void) | null`):
 * returns `null` when parking a background thread, or a thunk that lands on an ephemeral
 * new-session screen instead of auto-advancing into the next old conversation.
 */
export function planPostSettleNavigation(
  input: PlanPostSettleNavigationInput,
): (() => void) | null {
  const target = planPostSettleTarget(input);
  if (target.kind === "stay") {
    return null;
  }
  return () => {
    void navigateToEphemeralNewSession(
      target,
      {
        handleNewThread: input.handleNewThread,
        navigateToIndex: input.navigateToIndex,
        closeThreadTab: input.closeThreadTab,
      },
      {
        replace: input.replace ?? true,
        closedThreadRef: input.closedThreadRef ?? null,
      },
    );
  };
}
