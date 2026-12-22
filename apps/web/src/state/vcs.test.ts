import type { VcsStatusResult } from "@prismux/core-contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { chatGitStatusAtom } from "./vcs";

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@prismux/client-runtime/state/vcs", () => ({
  createVcsActionManager: () => ({}),
  createVcsEnvironmentAtoms: () => ({}),
  createVcsStatusRevalidationAtomFamily: () => () => null,
}));

const status = (changes: Partial<VcsStatusResult> = {}) =>
  AsyncResult.success({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: { files: [], insertions: 1, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...changes,
  } satisfies VcsStatusResult);

describe("chatGitStatusAtom", () => {
  it("只推送渲染需要的分支、仓库和 PR 变化，事件处理仍能读取最新工作区状态", () => {
    const registry = AtomRegistry.make();
    const source = Atom.make<AsyncResult.AsyncResult<VcsStatusResult, never>>(status());
    const selected = chatGitStatusAtom(source as never);
    const notified: unknown[] = [];
    const unsubscribe = registry.subscribe(selected, (value) => notified.push(value));
    registry.get(selected);
    notified.length = 0;

    registry.set(
      source,
      status({ workingTree: { files: [], insertions: 2, deletions: 0 }, aheadCount: 1 }),
    );
    expect(notified).toEqual([]);

    registry.set(source, status({ refName: "feature" }));
    expect(notified).toHaveLength(1);

    registry.set(source, status({ refName: "feature", hasWorkingTreeChanges: false }));
    expect(notified).toHaveLength(1);
    expect(AsyncResult.getOrElse(registry.get(source), () => null)?.hasWorkingTreeChanges).toBe(
      false,
    );

    const pr = () => ({
      number: 42,
      title: "Feature PR",
      url: "https://github.com/Fish-under-sea/Prismux/pull/42",
      baseRef: "main",
      headRef: "feature",
      state: "open" as const,
    });
    const linked = { refName: "feature", hasWorkingTreeChanges: false };
    registry.set(source, status({ ...linked, pr: pr() }));
    expect(notified).toHaveLength(2);

    // A new object with the same data, as each remote status refresh sends.
    registry.set(source, status({ ...linked, pr: pr() }));
    expect(notified).toHaveLength(2);
    registry.set(source, status({ ...linked, hasWorkingTreeChanges: true, pr: pr() }));
    expect(notified).toHaveLength(2);
    expect(AsyncResult.getOrElse(registry.get(source), () => null)?.hasWorkingTreeChanges).toBe(
      true,
    );
    registry.set(source, status({ ...linked, isRepo: false, pr: pr() }));
    expect(notified).toHaveLength(3);
    unsubscribe();
  });
});
