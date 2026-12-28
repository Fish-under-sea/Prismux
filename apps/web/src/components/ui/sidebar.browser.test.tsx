import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render } from "../../../test/render";
import { SidebarSkyTopbarExtension } from "../SidebarStageBackdrop";
import { Sidebar, SidebarProvider, SidebarRail, SidebarTrigger, useSidebar } from "./sidebar";

function CollapseFromInside() {
  const { setOpen } = useSidebar();
  return (
    <button type="button" onClick={() => setOpen(false)}>
      Collapse
    </button>
  );
}

function Harness(props: { readonly onResize?: (width: number) => void }) {
  return (
    <SidebarProvider defaultOpen>
      <Sidebar
        collapsible="offcanvas"
        resizable={{
          minWidth: 200,
          maxWidth: 600,
          ...(props.onResize ? { onResize: props.onResize } : {}),
        }}
      >
        <CollapseFromInside />
        <SidebarRail />
      </Sidebar>
      <SidebarTrigger />
    </SidebarProvider>
  );
}

describe("Sidebar", () => {
  it("hands focus to the outside trigger when it collapses around the focused control", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(<Harness />, { router: false /* no routes involved */ });

    await userEvent.click(screen.getByRole("button", { name: "Collapse" }));

    const sidebar = screen.container.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
    await vi.waitFor(() => expect(sidebar.inert).toBe(true));
    const trigger = screen.container.querySelector('[data-slot="sidebar-trigger"]');
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("abandons a rail drag when the sidebar collapses mid-drag", async () => {
    await page.viewport(1280, 800);
    const onResize = vi.fn();
    await using screen = await render(<Harness onResize={onResize} />, {
      router: false /* no routes involved */,
    });
    const rail = screen.container.querySelector<HTMLElement>('[data-sidebar="rail"]')!;
    const { left, top } = rail.getBoundingClientRect();
    const pointer = { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientY: top + 10 };
    const dragTo = (clientX: number) => {
      rail.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: left }));
      rail.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX }));
    };
    // A completed drag commits, so the abandoned one below is a real drag too.
    dragTo(left + 40);
    rail.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: left + 40 }));
    expect(onResize).toHaveBeenCalledTimes(1);

    dragTo(left + 80);
    await userEvent.click(
      screen.container.querySelector<HTMLElement>('[data-slot="sidebar-trigger"]')!,
    );
    rail.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: left + 80 }));

    expect(onResize).toHaveBeenCalledTimes(1);
  });
});

it("restores collapsed and expanded desktop state after remounting", async () => {
  await page.viewport(1280, 800);
  const storageKey = "sidebar_persistence_test";
  localStorage.removeItem(storageKey);
  const layout = () => (
    <SidebarProvider storageKey={storageKey}>
      <SidebarTrigger />
    </SidebarProvider>
  );
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(trigger);
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  }
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(trigger);
  }
  await using screen = await render(layout(), { router: false /* no routes involved */ });
  await expect
    .element(screen.getByRole("button", { name: "Toggle Sidebar" }))
    .toHaveAttribute("aria-pressed", "true");
  localStorage.removeItem(storageKey);
});

it("keeps the mobile sheet closed and leaves the saved desktop state alone", async () => {
  await page.viewport(390, 844);
  const storageKey = "sidebar_mobile_persistence_test";
  localStorage.setItem(storageKey, "false");
  {
    await using screen = await render(
      <SidebarProvider storageKey={storageKey}>
        <SidebarTrigger />
      </SidebarProvider>,
      { router: false /* no routes involved */ },
    );
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(trigger);
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem(storageKey)).toBe("false");
  }
  await using screen = await render(
    <SidebarProvider storageKey={storageKey}>
      <SidebarTrigger />
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  await expect
    .element(screen.getByRole("button", { name: "Toggle Sidebar" }))
    .toHaveAttribute("aria-pressed", "false");
  localStorage.removeItem(storageKey);
});

function MobileSheetMountedProbe() {
  const { mobileSheetMounted } = useSidebar();
  return <output aria-label="Sheet mounted">{String(mobileSheetMounted)}</output>;
}

it("keeps closed mobile sheet contents mounted and reports the sheet only while it shows", async () => {
  await page.viewport(390, 844);
  await using screen = await render(
    <SidebarProvider>
      <Sidebar>
        <span>Sheet contents</span>
      </Sidebar>
      <SidebarTrigger />
      <MobileSheetMountedProbe />
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  const sheetMounted = screen.getByLabelText("Sheet mounted");
  // Window shortcuts registered by sidebar children only work while they stay mounted.
  expect(document.querySelector('[data-mobile="true"]')?.textContent).toContain("Sheet contents");
  await expect.element(sheetMounted).toHaveTextContent("false");

  await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
  await expect.element(sheetMounted).toHaveTextContent("true");

  await userEvent.keyboard("{Escape}");
  await expect.element(sheetMounted).toHaveTextContent("false");
  expect(document.querySelector('[data-mobile="true"]')?.textContent).toContain("Sheet contents");
});

it("opens the mobile sheet without a transition while panel animations are off", async () => {
  await page.viewport(390, 844);
  await using screen = await render(
    <div data-panel-animations="false">
      <SidebarProvider>
        <Sidebar>
          <span>Sheet contents</span>
        </Sidebar>
        <SidebarTrigger />
      </SidebarProvider>
    </div>,
    { router: false /* no routes involved */ },
  );
  await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
  const popup = document.querySelector<HTMLElement>('[data-mobile="true"][data-sidebar="sidebar"]');
  expect(popup).not.toBeNull();
  expect(getComputedStyle(popup!).transitionDuration).toBe("0s");
});

it("memoizes SidebarProvider context value across unrelated parent rerenders", async () => {
  await page.viewport(1280, 800);
  const seenContexts: Array<ReturnType<typeof useSidebar>> = [];

  function ContextProbe() {
    const ctx = useSidebar();
    seenContexts.push(ctx);
    return <output data-testid="sidebar-state">{ctx.state}</output>;
  }

  function ParentHarness() {
    const [tick, setTick] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setTick((v) => v + 1)}>
          Bump {tick}
        </button>
        <SidebarProvider defaultOpen>
          <ContextProbe />
        </SidebarProvider>
      </>
    );
  }

  await using screen = await render(<ParentHarness />, { router: false });
  const initialCtx = seenContexts.at(-1);
  expect(initialCtx).toBeDefined();

  await act(() => {
    (screen.getByRole("button", { name: /Bump/ }).element() as HTMLElement).click();
  });
  await act(() => {
    (screen.getByRole("button", { name: /Bump/ }).element() as HTMLElement).click();
  });

  // Even across parent rerenders, contextValue reference remains identical
  expect(seenContexts.at(-1)).toBe(initialCtx);
});

it("does not thrash or rewrite unchanged sky CSS variables when inner child style attributes mutate", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <div data-slot="sidebar-container" style={{ width: 280, height: 600 }} />
      <div
        data-workspace-tabbar="pane-1"
        style={{ position: "absolute", left: 340, top: 0, height: 38 }}
      >
        <div data-workspace-tab="tab-1">Tab 1</div>
      </div>
      <div data-testid="inner-scroll-viewport" />
      <SidebarSkyTopbarExtension minutesOverride={10 * 60 + 30} />
    </SidebarProvider>,
    { router: false },
  );

  const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
  await vi.waitFor(() => {
    expect(wrapper.style.getPropertyValue("--pmx-sky-ext-width")).not.toBe("");
  });
  const initialExtWidth = wrapper.style.getPropertyValue("--pmx-sky-ext-width");

  const setPropertySpy = vi.spyOn(wrapper.style, "setProperty");
  const rafSpy = vi.spyOn(window, "requestAnimationFrame");
  const innerViewport = screen.getByTestId("inner-scroll-viewport").element() as HTMLElement;
  const sidebarContainer = screen.container.querySelector<HTMLElement>(
    '[data-slot="sidebar-container"]',
  )!;

  try {
    // Simulate ScrollArea writing CSS vars to an inner descendant's style attribute repeatedly
    for (let i = 0; i < 10; i += 1) {
      innerViewport.style.setProperty("--scroll-area-overflow-y-end", `${i * 8}px`);
    }
    // Flush MutationObserver microtasks; inner child style edits must schedule zero sky recalcs or CSS writes
    await Promise.resolve();
    await Promise.resolve();
    expect(rafSpy).not.toHaveBeenCalled();
    expect(setPropertySpy).not.toHaveBeenCalled();

    // Resizing the sidebar container itself still triggers a real update via targeted ResizeObserver
    sidebarContainer.style.width = "320px";
    await vi.waitFor(() => {
      expect(setPropertySpy).toHaveBeenCalledWith(
        "--pmx-sky-ext-width",
        expect.not.stringMatching(new RegExp(`^${initialExtWidth}$`)),
      );
    });
  } finally {
    rafSpy.mockRestore();
    setPropertySpy.mockRestore();
  }
});

it("auto-collapses in 768-1199px without overwriting wide-screen preference and restores on widening", async () => {
  await page.viewport(1280, 800);
  const storageKey = "sidebar_responsive_auto_collapse_test";
  localStorage.removeItem(storageKey);

  try {
    await using screen = await render(
      <SidebarProvider defaultOpen storageKey={storageKey}>
        <Sidebar collapsible="icon">
          <span>Sidebar body</span>
        </Sidebar>
        <SidebarTrigger />
      </SidebarProvider>,
      { router: false },
    );
    const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));

    // Shrink into 960-1199px laptop band: sidebar auto-collapses without mutating saved wide preference
    await page.viewport(1040, 800);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
    expect(wrapper.getAttribute("data-sidebar-auto-collapsed")).toBe("true");
    expect(localStorage.getItem(storageKey)).toBeNull();

    // User can still temporarily expand while in the narrow band without corrupting wide preference
    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));
    expect(localStorage.getItem(storageKey)).toBeNull();

    // Re-collapse in narrow band and widen back to >= 1200px: restores saved wide-screen expanded state
    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
    await page.viewport(1280, 800);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded"));
    expect(wrapper.getAttribute("data-sidebar-auto-collapsed")).toBe("false");

    // Manual collapse in wide screen persists across narrow -> wide round trip
    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
    expect(localStorage.getItem(storageKey)).toBe("false");

    await page.viewport(1040, 800);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
    await page.viewport(1280, 800);
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  } finally {
    localStorage.removeItem(storageKey);
  }
});
