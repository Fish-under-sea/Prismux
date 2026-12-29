import { useGT } from "gt-react";
import { useStableCallback } from "../hooks/useStableCallback";
import type { AssistantCitation, TerminalContextRecord } from "@prismux/core-contracts";
import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { orchestrationV2WorktreePending } from "@prismux/core-shared/orchestrationV2ThreadError";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import {
  composeSideAskPromptWithCitations,
  consumePendingSideAskCitations,
  deliverCitationToSideThread,
  enqueueSideAskCitation,
  extractSideAskTitleFromPrompt,
} from "~/lib/sideChatPane";
import {
  formatTerminalContextLabel,
  formatTerminalContextReference,
  normalizeTerminalContextText,
  type TerminalContextSelection,
} from "../lib/terminalContext";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@prismux/core-shared/composerContextReferences";
import { readThreadShell } from "../state/entities";
import { useSideChat } from "./chat/useSideChat";
import { deriveBtwThreadTitle } from "./chat/btwMode";
import { useOpenSurfaceInMainView } from "../hooks/useOpenSurfaceInMainView";
import type { ChatRoute } from "./ChatView.route";
import type { ChatSession } from "./ChatView.thread";
import type { ChatProject } from "./ChatView.project";
import type { ChatActivity } from "./ChatView.activity";
import type { ChatPanels } from "./ChatView.actions";

export type ChatSideThread = ReturnType<typeof useChatSideThread>;

/** 处理侧边会话入口、上下文引用和侧边终端操作。 */
export function useChatSideThread({
  chatRoute,
  chatSession,
  chatProject,
  chatActivity,
  chatPanels,
}: {
  readonly chatRoute: ChatRoute;
  readonly chatSession: ChatSession;
  readonly chatProject: ChatProject;
  readonly chatActivity: ChatActivity;
  readonly chatPanels: ChatPanels;
}) {
  const gt = useGT();
  const {
    embedded,
    inSplitWorkspace,
    focusOwnPaneStable,
    panelHostShell,
    canOperateThread,
    serverProjection,
    composerRef,
  } = chatRoute;
  const { isServerThread, activeThread, delegatedFrom, runtimeMode, activeThreadRef } = chatSession;
  const { serverConfig } = chatProject;
  const { setThreadError } = chatActivity;
  const { addTerminalContextToDraftStable, runShellCommandStable } = chatPanels;

  // A delegated task is a remote thread's subagent.
  const isSubagentThread =
    activeThread?.lineage.relationshipToParent === "subagent" || delegatedFrom !== null;
  // Side chats do not nest or start from subagents, and older servers would fork a listed thread.
  const sideChatsOffered =
    !embedded &&
    canOperateThread &&
    activeThread?.lineage.sideChat !== true &&
    !isSubagentThread &&
    serverConfig?.environment.capabilities.sideChats === true;
  const sideChat = useSideChat({
    threadRef: sideChatsOffered && isServerThread ? activeThreadRef : null,
    readSettings: () => ({
      runtimeMode,
      modelSelection: composerRef.current?.getSendContext().selectedModelSelection,
    }),
    onError: (message) => {
      if (activeThread) setThreadError(activeThread.id, message);
    },
  });
  // An embedded thread's commands run in its host's terminal, which is the host's checkout.
  const runsOutsideHostCheckout =
    embedded && (activeThread?.worktreePath ?? null) !== (panelHostShell?.worktreePath ?? null);
  // A maximized panel covers the terminal drawer the command runs in.
  const runSideChatShellCommandStable = useStableCallback((command: string) => {
    if (activeThreadRef) useRightPanelStore.getState().setMaximized(activeThreadRef, false);
    runShellCommandStable(command);
  });
  // Main-thread surfaces show this reason; `/side` sent anyway gets it as a toast.
  const resolveSideChatDisabledReason = (): string | null => {
    if (activeThread?.lineage.sideChat === true) {
      return gt("Side chats cannot start side chats.");
    }
    if (isSubagentThread) {
      return gt("Subagent threads cannot start side chats.");
    }
    if (serverConfig === null) {
      return gt("Side chats are not ready yet. Try again in a moment.");
    }
    if (serverConfig.environment.capabilities.sideChats !== true) {
      return gt("Update this environment's Prismux server to use side chats.");
    }
    if (sideChatsOffered && !isServerThread) {
      return gt("Side chats start after the first message.");
    }
    if (
      sideChat.available &&
      orchestrationV2WorktreePending(
        activeThread?.worktreePath ?? null,
        serverProjection?.runs ?? [],
      )
    ) {
      return gt("Available once the thread's worktree is set up.");
    }
    return null;
  };
  const sideChatDisabledReason = resolveSideChatDisabledReason();
  const canStartSideChat = sideChatsOffered && sideChat.available && !sideChatDisabledReason;
  const askTerminalContextInBtwStable = useStableCallback(
    (selection: TerminalContextSelection, promptPrefix?: string) => {
      const normalizedText = normalizeTerminalContextText(selection.text);
      if (normalizedText.length === 0) return;
      if (!canStartSideChat) {
        addTerminalContextToDraftStable(selection);
        return;
      }
      const producerId = `${selection.terminalId}:${selection.lineStart}-${selection.lineEnd}:${Date.now().toString(36)}`;
      const contextId = toKindScopedComposerContextId("terminal", producerId);
      const label = sanitizeComposerContextLabel(
        formatTerminalContextLabel({
          terminalLabel: selection.terminalLabel,
          lineStart: selection.lineStart,
          lineEnd: selection.lineEnd,
        }),
        "terminal",
      );
      const record: TerminalContextRecord = {
        version: 1,
        kind: "terminal",
        contextId,
        label,
        terminalId: selection.terminalId,
        terminalLabel: selection.terminalLabel,
        lineStart: selection.lineStart,
        lineEnd: selection.lineEnd,
        text: normalizedText,
      };
      const reference = formatTerminalContextReference({
        id: producerId,
        terminalLabel: selection.terminalLabel,
        lineStart: selection.lineStart,
        lineEnd: selection.lineEnd,
      });
      const lead =
        promptPrefix?.trim() ||
        gt("Analyze this terminal error, identify the root cause, and suggest a minimal fix:");
      void sideChat.open({
        text: `${lead}\n\n${reference}`,
        attachments: [],
        context: {
          version: 1,
          records: [record],
        },
        titleSeed: gt("Terminal error diagnosis"),
      });
    },
  );
  const canSideAskFromSelection =
    !embedded &&
    activeThreadRef !== null &&
    canOperateThread &&
    activeThread?.lineage.sideChat !== true &&
    !isSubagentThread &&
    (serverConfig === null || serverConfig.environment.capabilities.sideChats === true);
  const openSideChatStable = useStableCallback(() => {
    const pendingCitations = activeThreadRef ? consumePendingSideAskCitations(activeThreadRef) : [];
    const initialPrompt =
      pendingCitations.length > 0
        ? `${composeSideAskPromptWithCitations(pendingCitations, "")} `
        : undefined;
    void sideChat.open(undefined, initialPrompt ? { initialPrompt } : undefined);
  });
  const quickAskSideChatStable = useStableCallback(
    async (question: string, options?: { readonly titleSeed?: string }) => {
      const trimmed = question.trim();
      if (!trimmed) return false;
      return sideChat.open({
        text: trimmed,
        attachments: [],
        titleSeed: options?.titleSeed
          ? deriveBtwThreadTitle(options.titleSeed)
          : extractSideAskTitleFromPrompt(trimmed),
      });
    },
  );
  const sideAskAssistantTextStable = useStableCallback(
    (citation: AssistantCitation, _sourceAnchor: AssistantCitationSourceAnchor): boolean => {
      if (!canSideAskFromSelection || !activeThreadRef) return false;
      if (inSplitWorkspace) {
        focusOwnPaneStable();
        useRightPanelStore.getState().setSplitDockOpen(true);
      }
      const store = useRightPanelStore.getState();
      const panelState = selectThreadRightPanelState(store.byThreadKey, activeThreadRef);
      const sideChatSurfaces = panelState.surfaces.filter(
        (surface) =>
          surface.kind === "thread" &&
          readThreadShell(scopeThreadRef(activeThreadRef.environmentId, surface.threadId))?.lineage
            .sideChat === true,
      );
      const activeExistingSideChat =
        sideChatSurfaces.find((surface) => surface.id === panelState.activeSurfaceId) ??
        sideChatSurfaces[0] ??
        null;
      if (activeExistingSideChat && activeExistingSideChat.kind === "thread") {
        const sideThreadRef = scopeThreadRef(
          activeThreadRef.environmentId,
          activeExistingSideChat.threadId,
        );
        store.activateSurface(activeThreadRef, activeExistingSideChat.id);
        deliverCitationToSideThread(sideThreadRef, citation);
        return true;
      }
      enqueueSideAskCitation(activeThreadRef, citation);
      store.open(activeThreadRef, "side-chat-empty");
      return true;
    },
  );
  const readCurrentModelSelectionStable = useStableCallback(
    () => composerRef.current?.getSendContext().selectedModelSelection,
  );
  const openSideChatSurfaceStable = useStableCallback(() => {
    if (!activeThreadRef) return;
    if (inSplitWorkspace) focusOwnPaneStable();
    const store = useRightPanelStore.getState();
    const existingSideChat = selectThreadRightPanelState(
      store.byThreadKey,
      activeThreadRef,
    ).surfaces.find(
      (surface) =>
        surface.kind === "thread" &&
        readThreadShell(scopeThreadRef(activeThreadRef.environmentId, surface.threadId))?.lineage
          .sideChat === true,
    );
    if (existingSideChat) {
      store.activateSurface(activeThreadRef, existingSideChat.id);
      return;
    }
    if (canStartSideChat) {
      void sideChat.open();
      return;
    }
    store.open(activeThreadRef, "side-chat-empty");
  });
  const openSurfaceInMainView = useOpenSurfaceInMainView(activeThreadRef);
  const sendSideChatStable = useStableCallback(sideChat.open);

  return {
    sideChatsOffered,
    sideChat,
    runsOutsideHostCheckout,
    runSideChatShellCommandStable,
    sideChatDisabledReason,
    canStartSideChat,
    askTerminalContextInBtwStable,
    canSideAskFromSelection,
    openSideChatStable,
    quickAskSideChatStable,
    sideAskAssistantTextStable,
    readCurrentModelSelectionStable,
    openSideChatSurfaceStable,
    openSurfaceInMainView,
    sendSideChatStable,
  };
}
