import { expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
} from "@prismux/core-contracts";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layer } from "./internalStorageHttp.ts";

it("存储路由检查权限、项目与线程归属，并仅允许有操作权限的请求截断日志", async () => {
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at,deleted_at) VALUES ('p','P','/p','[]','a','a',NULL),('gone','X','/x','[]','a','a','a')`;
      for (const id of ["a", "b", "c"]) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,archived_at,deleted_at,payload_json) VALUES (${id},'p','t','codex','x','x','a','a',${id === "a" ? null : "2025-01-01"},${id === "c" ? "2025-02-01" : null},'{}')`;
      }
    }),
  ).pipe(Layer.provideMerge(Sqlite.layerConfig));
  const { handler, dispose } = HttpRouter.toWebHandler(
    layer.pipe(
      Layer.provideMerge(database),
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: (req) =>
            !req.headers.authorization
              ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes:
                    req.headers.authorization === "read"
                      ? [AuthOrchestrationReadScope]
                      : req.headers.authorization === "operate"
                        ? [AuthOrchestrationOperateScope]
                        : [],
                }),
        }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(".", { prefix: "pmx-internal-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
    { disableLogger: true },
  );
  const request = (route: string, authorization = "read", method = "GET") =>
    handler(
      new Request("http://127.0.0.1/api/internal/storage/" + route, {
        method,
        headers: { authorization },
      }),
    );
  try {
    expect((await request("thread-retention", "")).status).toBe(401);
    expect((await request("wal-checkpoint", "operate")).status).toBe(404);
    expect((await request("registered-projects", "none")).status).toBe(403);
    expect(await (await request("registered-projects")).json()).toEqual({
      ok: true,
      projects: [{ projectId: "p", title: "P", workspaceRoot: "/p" }],
    });
    expect(await (await request("thread-retention")).json()).toEqual({
      ok: true,
      available: true,
      activeThreadIds: ["a"],
      archivedThreadAtMs: { b: Date.parse("2025-01-01") },
      deletedThreadIds: ["c"],
    });
    expect((await request("wal-checkpoint", "read", "POST")).status).toBe(403);
    expect(await (await request("wal-checkpoint", "operate", "POST")).json()).toEqual({
      ok: true,
      found: true,
      freedBytes: expect.any(Number),
      errors: [],
    });
  } finally {
    await dispose();
  }
});
