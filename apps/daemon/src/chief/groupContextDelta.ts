/**
 * Pure rolling-window delta helper for QQ group `<untrusted_group_context>` synchronization.
 *
 * Ensures each persistent Chief / Group session only receives newly arrived background group
 * messages since its previous successfully dispatched turn, never re-sending already-synced lines
 * and never echoing the current triggering message inside `<untrusted_group_context>`.
 */

export interface GroupContextOwnMessageRef {
  readonly senderId?: string | undefined;
  readonly text: string;
}

export interface GroupContextSyncState {
  readonly syncedWindow: readonly string[];
  readonly recentOwnMessages: readonly GroupContextOwnMessageRef[];
}

export interface ComputeIncrementalGroupContextInput {
  readonly previousState?: GroupContextSyncState | undefined;
  readonly incomingWindow: readonly string[];
  readonly currentMessageText?: string | undefined;
  readonly currentSenderId?: string | undefined;
  readonly maxLines?: number | undefined;
}

export interface ComputeIncrementalGroupContextResult {
  readonly deltaLines: string[];
  readonly nextState: GroupContextSyncState;
}

const TRAILING_SEGMENT_TAG_RE =
  /(?:\s*\[(?:at|image|face|reply|record|video|file|forward|poke|json|xml)\])+$/gi;

function normalizeLine(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").trim();
}

function normalizeComparableText(raw: string): string {
  return raw.replace(TRAILING_SEGMENT_TAG_RE, "").replace(/\s+/g, " ").trim();
}

/**
 * Checks whether a formatted transcript line like `主人·Fish(QQ:1661715118): 我的群id好听吗 [at]`
 * represents the given message text (and optional senderId).
 */
export function transcriptLineMatchesMessage(
  line: string,
  ref: GroupContextOwnMessageRef,
): boolean {
  const targetText = normalizeComparableText(ref.text);
  if (targetText.length === 0) return false;
  const colonIdx = line.indexOf(": ");
  if (colonIdx < 0) return false;
  const header = line.slice(0, colonIdx);
  const body = normalizeComparableText(line.slice(colonIdx + 2));
  if (body.length === 0 || body !== targetText) {
    return false;
  }
  const senderId = ref.senderId?.trim();
  if (senderId && senderId.length > 0 && header.includes("(QQ:")) {
    return header.includes(`(QQ:${senderId})`);
  }
  return true;
}

/**
 * Finds how many leading entries in `incoming` were already synced in `previous`.
 *
 * 1. First prefers the longest exact suffix-of-previous == prefix-of-incoming overlap,
 *    which preserves exact multiplicity even when identical lines (e.g. `[image]`) repeat.
 * 2. If an intermediate line was omitted (e.g. an excluded self-trigger or filtered message
 *    between turns), falls back to the newest anchor line from `previous` found in `incoming`
 *    and skips everything up through that anchor.
 */
function findAlreadySyncedPrefixLength(
  previous: readonly string[],
  incoming: readonly string[],
): number {
  const maxOverlap = Math.min(previous.length, incoming.length);
  for (let len = maxOverlap; len > 0; len -= 1) {
    const startPrev = previous.length - len;
    let matched = true;
    for (let i = 0; i < len; i += 1) {
      if (previous[startPrev + i] !== incoming[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return len;
    }
  }
  for (let prevIdx = previous.length - 1; prevIdx >= 0; prevIdx -= 1) {
    const anchor = previous[prevIdx]!;
    const hitIdx = incoming.lastIndexOf(anchor);
    if (hitIdx >= 0) {
      return hitIdx + 1;
    }
  }
  return 0;
}

export function computeIncrementalGroupContextLines(
  input: ComputeIncrementalGroupContextInput,
): ComputeIncrementalGroupContextResult {
  const maxLines = Math.max(1, input.maxLines ?? 12);
  const rawIncoming = input.incomingWindow
    .map(normalizeLine)
    .filter((line) => line.length > 0)
    .slice(-maxLines);

  const currentRef: GroupContextOwnMessageRef | null =
    input.currentMessageText && input.currentMessageText.trim().length > 0
      ? { senderId: input.currentSenderId, text: input.currentMessageText }
      : null;

  // Strip a trailing line that duplicates the current triggering message itself.
  const effectiveIncoming = [...rawIncoming];
  if (
    currentRef !== null &&
    effectiveIncoming.length > 0 &&
    transcriptLineMatchesMessage(effectiveIncoming[effectiveIncoming.length - 1]!, currentRef)
  ) {
    effectiveIncoming.pop();
  }

  const prevWindow = input.previousState?.syncedWindow ?? [];
  const prevOwnMessages = input.previousState?.recentOwnMessages ?? [];

  const syncedPrefixLen = findAlreadySyncedPrefixLength(prevWindow, effectiveIncoming);
  let deltaLines = effectiveIncoming.slice(syncedPrefixLen);

  // Skip leading delta lines that simply echo the owner's own prior dispatched turn(s)
  // (which are already present verbatim as user messages in the persistent thread).
  while (
    deltaLines.length > 0 &&
    prevOwnMessages.some((ref) => transcriptLineMatchesMessage(deltaLines[0]!, ref))
  ) {
    deltaLines = deltaLines.slice(1);
  }

  const nextOwnMessages: GroupContextOwnMessageRef[] = currentRef
    ? [...prevOwnMessages, currentRef].slice(-6)
    : [...prevOwnMessages];

  // Store the raw window (including any trailing current-turn transcript line if present)
  // so the very next turn's suffix-prefix overlap skips past it cleanly.
  const nextSyncedWindow = rawIncoming.length > 0 ? rawIncoming : [...prevWindow];

  return {
    deltaLines,
    nextState: {
      syncedWindow: nextSyncedWindow,
      recentOwnMessages: nextOwnMessages,
    },
  };
}
