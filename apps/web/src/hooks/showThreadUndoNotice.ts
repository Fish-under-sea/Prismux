import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { msg } from "gt-react";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m, type MessageResolver } from "../i18n/messages";
import { shortcutLabelForCommand } from "../keybindings";
import { announce, cancelAnnouncement } from "../lib/announce";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";
import * as ThreadUndo from "@prismux/client-runtime/state/thread-undo";

export const THREAD_UNDO_NOTICE_TTL_MS = 5_000;

export type ThreadUndoNoticeAction = "Settled" | "Snoozed" | "Unpinned" | "Archived" | "Discarded";

type UndoOptions = {
  action: ThreadUndoNoticeAction;
  undo: () => Promise<AtomCommandResult<unknown, unknown>>;
  failureTitle: string;
  claim: ReturnType<typeof ThreadUndo.begin>;
  commit?: () => void;
};

export type ThreadUndoNotice = {
  id: string;
  action: ThreadUndoNoticeAction;
  count: number;
  revision: number;
  createdAt: number;
  expiresAt: number;
  undo: () => Promise<void>;
  dismiss: () => void;
};

export const useThreadUndoNotice = create<{
  notice: ThreadUndoNotice | null;
  notices: readonly ThreadUndoNotice[];
}>(() => ({
  notice: null,
  notices: [],
}));

const SUMMARY = {
  Settled: msg("Settled {count, plural, one {{count} thread} other {{count} threads}}"),
  Snoozed: msg("Snoozed {count, plural, one {{count} thread} other {{count} threads}}"),
  Unpinned: msg("Unpinned {count, plural, one {{count} thread} other {{count} threads}}"),
  Archived: msg("Archived {count, plural, one {{count} thread} other {{count} threads}}"),
  Discarded: msg("Discarded {count, plural, one {{count} draft} other {{count} drafts}}"),
} satisfies Record<ThreadUndoNoticeAction, string>;

const UNDONE = {
  Settled: msg("Undid settle of {count, plural, one {{count} thread} other {{count} threads}}"),
  Snoozed: msg("Undid snooze of {count, plural, one {{count} thread} other {{count} threads}}"),
  Unpinned: msg("Undid unpin of {count, plural, one {{count} thread} other {{count} threads}}"),
  Archived: msg("Undid archive of {count, plural, one {{count} thread} other {{count} threads}}"),
  Discarded: msg("Undid discard of {count, plural, one {{count} draft} other {{count} drafts}}"),
} satisfies Record<ThreadUndoNoticeAction, string>;

export function threadUndoNoticeSummary(
  notice: Pick<ThreadUndoNotice, "action" | "count">,
  resolve: MessageResolver = m,
): string {
  return resolve(SUMMARY[notice.action], { count: notice.count });
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function threadUndoLabel(
  keybindings: Parameters<typeof shortcutLabelForCommand>[0],
  resolve: MessageResolver = m,
) {
  const shortcut = shortcutLabelForCommand(keybindings, "thread.undo");
  return shortcut ? resolve(msg("{shortcut} to undo", { shortcut })) : resolve(msg("Undo"));
}

let announcedSummary: string | null = null;

// A live region that mounts already filled is skipped by screen readers, and settling
// usually moves focus to the next thread at the same moment, so the notice is announced
// separately from the alert that shows it.
function setNotices(notices: readonly ThreadUndoNotice[]) {
  const latest = notices[0] ?? null;
  useThreadUndoNotice.setState({ notice: latest, notices });
  const summary = latest ? threadUndoNoticeSummary(latest) : null;
  if (summary === announcedSummary) return;
  announcedSummary = summary;
  if (summary) {
    const label = threadUndoLabel(appAtomRegistry.get(primaryServerKeybindingsAtom));
    announce(m(msg("{summary}, {label}", { summary, label })), "thread-undo-notice");
  } else {
    cancelAnnouncement("thread-undo-notice");
  }
}

type StoredUndoEntry = UndoOptions & { readonly recordedAt: number };

let liveUndos: StoredUndoEntry[] = [];
let expiry: ReturnType<typeof setTimeout> | undefined;
let noticeRevision = 0;
let noticeCreatedAt = 0;
let noticeExpiresAt = 0;
// A new notice owns mod+z even inside a text field, until the user presses
// another key or edits text. After that, mod+z is the field's own undo again.
let shortcutClaimed = false;

function refreshNotice() {
  const stale = liveUndos.filter(({ claim }) => !claim.isCurrent());
  liveUndos = liveUndos.filter((entry) => !stale.includes(entry));
  for (const entry of stale) entry.commit?.();
  if (liveUndos.length === 0) {
    clearTimeout(expiry);
    expiry = undefined;
    shortcutClaimed = false;
    setNotices([]);
    return;
  }

  // Group contiguous actions from newest to oldest so multi-action undo flows queue cleanly.
  const groups: StoredUndoEntry[][] = [];
  for (let index = liveUndos.length - 1; index >= 0; index -= 1) {
    const entry = liveUndos[index]!;
    const currentGroup = groups.at(-1);
    if (currentGroup && currentGroup[0]!.action === entry.action) {
      currentGroup.push(entry);
    } else {
      groups.push([entry]);
    }
  }

  const notices: ThreadUndoNotice[] = groups.map((group, groupIndex) => {
    const head = group[0]!;
    return {
      id: `undo:${head.action}:${groupIndex}:${head.recordedAt}`,
      action: head.action,
      count: group.length,
      revision: noticeRevision,
      createdAt: head.recordedAt || noticeCreatedAt,
      expiresAt: noticeExpiresAt,
      dismiss: () => {
        const dismissed = group.filter((entry) => liveUndos.includes(entry));
        liveUndos = liveUndos.filter((entry) => !group.includes(entry));
        for (const { claim, commit } of dismissed) {
          claim.finish();
          commit?.();
        }
        refreshNotice();
      },
      undo: async () => {
        const current = group.filter(
          (entry) => liveUndos.includes(entry) && entry.claim.isCurrent(),
        );
        liveUndos = liveUndos.filter((entry) => !group.includes(entry));
        // Claim before awaiting to prevent repeated actions restoring a group twice.
        for (const entry of current) entry.claim.finish();
        refreshNotice();
        let undone = 0;
        await Promise.all(
          current.map(async ({ undo, failureTitle }) => {
            const reportFailure = (error: unknown) => {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: failureTitle,
                  description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
                }),
              );
            };
            try {
              const result = await undo();
              if (result._tag === "Success") undone++;
              else if (!isAtomCommandInterrupted(result)) {
                reportFailure(squashAtomCommandFailure(result));
              }
            } catch (error) {
              reportFailure(error);
            }
          }),
        );
        // Failures already raise a toast, so only what was actually restored is spoken.
        if (undone > 0) {
          announce(m(UNDONE[head.action], { count: undone }));
        }
      },
    };
  });

  setNotices(notices);
}

ThreadUndo.subscribe(refreshNotice);

export function undoLatestThreadAction(): boolean {
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) return false;
  void notice.undo();
  return true;
}

/** Dismisses the floating undo toast early and commits pending deferred cleanup cleanly. */
export function dismissThreadUndoNotice(): void {
  clearTimeout(expiry);
  expiry = undefined;
  shortcutClaimed = false;
  const dismissed = liveUndos;
  liveUndos = [];
  for (const { claim, commit } of dismissed) {
    claim.finish();
    commit?.();
  }
  refreshNotice();
}

/** Whether mod+z should undo the notice's actions even while a text field is focused. */
export function threadUndoClaimsShortcut(): boolean {
  return shortcutClaimed && useThreadUndoNotice.getState().notice !== null;
}

/** Called on any other keypress or text edit; hands mod+z back to text fields. */
export function releaseThreadUndoShortcut() {
  shortcutClaimed = false;
}

/** Shows one compact confirmation for the currently undoable thread actions. */
export function showThreadUndoNotice(options: UndoOptions) {
  if (!options.claim.isCurrent()) return;
  const now = Date.now();
  liveUndos.push({ ...options, recordedAt: now });
  noticeRevision += 1;
  noticeCreatedAt = now;
  noticeExpiresAt = noticeCreatedAt + THREAD_UNDO_NOTICE_TTL_MS;
  shortcutClaimed = true;
  refreshNotice();
  clearTimeout(expiry);
  expiry = setTimeout(() => {
    const expired = liveUndos;
    liveUndos = [];
    for (const { claim, commit } of expired) {
      claim.finish();
      commit?.();
    }
    refreshNotice();
  }, THREAD_UNDO_NOTICE_TTL_MS);
}
