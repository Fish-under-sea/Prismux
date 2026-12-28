import "~/index.css";

import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../test/render";
import { AgyTodoChecklist } from "../components/chat/AgyTodoChecklist";
import { GoalsOverviewSection } from "../components/overview/SessionOverviewSections";
import { Spinner } from "../components/ui/spinner";
import { observeVisibleAnimation } from "./visibleAnimation";

function progress(text: string) {
  const steps = [{ id: "step-1", text, status: "running" as const }];
  return (
    <>
      <AgyTodoChecklist
        turnItem={{ type: "todo_list", id: "item", planId: "plan", steps }}
        defaultOpen
      />
      <GoalsOverviewSection
        summary={{ items: steps, completedCount: 0, totalCount: 1, allCompleted: false }}
      />
    </>
  );
}

function rotations(container: HTMLElement) {
  return Array.from(
    container.querySelectorAll('[data-agy-rgb-ring], [data-overview-section="goals"] li'),
    (row) =>
      row
        .getAnimations({ subtree: true })
        .find((a) => a.effect?.getTiming().iterations === Infinity),
  );
}

async function runningRotations(container: HTMLElement) {
  await expect
    .poll(() => rotations(container).map((a) => a?.playState))
    .toEqual(["running", "running"]);
  return rotations(container).map((a) => a!);
}

describe("任务清单与概览目标的进度圈", () => {
  it("同一步骤连续更新标题时保留两条旋转时间线", async () => {
    await using screen = await render(progress("检查"), { router: false });
    const before = await runningRotations(screen.container);
    const times = before.map((a) => Number(a.currentTime));
    for (const title of ["检查动", "检查动效", "检查动效恢复"]) {
      await screen.rerender(progress(title));
      const after = rotations(screen.container);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toBe(before[1]);
    }
    await expect.poll(() => before.every((a, i) => Number(a.currentTime) > times[i]!)).toBe(true);
  });

  it("滚出裁剪区后暂停，在离屏时解除遮挡也要等到重新可见才续播", async () => {
    const container = document.createElement("div");
    container.style.cssText = "height: 200px; overflow: auto";
    await using screen = await render(
      <>
        {progress("检查")}
        <div style={{ height: 600 }} />
      </>,
      { container, router: false },
    );
    const animations = await runningRotations(screen.container);
    const states = () => animations.map((a) => a.playState);
    const root = document.documentElement;
    try {
      root.setAttribute("data-pmx-occluded", "1");
      await expect.poll(states).toEqual(["paused", "paused"]);
      root.removeAttribute("data-pmx-occluded");
      await expect.poll(states).toEqual(["running", "running"]);
      container.scrollTop = container.scrollHeight;
      await expect.poll(states).toEqual(["paused", "paused"]);
      root.setAttribute("data-pmx-occluded", "1");
      for (const animation of animations) {
        const target = (animation.effect as KeyframeEffect).target!;
        expect(getComputedStyle(target).willChange).toBe("auto");
      }
      root.removeAttribute("data-pmx-occluded");
      expect(states()).toEqual(["paused", "paused"]);
      const pausedAt = animations.map((a) => Number(a.currentTime));
      container.scrollTop = 0;
      await expect.poll(states).toEqual(["running", "running"]);
      await expect
        .poll(() => animations.every((a, i) => Number(a.currentTime) > pausedAt[i]!))
        .toBe(true);
    } finally {
      root.removeAttribute("data-pmx-occluded");
    }
  });

  it("应用降级或系统减少动效时显示静态图标，解除后恢复旋转", async () => {
    await using screen = await render(progress("检查"), { router: false });
    const root = document.documentElement;
    const session = cdp();
    const staticIcons = () => rotations(screen.container).map((a) => a?.playState);
    await runningRotations(screen.container);
    for (const [name, value] of [
      ["data-pmx-reduced-motion", "1"],
      ["data-pmx-gpu", "0"],
      ["data-prismux-gpu", "0"],
    ] as const) {
      try {
        root.setAttribute(name, value);
        await expect.poll(staticIcons).toEqual([undefined, undefined]);
      } finally {
        root.removeAttribute(name);
      }
      await runningRotations(screen.container);
    }
    try {
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      await expect.poll(staticIcons).toEqual([undefined, undefined]);
    } finally {
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
    }
    await runningRotations(screen.container);
  });

  it("同一节点重复注册时沿用已知的可见状态，旧清理函数不能暂停新订阅", async () => {
    await using screen = await render(
      <span className="inline-block size-4 motion-safe:visible-animate-spin" />,
      {
        router: false,
      },
    );
    const element = screen.container.querySelector("span")!;
    const state = () => getComputedStyle(element).animationPlayState;
    const release = observeVisibleAnimation(element);
    let releaseNext: (() => void) | undefined;
    try {
      await expect.poll(state).toBe("running");
      releaseNext = observeVisibleAnimation(element);
      release?.();
      await expect.poll(state).toBe("running");
    } finally {
      release?.();
      releaseNext?.();
    }
    expect(state()).toBe("paused");
  });

  it("置顶窗口按自己的文档显示状态暂停和恢复，主窗隐藏时不受影响", async () => {
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const child = frame.contentDocument!;
    const item = child.createElement("div");
    item.style.cssText = "width:20px;height:20px";
    child.body.appendChild(item);
    using mainState = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    using popupState = vi.spyOn(child, "visibilityState", "get").mockReturnValue("visible");
    const release = observeVisibleAnimation(item);
    const running = () => item.style.getPropertyValue("--visible-animation-state");
    try {
      await expect.poll(running).toBe("running");
      popupState.mockReturnValue("hidden");
      child.dispatchEvent(new Event("visibilitychange"));
      expect(running()).toBe("paused");
      mainState.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(running()).toBe("paused");
      popupState.mockReturnValue("visible");
      child.dispatchEvent(new Event("visibilitychange"));
      expect(running()).toBe("running");
    } finally {
      release?.();
      frame.remove();
    }
  });

  it("会话状态高光在遮挡时停在原时间线，减少动效时保留可读文字", async () => {
    await using screen = await render(
      <div ref={observeVisibleAnimation}>
        <span className="live-tool-shine">刷新设备</span>
        <span className="live-activity-focus">
          <span className="live-activity-focus-counter" />
        </span>
        <span className="pmx-running-shimmer-track">
          <span className="pmx-running-shimmer-beam">
            <span className="pmx-running-shimmer-counter" />
          </span>
        </span>
      </div>,
      { router: false },
    );
    const root = document.documentElement;
    const active = () =>
      screen.container.getAnimations({ subtree: true }).filter((a) => a.playState === "running");
    await expect.poll(() => active().length).toBe(5);
    const animations = active();
    try {
      root.dataset.pmxOccluded = "1";
      expect.soft(active()).toHaveLength(0);
      root.removeAttribute("data-pmx-occluded");
      expect(active().every((a) => animations.includes(a))).toBe(true);
      expect(active()).toHaveLength(5);
      root.dataset.pmxReducedMotion = "1";
      expect.soft(active()).toHaveLength(0);
      const label = getComputedStyle(screen.container.querySelector(".live-tool-shine")!);
      expect.soft(label.backgroundImage).toBe("none");
      expect.soft(label.color).not.toBe("rgba(0, 0, 0, 0)");
    } finally {
      root.removeAttribute("data-pmx-occluded");
      root.removeAttribute("data-pmx-reduced-motion");
    }
  });

  it("旧版旋转图标与共用加载圈一起响应宿主遮挡、降级和系统减少动效", async () => {
    await using screen = await render(<span className="inline-block size-4 animate-spin" />, {
      router: false,
    });
    const icon = screen.container.querySelector("span")!;
    const root = document.documentElement;
    const state = () => icon.getAnimations()[0]?.playState;
    const session = cdp();
    expect(state()).toBe("running");
    const spin = icon.getAnimations()[0];
    try {
      root.dataset.pmxOccluded = "1";
      expect.soft(state()).toBe("paused");
      root.removeAttribute("data-pmx-occluded");
      expect(icon.getAnimations()[0]).toBe(spin);
      expect(state()).toBe("running");
      for (const attr of ["data-pmx-reduced-motion", "data-pmx-gpu", "data-prismux-gpu"]) {
        root.setAttribute(attr, attr === "data-pmx-reduced-motion" ? "1" : "0");
        expect.soft(state()).toBeUndefined();
        root.removeAttribute(attr);
        expect(state()).toBe("running");
      }
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      expect.soft(state()).toBeUndefined();
    } finally {
      root.removeAttribute("data-pmx-occluded");
      await session.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
      });
    }
  });

  it("缺少 IntersectionObserver 时仍能随文档隐藏暂停、显示续播", async () => {
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await using screen = await render(<Spinner />, { router: false });
    const state = () => screen.container.getAnimations({ subtree: true })[0]?.playState;
    await expect.poll(state).toBe("running");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(state).toBe("paused");
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.poll(state).toBe("running");
  });
});
