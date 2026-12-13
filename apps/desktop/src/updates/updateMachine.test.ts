import { describe, expect, it } from "vite-plus/test";
import { createInitialDesktopUpdateState } from "./updateMachine.ts";

const runtimeInfo = {
  hostArch: "arm64" as const,
  appArch: "arm64" as const,
  runningUnderArm64Translation: false,
};

describe("createInitialDesktopUpdateState", () => {
  it("returns the disabled baseline state managed by Prismux Daemon AppUpdater", () => {
    const state = createInitialDesktopUpdateState("0.5.5-rc.1", runtimeInfo, "latest");
    expect(state).toMatchObject({
      enabled: false,
      status: "disabled",
      channel: "latest",
      currentVersion: "0.5.5-rc.1",
      availableVersion: null,
      downloadedVersion: null,
      canRetry: false,
    });
  });
});
