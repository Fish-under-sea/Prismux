import { useAtomValue } from "@effect/atom-react";
import type { DesktopEnvironmentBootstrap } from "@prismux/core-contracts";
import { Atom } from "effect/reactivity";

import { readDesktopSecondaryBootstraps } from "./desktopLocal";

const DESKTOP_LOCAL_BOOTSTRAP_POLL_MS = 2_000;

/**
 * The bridge exposes no change event, so this re-reads on an interval while
 * anything reads it; failed reads retain the latest successful snapshot, while
 * a successful empty read clears it. The reader returns the same array while
 * nothing changed, so an unchanged poll notifies no one.
 */
const desktopLocalBootstrapsAtom = Atom.make((get) => {
  const refresh = () => get.setSelf(readDesktopSecondaryBootstraps());
  const unsubscribe =
    typeof window !== "undefined"
      ? window.desktopBridge?.onLocalEnvironmentBootstrapsChange?.(refresh)
      : undefined;
  // Only fall back to polling when the preload bridge does not provide push notifications,
  // avoiding a 2s synchronous IPC loop on every Electron session.
  const interval =
    unsubscribe === undefined ? setInterval(refresh, DESKTOP_LOCAL_BOOTSTRAP_POLL_MS) : null;
  get.addFinalizer(() => {
    if (interval !== null) clearInterval(interval);
    unsubscribe?.();
  });
  return readDesktopSecondaryBootstraps();
}).pipe(Atom.withLabel("desktop-local-bootstraps"));

export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return useAtomValue(desktopLocalBootstrapsAtom);
}
