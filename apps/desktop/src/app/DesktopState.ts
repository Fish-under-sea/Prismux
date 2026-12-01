import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

/** Startup health of the primary local backend, read by the startup recovery window. */
export type PrimaryBackendStartup =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Failing" } & BackendStartupFailure);

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly quitting: Ref.Ref<boolean>;
    readonly isQuittingSync: () => boolean;
    readonly setQuittingSync: (value: boolean) => void;
    // Set by DesktopUpdates.configure, which runs before the first backend start.
    readonly canInstallUpdates: Ref.Ref<boolean>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
  }
>()("@prismux/desktop/app/DesktopState") {}

const make = Effect.gen(function* () {
  const backendReady = yield* Ref.make(false);
  const quitting = yield* Ref.make(false);
  const canInstallUpdates = yield* Ref.make(false);
  const primaryBackendStartup = yield* SubscriptionRef.make<PrimaryBackendStartup>({
    _tag: "Starting",
  });
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  let quittingSync = false;

  return DesktopState.of({
    backendReady,
    quitting,
    isQuittingSync: () => quittingSync || runSync(Ref.get(quitting)),
    setQuittingSync: (value) => {
      quittingSync = value;
      runSync(Ref.set(quitting, value));
    },
    canInstallUpdates,
    primaryBackendStartup,
  });
});

export const layer = Layer.effect(DesktopState, make);
