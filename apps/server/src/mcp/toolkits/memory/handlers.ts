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
      : yield* threads.getThreadShell(scope.thread.threadId).pipe(Effect.orElseSucceed(() => null));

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

const MCP_SEARCH_DEFAULT_LIMIT = 5;
const MCP_SEARCH_SNIPPET_CHARS = 260;
const MCP_CONTEXT_DEFAULT_LIMIT = 4;
const MCP_CONTEXT_SNIPPET_CHARS = 220;
const MCP_CONTEXT_TOTAL_BUDGET_CHARS = 1000;

function normalizeToolTags(tags?: ReadonlyArray<string>): ReadonlyArray<string> | undefined {
  if (!tags || tags.length === 0) return undefined;
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const raw of tags) {
    const clean = raw.trim().replace(/^#+/, "").slice(0, 24);
    if (clean.length === 0) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : undefined;
}

function formatSavedContent(input: {
  readonly content: string;
  readonly why?: string | undefined;
}): string {
  const parts: Array<string> = [input.content.trim()];
  const trimmedWhy = input.why?.trim();
  if (trimmedWhy && trimmedWhy.length > 0) {
    parts.push(`Why: ${trimmedWhy}`);
  }
  return parts.join("\n\n");
}

function clipMcpSnippet(
  content: string,
  maxChars: number,
): { readonly content: string; readonly truncated: boolean; readonly fullLength: number } {
  const fullLength = content.length;
  if (fullLength <= maxChars) {
    return { content, truncated: false, fullLength };
  }
  return {
    content: `${content.slice(0, Math.max(1, maxChars)).trimEnd()}…`,
    truncated: true,
    fullLength,
  };
}

function mapCompactHits(
  hits: ReadonlyArray<MemoryDaemonClient.MemorySearchHitView>,
  options: { readonly maxSnippetChars: number; readonly maxTotalChars?: number },
) {
  const mapped: Array<{
    readonly id: string;
    readonly namespace: string;
    readonly kind: string;
    readonly title: string;
    readonly content: string;
    readonly tags?: ReadonlyArray<string>;
    readonly truncated?: boolean;
    readonly fullLength?: number;
    readonly score: number;
    readonly updatedAt: number;
  }> = [];
  let usedChars = 0;

  for (const hit of hits) {
    const clipped = clipMcpSnippet(hit.entry.content, options.maxSnippetChars);
    const entryCost = hit.entry.title.length + clipped.content.length;
    if (
      options.maxTotalChars !== undefined &&
      mapped.length > 0 &&
      usedChars + entryCost > options.maxTotalChars
    ) {
      break;
    }
    usedChars += entryCost;
    mapped.push({
      id: hit.entry.id,
      namespace: hit.entry.namespace,
      kind: hit.entry.kind,
      title: hit.entry.title,
      content: clipped.content,
      ...(hit.entry.tags && hit.entry.tags.length > 0 ? { tags: hit.entry.tags } : {}),
      ...(clipped.truncated ? { truncated: true, fullLength: clipped.fullLength } : {}),
      score: hit.score,
      updatedAt: hit.entry.updatedAt,
    });
  }
  return mapped;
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
      const limit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(15, Math.floor(input.limit)))
          : MCP_SEARCH_DEFAULT_LIMIT;
      const outcome = yield* ctx.memoryClient.search({
        query: input.query.slice(0, 600),
        callerScope: ctx.identity.callerScope,
        namespaces: target.namespaces,
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
        limit,
      });
      return {
        available: outcome.available,
        hits: mapCompactHits(outcome.hits, { maxSnippetChars: MCP_SEARCH_SNIPPET_CHARS }),
        totalCandidates: outcome.totalCandidates,
        degradedToFtsOnly: outcome.degradedToFtsOnly,
      };
    }),
  ),
  prismux_memory_get: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerMemoryContext();
      if (ctx.memoryClient.getById === undefined) {
        return { available: ctx.memoryClient.isConfigured(), found: false, entry: null };
      }
      const outcome = yield* ctx.memoryClient.getById({
        id: input.id,
        callerScope: ctx.identity.callerScope,
      });
      if (!outcome.found || outcome.entry === null) {
        return {
          available: outcome.available,
          found: false,
          entry: null,
        };
      }
      return {
        available: outcome.available,
        found: true,
        entry: {
          id: outcome.entry.id,
          namespace: outcome.entry.namespace,
          kind: outcome.entry.kind,
          title: outcome.entry.title,
          content: outcome.entry.content,
          tags: outcome.entry.tags ?? [],
          ...(outcome.entry.importance !== undefined
            ? { importance: outcome.entry.importance }
            : {}),
          updatedAt: outcome.entry.updatedAt,
        },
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
      const trimmedTitle = input.title.trim().slice(0, 120);
      const trimmedContent = input.content.trim().slice(0, 1600);
      if (trimmedTitle.length === 0 || trimmedContent.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Both title and content must be non-empty strings.",
        });
      }
      const normalizedTags = normalizeToolTags(input.tags);
      const defaultImportance =
        kind === "preference"
          ? 0.85
          : kind === "fact" || kind === "member_profile"
            ? 0.75
            : kind === "handoff_note"
              ? 0.7
              : 0.65;
      const trimmedId = input.id?.trim();
      const outcome = yield* ctx.memoryClient.save({
        ...(trimmedId && trimmedId.length > 0 ? { id: trimmedId } : {}),
        callerScope: ctx.identity.callerScope,
        namespace,
        kind,
        title: trimmedTitle,
        content: formatSavedContent({
          content: trimmedContent,
          why: input.why?.slice(0, 300),
        }),
        ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
        importance: defaultImportance,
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
        limit: input.limit ?? MCP_CONTEXT_DEFAULT_LIMIT,
      });
      return {
        available: outcome.available,
        workspaceNamespace: ctx.identity.isQqGroup ? null : ctx.workspaceNamespace,
        hits: mapCompactHits(outcome.hits, {
          maxSnippetChars: MCP_CONTEXT_SNIPPET_CHARS,
          maxTotalChars: MCP_CONTEXT_TOTAL_BUDGET_CHARS,
        }),
        degradedToFtsOnly: outcome.degradedToFtsOnly,
      };
    }),
  ),
});
