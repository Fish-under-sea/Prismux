import { revalidateOnMount } from "@prismux/client-runtime/state/runtime";
import type { DesktopBridge, DesktopWslState } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

type DesktopWslStateBridge = Pick<DesktopBridge, "getWslState" | "onWslStateChange">;
const WSL_SEARCH_STALE_TIME_MS = 30_000;

class DesktopWslStateUnavailableError extends Schema.TaggedError<DesktopWslStateUnavailableError>()(
  "DesktopWslStateUnavailableError",
  {},
) {
  override get message(): string {
    return m(msg("Desktop WSL state is unavailable."));
  }
}

class DesktopWslStateLoadError extends Schema.TaggedError<DesktopWslStateLoadError>()(
  "DesktopWslStateLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return m(msg("Failed to load WSL state."));
  }
}

function getDesktopWslStateBridge(): DesktopWslStateBridge | undefined {
  return typeof window === "undefined" ? undefined : window.desktopBridge;
}

function createDesktopWslStateAtom(getBridge: () => DesktopWslStateBridge | undefined) {
  const loadDesktopWslState = Effect.fn("loadDesktopWslState")(function* () {
    const bridge = getBridge();
    if (!bridge) {
      return yield* new DesktopWslStateUnavailableError();
    }
    return yield* Effect.tryPromise({
      try: (): Promise<DesktopWslState> => bridge.getWslState(),
      catch: (cause) => new DesktopWslStateLoadError({ cause }),
    });
  });

  return Atom.make(loadDesktopWslState()).pipe(
    Atom.keepAlive,
    Atom.withLabel("desktop:wsl-state:load"),
  );
}

const desktopWslStateCache = createDesktopWslStateAtom(getDesktopWslStateBridge);

const desktopWslStateChangeAtom = Atom.make((get) => {
  let active = true;
  const unsubscribe = getDesktopWslStateBridge()?.onWslStateChange?.(() => {
    if (active) {
      get.refresh(desktopWslStateCache);
    }
  });
  get.addFinalizer(() => {
    active = false;
    unsubscribe?.();
  });
  return undefined;
}).pipe(Atom.setIdleTTL(0), Atom.withLabel("desktop:wsl-state:subscribe"));

const desktopWslAccessBaseAtom = desktopWslStateCache.pipe(revalidateOnMount(0));

export const desktopWslStateAtom = desktopWslStateCache.pipe(
  revalidateOnMount(WSL_SEARCH_STALE_TIME_MS),
);

export const desktopWslAccessStateAtom = Atom.transform(
  desktopWslAccessBaseAtom,
  (get) => {
    const current = get(desktopWslAccessBaseAtom);
    get.mount(desktopWslStateChangeAtom);
    return current;
  },
  { initialValueTarget: desktopWslAccessBaseAtom },
).pipe(Atom.setIdleTTL(0));

export function refreshDesktopWslState(): void {
  appAtomRegistry.refresh(desktopWslStateCache);
}
