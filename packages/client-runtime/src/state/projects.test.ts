import { describe, expect, it } from "vite-plus/test";

import { isScratchProject } from "./projects.ts";

describe("isScratchProject", () => {
  it.each([null, undefined])(
    "recognises a loaded scratch project when its environment offers no available root (%s)",
    (scratchWorkspaceRoot) => {
      const project = { workspaceRoot: "/remote/scratch", isScratch: true as const };

      expect(isScratchProject(project, scratchWorkspaceRoot)).toBe(true);
    },
  );

  it("recognises historical migrated scratch projects via additionalScratchRoots", () => {
    const legacyScratch = { workspaceRoot: "D:\\Harbor\\07_Playground\\old-scratch" };
    expect(
      isScratchProject(legacyScratch, "D:\\Harbor\\07_Playground\\new-scratch", [
        "D:\\Harbor\\07_Playground\\new-scratch",
        "D:\\Harbor\\07_Playground\\old-scratch",
      ]),
    ).toBe(true);
    expect(
      isScratchProject(
        { workspaceRoot: "D:\\Harbor\\01_Core\\Prismux" },
        "D:\\Harbor\\07_Playground\\new-scratch",
        ["D:\\Harbor\\07_Playground\\old-scratch"],
      ),
    ).toBe(false);
  });
});
