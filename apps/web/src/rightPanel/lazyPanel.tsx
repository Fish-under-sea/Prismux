import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ComponentType, ReactElement } from "react";

// 外框和内容可能先后加载。用同一份按需模块状态直接通知仍在显示的页签，避免嵌套 Suspense 的重试等待。
export function lazyPanel<Props extends object>(
  label: string,
  load: () => Promise<ComponentType<Props>>,
  fallback: ReactElement | null = null,
) {
  const moduleAtom = Atom.make(Effect.promise(load)).pipe(
    Atom.keepAlive,
    Atom.withLabel(`right-panel:${label}`),
  );
  return function Panel(props: Props) {
    const result = useAtomValue(moduleAtom);
    if (AsyncResult.isFailure(result)) throw Cause.squash(result.cause);
    if (!AsyncResult.isSuccess(result)) return fallback;
    const Content = result.value;
    return <Content {...props} />;
  };
}

export const PrismuxWallpaperQuickPanel = lazyPanel(
  "wallpaper",
  async () => (await import("../prismux/PrismuxWallpaperQuickPanel")).PrismuxWallpaperQuickPanel,
);
