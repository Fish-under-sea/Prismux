import { lazy, Suspense, useEffect } from "react";
import { createPortal } from "react-dom";

import { useThreadPreviewState } from "~/previewStateStore";

import { previewRuntimeTabId } from "./previewRuntimeTabId";
import { closeServerPictureInPicture, useBrowserPopout } from "./serverPictureInPicture";

const PreviewView = lazy(async () => {
  const { PreviewView } = await import("~/components/preview/PreviewView");
  return { default: PreviewView };
});

function updateWindowTitle(doc: Document, title: string | null | undefined) {
  doc.title = title ? `${title} · Prismux` : "Prismux";
}

/** 保持主窗口里的网页实例和权限，只有工具栏与交互画面在另一份文档中渲染。 */
export function BrowserPopoutHost() {
  const source = useBrowserPopout();
  const preview = useThreadPreviewState(source);
  const snapshot = source && preview.sessions[source.tabId];
  const live =
    source &&
    snapshot &&
    source.runtimeTabId === previewRuntimeTabId(source, preview.serverEpoch, source.tabId);
  const title = snapshot && snapshot.navStatus._tag !== "Idle" ? snapshot.navStatus.title : null;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 与独立窗口的标题和生存期同步，旧环境或已关闭的标签不再展示
  useEffect(() => {
    if (!source) return;
    if (!live) return closeServerPictureInPicture(source.root);
    updateWindowTitle(source.root.ownerDocument, title);
  }, [source, live, title]);

  if (!source || !live) return null;
  const { environmentId, threadId, tabId, runtimeTabId, root } = source;
  return createPortal(
    <Suspense fallback={null}>
      <PreviewView threadRef={{ environmentId, threadId }} tabId={tabId} visible inPopout />
    </Suspense>,
    root,
    runtimeTabId,
  );
}
