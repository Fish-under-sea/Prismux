import { startBootSplash } from "./prismux/boot/startBootSplash";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

try {
  startBootSplash();
} catch {
  // 开屏是可选的装饰。资源缺失时解除冻结，让工作区或离线错误页继续加载。
  window.__pmxBootSplashDispose?.();
  delete document.documentElement.dataset.pmxBootSplashActive;
  delete document.documentElement.dataset.pmxBootBrandPending;
  document.getElementById("pmx-boot-splash")?.remove();
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import("./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
