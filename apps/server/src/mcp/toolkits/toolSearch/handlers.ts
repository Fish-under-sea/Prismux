import { OrchestratorMcpFailure } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ToolSearchToolkit, {
  tool_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((current) =>
          McpInvocationContext.requireThreadScope(current, "tool_search"),
        ),
      );
      const exposure = yield* McpToolExposure.McpToolExposure;
      const mode = scope.toolExposureMode === "gateway" ? "gateway" : "deferred";
      return {
        tools: yield* exposure.search(scope.thread.providerSessionId, query, { mode }),
      };
    }),
  ),
  prismux_invoke: McpToolAccess.readsAsCaller(({ tool, arguments: args }) =>
    Effect.gen(function* () {
      const exposure = yield* McpToolExposure.McpToolExposure;
      const outcome = yield* exposure.invoke(tool, args ?? {}).pipe(
        Effect.mapError(
          (err) =>
            new OrchestratorMcpFailure({
              code: err.code === "invalid_request" ? "invalid_request" : "orchestration_error",
              message: err.message,
            }),
        ),
      );
      return {
        tool,
        ...(outcome.isError ? { isError: true } : {}),
        result: outcome.structuredContent ?? outcome.content ?? {},
      };
    }),
  ),
});
