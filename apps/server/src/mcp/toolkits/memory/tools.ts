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
  score: Schema.Number,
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
  description: "Search local long-term memories across workspace or chief scope.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMaxLength(1000)),
    scope: Schema.optional(MemoryReadScopeSchema),
    kinds: Schema.optional(Schema.Array(MemoryKindSchema)),
    limit: Schema.optional(clampedPositiveInt(30)),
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

export const MemorySaveTool = Tool.make("prismux_memory_save", {
  ...shared,
  description: "Save one atomic long-term memory into workspace or chief scope.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString,
    content: TrimmedNonEmptyString,
    kind: Schema.optional(MemoryKindSchema),
    scope: Schema.optional(MemoryWriteScopeSchema),
    tags: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(12))),
    why: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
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
  description: "Fetch high-priority long-term memories for the current workspace and chief.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
    scope: Schema.optional(MemoryReadScopeSchema),
    limit: Schema.optional(clampedPositiveInt(20)),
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
  MemorySaveTool,
  MemoryForgetTool,
  MemoryContextTool,
);
