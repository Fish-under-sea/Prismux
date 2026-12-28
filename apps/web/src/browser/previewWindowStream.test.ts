import type {
  PreviewStreamEvents,
  PreviewStreamTarget,
} from "@prismux/client-runtime/preview/server-browser-stream";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { connectPreviewWindowStream, transferPreviewWindowStream } from "./previewWindowStream";

const start = vi.hoisted(() =>
  vi.fn((_target: PreviewStreamTarget, _events: PreviewStreamEvents) => ({
    stop: vi.fn(),
    send: vi.fn(() => true),
  })),
);
vi.mock(import("@prismux/client-runtime/preview/server-browser-stream"), () => ({
  createPreviewStreamClient: start,
}));

const target = {
  access: {
    httpBase: "http://preview.test",
    wsBase: "ws://preview.test",
    credentials: true,
    query: {},
  },
  threadId: "thread",
  tabId: "tab",
  maxWidth: 800,
  maxHeight: 600,
};
const events = () => ({
  onConnectedChange: vi.fn(),
  onFrame: vi.fn(),
  onViewport: vi.fn(),
  onControl: vi.fn(),
  onPointer: vi.fn(),
  onFileChooser: vi.fn(),
  onClipboard: vi.fn(),
  onUnauthorized: vi.fn(),
});
const owner = { controller: "you", generation: 3, canOperate: true, dialog: null } as const;
const point = { phase: "click", x: 10, y: 20, sequence: 3 } as const;
afterEach(() => {
  vi.useRealTimers();
  start.mockClear();
});

it("侧栏和独立窗口双向复用连接，旧视图不能输入，重放单帧与状态但不重播动作", () => {
  const first = events();
  const panel = connectPreviewWindowStream("tab-a", false, target, first);
  const wire = start.mock.calls[0]![1];
  const client = start.mock.results[0]!.value;
  wire.onConnectedChange(true);
  wire.onControl!(owner);
  wire.onViewport({ width: 800, height: 600 });
  wire.onFrame(new ArrayBuffer(1));
  wire.onPointer!(point);
  transferPreviewWindowStream("tab-a", true);
  expect(client.send).toHaveBeenCalledWith({ type: "resetInput", generation: 3 });
  expect(first.onConnectedChange).toHaveBeenLastCalledWith(false);
  expect(panel.send({ type: "takeControl" })).toBe(false);
  wire.onPointer!(point);
  wire.onClipboard!("隐藏");
  const latest = new ArrayBuffer(12);
  wire.onFrame(latest);
  const next = events();
  const windowClient = connectPreviewWindowStream(
    "tab-a",
    true,
    { ...target, maxWidth: 990 },
    next,
  );
  panel.stop();
  expect(start).toHaveBeenCalledOnce();
  expect(client.stop).not.toHaveBeenCalled();
  expect(next.onConnectedChange).toHaveBeenCalledWith(true);
  expect(next.onControl).toHaveBeenCalledWith(owner);
  expect(next.onViewport).toHaveBeenCalledWith({ width: 800, height: 600 });
  expect(next.onFrame).toHaveBeenCalledExactlyOnceWith(latest);
  expect(next.onPointer).not.toHaveBeenCalled();
  expect(next.onClipboard).not.toHaveBeenCalled();
  expect(first.onFrame).toHaveBeenCalledTimes(1);
  expect(windowClient.send({ type: "text", text: "输入" })).toBe(true);
  transferPreviewWindowStream("tab-a", false);
  windowClient.stop();
  const restored = connectPreviewWindowStream("tab-a", false, target, events());
  expect(start).toHaveBeenCalledOnce();
  restored.stop();
  restored.stop();
  expect(client.stop).toHaveBeenCalledOnce();
});

it("断连或切换尺寸时不会解锁旧画面，重新挂接后只投递当前连接", () => {
  const panel = connectPreviewWindowStream("tab-b", false, target, events());
  const wire = start.mock.calls[0]![1];
  wire.onConnectedChange(true);
  wire.onControl!(owner);
  wire.onViewport({ width: 800, height: 600 });
  wire.onFrame(new ArrayBuffer(10));
  transferPreviewWindowStream("tab-b", true);
  panel.stop();
  wire.onConnectedChange(false);
  const popup = events();
  const windowClient = connectPreviewWindowStream("tab-b", true, target, popup);
  expect(popup.onFrame).not.toHaveBeenCalled();
  expect(popup.onControl).not.toHaveBeenCalled();
  wire.onConnectedChange(true);
  wire.onControl!(owner);
  wire.onViewport({ width: 800, height: 600 });
  wire.onFrame(new ArrayBuffer(12));
  transferPreviewWindowStream("tab-b", false);
  wire.onViewport({ width: 400, height: 600 });
  windowClient.stop();
  const back = events();
  const restored = connectPreviewWindowStream("tab-b", false, target, back);
  expect(back.onFrame).not.toHaveBeenCalled();
  wire.onFrame(new ArrayBuffer(14));
  expect(back.onFrame).toHaveBeenCalledOnce();
  restored.stop();
});

it("没有切窗意图、换凭据或超过交接期限后重新建流，不能接管原会话", () => {
  vi.useFakeTimers();
  const first = connectPreviewWindowStream("tab-c", false, target, events());
  first.stop();
  expect(start.mock.results[0]!.value.stop).toHaveBeenCalledOnce();
  const second = connectPreviewWindowStream("tab-c", false, target, events());
  transferPreviewWindowStream("tab-c", true);
  second.stop();
  const third = connectPreviewWindowStream(
    "tab-c",
    true,
    { ...target, access: { ...target.access } },
    events(),
  );
  expect(start).toHaveBeenCalledTimes(3);
  expect(start.mock.results[1]!.value.stop).toHaveBeenCalledOnce();
  transferPreviewWindowStream("tab-c", false);
  third.stop();
  vi.advanceTimersByTime(5_001);
  expect(start.mock.results[2]!.value.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("窗口尚未挂载就关闭，原侧栏能直接收回同一连接", () => {
  const panel = connectPreviewWindowStream("tab-d", false, target, events());
  transferPreviewWindowStream("tab-d", true);
  panel.stop();
  transferPreviewWindowStream("tab-d", false);
  const restored = connectPreviewWindowStream("tab-d", false, target, events());
  expect(start).toHaveBeenCalledOnce();
  restored.stop();
});
