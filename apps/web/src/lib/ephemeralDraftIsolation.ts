import type { ScopedThreadRef } from "@prismux/core-contracts";

import type { ComposerThreadTarget, DraftId, DraftSessionState } from "../composerDraftStore";

export type EphemeralDraftSessionLike = Pick<
  DraftSessionState,
  "ephemeral" | "awaitingConversation" | "promotedTo"
>;

/**
 * Checks whether an unsent startup/blank draft has not yet produced a real conversation
 * and must therefore stay isolated from both the top tab bar and other conversations' config.
 */
export function isIsolatedEphemeralDraftSession(
  session: EphemeralDraftSessionLike | null | undefined,
  promotedRedirect?: ScopedThreadRef | null,
): boolean {
  if (!session) return false;
  if (session.promotedTo || promotedRedirect) return false;
  return session.ephemeral === true || session.awaitingConversation === true;
}

/**
 * Returns true when an ephemeral draft has not yet produced a real conversation and therefore
 * must remain out of the top workspace tab bar ("未产生对话不创建标签页").
 */
export function isEphemeralDraftAwaitingConversation(input: {
  readonly draftSession: EphemeralDraftSessionLike | null | undefined;
  readonly promotedRedirect?: ScopedThreadRef | null | undefined;
}): boolean {
  return isIsolatedEphemeralDraftSession(input.draftSession, input.promotedRedirect);
}

/**
 * Decides whether model/option edits on a composer target may update global sticky preferences.
 * Unsent ephemeral new-session screens stay strictly isolated so picking a model or thinking
 * effort before starting a conversation never leaks into other conversations when switching away.
 */
export function shouldPersistStickyModelForTarget(
  target: ComposerThreadTarget | null | undefined,
  draftStore: {
    readonly getDraftSession: (draftId: DraftId) => EphemeralDraftSessionLike | null;
    readonly getPromotedDraftRedirect?: (draftId: DraftId) => ScopedThreadRef | null;
  },
): boolean {
  if (!target || typeof target !== "string") {
    return true;
  }
  const session = draftStore.getDraftSession(target);
  if (!session) {
    return true;
  }
  return !isIsolatedEphemeralDraftSession(session, draftStore.getPromotedDraftRedirect?.(target));
}
