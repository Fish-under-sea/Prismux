import { OrchestratorMcpFailure } from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import {
  buildWorkspaceMemoryNamespace,
  resolveMemoryCallerScope,
  type MemoryNamespace,
} from "../../../memory/memoryScope.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MemoryToolkit } from "./tools.ts";

const MEMORY_DISABLED_ERROR = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "Prismux memory MCP tools are currently disabled in Settings > Memory.",
  });

const resolveCallerMemoryContext = Effect.fn("mcp.memory.resolveCallerContext")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const memoryClient = yield* MemoryDaemonClient.MemoryDaemonClient;

  const enabled = yield* memoryClient.isMcpToolsEnabled();
  if (!enabled) {
    return yield* MEMORY_DISABLED_ERROR();
  }

  const callerThread =
    scope.thread === undefined
      ? null
      : yield* threads
          .getThreadShell(scope.thread.threadId)
          .pipe(Effect.orElseSucceed(() => null));

  const identity = resolveMemoryCallerScope({
    requestNamespace: scope.requestNamespace,
    clientLabel: scope.client?.label,
    threadId: scope.thread?.threadId,
    threadTags: callerThread?.tags,
    creationSource: callerThread?.creationSource,
  });

  let workspaceNamespace: `workspace/${string}` | null = null;
  if (!identity.isQqGroup && callerThread !== null) {
    const projectOpt = yield* projects
      .getById(callerThread.projectId, { includeDeleted: true })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(projectOpt)) {
      workspaceNamespace = buildWorkspaceMemoryNamespace(
        projectOpt.value.workspaceRoot,
        projectOpt.value.title,
      );
    }
  }

  const sourceRef =
    scope.thread !== undefined
      ? `thread:${scope.thread.threadId}`
      : `mcp:${scope.requestNamespace}`;

  return {
    scope,
    identity,
    workspaceNamespace,
    sourceRef,
    memoryClient,
  };
});

function resolveReadNamespaces(input: {
  readonly requestedScope: "workspace" | "chief" | "all" | undefined;
  readonly isQqGroup: boolean;
  readonly groupNamespace: `social/qq-group-${string}` | null;
  readonly workspaceNamespace: `workspace/${string}` | null;
}): { readonly namespaces: ReadonlyArray<MemoryNamespace>; readonly deniedEmpty: boolean } {
  if (input.isQqGroup) {
    if (input.requestedScope === "chief" || input.requestedScope === "workspace") {
      return { namespaces: [], deniedEmpty: true };
    }
    return {
      namespaces: input.groupNamespace ? [input.groupNamespace] : [],
      deniedEmpty: input.groupNamespace === null,
    };
  }

  if (input.requestedScope === "chief") {
    return { namespaces: ["private/chief"], deniedEmpty: false };
  }
  if (input.requestedScope === "workspace") {
    return {
      namespaces: input.workspaceNamespace ? [input.workspaceNamespace] : ["private/chief"],
      deniedEmpty: false,
    };
  }
  const combined: Array<MemoryNamespace> = [];
  if (input.workspaceNamespace) {
    combined.push(input.workspaceNamespace);
  }
  combined.push("private/chief");
  return { namespaces: combined, deniedEmpty: false };
}

function formatSavedContent(input: {
  readonly content: string;
  readonly why?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
}): string {
  const parts: Array<string> = [input.content.trim()];
  const trimmedWhy = input.why?.trim();
  if (trimmedWhy && trimmedWhy.length > 0) {
    parts.push(`Why: ${trimmedWhy}`);
  }
  const cleanTags = (input.tags ?? [])
    .map((tag) => tag.trim().replace(/^#/, ""))
    .filter((tag) => tag.length > 0);
  if (cleanTags.length > 0) {
    parts.push(`Tags: ${cleanTags.map((tag) => `#${tag}`).join(" ")}`);
  }
  return parts.join("\n\n");
}

function mapHits(hits: ReadonlyArray<MemoryDaemonClient.MemorySearchHitView>) {
  return hits.map((hit) => ({
    id: hit.entry.id,
    namespace: hit.entry.namespace,
    kind: hit.entry.kind,
    title: hit.entry.title,
    content: hit.entry.content,
    score: hit.score,
    updatedAt: hit.entry.updatedAt,
  }));
}

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  prismux_memory_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerMemoryContext();
      const target = resolveReadNamespaces({
        requestedScope: input.scope,
        isQqGroup: ctx.identity.isQqGroup,
        groupNamespace: ctx.identity.groupNamespace,
        workspaceNamespace: ctx.workspaceNamespace,
      });
      if (target.deniedEmpty) {
        return {
          available: ctx.memoryClient.isConfigured(),
          hits: [],
          totalCandidates: 0,
          degradedToFtsOnly: false,
        };
      }
      const outcome = yield* ctx.memoryClient.search({
        query: input.query,
        callerScope: ctx.identity.callerScope,
        namespaces: target.namespaces,
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
        limit: input.limit ?? 10,
      });
      return {
        available: outcome.available,
        hits: mapHits(outcome.hits),
        totalCandidates: outcome.totalCandidates,
        degradedToFtsOnly: outcome.degradedToFtsOnly,
      };
    }),
  ),
  prismux_memory_save: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerMemoryContext();
      let namespace: MemoryNamespace;
      if (ctx.identity.isQqGroup) {
        if (input.scope === "chief" || input.scope === "workspace") {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Group chat callers cannot write to private/chief or workspace memory namespaces.",
          });
        }
        if (ctx.identity.groupNamespace === null) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Unable to determine isolated group memory namespace.",
          });
        }
        namespace = ctx.identity.groupNamespace;
      } else if (input.scope === "chief") {
        namespace = "private/chief";
      } else if (input.scope === "workspace") {
        namespace = ctx.workspaceNamespace ?? "private/chief";
      } else {
        namespace = ctx.workspaceNamespace ?? "private/chief";
      }

      const kind = input.kind ?? "fact";
      const outcome = yield* ctx.memoryClient.save({
        callerScope: ctx.identity.callerScope,
        namespace,
        kind,
        title: input.title,
        content: formatSavedContent({
          content: input.content,
          why: input.why,
          tags: input.tags,
        }),
        sourceRef: ctx.sourceRef,
      });
      if (!outcome.ok || outcome.id === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: outcome.error ?? "Failed to save memory to Prismux daemon.",
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      return {
        id: outcome.id,
        namespace,
        kind,
        updatedAt: outcome.updatedAt ?? nowMs,
      };
    }),
  ),
  prismux_memory_forget: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerMemoryContext();
      const outcome = yield* ctx.memoryClient.forget({
        id: input.id,
        callerScope: ctx.identity.callerScope,
      });
      if (!outcome.ok) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: outcome.error ?? `Failed to forget memory "${input.id}".`,
        });
      }
      return {
        id: outcome.id,
        deleted: outcome.deleted,
      };
    }),
  ),
  prismux_memory_context: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerMemoryContext();
      const target = resolveReadNamespaces({
        requestedScope: input.scope,
        isQqGroup: ctx.identity.isQqGroup,
        groupNamespace: ctx.identity.groupNamespace,
        workspaceNamespace: ctx.workspaceNamespace,
      });
      if (target.deniedEmpty) {
        return {
          available: ctx.memoryClient.isConfigured(),
          workspaceNamespace: null,
          hits: [],
          degradedToFtsOnly: false,
        };
      }
      const outcome = yield* ctx.memoryClient.context({
        callerScope: ctx.identity.callerScope,
        namespaces: target.namespaces,
        ...(input.query !== undefined ? { query: input.query } : {}),
        limit: input.limit ?? 10,
      });
      return {
        available: outcome.available,
        workspaceNamespace: ctx.identity.isQqGroup ? null : ctx.workspaceNamespace,
        hits: mapHits(outcome.hits),
        degradedToFtsOnly: outcome.degradedToFtsOnly,
      };
    }),
  ),
});
