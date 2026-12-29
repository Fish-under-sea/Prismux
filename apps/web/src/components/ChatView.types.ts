import type { EnvironmentId, ThreadId } from "@prismux/core-contracts";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import type { DraftId } from "../composerDraftStore";

export interface ChatViewSplitPaneProps {
  readonly paneId: string;
  readonly isFocused: boolean;
  readonly onFocusPane: () => void;
}

export type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      /** A side chat in its parent's right panel; the parent keeps the keyboard and workspace UI. */
      embedded?: SideChatParentPanel;
      /** Split-pane ownership metadata when rendered inside a multi-pane workspace split. */
      splitPane?: ChatViewSplitPaneProps;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embedded?: never;
      /** Split-pane ownership metadata when rendered inside a multi-pane workspace split. */
      splitPane?: ChatViewSplitPaneProps;
      routeKind: "draft";
      draftId: DraftId;
    };
