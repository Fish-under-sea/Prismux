import type {
  DesktopPreviewMirrorFrame,
  DesktopPreviewPointerEvent,
  PreviewControlOwner,
} from "@prismux/core-contracts";
import { expect, it, vi } from "vite-plus/test";
import { createDesktopPreviewMirror } from "./desktopPreviewMirror";

function fixture(owner: PreviewControlOwner = "unclaimed", canOperate = true) {
  const start = Promise.withResolvers<void>();
  let deliver!: (frame: DesktopPreviewMirrorFrame) => void;
  let point: ((event: DesktopPreviewPointerEvent) => void) | undefined;
  const offFrame = vi.fn();
  const offPointer = vi.fn();
  const send = vi.fn(async () => {});
  const stop = vi.fn(async () => {});
  const setOwner = vi.fn(async (_owner: "human" | "agent") => true);
  const onFrame = vi.fn();
  const onControl = vi.fn();
  const onUnauthorized = vi.fn();
  const onViewport = vi.fn();
  const onPointer = vi.fn();
  const onConnectedChange = vi.fn();
  const open = vi.fn((_tabId: string, _id: string) => {
    expect(deliver).toBeTypeOf("function");
    return start.promise;
  });
  const source = {
    owner,
    canOperate,
    runtimeTabId: "runtime",
    mirror: {
      send,
      stop,
      start: open,
      onFrame(listener: typeof deliver) {
        deliver = listener;
        return offFrame;
      },
    },
    onPointerEvent(listener: (event: DesktopPreviewPointerEvent) => void) {
      point = listener;
      return offPointer;
    },
  };
  const client = createDesktopPreviewMirror(
    source,
    { onConnectedChange, onFrame, onControl, onViewport, onPointer, onUnauthorized },
    setOwner,
  );
  const id = open.mock.calls[0]?.[1] ?? "";
  const frame = {
    tabId: "runtime",
    id,
    width: 500,
    height: 300,
    jpeg: new Uint8Array([4, 5, 6, 7]).subarray(1, 3),
  };
  return {
    client,
    open,
    offFrame,
    offPointer,
    start,
    send,
    stop,
    deliver,
    point,
    frame,
    setOwner,
    onFrame,
    onConnectedChange,
    onViewport,
    onPointer,
    onControl,
    onUnauthorized,
  };
}

it("只接收本次镜像的画面和 CSS 视口，保留 JPEG 的原始字节范围", async () => {
  const f = fixture();
  expect(f.client.send({ type: "text", text: "早到" })).toBe(false);
  f.start.resolve();
  await f.start.promise;
  f.deliver({ ...f.frame, tabId: "other" });
  f.deliver({ ...f.frame, id: "other" });
  expect(f.onFrame).not.toHaveBeenCalled();
  f.deliver(f.frame);
  expect(f.onViewport).toHaveBeenCalledExactlyOnceWith({ width: 500, height: 300 });
  expect(new Uint8Array(f.onFrame.mock.calls[0]![0])).toEqual(new Uint8Array([5, 6]));
  expect(f.client.send({ type: "navigate", url: "https://example.test" })).toBe(false);
  expect(f.client.send({ type: "text", text: "行程" })).toBe(true);
  expect(f.send).toHaveBeenCalledExactlyOnceWith("runtime", f.frame.id, {
    type: "text",
    text: "行程",
  });
  f.client.stop();
  f.client.stop();
  expect(f.offFrame).toHaveBeenCalledOnce();
  expect(f.stop).toHaveBeenCalledExactlyOnceWith("runtime", f.frame.id);
  expect(f.client.send({ type: "text", text: "迟到" })).toBe(false);
  f.deliver(f.frame);
  expect(f.onFrame).toHaveBeenCalledOnce();
});

it("代理控制期间只转发所属页面的指针，接管请求等待原控制协议确认", async () => {
  const f = fixture("agent");
  f.start.resolve();
  await f.start.promise;
  f.deliver(f.frame);
  const pointer = {
    tabId: "runtime",
    phase: "move" as const,
    sequence: 1,
    x: 90,
    y: 82,
    createdAt: "now",
  };
  f.point?.({ ...pointer, tabId: "other" });
  f.point?.(pointer);
  expect(f.onPointer).toHaveBeenCalledExactlyOnceWith(pointer);
  expect(f.client.send({ type: "text", text: "冲突" })).toBe(false);
  expect(f.client.send({ type: "takeControl" })).toBe(true);
  expect(f.setOwner).toHaveBeenCalledExactlyOnceWith("human");
  expect(f.client.send({ type: "text", text: "等待中" })).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
  f.client.stop();
  expect(f.offPointer).toHaveBeenCalledOnce();
});

it("本地镜像发出交还后立即禁止重复请求和输入，交还失败才恢复原控制人", async () => {
  const f = fixture("human");
  const result = Promise.withResolvers<boolean>();
  f.setOwner.mockReturnValueOnce(result.promise);
  f.start.resolve();
  await f.start.promise;
  expect(f.client.send({ type: "releaseControl" })).toBe(true);
  expect(f.client.send({ type: "text", text: "过晚" })).toBe(false);
  expect(f.client.send({ type: "releaseControl" })).toBe(false);
  expect(f.onControl).toHaveBeenLastCalledWith(expect.objectContaining({ canOperate: false }));
  expect(f.setOwner).toHaveBeenCalledExactlyOnceWith("agent");
  expect(f.send).not.toHaveBeenCalled();
  result.resolve(false);
  await result.promise;
  expect(f.onControl).toHaveBeenLastCalledWith(expect.objectContaining({ canOperate: true }));
  expect(f.client.send({ type: "text", text: "恢复" })).toBe(true);
  f.client.stop();
});

it("没有预览操作权不会开启本地镜像，关闭后迟到的失败不作用到新窗", async () => {
  const denied = fixture("agent", false);
  expect(denied.open).not.toHaveBeenCalled();
  const f = fixture();
  f.client.stop();
  f.start.reject(new Error("离线"));
  await Promise.resolve();
  expect(f.onUnauthorized).not.toHaveBeenCalled();
  const again = fixture();
  expect(again.frame.id).not.toBe(f.frame.id);
  again.start.reject(new Error("失效"));
  await vi.waitFor(() => expect(again.onUnauthorized).toHaveBeenCalledOnce());
  expect(again.offFrame).toHaveBeenCalledOnce();
  again.client.stop();
});
