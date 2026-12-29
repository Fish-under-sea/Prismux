import { assert, describe, it } from "@effect/vitest";
import type { ProviderReplayEntry } from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@prismux/core-shared/shell";
import { PI_PROVIDER } from "@prismux/provider-pi/server";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { ChildProcess } from "effect/process";
import * as Queue from "effect/Queue";

import { PI_RPC_REPLAY_PROTOCOL, PiReplayController } from "./PiAdapterV2.testkit.ts";

const replay = Effect.fnUntraced(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  args: ReadonlyArray<string> = ["--mode", "rpc"],
) {
  const controller = new PiReplayController({
    provider: PI_PROVIDER,
    protocol: PI_RPC_REPLAY_PROTOCOL,
    version: "1.0.0",
    scenario: "request-binding",
    entries: [
      { type: "expect_outbound", frame: { type: "process_start", args: ["--mode", "rpc"] } },
      ...entries,
    ],
  });
  const launch = yield* resolveSpawnCommand(PiReplayController.binaryPath("win32"), args).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provideService(SpawnExecutableResolution, (command) =>
      command === "pi" ? "C:\\tools\\pi.cmd" : undefined,
    ),
  );
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const child = controller.spawn(ChildProcess.make(launch.command, launch.args), stdout);
  return { controller, child, stdout };
});

describe("Pi 回放协议", () => {
  it.effect("Windows 安装了 pi.cmd 时仍逐项校验原生启动参数", () =>
    Effect.gen(function* () {
      (yield* replay([])).controller.assertComplete();
      const { controller } = yield* replay([], ["--mode", "rpc", "--unexpected"]);
      assert.throws(() => controller.assertComplete(), /Pi replay frame mismatch at cursor 0/u);
    }),
  );

  it.effect("只重绑定适配器请求和对应响应，扩展请求即使同名也保持原 ID", () =>
    Effect.gen(function* () {
      const extension = { type: "extension_ui_request", id: "t3-0" };
      const reply = { type: "extension_ui_response", id: "t3-0", value: "yes" };
      const { controller, child, stdout } = yield* replay([
        { type: "expect_outbound", frame: { type: "get_state", id: "t3-0" } },
        { type: "emit_inbound", frame: { type: "response", id: "t3-0" } },
        { type: "emit_inbound", frame: extension },
        { type: "expect_outbound", frame: reply },
        { type: "expect_outbound", frame: { type: "prompt", message: "继续" } },
      ]);
      controller.receive(child, { type: "get_state", id: "prismux-4" });
      controller.receive(child, reply);
      controller.receive(child, { type: "prompt", message: "继续", id: "prismux-prompt-5" });
      controller.assertComplete();
      const decoder = new TextDecoder();
      assert.deepEqual(JSON.parse(decoder.decode(yield* Queue.take(stdout))), {
        type: "response",
        id: "prismux-4",
      });
      assert.deepEqual(JSON.parse(decoder.decode(yield* Queue.take(stdout))), extension);
    }),
  );

  it.effect("扩展回复的原生 ID 不一致时拒绝回放", () =>
    Effect.gen(function* () {
      const { controller, child } = yield* replay([
        { type: "expect_outbound", frame: { type: "extension_ui_response", id: "prismux-0" } },
      ]);
      controller.receive(child, { type: "extension_ui_response", id: "prismux-1" });
      assert.throws(() => controller.assertComplete(), /Pi replay frame mismatch at cursor 1/u);
    }),
  );
});
