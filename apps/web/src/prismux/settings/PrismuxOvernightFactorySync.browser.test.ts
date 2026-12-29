import { describe, expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../../../test/render";
import { subscribeOvernightPoll } from "./PrismuxOvernightFactorySync";

describe("夜间工场前台轮询", () => {
  it("隐藏窗口释放计时器，可见时立即更新，取消订阅后忽略在途结果", async () => {
    using _timers = fakeTimers();
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = Promise.withResolvers<number>();
    const read = vi
      .fn<() => Promise<number>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(2);
    const apply = vi.fn<(value: number) => void>();
    using subscription = new DisposableStack();
    subscription.defer(subscribeOvernightPoll({ intervalMs: 2000, read, apply }));
    await vi.advanceTimersByTimeAsync(6000);
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).toHaveBeenCalledWith(1);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(apply).toHaveBeenLastCalledWith(2);
    const last = Promise.withResolvers<number>();
    read.mockReturnValueOnce(last.promise);
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(3);
    subscription.dispose();
    last.resolve(3);
    await vi.advanceTimersByTimeAsync(4000);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
  });
  it("回到前台和 OAuth 轮询共用一次探测，探测失败后下轮可重试", async () => {
    using _timers = fakeTimers();
    using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const read = vi
      .fn<() => Promise<number>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(2);
    const apply = vi.fn<(value: number) => void>();
    using subscription = new DisposableStack();
    subscription.defer(
      subscribeOvernightPoll({ intervalMs: 3000, refreshOnFocus: true, read, apply }),
    );
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(500);
    window.dispatchEvent(new Event("focus"));
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledOnce();
  });
});
