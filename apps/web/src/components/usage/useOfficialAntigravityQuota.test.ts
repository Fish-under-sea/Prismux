import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@prismux/core-contracts";
import type { EnvironmentProject } from "@prismux/client-runtime/state/shell";

import { resolveDefaultProjectRef } from "../../hooks/useHandleNewThread";
import {
  formatOfficialAntigravityStatusNote,
  mapOfficialAntigravityToUsageLimits,
  type OfficialQuotaProviderSnapshotDto,
} from "./useOfficialAntigravityQuota";

describe("useOfficialAntigravityQuota mapping", () => {
  it("maps official agy cached quota windows cleanly to ServerProviderUsageLimits", () => {
    const snapshot: OfficialQuotaProviderSnapshotDto = {
      id: "antigravity",
      providerId: "antigravity",
      displayName: "Antigravity",
      source: "official-cli",
      command: 'agy -p "/usage"',
      status: "ok",
      available: true,
      executablePath: "C:\\Users\\Fish\\agy.exe",
      windows: [
        {
          id: "gemini-5h",
          group: "Gemini 3 Pro",
          groupId: "gemini-pro",
          window: "5h",
          shortLabel: "Gemini 5h",
          detailLabel: "Gemini 3 Pro · 5h",
          remainingPercent: 82,
          usedPercent: 18,
          resetAtIso: "2026-12-07T14:00:00.000Z",
          resetAtMs: Date.parse("2026-12-07T14:00:00.000Z"),
        },
        {
          id: "gemini-weekly",
          group: "Gemini 3 Pro",
          groupId: "gemini-pro",
          window: "weekly",
          shortLabel: "Gemini 7d",
          detailLabel: "Gemini 3 Pro · Weekly",
          remainingPercent: 65,
          usedPercent: 35,
          resetAtIso: "2026-12-12T00:00:00.000Z",
          resetAtMs: Date.parse("2026-12-12T00:00:00.000Z"),
        },
      ],
      remainingCredits: 1200,
      fetchedAt: Date.parse("2026-12-07T09:00:00.000Z"),
      fetchedAtIso: "2026-12-07T09:00:00.000Z",
      error: null,
    };

    const mapped = mapOfficialAntigravityToUsageLimits(snapshot);
    expect(mapped).not.toBeNull();
    expect(mapped?.checkedAt).toBe("2026-12-07T09:00:00.000Z");
    expect(mapped?.windows).toHaveLength(2);
    expect(mapped?.windows[0]).toMatchObject({
      id: "gemini-5h",
      kind: "session",
      label: "Gemini 3 Pro · 5h",
      usedPercent: 18,
      windowDurationMins: 300,
      resetsAt: "2026-12-07T14:00:00.000Z",
    });
    expect(mapped?.windows[1]).toMatchObject({
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini 3 Pro · Weekly",
      usedPercent: 35,
      windowDurationMins: 10080,
    });
    expect(formatOfficialAntigravityStatusNote(snapshot, null)).toBeNull();
  });

  it("returns null limits and localized guidance when agy CLI is unauthenticated or missing", () => {
    const unauth: OfficialQuotaProviderSnapshotDto = {
      id: "antigravity",
      providerId: "antigravity",
      displayName: "Antigravity",
      source: "official-cli",
      command: 'agy -p "/usage"',
      status: "unauthenticated",
      available: false,
      executablePath: "agy",
      windows: [],
      remainingCredits: null,
      fetchedAt: Date.parse("2026-12-07T09:05:00.000Z"),
      fetchedAtIso: "2026-12-07T09:05:00.000Z",
      error: null,
    };
    expect(mapOfficialAntigravityToUsageLimits(unauth)).toBeNull();
    expect(formatOfficialAntigravityStatusNote(unauth, null)).toContain("agy");
  });
});

describe("resolveDefaultProjectRef excludes Chief Workspace", () => {
  it("never picks ~/.prismux/chief-workspace as default new-thread project", () => {
    const envId = EnvironmentId.make("env-local");
    const chiefProject = {
      id: ProjectId.make("proj-chief"),
      environmentId: envId,
      title: "主秘书工作区",
      workspaceRoot: "C:\\Users\\Fish\\.prismux\\chief-workspace",
      archivedAt: null,
    } as unknown as EnvironmentProject;
    const normalProject = {
      id: ProjectId.make("proj-prismux"),
      environmentId: envId,
      title: "Prismux",
      workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
      archivedAt: null,
    } as unknown as EnvironmentProject;

    const picked = resolveDefaultProjectRef(
      [chiefProject, normalProject],
      [],
      `${envId}:${chiefProject.id}`,
      true,
    );
    expect(picked?.projectId).toBe(normalProject.id);

    const onlyChief = resolveDefaultProjectRef([chiefProject], [], null, true);
    expect(onlyChief).toBeNull();
  });
});
