import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@prismux/core-contracts";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  HttpServerRespondable,
} from "effect/http";
import { ServerConfig } from "../config.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { loopbackBindAddress } from "../auth/utils.ts";

const project = Schema.Struct({
  projectId: Schema.NonEmptyString,
  title: Schema.String,
  workspaceRoot: Schema.NonEmptyString,
});
const projectsResponse = HttpServerResponse.schemaJson(
  Schema.Struct({ ok: Schema.Literal(true), projects: Schema.Array(project) }),
);
const retentionResponse = HttpServerResponse.schemaJson(
  Schema.Struct({
    ok: Schema.Literal(true),
    available: Schema.Literal(true),
    activeThreadIds: Schema.Array(Schema.NonEmptyString),
    deletedThreadIds: Schema.Array(Schema.NonEmptyString),
    archivedThreadAtMs: Schema.Record(Schema.NonEmptyString, Schema.Int),
  }),
);
const checkpointResponse = HttpServerResponse.schemaJson(
  Schema.Struct({
    ok: Schema.Literal(true),
    found: Schema.Literal(true),
    freedBytes: Schema.Int,
    errors: Schema.Array(Schema.String),
  }),
);
const options = { headers: { "cache-control": "no-store" } };

const registeredProjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* sql<typeof project.Type>`
    SELECT project_id AS projectId, title, workspace_root AS workspaceRoot
    FROM projection_projects WHERE deleted_at IS NULL ORDER BY project_id
  `.pipe(NodeSqliteClient.readOnly);
  return yield* projectsResponse({ ok: true, projects }, options);
});

const threadRetention = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    thread_id: string;
    archived_at: string | null;
    deleted_at: string | null;
  }>`
    SELECT thread_id, archived_at, deleted_at
    FROM orchestration_v2_projection_threads ORDER BY thread_id
  `.pipe(NodeSqliteClient.readOnly);
  const activeThreadIds: string[] = [];
  const deletedThreadIds: string[] = [];
  const archived = new Map<string, number>();
  for (const row of rows) {
    if (row.deleted_at) deletedThreadIds.push(row.thread_id);
    else if (row.archived_at) archived.set(row.thread_id, Date.parse(row.archived_at) || 0);
    else activeThreadIds.push(row.thread_id);
  }
  return yield* retentionResponse(
    {
      ok: true,
      available: true,
      activeThreadIds,
      deletedThreadIds,
      archivedThreadAtMs: Object.fromEntries(archived),
    },
    options,
  );
});

const checkpoint = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig;
  const size = fs.stat(config.dbPath + "-wal").pipe(
    Effect.map((info) => Number(info.size)),
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.succeed(0),
    ),
  );
  const before = yield* size;
  const [row] = yield* sql<{ busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
  const errors = row?.busy === 0 ? [] : ["WAL 正在使用，未完成截断"];
  return yield* checkpointResponse(
    { ok: true, found: true, freedBytes: Math.max(0, before - (yield* size)), errors },
    options,
  );
});

const route = <E, R>(
  method: "GET" | "POST",
  name: string,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpRouter.add(
    method,
    `/api/internal/storage/${name}`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (
        Option.isSome(request.remoteAddress) &&
        !loopbackBindAddress(request.remoteAddress.value.replace(/^::ffff:/u, ""))
      )
        return HttpServerResponse.empty({ status: 403 });
      yield* authenticateRawRouteWithScope(
        method === "POST" ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
      );
      return yield* handler.pipe(
        Effect.orElseSucceed(() =>
          HttpServerResponse.jsonUnsafe({ ok: false }, { status: 500, ...options }),
        ),
      );
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );
export const layer = Layer.mergeAll(
  route("GET", "registered-projects", registeredProjects),
  route("GET", "thread-retention", threadRetention),
  route("POST", "wal-checkpoint", checkpoint),
);
