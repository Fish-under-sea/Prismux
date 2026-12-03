import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const PRISMUX_INVOKE = "prismux_invoke";

/**
 * Calibrated 8-tool direct core for deferring/gateway clients (~1.5K tok total;
 * automatically shrinks to 6 when memory MCP is disabled, and 3-5 for subagents).
 */
export const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "send_to_user",
  "ask_user_question",
  "request_secret",
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
  "prismux_memory_search",
  "prismux_memory_save",
]);

const MAX_RESULTS = 10;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>> | undefined;
}

export interface ToolCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>> | undefined;
}

export interface ToolInvokeOutcome {
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
  readonly content?: ReadonlyArray<unknown>;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /**
     * Finds matching tools for the query.
     * - `deferred`: unlocks them in the session's dynamic tool list and announces `list_changed`.
     * - `gateway`: returns compact `inputSchema` so static clients call them via `prismux_invoke`
     *   without mutating `tools/list` (preserving Prompt Cache).
     */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: { readonly mode?: "deferred" | "gateway" },
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: "deferred" | "gateway",
    ) => boolean;
    /** Executes a discovered tool through the host MCP server's full permission & access pipeline. */
    readonly invoke: (
      toolName: string,
      args: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<ToolInvokeOutcome, { readonly code: string; readonly message: string }>;
  }
>()("@prismux/server/mcp/McpToolExposure") {}

interface IndexedToolEntry {
  readonly description: string;
  readonly nameLower: string;
  readonly descriptionLower: string;
}

const MAX_INDEXED_TOOLS = 512;

const scoreIndexed = (indexed: IndexedToolEntry, terms: ReadonlyArray<string>) => {
  const { nameLower, descriptionLower } = indexed;
  let total = 0;
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!;
    if (term === nameLower) total += 100;
    else if (nameLower.includes(term)) total += 3;
    else if (descriptionLower.includes(term)) total += 1;
  }
  return total;
};

export const make = (
  tools: () => ReadonlyArray<ToolCatalogEntry>,
  announceListChanged: () => Effect.Effect<void>,
  isToolEnabled?: (toolName: string) => Effect.Effect<boolean>,
  invokeTool?: (
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<ToolInvokeOutcome, { readonly code: string; readonly message: string }>,
) => {
  const loaded = new Map<string, Set<string>>();
  // Keyed by tool name + description identity so ephemeral wrapper objects from `tools()` still hit O(1).
  const indexedByName = new Map<string, IndexedToolEntry>();
  const getIndexedTool = (tool: ToolCatalogEntry): IndexedToolEntry => {
    const cached = indexedByName.get(tool.name);
    if (cached !== undefined && cached.description === tool.description) {
      return cached;
    }
    const next: IndexedToolEntry = {
      description: tool.description,
      nameLower: tool.name.toLowerCase(),
      descriptionLower: tool.description.toLowerCase(),
    };
    if (indexedByName.size >= MAX_INDEXED_TOOLS) {
      indexedByName.clear();
    }
    indexedByName.set(tool.name, next);
    return next;
  };
  let cachedRawTools: ReadonlyArray<ToolCatalogEntry> | undefined;
  let cachedCandidates: ReadonlyArray<ToolCatalogEntry> = [];
  const getCandidates = (): ReadonlyArray<ToolCatalogEntry> => {
    const raw = tools();
    if (raw === cachedRawTools) return cachedCandidates;
    const filtered: Array<ToolCatalogEntry> = [];
    for (let i = 0; i < raw.length; i += 1) {
      const tool = raw[i]!;
      if (tool.name !== TOOL_SEARCH && tool.name !== PRISMUX_INVOKE) {
        filtered.push(tool);
      }
    }
    cachedRawTools = raw;
    cachedCandidates = filtered;
    return filtered;
  };
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const mode = options?.mode ?? "deferred";
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      const candidates = getCandidates();
      const visibleCandidates =
        isToolEnabled === undefined
          ? candidates
          : yield* Effect.filter(candidates, (tool) => isToolEnabled(tool.name));
      const scored: Array<{ readonly tool: ToolCatalogEntry; readonly score: number }> = [];
      if (terms.length > 0) {
        for (let i = 0; i < visibleCandidates.length; i += 1) {
          const tool = visibleCandidates[i]!;
          const s = scoreIndexed(getIndexedTool(tool), terms);
          if (s > 0) {
            scored.push({ tool, score: s });
          }
        }
        scored.sort((a, b) => b.score - a.score);
        if (scored.length > MAX_RESULTS) {
          scored.length = MAX_RESULTS;
        }
      }
      if (mode === "deferred" && scored.length > 0) {
        load(
          providerSessionId,
          scored.map((match) => match.tool.name),
        );
        yield* announceListChanged();
      }
      return scored.map(({ tool }) =>
        mode === "gateway" && tool.inputSchema !== undefined
          ? { name: tool.name, description: tool.description, inputSchema: tool.inputSchema }
          : { name: tool.name, description: tool.description },
      );
    }),
    isListed: (providerSessionId, tool, mode = "deferred") => {
      if (mode === "gateway") {
        return DIRECT_TOOLS.has(tool) || tool === PRISMUX_INVOKE;
      }
      if (tool === PRISMUX_INVOKE) return false;
      return DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true;
    },
    invoke: Effect.fn("McpToolExposure.invoke")(function* (toolName, args) {
      if (toolName === PRISMUX_INVOKE || toolName === TOOL_SEARCH) {
        return yield* Effect.fail({
          code: "invalid_request",
          message: `Cannot recursively invoke '${toolName}' through '${PRISMUX_INVOKE}'.`,
        });
      }
      if (invokeTool === undefined) {
        return yield* Effect.fail({
          code: "orchestration_error",
          message: `Gateway tool invocation is not configured for '${toolName}'.`,
        });
      }
      return yield* invokeTool(toolName, args);
    }),
  });
};
