// @effect-diagnostics nodeBuiltinImport:off - 模拟原生 SQLite 文件身份发生变化。
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as ProcessRunner from "./processRunner.ts";
import { acquireServerOwnership } from "./serverOwnership.ts";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof NodeFS>()) }));

it.effect("巡检发现锁文件消失后持久报告所有权丢失", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const owner = yield* acquireServerOwnership(path.join(root, "server-runtime.json"));
    assert.isFalse(yield* owner.isLost);
    // Windows 不能直接删除打开的 SQLite 文件，仅替换巡检读取的文件身份。
    const spy = vi.spyOn(NodeFS, "statSync").mockImplementationOnce(() => undefined);
    try {
      yield* TestClock.adjust("5 seconds");
      assert.isTrue(yield* owner.isLost);
    } finally {
      spy.mockRestore();
    }
    yield* TestClock.adjust("10 seconds");
    assert.isTrue(yield* owner.isLost);
  }).pipe(
    Effect.provide(
      ProcessRunner.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
