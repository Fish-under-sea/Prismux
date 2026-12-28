import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@prismux/client-runtime/connection";
import type { EnvironmentCatalogState } from "@prismux/client-runtime/state/connections";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@prismux/client-runtime/state/shell";
import { createEnvironmentThreadShellAtoms } from "@prismux/client-runtime/state/threads";
import {
  EnvironmentId,
  RunId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
} from "@prismux/core-contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createAllEnvironmentProjectSnapshotsReadyAtom,
  expectsPrimaryEnvironment,
  environmentShell,
} from "./shell";
import { environmentCatalog } from "../connection/catalog";
import { defaultProjectFallbackReadyAtom } from "./projects";
import { createThreadLineageAtoms } from "./threads";
import { makeThreadFixture } from "../test-fixtures";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");

function shellState(status: EnvironmentShellState["status"]): EnvironmentShellState {
  return {
    ...EMPTY_SHELL_STATE,
    status,
    snapshot:
      status === "empty"
        ? Option.none()
        : Option.some({
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [],
            threads: [],
            archivedThreads: [],
          }),
    error: Option.none(),
  };
}

function catalogState(environmentIds: readonly EnvironmentId[]): EnvironmentCatalogState {
  return {
    isReady: true,
    entries: new Map(
      environmentIds.map((environmentId) => [
        environmentId,
        {
          target:
            environmentId === LOCAL
              ? new PrimaryConnectionTarget({
                  environmentId,
                  label: environmentId,
                  httpBaseUrl: `https://${environmentId}.example.test`,
                  wsBaseUrl: `wss://${environmentId}.example.test`,
                })
              : new BearerConnectionTarget({
                  environmentId,
                  connectionId: environmentId,
                  label: environmentId,
                }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  };
}

function makeHarness(requiresPrimaryEnvironment = true) {
  const catalog = Atom.make<EnvironmentCatalogState>({ isReady: false, entries: new Map() });
  const shells = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState>(shellState("empty")),
  );
  const ready = createAllEnvironmentProjectSnapshotsReadyAtom({
    catalogValueAtom: catalog,
    shellStateValueAtom: shells,
    requiresPrimaryEnvironment,
  });
  const registry = AtomRegistry.make();
  return { catalog, shells, ready, registry };
}

it("同名父线程按环境隔离，流式增量不刷新子线程列表，隐藏标签不遮蔽子线程状态", () => {
  const registry = AtomRegistry.make();
  const parent = { ...makeThreadFixture().source, tags: ["hidden"] };
  const runId = RunId.make("run");
  const child = {
    ...parent,
    id: ThreadId.make("child"),
    activeRunId: runId,
    latestRunId: runId,
    status: "running" as const,
    itemCount: 1,
    lineage: {
      ...parent.lineage,
      parentThreadId: parent.id,
      relationshipToParent: "subagent" as const,
    },
  };
  const background = makeThreadFixture({ id: ThreadId.make("background") }).source;
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot>({
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [],
      threads: [parent, child, background],
      archivedThreads: [],
    }),
  );
  const hidden = Atom.make<readonly string[] | null>(null);
  const shells = createEnvironmentThreadShellAtoms({
    snapshotAtom,
    catalogValueAtom: Atom.make(catalogState([LOCAL, REMOTE])),
    hiddenThreadTagsAtom: () => hidden,
  });
  const lineage = createThreadLineageAtoms(shells);
  const children = lineage.directChildrenAtom({ environmentId: LOCAL, threadId: parent.id });
  const updates = vi.fn();
  registry.subscribe(children, updates);
  const initial = registry.get(children);
  expect(initial.map((shell) => shell.environmentId)).toEqual([LOCAL]);
  const local = snapshotAtom(LOCAL);
  for (let i = 0; i < 100; i++) {
    registry.set(local, {
      ...registry.get(local),
      threads: [parent, { ...child, itemCount: i + 2 }, { ...background, title: String(i) }],
    });
  }
  registry.set(hidden, ["hidden"]);
  expect(registry.get(shells.quietThreadShellsAtom).map((s) => s.id)).toEqual([
    background.id,
    background.id,
  ]);
  expect(registry.get(lineage.allShellsAtom)).toHaveLength(6);
  expect(registry.get(children)).toBe(initial);
  expect(updates).not.toHaveBeenCalled();
  registry.set(local, {
    ...registry.get(local),
    threads: [parent, { ...child, activeRunId: null, status: "completed" }],
  });
  expect(registry.get(children)[0]?.runtime?.status).toBe("completed");
  expect(updates).toHaveBeenCalledTimes(1);
  registry.set(local, { ...registry.get(local), threads: [parent] });
  expect(registry.get(children)).toEqual([]);
  registry.dispose();
});

describe("project snapshot readiness", () => {
  it("does not clear a saved scope while the ready catalog is still empty", () => {
    const { catalog, ready, registry } = makeHarness();
    expect(registry.get(ready)).toBe(false);
    registry.set(catalog, catalogState([]));
    expect(registry.get(ready)).toBe(false);
    registry.dispose();
  });

  it("waits for primary discovery even if a persisted remote is already live", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([REMOTE]));
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(false);

    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("allows a hosted client to load projects without a primary environment", () => {
    const { catalog, shells, ready, registry } = makeHarness(false);
    registry.set(catalog, catalogState([REMOTE]));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("waits for live snapshots through offline startup and reconnect", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(false);

    registry.set(shells(REMOTE), shellState("cached"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("synchronizing"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);

    registry.set(shells(REMOTE), shellState("cached"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("stops waiting for an environment only when it leaves the catalog", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(false);
    registry.set(catalog, catalogState([LOCAL]));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });
});

it("expects a primary environment only on desktops with the local environment enabled", () => {
  const desktop = (enabled: boolean) => {
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => enabled } });
    try {
      return expectsPrimaryEnvironment();
    } finally {
      vi.unstubAllGlobals();
    }
  };
  expect(desktop(true)).toBe(true);
  expect(desktop(false)).toBe(false);
});

it.each([undefined, "", "Server update required"])(
  "settles fallback for an unsupported remembered environment: %s",
  (unsupportedReason) => {
    const catalog = catalogState([LOCAL, REMOTE]);
    const entries = new Map(catalog.entries);
    entries.set(REMOTE, {
      ...entries.get(REMOTE)!,
      ...(unsupportedReason === undefined ? {} : { unsupportedReason }),
    });
    const registry = AtomRegistry.make({
      initialValues: [
        [environmentCatalog.catalogValueAtom, { ...catalog, entries }],
        [environmentShell.statusAtom(REMOTE), "empty"],
        [environmentCatalog.stateAtom(REMOTE), AsyncResult.success(AVAILABLE_CONNECTION_STATE)],
      ],
    });
    try {
      expect(registry.get(defaultProjectFallbackReadyAtom("remote:project"))).toBe(
        unsupportedReason !== undefined,
      );
    } finally {
      registry.dispose();
    }
  },
);
