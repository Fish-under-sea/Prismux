import type {
  OrchestrationV2ContextInjectionCatalogEntry,
  OrchestrationV2ThreadProjection,
} from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import {
  MAX_MEMORY_RECALL_CHARS,
  type MemoryDaemonClientService,
  type MemoryRecallDeltaSummary,
  type MemoryRecallEntrySummary,
} from "./MemoryDaemonClient.ts";
import {
  buildWorkspaceMemoryNamespace,
  resolveMemoryCallerScope,
  type MemoryNamespace,
} from "./memoryScope.ts";

export interface TurnMemoryContextInjectionPayload {
  readonly label: string;
  readonly statusLabel: string;
  readonly baseline: boolean;
  readonly supersedesPrevious: boolean;
  readonly entries: ReadonlyArray<OrchestrationV2ContextInjectionCatalogEntry>;
  readonly content: string;
}

export interface TurnMemoryRecallPlan {
  readonly text: string;
  readonly injection: TurnMemoryContextInjectionPayload | null;
}

const EMPTY_TURN_MEMORY_PLAN: TurnMemoryRecallPlan = {
  text: "",
  injection: null,
};

function formatEntryDescription(entry: MemoryRecallEntrySummary): string {
  const snippet = entry.content.replace(/\s+/g, " ").trim().slice(0, 120);
  const tag = `[${entry.namespace} · ${entry.kind}]`;
  return snippet.length > 0 ? `${tag} ${snippet}` : tag;
}

function formatDeltaDescription(delta: MemoryRecallDeltaSummary): string {
  const verb =
    delta.changeType === "updated"
      ? "已更新"
      : delta.changeType === "deleted"
        ? "已删除"
        : delta.changeType === "invalidated"
          ? "已失效"
          : "已过期";
  const snippet = delta.updatedContent?.replace(/\s+/g, " ").trim().slice(0, 100);
  return snippet && snippet.length > 0
    ? `[${verb} · ${delta.namespace}] ${snippet}`
    : `[${verb} · ${delta.namespace}]`;
}

export function buildRecallSessionId(threadId: string, contextBoundary: number): string {
  return contextBoundary > 0 ? `${threadId}:b${contextBoundary}` : threadId;
}

export const prepareTurnMemoryRecall = Effect.fn("memory.prepareTurnMemoryRecall")(
  function* (input: {
    readonly memoryClient: MemoryDaemonClientService;
    readonly thread: Pick<
      OrchestrationV2ThreadProjection["thread"],
      "id" | "tags" | "creationSource"
    >;
    readonly workspaceRoot?: string | null | undefined;
    readonly projectTitle?: string | null | undefined;
    readonly contextBoundary: number;
    readonly userText: string;
    readonly nativeThreadHasTurns: boolean;
    readonly compact: boolean;
    readonly slashCommand: boolean;
  }): Effect.fn.Return<TurnMemoryRecallPlan> {
    if (input.compact || input.slashCommand || !input.memoryClient.isConfigured()) {
      return EMPTY_TURN_MEMORY_PLAN;
    }

    const trimmedQuery = input.userText.trim();
    if (trimmedQuery.length === 0) {
      return EMPTY_TURN_MEMORY_PLAN;
    }

    const config = yield* input.memoryClient.getConfig();
    if (!config.autoRecallEnabled) {
      return EMPTY_TURN_MEMORY_PLAN;
    }

    const identity = resolveMemoryCallerScope({
      threadId: input.thread.id,
      threadTags: input.thread.tags,
      creationSource: input.thread.creationSource,
    });

    const namespaces: Array<MemoryNamespace> = [];
    if (identity.isQqGroup) {
      if (identity.groupNamespace === null) {
        return EMPTY_TURN_MEMORY_PLAN;
      }
      namespaces.push(identity.groupNamespace);
    } else {
      const workspaceNamespace = buildWorkspaceMemoryNamespace(
        input.workspaceRoot,
        input.projectTitle,
      );
      if (workspaceNamespace !== null) {
        namespaces.push(workspaceNamespace);
      }
      namespaces.push("private/chief");
    }

    const recalled = yield* input.memoryClient.recall({
      sessionId: buildRecallSessionId(input.thread.id, input.contextBoundary),
      query: trimmedQuery.slice(0, 1000),
      callerScope: identity.callerScope,
      namespaces,
      maxBlockChars: Math.min(MAX_MEMORY_RECALL_CHARS, config.maxRecallChars),
      limit: 8,
    });

    if (!recalled.available) {
      return EMPTY_TURN_MEMORY_PLAN;
    }

    const hasFrozenBlock = recalled.memoriesBlock.trim().length > 0;
    const hasDeltaBlock = recalled.deltaBlock !== null && recalled.deltaBlock.trim().length > 0;

    // Turn 1 (or a fresh native session after provider switch/handoff) receives the frozen <memories> block.
    if ((!recalled.fromCache || !input.nativeThreadHasTurns) && hasFrozenBlock) {
      const combinedText =
        recalled.fromCache && hasDeltaBlock
          ? `${recalled.memoriesBlock}\n\n${recalled.deltaBlock!}`
          : recalled.memoriesBlock;
      const count = recalled.entries.length;
      const label =
        recalled.fromCache && hasDeltaBlock
          ? `长期记忆召回（${count} 条 · ${recalled.deltas.length} 条更新）`
          : `长期记忆召回（${count} 条）`;
      return {
        text: combinedText,
        injection: {
          label,
          statusLabel: "已载入",
          baseline: true,
          supersedesPrevious: false,
          entries: recalled.entries.map((entry) => ({
            name: entry.title,
            description: formatEntryDescription(entry),
          })),
          content: combinedText,
        },
      };
    }

    // Subsequent turns on the same native session NEVER rewrite the frozen Turn-1 prefix;
    // only append a compact <memory-delta> when frozen memories changed or were deleted.
    if (recalled.fromCache && input.nativeThreadHasTurns && hasDeltaBlock) {
      const deltaCount = recalled.deltas.length;
      return {
        text: recalled.deltaBlock!,
        injection: {
          label: `长期记忆更新（${deltaCount} 条变更）`,
          statusLabel: "已更新",
          baseline: false,
          supersedesPrevious: true,
          entries: recalled.deltas.map((delta) => ({
            name: delta.updatedTitle ?? delta.title,
            description: formatDeltaDescription(delta),
          })),
          content: recalled.deltaBlock!,
        },
      };
    }

    return EMPTY_TURN_MEMORY_PLAN;
  },
);
