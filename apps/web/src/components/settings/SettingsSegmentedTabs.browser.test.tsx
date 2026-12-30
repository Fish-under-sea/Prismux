import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { SettingsSegmentedTabs } from "./SettingsSegmentedTabs";
import "@prismux/appearance/styles.css";
import "~/index.css";

const tabs = [
  { id: "long", label: "后台运行与清理", content: "后台" },
  { id: "short", label: "性能与存储", content: "性能" },
];

function expectAligned(capsule: Element, button: Element) {
  const actual = capsule.getBoundingClientRect();
  const target = button.getBoundingClientRect();
  for (const side of ["left", "top", "right", "bottom"] as const) {
    expect(Math.abs(actual[side] - target[side]), side).toBeLessThan(0.5);
  }
}

it.each([1, 1.25, 1.5])("在 %s 倍缩放下左右端点都与选中项重合，只有滑块绘制高亮", async (zoom) => {
  await using screen = await render(
    <div style={{ zoom }}>
      <SettingsSegmentedTabs tabs={tabs} defaultTabId="long" />
    </div>,
  );
  const capsule = screen.container.querySelector('[data-slot="tabs-sliding-capsule"]')!;
  for (const button of screen.getByRole("tab").elements()) {
    await act(() => (button as HTMLButtonElement).click());
    for (const animation of capsule.getAnimations()) animation.finish();
    expectAligned(capsule, button);
    expect(getComputedStyle(button).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(capsule).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  }
});

it("长距离滑动始终留在轨道内，快速反向从当前位置继续", async () => {
  await page.viewport(1100, 560);
  await using screen = await render(
    <SettingsSegmentedTabs
      tabs={[
        tabs[0]!,
        { id: "middle", label: "包含较长说明的中间选项与徽标", badge: 18, content: "" },
        tabs[1]!,
      ]}
      defaultTabId="long"
    />,
  );
  const track = screen.getByRole("tablist").element().getBoundingClientRect();
  const capsule = screen.container.querySelector('[data-slot="tabs-sliding-capsule"]')!;
  const first = screen.getByRole("tab", { name: "后台运行与清理" }).element() as HTMLButtonElement;
  const last = screen.getByRole("tab", { name: "性能与存储" }).element() as HTMLButtonElement;
  await act(() => last.click());
  const animations = capsule.getAnimations();
  expect(animations.length).toBeGreaterThan(0);
  for (const animation of animations) animation.pause();
  for (const ms of [20, 75, 125, 180, 240, 310, 360, 90]) {
    for (const animation of animations) animation.currentTime = ms;
    const box = capsule.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(track.left + 1);
    expect(box.right).toBeLessThanOrEqual(track.right - 1);
  }
  const midway = capsule.getBoundingClientRect();
  expect(midway.left).toBeGreaterThan(first.getBoundingClientRect().left);
  expect(midway.right).toBeLessThan(last.getBoundingClientRect().right);
  await act(() => first.click());
  for (const animation of capsule.getAnimations()) animation.currentTime = 0;
  const reversed = capsule.getBoundingClientRect();
  expect(reversed.left).toBeCloseTo(midway.left, 0);
  expect(reversed.width).toBeCloseTo(midway.width, 0);
  for (const animation of capsule.getAnimations()) animation.finish();
  expectAligned(capsule, first);
});

it("窄窗口长标签不会撑开页面，减少动态效果时键盘切换立即到位", async () => {
  const matchMedia = window.matchMedia.bind(window);
  const media = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) =>
      matchMedia(query === "(prefers-reduced-motion: reduce)" ? "all" : query),
    );
  try {
    await using screen = await render(
      <div style={{ width: 176 }}>
        <SettingsSegmentedTabs
          tabs={[
            tabs[0]!,
            {
              id: "wide",
              label: "一个无法在窄屏单行显示的超长设置名称",
              badge: 120,
              content: "内容",
            },
          ]}
          defaultTabId="long"
        />
      </div>,
    );
    const track = screen.getByRole("tablist").element();
    const [first, last] = screen.getByRole("tab").elements();
    await act(() =>
      first!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    const capsule = track.querySelector('[data-slot="tabs-sliding-capsule"]')!;
    expect(document.activeElement).toBe(last);
    expect(track.scrollWidth).toBeLessThanOrEqual(track.clientWidth);
    expect(capsule.getAnimations()).toHaveLength(0);
    expectAligned(capsule, last!);
  } finally {
    media.mockRestore();
  }
});

it("换行后同列切换仍有弹性且滑块不越过上下边缘", async () => {
  await using screen = await render(
    <div style={{ width: 160 }}>
      <SettingsSegmentedTabs tabs={tabs} defaultTabId="long" />
    </div>,
  );
  const track = screen.getByRole("tablist").element().getBoundingClientRect();
  const [first, last] = screen.getByRole("tab").elements();
  expect(last!.getBoundingClientRect().top).toBeGreaterThan(first!.getBoundingClientRect().top);
  const capsule = screen.container.querySelector('[data-slot="tabs-sliding-capsule"]')!;
  await act(() => (last as HTMLButtonElement).click());
  const animation = capsule.getAnimations()[0]!;
  animation.pause();
  animation.currentTime = 75;
  expect(
    Math.abs(capsule.getBoundingClientRect().height - last!.getBoundingClientRect().height),
  ).toBeGreaterThan(1);
  for (const ms of [0, 60, 120, 180, 240, 300, 370]) {
    animation.currentTime = ms;
    const box = capsule.getBoundingClientRect();
    expect(box.top).toBeGreaterThan(track.top);
    expect(box.bottom).toBeLessThan(track.bottom);
  }
  animation.finish();
  expectAligned(capsule, last!);
});
