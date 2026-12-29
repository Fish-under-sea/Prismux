import { setBootSplashActiveFlag, stageDisposers } from "./splashModel";

/** 仅电影模式需要着色器。清理可先于分包返回，避免跳过开屏后又创建 WebGL 上下文。 */
export function scheduleCinematicStage(root: HTMLElement): () => void {
  const ownsFreeze = !root.closest?.("#root");
  if (ownsFreeze) setBootSplashActiveFlag(true);
  let cancelled = false;
  let release: (() => void) | undefined;
  const dispose = () => {
    if (cancelled) return;
    cancelled = true;
    release?.();
    if (ownsFreeze) setBootSplashActiveFlag(false);
    stageDisposers.delete(root);
  };
  stageDisposers.set(root, dispose);
  void import("./cinematicStage")
    .then(({ mountPrismuxBootStage }) => {
      if (
        cancelled ||
        root.classList.contains("pmx-boot-splash-leaving") ||
        root.classList.contains("pmx-boot-splash-skipping")
      )
        return;
      release = mountPrismuxBootStage(root);
      stageDisposers.set(root, dispose);
    })
    .catch(() => {
      // 分包或着色器初始化失败时保留品牌和跳过入口，主界面照常接管。
      if (!cancelled) root.classList.add("pmx-splash-playing");
    });
  return dispose;
}
