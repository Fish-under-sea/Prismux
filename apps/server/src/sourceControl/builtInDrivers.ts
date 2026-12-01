import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@prismux/source-control-core/server/driver";
import * as SourceControlRateLimit from "@prismux/source-control-core/server/SourceControlRateLimit";
import * as FeatureFlags from "@prismux/core-shared/FeatureFlags";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";

export interface SourceControlDriverEntry {
  readonly driver: Pick<SourceControlDriver, "kind" | "definition">;
  readonly instance: SourceControlDriverInstance;
}

/** Every driver's instance, in registry order. Everything that reads a host reads it here. */
export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  ReadonlyArray<SourceControlDriverEntry>
>()("@prismux/server/sourceControl/builtInDrivers/SourceControlDrivers") {}

/** Drivers offered only while their feature flag is on. */
const FLAGGED_DRIVERS: Readonly<Record<string, "tanstackSource">> = {
  "tanstack-source": "tanstackSource",
};

interface LazySourceControlDriverLoader {
  readonly kind: string;
  readonly load: () => Promise<SourceControlDriver>;
}

/**
 * In the shared registry's order, which is the order hosts are listed and probed in.
 * Loaded dynamically so consumers of `sourceControlDefinitions` never pull all 8 forge
 * server driver implementations into cold-start evaluation.
 */
const BUILT_IN_SOURCE_CONTROL_DRIVER_LOADERS: ReadonlyArray<LazySourceControlDriverLoader> = [
  {
    kind: "github",
    load: () => import("@prismux/source-control-github/server/driver").then((m) => m.driver),
  },
  {
    kind: "gitee",
    load: () => import("@prismux/source-control-gitee/server/driver").then((m) => m.driver),
  },
  {
    kind: "gitlab",
    load: () => import("@prismux/source-control-gitlab/server/driver").then((m) => m.driver),
  },
  {
    kind: "gitcafe",
    load: () => import("@prismux/source-control-gitcafe/server/driver").then((m) => m.driver),
  },
  {
    kind: "tanstack-source",
    load: () =>
      import("@prismux/source-control-tanstack-source/server/driver").then((m) => m.driver),
  },
  {
    kind: "forgejo",
    load: () => import("@prismux/source-control-forgejo/server/driver").then((m) => m.driver),
  },
  {
    kind: "bitbucket",
    load: () => import("@prismux/source-control-bitbucket/server/driver").then((m) => m.driver),
  },
  {
    kind: "azure-devops",
    load: () => import("@prismux/source-control-azure-devops/server/driver").then((m) => m.driver),
  },
];

export const loadBuiltInSourceControlDrivers = () =>
  Promise.all(BUILT_IN_SOURCE_CONTROL_DRIVER_LOADERS.map((entry) => entry.load()));

const make = Effect.gen(function* () {
  const flags = yield* FeatureFlags.FeatureFlags;
  const loaders = BUILT_IN_SOURCE_CONTROL_DRIVER_LOADERS.filter((entry) => {
    const flag = FLAGGED_DRIVERS[entry.kind];
    return flag === undefined || flags[flag];
  });
  const drivers = yield* Effect.promise(() => Promise.all(loaders.map((entry) => entry.load())));
  return yield* Effect.forEach(drivers, (driver) =>
    driver.make.pipe(Effect.map((instance) => ({ driver, instance }))),
  );
});

export const layer = Layer.effect(SourceControlDrivers, make).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);
