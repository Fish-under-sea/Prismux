import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import { useChatComposerLayout } from "./ChatView.layout";

function LayoutProbe({
  thread,
  collapsed = false,
  hero = false,
  button = false,
}: {
  readonly thread: string;
  readonly collapsed?: boolean;
  readonly hero?: boolean;
  readonly button?: boolean;
}) {
  const mainCanvasStageRef = useRef<HTMLDivElement>(null);
  const [inset, setComposerTimelineInset] = useState(0);
  const {
    setComposerOverlayElement,
    composerReservedHeight,
    floatingOverviewComposerHeight,
    floatingOverviewCanvasHeight,
  } = useChatComposerLayout({
    activeThreadKey: thread,
    composerMounted: true,
    isDraftHeroState: hero,
    mainCanvasStageRef,
    setComposerTimelineInset,
    showScrollToBottom: button,
  });
  const stackHeight = collapsed ? 55.333 : 119.333;
  return (
    <div ref={mainCanvasStageRef} style={{ height: 480 }}>
      {button ? <div data-scroll-to-end /> : null}
      <div ref={setComposerOverlayElement} style={{ height: hero ? 480 : stackHeight }}>
        <div data-chat-composer-stack="true" style={{ height: stackHeight }}>
          <div data-chat-composer-mobile-collapsed={collapsed} />
          <div data-chat-composer-main-surface="true" />
        </div>
      </div>
      <output>
        {[
          inset,
          composerReservedHeight,
          floatingOverviewComposerHeight,
          floatingOverviewCanvasHeight,
        ].join(",")}
      </output>
    </div>
  );
}

it("按分数像素向上取整，折叠保留当前线程的展开高度，换线程时重新测量", async () => {
  await using screen = await render(<LayoutProbe thread="a" />, { router: false });
  const sizes = () => screen.container.querySelector("output")?.textContent;
  await expect.poll(sizes).toBe("120,120,120,480");
  await screen.rerender(<LayoutProbe thread="a" collapsed />);
  await expect.poll(sizes).toBe("56,120,56,480");
  await screen.rerender(<LayoutProbe thread="a" collapsed button />);
  await expect.poll(sizes).toBe("56,120,56,480");
  await screen.rerender(<LayoutProbe thread="b" collapsed button />);
  await expect.poll(sizes).toBe("56,56,56,480");
  await screen.rerender(<LayoutProbe thread="b" hero />);
  await expect.poll(sizes).toBe("480,120,120,480");
});
