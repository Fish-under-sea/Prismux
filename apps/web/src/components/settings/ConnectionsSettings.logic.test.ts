import { type DesktopWslState, EnvironmentId } from "@prismux/core-contracts";
import { GTProvider, initializeGT } from "gt-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { renderWslBackendStatus, resolveWslBackendDisplayError } from "./ConnectionsSettings";
import {
  applyWslEnableSelection,
  parseManualDesktopSshTarget,
  resolveAccessEnvironmentId,
} from "./ConnectionsSettings.logic";

initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });

describe("parseManualDesktopSshTarget", () => {
  it.each(["22.5", "1e3", "2222garbage"])("rejects explicit port %j", (port) => {
    expect(() => parseManualDesktopSshTarget({ host: "devbox", username: "", port })).toThrow(
      "SSH port must be between 1 and 65535.",
    );
  });

  it("parses user@host:port inline and explicit SSH fields", () => {
    expect(
      parseManualDesktopSshTarget({ host: "alice@devbox.local:2222", username: "", port: "" }),
    ).toEqual({
      alias: "devbox.local",
      hostname: "devbox.local",
      username: "alice",
      port: 2222,
    });
  });
});

const baseWslState: DesktopWslState = {
  enabled: false,
  distro: null,
  available: true,
  wslOnly: true,
  distros: [],
  preflightError: null,
};

describe("applyWslEnableSelection", () => {
  it("clears WSL-only and updates the distro before enabling both backends", async () => {
    const calls: Array<string> = [];
    let persistedWslOnly = true;
    let persistedDistro: string | null = "Ubuntu";
    const setWslDistro = vi.fn(async (distro: string | null) => {
      calls.push(`setWslDistro:${distro ?? "default"}`);
      persistedDistro = distro;
      return { ...baseWslState, distro, wslOnly: persistedWslOnly };
    });
    const setWslBackendEnabled = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslBackendEnabled:${enabled}`);
      return {
        ...baseWslState,
        enabled,
        distro: persistedDistro,
        wslOnly: persistedWslOnly,
      };
    });
    const setWslOnly = vi.fn(async (enabled: boolean) => {
      calls.push(`setWslOnly:${enabled}`);
      persistedWslOnly = enabled;
      return { ...baseWslState, distro: persistedDistro, wslOnly: enabled };
    });

    const state = await applyWslEnableSelection({
      bridge: { setWslDistro, setWslBackendEnabled, setWslOnly },
      mode: "both",
      nextDistro: "Debian",
      persistedDistro: "Ubuntu",
    });

    expect(calls).toEqual(["setWslOnly:false", "setWslDistro:Debian", "setWslBackendEnabled:true"]);
    expect(state).toMatchObject({ enabled: true, distro: "Debian", wslOnly: false });
  });
});

describe("resolveAccessEnvironmentId", () => {
  const primary = EnvironmentId.make("primary");
  const service = EnvironmentId.make("service");
  const laptop = EnvironmentId.make("laptop");
  it.each([
    {
      label: "defaults to the primary environment",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: primary,
    },
    {
      label: "falls back to a connected saved environment without a primary",
      primaryEnvironmentId: null,
      environments: [
        { environmentId: laptop, connected: false },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: service,
    },
    {
      label: "keeps an explicit choice",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: laptop, connected: false },
      ],
      selected: laptop,
      expected: laptop,
    },
    {
      label: "drops a choice that is no longer listed",
      primaryEnvironmentId: null,
      environments: [{ environmentId: service, connected: true }],
      selected: laptop,
      expected: service,
    },
    {
      label: "has nothing to show without environments",
      primaryEnvironmentId: null,
      environments: [],
      selected: null,
      expected: null,
    },
  ])("$label", ({ primaryEnvironmentId, environments, selected, expected }) => {
    expect(resolveAccessEnvironmentId({ primaryEnvironmentId, environments, selected })).toBe(
      expected,
    );
  });
});

describe("renderWslBackendStatus", () => {
  it("prioritizes load error, then preflightError, then async startupError", () => {
    expect(
      resolveWslBackendDisplayError({
        desktopWslError: null,
        state: { preflightError: null, startupError: null },
      }),
    ).toBeNull();

    expect(
      resolveWslBackendDisplayError({
        desktopWslError: "IPC timeout",
        state: { preflightError: "Node not found", startupError: "Process crashed" },
      }),
    ).toEqual({ kind: "load-error", message: "IPC timeout" });

    expect(
      resolveWslBackendDisplayError({
        desktopWslError: null,
        state: { preflightError: "Node not found", startupError: "Process crashed" },
      }),
    ).toEqual({ kind: "startup-error", message: "Node not found" });

    expect(
      resolveWslBackendDisplayError({
        desktopWslError: null,
        state: {
          preflightError: null,
          startupError:
            "Process exited with code 1: Error: Cannot find module '@ff-labs/fff-bin-linux-x64-gnu'",
        },
      }),
    ).toEqual({
      kind: "startup-error",
      message:
        "Process exited with code 1: Error: Cannot find module '@ff-labs/fff-bin-linux-x64-gnu'",
    });
  });

  it("renders async startupError using the existing WSL startup failure banner", () => {
    const emptyMarkup = renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        renderWslBackendStatus({
          desktopWslError: null,
          state: { ...baseWslState, preflightError: null, startupError: null },
        }),
      ),
    );
    expect(emptyMarkup).toBe("");

    const startupErrorMarkup = renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        renderWslBackendStatus({
          desktopWslError: null,
          state: {
            ...baseWslState,
            preflightError: null,
            startupError: "Process exited with code 1: missing native module",
          },
        }),
      ),
    );
    expect(startupErrorMarkup).toContain("WSL backend couldn&#x27;t start:");
    expect(startupErrorMarkup).toContain("Process exited with code 1: missing native module");
  });
});
