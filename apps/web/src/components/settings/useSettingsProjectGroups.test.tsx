import { EnvironmentId, ProjectId } from "@prismux/core-contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { normalizeAndSortSettingsProjectGroups } from "./useSettingsProjectGroups";

function makeSnapshot(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly pinned?: boolean;
  readonly archived?: boolean;
}): SidebarProjectSnapshot {
  const id = ProjectId.make(input.id);
  const environmentId = EnvironmentId.make("env-local");
  const pinned = input.pinned ?? false;
  const archived = input.archived ?? false;
  const member: SidebarProjectGroupMember = {
    id,
    environmentId,
    environmentLabel: "Local Windows",
    physicalProjectKey: `${environmentId}:${id}`,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    faviconPath: null,
    projectIcon: null,
    pinnedAt: pinned ? "2026-12-05T00:00:00.000Z" : null,
    archivedAt: archived ? "2026-12-05T00:00:00.000Z" : null,
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
  };
  return {
    ...member,
    projectKey: `key:${input.title}`,
    displayName: input.title,
    groupedProjectCount: 1,
    environmentPresence: "local-only",
    allRemoteMembersAreDesktopLocal: true,
    allRemoteMembersAreWsl: false,
    memberProjects: [member],
    memberProjectRefs: [{ environmentId, projectId: id }],
    remoteEnvironmentLabels: [],
    pinned,
    archived,
  };
}

describe("Chief Workspace project archive defaults & app icon", () => {
  it("always pins Chief Workspace to index 0, forces pinned=true & archived=false, ahead of other pinned projects", () => {
    const regularPinned = makeSnapshot({
      id: "proj-pinned",
      title: "Aaa Pinned",
      workspaceRoot: "D:/Work/aaa-pinned",
      pinned: true,
    });
    const regularAlpha = makeSnapshot({
      id: "proj-alpha",
      title: "Bbb Alpha",
      workspaceRoot: "D:/Work/bbb-alpha",
      pinned: false,
    });
    const chiefWorkspace = makeSnapshot({
      id: "chief-ws-local",
      title: "区区的工作区",
      workspaceRoot: "C:/Users/Fish/.prismux/chief-workspace",
      pinned: false,
      archived: true,
    });

    const sorted = normalizeAndSortSettingsProjectGroups([
      regularAlpha,
      regularPinned,
      chiefWorkspace,
    ]);

    expect(sorted.map((g) => g.title)).toEqual(["区区的工作区", "Aaa Pinned", "Bbb Alpha"]);
    expect(sorted[0]?.pinned).toBe(true);
    expect(sorted[0]?.archived).toBe(false);
  });

  it("renders the Prismux software icon (<img>) for Chief Workspace in ProjectFavicon instead of monogram", () => {
    const chiefHtml = renderToStaticMarkup(
      <ProjectFavicon
        project={{
          environmentId: EnvironmentId.make("env-local"),
          workspaceRoot: "C:/Users/Fish/.prismux/chief-workspace",
          title: "区区的工作区",
          faviconPath: null,
          projectIcon: null,
        }}
        className="size-6"
      />,
    );

    expect(chiefHtml).toContain('data-pmx-chief-avatar="true"');
    expect(chiefHtml).toContain("<img");
    expect(chiefHtml).toContain('alt="区区的工作区"');
    expect(chiefHtml).not.toContain('data-slot="project-monogram"');
    expect(chiefHtml).not.toContain(">区区<");
  });
});
