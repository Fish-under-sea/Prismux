import { DeviceId, LOCAL_DEVICE_HOST_ID, ThreadId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { DeviceControlRegistry } from "./DeviceControlState.ts";

const hostId = LOCAL_DEVICE_HOST_ID;
const deviceId = DeviceId.make("emulator-5554");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const nowIso = "2026-12-18T00:00:00.000Z";

describe("DeviceControlRegistry", () => {
  it("接管、归还和会话结束均清除触点，延迟回执不能污染新控制者", () => {
    const registry = new DeviceControlRegistry();
    const target = { hostId, deviceId, threadId: threadA, nowIso };
    const lastTouch = { x: 10, y: 30, at: nowIso };
    const claim = registry.claimForAgent({ ...target, lastTouch });
    expect(claim.lastTouch).toEqual(lastTouch);
    expect(registry.takeOverByHuman(target).lastTouch).toBeUndefined();
    expect(registry.claimForAgent({ ...target, lastTouch }).lastTouch).toBeUndefined();
    expect(registry.returnToAgent(target).lastTouch).toBeUndefined();
    expect(
      registry.claimForAgent({ ...target, lastTouch, expectedGeneration: claim.generation })
        .lastTouch,
    ).toBeUndefined();
    registry.claimForAgent({ ...target, lastTouch });
    registry.releaseThreadControl(target);
    expect(registry.getState(hostId, deviceId, nowIso).lastTouch).toBeUndefined();
    const next = registry.claimForAgent({ ...target, threadId: threadB });
    expect(registry.claimForAgent({ ...target, lastTouch })).toEqual(next);
  });

  it("AI 结束时保留人工接管锁", () => {
    const registry = new DeviceControlRegistry();
    const target = { hostId, deviceId, threadId: threadA, nowIso };
    registry.claimForAgent(target);
    registry.takeOverByHuman(target);
    registry.releaseThreadControl(target);
    expect(registry.getState(hostId, deviceId, nowIso).owner).toBe("human");
    expect(registry.returnToAgent(target).owner).toBe("agent");
  });

  it("设备关机后重新打开，旧命令回执不能匹配同线程重建的控制记录", () => {
    const registry = new DeviceControlRegistry();
    const target = { hostId, deviceId, threadId: threadA, nowIso };
    const previous = registry.claimForAgent(target);
    registry.releaseDevice(hostId, deviceId);
    const reopened = registry.claimForAgent(target);
    expect(reopened.generation).toBeGreaterThan(previous.generation);
    const stale = registry.claimForAgent({
      ...target,
      expectedGeneration: previous.generation,
      lastTouch: { x: 1, y: 1, at: nowIso },
    });
    expect(stale.lastTouch).toBeUndefined();
  });

  it.effect("跨越接管的慢快照和未获取快照的线程不能为引用解锁", () =>
    Effect.gen(function* () {
      const registry = new DeviceControlRegistry();
      const target = { hostId, deviceId, threadId: threadA, nowIso };
      const claim = registry.claimForAgent(target);
      registry.takeOverByHuman(target);
      registry.returnToAgent(target);
      const input = { ...target, requiresFreshSnapshot: true };
      expect((yield* registry.assertAgentCanControl(input).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      registry.recordSnapshot(hostId, deviceId, threadA, nowIso, claim.generation);
      expect((yield* registry.assertAgentCanControl(input).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      const generation = registry.recordSnapshot(hostId, deviceId, threadA, nowIso);
      expect(yield* registry.assertAgentCanControl(input)).toBe(generation);
    }),
  );

  it.effect("已有命令在归还控制后仍然过期，新命令可以正常执行", () =>
    Effect.gen(function* () {
      const registry = new DeviceControlRegistry();
      const target = { hostId, deviceId, threadId: threadA, nowIso };
      const claim = registry.claimForAgent(target);
      const guarded = { ...target, expectedGeneration: claim.generation };
      expect(yield* registry.assertAgentCanControl(guarded)).toBe(claim.generation);
      registry.takeOverByHuman(target);
      const returned = registry.returnToAgent(target);
      expect(yield* registry.assertAgentCanControl(guarded).pipe(Effect.flip)).toMatchObject({
        reason: "interrupted",
        generation: returned.generation,
      });
      expect(yield* registry.assertAgentCanControl(target)).toBe(returned.generation);
    }),
  );

  it.effect(
    "enforces human takeover lock, cross-thread isolation, and fresh snapshot generation",
    () =>
      Effect.gen(function* () {
        const registry = new DeviceControlRegistry();

        const initial = registry.getState(hostId, deviceId, nowIso);
        expect(initial.owner).toBe("unclaimed");
        expect(initial.generation).toBe(0);

        // Thread A claims control
        const claimed = registry.claimForAgent({
          hostId,
          deviceId,
          threadId: threadA,
          agentName: "codex",
          lastAction: "打开应用",
          nowIso,
        });
        expect(claimed.owner).toBe("agent");
        expect(claimed.controllerThreadId).toBe(threadA);
        expect(claimed.generation).toBe(1);

        // Thread A records snapshot at generation 1 -> passes ref-based action check
        const snapGen = registry.recordSnapshot(hostId, deviceId, threadA, nowIso);
        expect(snapGen).toBe(1);
        const okGen = yield* registry.assertAgentCanControl({
          hostId,
          deviceId,
          threadId: threadA,
          requiresFreshSnapshot: true,
        });
        expect(okGen).toBe(1);

        // Thread B is blocked with agentMismatch while Thread A holds control
        const mismatch = yield* registry
          .assertAgentCanControl({ hostId, deviceId, threadId: threadB })
          .pipe(Effect.flip);
        expect(mismatch._tag).toBe("DeviceControlInterruptedError");
        expect(mismatch.reason).toBe("agentMismatch");

        // Human takes over -> generation increments to 2 and blocks Thread A
        const taken = registry.takeOverByHuman({ hostId, deviceId, nowIso });
        expect(taken.owner).toBe("human");
        expect(taken.generation).toBe(2);
        const humanBlocked = yield* registry
          .assertAgentCanControl({ hostId, deviceId, threadId: threadA })
          .pipe(Effect.flip);
        expect(humanBlocked.reason).toBe("humanControl");

        // Human returns control -> generation increments to 3; stale snapshot is rejected with interrupted
        const returned = registry.returnToAgent({ hostId, deviceId, threadId: threadA, nowIso });
        expect(returned.owner).toBe("agent");
        expect(returned.generation).toBe(3);

        const stale = yield* registry
          .assertAgentCanControl({
            hostId,
            deviceId,
            threadId: threadA,
            requiresFreshSnapshot: true,
          })
          .pipe(Effect.flip);
        expect(stale.reason).toBe("interrupted");

        // After taking a fresh snapshot at generation 3, Thread A can act again
        expect(registry.recordSnapshot(hostId, deviceId, threadA, nowIso)).toBe(3);
        expect(
          yield* registry.assertAgentCanControl({
            hostId,
            deviceId,
            threadId: threadA,
            requiresFreshSnapshot: true,
          }),
        ).toBe(3);

        // Releasing thread returns device to unclaimed
        registry.releaseThreadControl({ threadId: threadA, nowIso });
        expect(registry.getState(hostId, deviceId, nowIso).owner).toBe("unclaimed");
      }),
  );
});
