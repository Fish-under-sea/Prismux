import { lazy, Suspense } from "react";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { RightPanelSheet } from "../RightPanelSheet";
import type { RightPanelTabsProps } from "../RightPanelTabs";

const LazyRightPanelTabs = lazy(() =>
  import("../RightPanelTabs").then((m) => ({ default: m.RightPanelTabs })),
);

type ChatRightPanelProps = Omit<RightPanelTabsProps, "mode" | "inlineSize" | "maximized"> & {
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

/**
 * The right panel, inline beside the chat column or as a sheet on narrow
 * layouts. Its width follows a resize drag every frame, so the width state
 * lives here rather than in ChatView.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    sheet,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const inlineSize = usePreviewPanelInlineSize({
    container: workspaceLayoutElement,
    widthStorageKey,
  });
  if (!sheet) {
    return (
      <Suspense fallback={null}>
        <LazyRightPanelTabs
          {...tabs}
          mode="inline"
          maximized={maximized}
          inlineSize={inlineSize}
        />
      </Suspense>
    );
  }
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      onClose={onCloseSheet}
    >
      <Suspense fallback={null}>
        <LazyRightPanelTabs
          {...tabs}
          mode="sheet"
          inlineSize={inlineSize}
          layoutControls={layoutControls}
        />
      </Suspense>
    </RightPanelSheet>
  );
}
