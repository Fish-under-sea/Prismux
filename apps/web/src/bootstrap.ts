import { startBootSplash } from "./prismux/boot/startBootSplash";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// 出错时直接释放开屏，不靠根节点的关系选择器持续观察工作区中的每次 DOM 变化。
function releaseFailedSplash() {
  window.__pmxBootSplashDispose?.();
  if (typeof document === "undefined") return;
  delete document.documentElement.dataset.pmxBootSplashActive;
  delete document.documentElement.dataset.pmxBootBrandPending;
  document.getElementById("pmx-boot-splash")?.remove();
}

try {
  startBootSplash();
} catch {
  releaseFailedSplash();
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import("./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    releaseFailedSplash();
    showBootError(error);
  });
