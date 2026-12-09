import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  RuntimeMode,
  ScopedThreadRef,
} from "@prismux/core-contracts";
import { createModelSelection } from "@prismux/core-shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useState } from "react";
import { m } from "~/i18n/messages";
import { newMessageId, newThreadId } from "~/lib/utils";
import {
  extractSubscriptionOrchestrationBlockedError,
  PRISMUX_SUBSCRIPTION_BLOCKED_EVENT,
} from "~/prismux/SubscriptionOrchestrationBlockedDialog";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { toastManager } from "../ui/toast";
import {
  deriveArenaBranchNames,
  useSplitArenaStore,
  type ArenaModelChoice,
  type SplitArenaSession,
} from "./splitArenaStore";
import { useWorkspaceTabsStore } from "./workspaceTabsStore";

export interface LaunchSplitArenaInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly baseBranch: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompt: string;
  readonly branchToken?: string | undefined;
  readonly left: ArenaModelChoice;
  readonly right: ArenaModelChoice;
}

function summarizeArenaTitle(prompt: string, modelLabel: string, sideLabel: "A" | "B"): string {
  const clean = prompt.replace(/\s+/g, " ").trim();
  const excerpt = clean.length > 26 ? `${clean.slice(0, 25)}…` : clean || "Arena";
  return `[${sideLabel} · ${modelLabel}] ${excerpt}`;
}

export function useSplitArenaLauncher() {
  const navigate = useNavigate();
  const [launching, setLaunching] = useState(false);
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const launchArena = async (input: LaunchSplitArenaInput): Promise<SplitArenaSession | null> => {
    const trimmedPrompt = input.prompt.trim();
    if (trimmedPrompt.length === 0 || launching) {
      return null;
    }

    setLaunching(true);
    return await Promise.resolve()
      .then(async (): Promise<SplitArenaSession | null> => {
        const nowIso = new Date().toISOString();
        const arenaId = `arena-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const { leftBranch, rightBranch } = deriveArenaBranchNames({
          leftModel: input.left.modelDisplayName || input.left.model,
          rightModel: input.right.modelDisplayName || input.right.model,
          token: input.branchToken,
        });

        const leftThreadId = newThreadId();
        const rightThreadId = newThreadId();
        const leftRef: ScopedThreadRef = scopeThreadRef(input.environmentId, leftThreadId);
        const rightRef: ScopedThreadRef = scopeThreadRef(input.environmentId, rightThreadId);

        const leftTitle = summarizeArenaTitle(trimmedPrompt, input.left.displayName, "A");
        const rightTitle = summarizeArenaTitle(trimmedPrompt, input.right.displayName, "B");

        const leftModelSelection = createModelSelection(input.left.instanceId, input.left.model);
        const rightModelSelection = createModelSelection(input.right.instanceId, input.right.model);

        // Launch both isolated worktree threads concurrently.
        const [leftResult, rightResult] = await Promise.all([
          startThreadTurn({
            environmentId: input.environmentId,
            input: {
              threadId: leftThreadId,
              message: {
                messageId: newMessageId(),
                role: "user",
                text: trimmedPrompt,
                attachments: [],
              },
              modelSelection: leftModelSelection,
              titleSeed: leftTitle,
              runtimeMode: input.runtimeMode,
              interactionMode: "default",
              createdAt: nowIso,
              bootstrap: {
                createThread: {
                  projectId: input.projectId,
                  workspaceId: null,
                  title: leftTitle,
                  modelSelection: leftModelSelection,
                  runtimeMode: input.runtimeMode,
                  interactionMode: "default",
                  branch: leftBranch,
                  worktreePath: null,
                  createdAt: nowIso,
                },
                prepareWorktree: {
                  requireWorktree: true,
                  projectCwd: input.projectCwd,
                  baseBranch: input.baseBranch,
                  branch: leftBranch,
                  startFromOrigin: false,
                },
                runSetupScript: true,
              },
            },
          }),
          startThreadTurn({
            environmentId: input.environmentId,
            input: {
              threadId: rightThreadId,
              message: {
                messageId: newMessageId(),
                role: "user",
                text: trimmedPrompt,
                attachments: [],
              },
              modelSelection: rightModelSelection,
              titleSeed: rightTitle,
              runtimeMode: input.runtimeMode,
              interactionMode: "default",
              createdAt: nowIso,
              bootstrap: {
                createThread: {
                  projectId: input.projectId,
                  workspaceId: null,
                  title: rightTitle,
                  modelSelection: rightModelSelection,
                  runtimeMode: input.runtimeMode,
                  interactionMode: "default",
                  branch: rightBranch,
                  worktreePath: null,
                  createdAt: nowIso,
                },
                prepareWorktree: {
                  requireWorktree: true,
                  projectCwd: input.projectCwd,
                  baseBranch: input.baseBranch,
                  branch: rightBranch,
                  startFromOrigin: false,
                },
                runSetupScript: true,
              },
            },
          }),
        ]);

        const reportFailureIfAny = (
          result: typeof leftResult,
          competitor: ArenaModelChoice,
        ): boolean => {
          if (result._tag !== "Failure") return false;
          if (isAtomCommandInterrupted(result)) return true;
          const error = squashAtomCommandFailure(result);
          const blocked = extractSubscriptionOrchestrationBlockedError(
            error,
            competitor.driverKind,
          );
          if (blocked) {
            window.dispatchEvent(
              new CustomEvent(PRISMUX_SUBSCRIPTION_BLOCKED_EVENT, { detail: blocked }),
            );
            return true;
          }
          toastManager.add({
            type: "error",
            title: m(msg("Split Arena competitor failed to start")),
            description: `${competitor.displayName}: ${thrownErrorMessage(error, m) ?? m(msg("Unknown error"))}`,
          });
          return true;
        };

        const leftFailed = reportFailureIfAny(leftResult, input.left);
        const rightFailed = reportFailureIfAny(rightResult, input.right);
        if (leftFailed && rightFailed) {
          return null;
        }

        const tabsStore = useWorkspaceTabsStore.getState();
        const leftPaneId = tabsStore.primaryPaneId;
        tabsStore.openTab(
          {
            kind: "thread",
            title: leftTitle,
            providerId: input.left.driverKind,
            instanceId: input.left.instanceId,
            model: input.left.model,
            environmentId: leftRef.environmentId,
            threadId: leftRef.threadId,
          },
          leftPaneId,
        );

        const rightPaneId =
          tabsStore.splitPane(
            leftPaneId,
            "horizontal",
            {
              kind: "thread",
              title: rightTitle,
              providerId: input.right.driverKind,
              instanceId: input.right.instanceId,
              model: input.right.model,
              environmentId: rightRef.environmentId,
              threadId: rightRef.threadId,
            },
            "after",
          ) ?? leftPaneId;

        const session: SplitArenaSession = {
          id: arenaId,
          environmentId: input.environmentId,
          projectId: input.projectId,
          projectCwd: input.projectCwd,
          baseBranch: input.baseBranch,
          promptPreview: trimmedPrompt.slice(0, 120),
          createdAt: nowIso,
          left: {
            side: "left",
            paneId: leftPaneId,
            threadRef: leftRef,
            driverKind: input.left.driverKind,
            instanceId: input.left.instanceId,
            model: input.left.model,
            displayName: input.left.displayName,
            providerDisplayName: input.left.providerDisplayName,
            accentColor: input.left.accentColor,
            acpRegistryAgentId: input.left.acpRegistryAgentId,
            acpRegistryIconUrl: input.left.acpRegistryIconUrl,
            acpCommandPath: input.left.acpCommandPath,
            branch: leftBranch,
            worktreePath: null,
          },
          right: {
            side: "right",
            paneId: rightPaneId,
            threadRef: rightRef,
            driverKind: input.right.driverKind,
            instanceId: input.right.instanceId,
            model: input.right.model,
            displayName: input.right.displayName,
            providerDisplayName: input.right.providerDisplayName,
            accentColor: input.right.accentColor,
            acpRegistryAgentId: input.right.acpRegistryAgentId,
            acpRegistryIconUrl: input.right.acpRegistryIconUrl,
            acpCommandPath: input.right.acpCommandPath,
            branch: rightBranch,
            worktreePath: null,
          },
        };

        useSplitArenaStore.getState().registerArena(session);

        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(leftRef),
        });

        return session;
      })
      .finally(() => {
        setLaunching(false);
      });
  };

  return { launchArena, launching };
}
