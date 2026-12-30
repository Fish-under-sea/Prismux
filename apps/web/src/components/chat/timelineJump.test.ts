import { describe, expect, it } from "vite-plus/test";
import { timelineJumpOffset } from "./timelineJump";

describe("时间线短程减速", () => {
  it.each([-1, 1])("方向 %i 在 150 ms 内减速到位，不依赖帧率和总距离", (direction) => {
    const target = 80000;
    const tail = 200 * direction;
    const start = target - tail;
    const positions = [0, 50, 100, 150, 600].map((ms) =>
      timelineJumpOffset(start, target, tail, ms),
    );
    expect(positions[0]).toBe(start);
    expect(positions[3]).toBe(target);
    expect(positions[4]).toBe(target);
    const steps = positions.slice(1).map((position, i) => direction * (position - positions[i]!));
    expect(steps).toEqual(steps.toSorted((a, b) => b - a));
    expect(steps[2]).toBeGreaterThan(0);
  });

  it("测量补偿已将视口推近目标时不退回旧轨迹，越过目标时立即校准", () => {
    expect(timelineJumpOffset(990, 1000, 180, 40)).toBe(990);
    expect(timelineJumpOffset(1010, 1000, -180, 40)).toBe(1010);
    expect(timelineJumpOffset(1010, 1000, 180, 40)).toBe(1000);
    expect(timelineJumpOffset(990, 1000, -180, 40)).toBe(1000);
    expect(timelineJumpOffset(990, 1000, 0, 0)).toBe(1000);
  });
});
