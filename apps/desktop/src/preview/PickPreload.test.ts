import { expect, it, vi } from "vite-plus/test";

import { ELEMENT_PICKED_CHANNEL, START_PICK_CHANNEL } from "./GuestProtocol.ts";
import { installRecordingCursor } from "./RecordingCursor.ts";

import "./PickPreload.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, [...(ipcListeners.get(channel) ?? []), listener]);
    },
    off: () => {},
    send: (...args: unknown[]) => {
      ipcSend.calls.push(args);
    },
    invoke: async () => undefined,
  },
}));

vi.mock("react-grab/primitives", () => ({ getElementContext: async () => null }));

it("录制指针以强调色填充，使用配套的前景色并绕真实落点翻转", () => {
  const cursor = installRecordingCursor(document, window);
  try {
    cursor.setTheme({ primary: "#cf295a", primaryForeground: "#fafafa" });
    cursor.move({ x: window.innerWidth - 2, y: window.innerHeight - 2 }, "click");
    const node = document.querySelector<HTMLElement>("[data-prismux-recording-agent-cursor]")!;
    expect(node.style.getPropertyValue("--recording-cursor-primary")).toBe("#cf295a");
    expect(node.style.getPropertyValue("--recording-cursor-ink")).toBe("#fafafa");
    const arrow = node.querySelector("svg")!;
    expect(arrow.getAttribute("fill")).toContain("var(--recording-cursor-primary");
    expect(arrow.getAttribute("stroke")).toContain("var(--recording-cursor-ink");
    expect(arrow.getAttribute("width")).toBe("26");
    expect(arrow.style.transformOrigin).toBe("4px 4px");
    expect(arrow.style.scale).toBe("-1 -1");
    cursor.move({ x: 2, y: 3 });
    expect(arrow.style.scale).toBe("1 1");
  } finally {
    cursor.dispose();
  }
});

const startAnnotation = (labels?: Record<string, string>): ShadowRoot => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom has no popover API.
  HTMLElement.prototype.showPopover ??= () => {};
  HTMLElement.prototype.hidePopover ??= () => {};
  using attachShadow = vi.spyOn(Element.prototype, "attachShadow");
  for (const listener of ipcListeners.get(START_PICK_CHANNEL) ?? [])
    listener({}, undefined, false, undefined, labels);
  const shadowRoot = attachShadow.mock.results[0]?.value;
  if (!(shadowRoot instanceof ShadowRoot)) throw new Error("annotation overlay did not start");
  return shadowRoot;
};

it("switches tools from the keyboard after a toolbar button is clicked", () => {
  const shadowRoot = startAnnotation();
  const region = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Region",
  );
  if (!region) throw new Error("Region toolbar button not found");

  region.focus();
  region.click();
  expect(document.documentElement.getAttribute("data-prismux-annotation-tool")).toBe("marquee");

  region.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true, composed: true }));

  expect(
    document.documentElement.getAttribute("data-prismux-annotation-tool"),
    "V should switch to Select while focus is on a toolbar button",
  ).toBe("select");
});

// 先选中页面元素并显示编辑器。隐藏的输入框在 jsdom 中无法聚焦。
const openComment = () => {
  const card = document.body.appendChild(document.createElement("div"));
  document.elementsFromPoint = () => [card];
  const root = startAnnotation();
  card.dispatchEvent(
    new PointerEvent("pointerdown", { button: 0, clientX: 10, clientY: 10, bubbles: true }),
  );
  const comment = root.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");
  comment.focus();
  expect(root.activeElement).toBe(comment);
  return { comment, shadowRoot: root };
};

it("keeps the tool while typing a tool key in the comment", () => {
  const { comment } = openComment();

  comment.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, composed: true }));

  expect(document.documentElement.getAttribute("data-prismux-annotation-tool")).toBe("select");
});

it("keeps comment keystrokes away from the page's capture-phase shortcuts", () => {
  const pageShortcut = vi.fn((event: KeyboardEvent) => event.preventDefault());
  window.addEventListener("keydown", pageShortcut, { capture: true });
  const { comment } = openComment();

  const space = new KeyboardEvent("keydown", {
    key: " ",
    code: "Space",
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  comment.dispatchEvent(space);
  window.removeEventListener("keydown", pageShortcut, { capture: true });

  expect(pageShortcut).not.toHaveBeenCalled();
  expect(space.defaultPrevented).toBe(false);
});

it("keeps the annotation when Escape dismisses an IME candidate in the comment", () => {
  const { comment, shadowRoot } = openComment();

  comment.value = "draft";
  comment.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );

  expect(shadowRoot.host.isConnected).toBe(true);
  expect(comment.value).toBe("draft");
});

it.each([
  { scrolled: false, rect: { x: 40, y: 60, width: 200, height: 120 } },
  // The last rect would point at whatever now sits there, so no crop beats a wrong one.
  { scrolled: true, rect: { x: 0, y: 0, width: 0, height: 0 } },
])(
  "submits a replaced element's last rect unless the page scrolled ($scrolled)",
  async ({ scrolled, rect }) => {
    ipcSend.calls.length = 0;
    const card = document.body.appendChild(document.createElement("div"));
    const pickedRect = new DOMRect(40, 60, 200, 120);
    // Browsers report a detached element at 0x0 in the corner.
    using _rect = vi
      .spyOn(card, "getBoundingClientRect")
      .mockImplementation(() => (card.isConnected ? pickedRect : new DOMRect()));
    document.elementsFromPoint = () => [card];
    using listeners = vi.spyOn(HTMLButtonElement.prototype, "addEventListener");
    const shadowRoot = startAnnotation();

    card.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    );
    // A polling page re-renders while the comment is written and replaces the picked node.
    card.replaceWith(document.createElement("div"));
    if (scrolled) window.dispatchEvent(new Event("scroll"));
    const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Attach",
    );
    if (!attach) throw new Error("Attach button not found");
    attach.click();
    expect(attach.disabled).toBe(false);
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);
    const listenerIndex = listeners.mock.contexts.findIndex(
      (target, index) => target === attach && listeners.mock.calls[index]?.[0] === "click",
    );
    const listener = listeners.mock.calls[listenerIndex]?.[1];
    if (typeof listener !== "function") throw new Error("Attach click listener not found");
    // The DOM test environment has no native input source.
    listener.call(attach, { isTrusted: true } as MouseEvent);

    await vi.waitFor(() =>
      expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
    );
    const [, annotation] =
      ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
    expect((annotation as { elements: Array<{ rect: unknown }> }).elements[0]?.rect).toEqual(rect);
  },
);

it("renders localized Simplified Chinese toolbar, editor, and style labels when provided", () => {
  const shadowRoot = startAnnotation({
    toolSelect: "选择",
    toolSelectTitle: "选择元素 (V)",
    toolRegion: "框选区域",
    toolRegionTitle: "框选区域或元素 (R)",
    toolDraw: "自由绘制",
    toolDrawTitle: "自由手绘标注 (D)",
    toolErase: "擦除",
    toolEraseTitle: "擦除标注目标 (E)",
    commentPlaceholder: "描述要修改的内容…",
    attach: "附加",
    padding: "内边距",
    font: "字体",
  });
  const buttonTexts = Array.from(shadowRoot.querySelectorAll("button"), (b) => b.textContent);
  expect(buttonTexts).toContain("选择");
  expect(buttonTexts).toContain("框选区域");
  expect(buttonTexts).toContain("自由绘制");
  expect(buttonTexts).toContain("擦除");
  expect(buttonTexts).toContain("附加");
  const comment = shadowRoot.querySelector("textarea");
  expect(comment?.placeholder).toBe("描述要修改的内容…");
  expect(shadowRoot.textContent).toContain("字体");
  expect(shadowRoot.textContent).toContain("内边距");
});
