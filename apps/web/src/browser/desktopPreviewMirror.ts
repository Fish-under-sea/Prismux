import type {
  PreviewStreamClient,
  PreviewStreamEvents,
} from "@prismux/client-runtime/preview/server-browser-stream";
import type { DesktopPreviewBridge, PreviewControlOwner } from "@prismux/core-contracts";
import { randomUUID } from "~/lib/utils";

export interface DesktopMirrorSource {
  readonly runtimeTabId: string;
  readonly mirror: NonNullable<DesktopPreviewBridge["pictureInPicture"]["mirror"]>;
  readonly onPointerEvent: DesktopPreviewBridge["onPointerEvent"];
  readonly owner: PreviewControlOwner;
  readonly canOperate: boolean;
}

/** 旧版本地标签没有串流端点。只适配其图像与输入，控制权仍由原预览会话管理。 */
export function createDesktopPreviewMirror(
  source: DesktopMirrorSource,
  events: PreviewStreamEvents,
  setOwner: (owner: "human" | "agent") => Promise<boolean>,
): PreviewStreamClient {
  const { mirror, runtimeTabId, owner, canOperate } = source;
  if (!canOperate) {
    events.onUnauthorized();
    return { send: () => false, stop: () => {} };
  }
  const id = randomUUID();
  let closed = false;
  let connected = false;
  const agent = owner === "agent";
  const unsubscribe = mirror.onFrame((frame) => {
    if (closed || frame.tabId !== runtimeTabId || frame.id !== id) return;
    events.onViewport({ width: frame.width, height: frame.height });
    events.onFrame(frame.jpeg.slice().buffer);
  });
  const unpoint = agent
    ? source.onPointerEvent((pointer) => {
        if (!closed && pointer.tabId === runtimeTabId) events.onPointer?.(pointer);
      })
    : null;

  const stop = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    unpoint?.();
    // 关闭请求只对当前编号生效，后续窗口可能已为同一页建立了新镜像。
    void mirror.stop(runtimeTabId, id).catch(() => undefined);
  };
  const fail = () => {
    if (closed) return;
    stop();
    events.onConnectedChange(false);
    events.onUnauthorized();
  };
  const publishControl = (enabled: boolean) => {
    if (closed) return;
    connected = enabled;
    events.onControl?.({
      canOperate: enabled,
      controller: agent ? "agent" : "you",
      generation: 1,
      dialog: null,
    });
  };
  void mirror.start(runtimeTabId, id).then(() => {
    if (closed) return;
    events.onConnectedChange(true);
    publishControl(true);
  }, fail);

  return {
    stop,
    send(input) {
      if (closed || !connected) return false;
      if (
        (input.type === "takeControl" && agent) ||
        (input.type === "releaseControl" && owner === "human")
      ) {
        // 先锁住当前镜像，成功后由新控制人的镜像接续。只有失败才能恢复本连接。
        publishControl(false);
        void setOwner(agent ? "human" : "agent").then(
          (accepted) => {
            if (!accepted) publishControl(true);
          },
          () => publishControl(true),
        );
        return true;
      }
      if (
        agent ||
        (input.type !== "mouse" &&
          input.type !== "wheel" &&
          input.type !== "key" &&
          input.type !== "text")
      )
        return false;
      void mirror.send(runtimeTabId, id, input).catch(fail);
      return true;
    },
  };
}
