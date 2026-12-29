import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@prismux/core-contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import { BUILD_MIGRATION_HEAD, databaseMigrationHead } from "./databaseMigrationHead.ts";
import {
  createDesktopLaunchFixtureDatabase,
  DESKTOP_LAUNCH_FIXTURE_CONSTANTS,
} from "./DesktopLaunchFixture.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const decodeThreadId = Schema.decodeUnknownSync(ThreadId);

describe("DesktopLaunchFixture 动态夹具库生成", () => {
  it.effect(
    "按当前最新 Schema 动态生成临时 statev2.sqlite 并可通过 ProjectionStoreV2 完整读取",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const dbPath = path.join(dir, "userdata", "statev2.sqlite");

        yield* Effect.promise(() => createDesktopLaunchFixtureDatabase(dbPath));
        assert.strictEqual(databaseMigrationHead(dbPath), BUILD_MIGRATION_HEAD);

        const appLayer = ProjectionStoreV2.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* ProjectionStoreV2.ProjectionStoreV2;

          const integrity = yield* sql<{
            readonly integrity_check: string;
          }>`PRAGMA integrity_check`;
          assert.deepStrictEqual(
            integrity.map((row) => row.integrity_check),
            ["ok"],
          );
          const fkViolations = yield* sql`PRAGMA foreign_key_check`;
          assert.strictEqual(fkViolations.length, 0);

          const shell = yield* store.getShellSnapshot();
          const titles = shell.threads.map((thread) => thread.title).toSorted();
          assert.deepStrictEqual(titles, [
            DESKTOP_LAUNCH_FIXTURE_CONSTANTS.THREAD_TITLE,
            DESKTOP_LAUNCH_FIXTURE_CONSTANTS.OTHER_THREAD_TITLE,
          ]);

          const snapshot = yield* store.getThreadSnapshot(
            decodeThreadId(DESKTOP_LAUNCH_FIXTURE_CONSTANTS.THREAD_ID),
          );
          assert.strictEqual(
            snapshot.projection.thread.title,
            DESKTOP_LAUNCH_FIXTURE_CONSTANTS.THREAD_TITLE,
          );
          // 必须保留 autoSettleDisabledAt，防止当前时间超过夹具时间戳后后台自动收尾/归档将冒烟会话清出侧栏。
          assert.isNotNull(snapshot.projection.thread.autoSettleDisabledAt);
          const messageTexts = snapshot.projection.messages.map((message) => message.text);
          assert.include(messageTexts, DESKTOP_LAUNCH_FIXTURE_CONSTANTS.THREAD_USER_MESSAGE);
          assert.include(messageTexts, DESKTOP_LAUNCH_FIXTURE_CONSTANTS.THREAD_MESSAGE);

          const projects = yield* sql<{
            readonly project_id: string;
            readonly title: string;
            readonly workspace_root: string;
          }>`SELECT project_id, title, workspace_root FROM projection_projects`;
          assert.deepStrictEqual(projects, [
            {
              project_id: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.PROJECT_ID,
              title: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.PROJECT_TITLE,
              workspace_root: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.WORKSPACE_ROOT,
            },
          ]);

          const workspaces = yield* sql<{
            readonly workspace_id: string;
            readonly project_id: string;
            readonly kind: string;
            readonly setup_status: string;
          }>`
          SELECT workspace_id, project_id, kind, setup_status
          FROM projection_workspaces
        `;
          assert.deepStrictEqual(workspaces, [
            {
              workspace_id: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.WORKSPACE_ID,
              project_id: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.PROJECT_ID,
              kind: "primary",
              setup_status: "ready",
            },
          ]);

          const counts = yield* sql<{ readonly thread_id: string; readonly item_count: number }>`
          SELECT thread_id, item_count
          FROM orchestration_v2_projection_thread_item_counts
          ORDER BY thread_id
        `;
          assert.deepStrictEqual(counts, [
            { thread_id: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.OTHER_THREAD_ID, item_count: 1 },
            { thread_id: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.THREAD_ID, item_count: 2 },
          ]);

          const ftsHits = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM orchestration_v2_message_search
          WHERE orchestration_v2_message_search MATCH '"release opens"'
        `;
          assert.strictEqual(ftsHits.length, 1);
        }).pipe(Effect.provide(appLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
