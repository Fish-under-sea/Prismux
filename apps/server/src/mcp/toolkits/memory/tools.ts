import {
  clampedPositiveInt,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@prismux/core-contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as MemoryDaemonClient from "../../../memory/MemoryDaemonClient.ts";
import { MEMORY_KINDS } from "../../../memory/memoryScope.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const MEMORY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "prismux_memory_search",
  "prismux_memory_get",
  "prismux_memory_save",
  "prismux_memory_forget",
  "prismux_memory_context",
]);

const MemoryKindSchema = Schema.Literals(MEMORY_KINDS);
const MemoryReadScopeSchema = Schema.Literals(["workspace", "chief", "all"]);
const MemoryWriteScopeSchema = Schema.Literals(["workspace", "chief"]);

const MemoryEntrySummarySchema = Schema.Struct({
  id: Schema.String,
  namespace: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  content: Schema.String,
  tags: Schema.optional(Schema.Array(Schema.String)),
  truncated: Schema.optional(Schema.Boolean),
  fullLength: Schema.optional(Schema.Number),
  score: Schema.Number,
  updatedAt: Schema.Number,
});

const MemoryEntryFullSchema = Schema.Struct({
  id: Schema.String,
  namespace: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  content: Schema.String,
  tags: Schema.Array(Schema.String),
  importance: Schema.optional(Schema.Number),
  updatedAt: Schema.Number,
});

const sharedDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  MemoryDaemonClient.MemoryDaemonClient,
] as const;

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedDependencies],
};

export const MemorySearchTool = Tool.make("prismux_memory_search", {
  ...shared,
  description: "Search memories (previews).",
  parameters: Schema.Struct({
    query: Schema.String,
    scope: Schema.optional(MemoryReadScopeSchema),
    kinds: Schema.optional(Schema.Array(MemoryKindSchema)),
    limit: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    hits: Schema.Array(MemoryEntrySummarySchema),
    totalCandidates: Schema.Number,
    degradedToFtsOnly: Schema.Boolean,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const MemoryGetTool = Tool.make("prismux_memory_get", {
  ...shared,
  description: "Fetch full content of one long-term memory entry by id.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    found: Schema.Boolean,
    entry: Schema.NullOr(MemoryEntryFullSchema),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const MemorySaveTool = Tool.make("prismux_memory_save", {
  ...shared,
  description: "Save memory (pass id to update).",
  parameters: Schema.Struct({
    id: Schema.optional(Schema.String),
    title: Schema.String,
    content: Schema.String,
    kind: Schema.optional(MemoryKindSchema),
    scope: Schema.optional(MemoryWriteScopeSchema),
    tags: Schema.optional(Schema.Array(Schema.String)),
    why: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    id: Schema.String,
    namespace: Schema.String,
    kind: MemoryKindSchema,
    updatedAt: Schema.Number,
  }),
}).annotate(Tool.Destructive, false);

export const MemoryForgetTool = Tool.make("prismux_memory_forget", {
  ...shared,
  description: "Soft-delete an outdated long-term memory by id.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString,
  }),
  success: Schema.Struct({
    id: Schema.String,
    deleted: Schema.Boolean,
  }),
}).annotate(Tool.Destructive, true);

export const MemoryContextTool = Tool.make("prismux_memory_context", {
  ...shared,
  description:
    "Fetch a compact, high-priority set of long-term memories for the current workspace and chief.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
    scope: Schema.optional(MemoryReadScopeSchema),
    limit: Schema.optional(clampedPositiveInt(10)),
  }),
  success: Schema.Struct({
    available: Schema.Boolean,
    workspaceNamespace: Schema.NullOr(Schema.String),
    hits: Schema.Array(MemoryEntrySummarySchema),
    degradedToFtsOnly: Schema.Boolean,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const MemoryToolkit = Toolkit.make(
  MemorySearchTool,
  MemoryGetTool,
  MemorySaveTool,
  MemoryForgetTool,
  MemoryContextTool,
);
