import type * as SqlClient from "effect/sql/SqlClient";
import type { makeProjectionQueries } from "./ProjectionQueries.ts";
import type { makeThreadReadRepository } from "./ThreadReadRepository.ts";
import { makeCheckpointContext } from "./context/checkpointContext.ts";
import { makeProviderControlContext } from "./context/providerControlContext.ts";
import { makeRecoveryQueries } from "./context/recoveryQueries.ts";
import { makeTurnAndRuntimeContext } from "./context/turnAndRuntimeContext.ts";

/** 执行上下文仓储薄门面：聚合恢复查询、轮次/运行时恢复、提供方控制与检查点上下文。 */
export function makeExecutionContextRepository(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
  threadReadRepository: ReturnType<typeof makeThreadReadRepository>,
) {
  const recoveryQueries = makeRecoveryQueries(sql, projectionQueries);
  const turnAndRuntimeContext = makeTurnAndRuntimeContext(
    sql,
    projectionQueries,
    threadReadRepository,
  );
  const providerControlContext = makeProviderControlContext(
    sql,
    projectionQueries,
    threadReadRepository,
  );
  const checkpointContext = makeCheckpointContext(sql, projectionQueries, threadReadRepository);

  return {
    ...recoveryQueries,
    ...turnAndRuntimeContext,
    ...providerControlContext,
    ...checkpointContext,
  };
}
