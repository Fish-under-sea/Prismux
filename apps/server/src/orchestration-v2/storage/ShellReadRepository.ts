import type * as SqlClient from "effect/sql/SqlClient";
import type { makeProjectionQueries } from "./ProjectionQueries.ts";
import { makeShellAuxiliarySnapshots } from "./shell/shellAuxiliarySnapshots.ts";
import { makeShellListingQueries } from "./shell/shellListingQueries.ts";
import { makeShellSnapshotAssembler } from "./shell/shellSnapshotAssembler.ts";
import { makeShellSqlQueries } from "./shell/shellSqlQueries.ts";

export { threadShellFromProjection } from "./shell/shellDerivation.ts";

export function makeShellReadRepository(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const shellQueries = makeShellSqlQueries(sql, projectionQueries);
  const { shellThreadStateFromRow, readShellSnapshot, getShellSnapshot, getThreadShell } =
    makeShellSnapshotAssembler(sql, shellQueries);
  const listingQueries = makeShellListingQueries(sql);
  const auxiliarySnapshots = makeShellAuxiliarySnapshots(
    sql,
    projectionQueries,
    shellQueries,
    shellThreadStateFromRow,
  );

  return {
    ...auxiliarySnapshots,
    readShellSnapshot,
    getShellSnapshot,
    ...listingQueries,
    getThreadShell,
  };
}
