import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import type { InstalledPluginRecord, OfficialPluginCatalog } from "@prismux/protocol";
import {
  PLUGIN_AUTO_UPGRADE_STATE_FILENAME,
  PluginVersionAutoUpdater,
  comparePluginVersions,
  hasPluginPermissionEscalation,
} from "../plugins/PluginVersionAutoUpdater.js";

function makeInstalled(
  id: string,
  version: string,
  opts?: {
    enabled?: boolean;
    distribution?: "managed" | "local";
    permissions?: string[];
    modelVisible?: boolean;
  },
): InstalledPluginRecord {
  return {
    manifest: {
      id,
      version,
      icon: "assets/icon.png",
      realms: ["daemon", "ui"],
      permissions: opts?.permissions ?? ["ui:panel"],
      modelVisible: opts?.modelVisible ?? false,
    },
    packageName: `@prismux/plugin-${id}`,
    distribution: opts?.distribution ?? "managed",
    enabled: opts?.enabled ?? true,
    installPath: `/tmp/plugins/${id}`,
    installedAt: 1_700_000_000_000,
  };
}

function makeCatalog(
  entries: Array<{
    id: string;
    version: string;
    permissions?: string[];
    modelVisible?: boolean;
    status?: "verified" | "deprecated";
  }>,
): OfficialPluginCatalog {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-06T00:00:00Z",
    plugins: entries.map((e) => ({
      id: e.id,
      packageName: `@prismux/plugin-${e.id}`,
      version: e.version,
      description: `${e.id} description`,
      engines: { prismux: ">=0.1.0 <2.0.0" },
      realms: ["daemon", "ui"],
      permissions: e.permissions ?? ["ui:panel"],
      modelVisible: e.modelVisible ?? false,
      sha256: "0".repeat(64),
      bytes: 1024,
      status: e.status ?? "verified",
    })),
  };
}

NodeTest.describe(
  "PluginVersionAutoUpdater (one-shot on host version update, zero steady-state polling)",
  () => {
    const tempDirs: string[] = [];

    function createTempDir(): string {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-plugin-autoupgrade-"));
      tempDirs.push(dir);
      return dir;
    }

    NodeTest.afterEach(() => {
      while (tempDirs.length > 0) {
        NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
      }
    });

    NodeTest.test("comparePluginVersions orders SemVer and RC prereleases accurately", () => {
      NodeAssert.equal(comparePluginVersions("0.4.1-rc.2", "0.4.1-rc.2"), 0);
      NodeAssert.equal(comparePluginVersions("0.4.1-rc.3", "0.4.1-rc.2"), 1);
      NodeAssert.equal(comparePluginVersions("0.4.1", "0.4.1-rc.9"), 1);
      NodeAssert.equal(comparePluginVersions("0.4.1-rc.2", "0.4.2-rc.1"), -1);
    });

    NodeTest.test(
      "short-circuits synchronously with zero timers and zero network calls when hostVersion is unchanged",
      async () => {
        const stateDir = createTempDir();
        NodeFS.writeFileSync(
          NodePath.join(stateDir, PLUGIN_AUTO_UPGRADE_STATE_FILENAME),
          JSON.stringify({
            schemaVersion: 1,
            lastCheckedHostVersion: "0.4.1-rc.2",
            lastCheckedAt: 1_700_000_000_000,
          }),
          "utf8",
        );

        let listCalls = 0;
        let catalogCalls = 0;
        let upgradeCalls = 0;
        const updater = new PluginVersionAutoUpdater({
          stateDir,
          hostVersion: "0.4.1-rc.2",
          listInstalledPlugins: async () => {
            listCalls += 1;
            return [makeInstalled("qq", "0.4.0-rc.1")];
          },
          loadOfficialCatalog: async () => {
            catalogCalls += 1;
            return makeCatalog([{ id: "qq", version: "0.4.1-rc.2" }]);
          },
          upgradeOfficialPlugin: async () => {
            upgradeCalls += 1;
            return { version: "0.4.1-rc.2" };
          },
        });

        NodeAssert.equal(updater.scheduleIfHostVersionChanged(500), false);
        NodeAssert.equal(updater.getStatus().scheduled, false);

        const summary = await updater.runOnceIfHostVersionChanged();
        NodeAssert.equal(summary.triggered, false);
        NodeAssert.equal(summary.reason, "host-version-unchanged");
        NodeAssert.equal(listCalls, 0);
        NodeAssert.equal(catalogCalls, 0);
        NodeAssert.equal(upgradeCalls, 0);
        updater.dispose();
      },
    );

    NodeTest.test(
      "performs zero network/catalog calls when no managed plugins are installed and persists checked hostVersion",
      async () => {
        const stateDir = createTempDir();
        let catalogCalls = 0;
        const updater = new PluginVersionAutoUpdater({
          stateDir,
          hostVersion: "0.4.2-rc.1",
          listInstalledPlugins: async () => [],
          loadOfficialCatalog: async () => {
            catalogCalls += 1;
            return makeCatalog([]);
          },
          upgradeOfficialPlugin: async () => ({ version: "0.4.2-rc.1" }),
        });

        const summary = await updater.runOnceIfHostVersionChanged();
        NodeAssert.equal(summary.triggered, false);
        NodeAssert.equal(summary.reason, "no-managed-plugins");
        NodeAssert.equal(catalogCalls, 0);

        const persisted = JSON.parse(
          NodeFS.readFileSync(NodePath.join(stateDir, PLUGIN_AUTO_UPGRADE_STATE_FILENAME), "utf8"),
        ) as { lastCheckedHostVersion: string };
        NodeAssert.equal(persisted.lastCheckedHostVersion, "0.4.2-rc.1");
        NodeAssert.equal(updater.scheduleIfHostVersionChanged(100), false);
        updater.dispose();
      },
    );

    NodeTest.test(
      "silently upgrades outdated official managed plugins once on host update, preserves disabled state, and blocks permission escalation",
      async () => {
        const stateDir = createTempDir();
        NodeFS.writeFileSync(
          NodePath.join(stateDir, PLUGIN_AUTO_UPGRADE_STATE_FILENAME),
          JSON.stringify({
            schemaVersion: 1,
            lastCheckedHostVersion: "0.4.1-rc.1",
            lastCheckedAt: 1_700_000_000_000,
          }),
          "utf8",
        );

        const upgradedCalls: Array<{ pluginId: string; preserveDisabled: boolean }> = [];
        const logs: Array<{ pluginId: string; level: string; message: string }> = [];
        let catalogCalls = 0;

        const installed: InstalledPluginRecord[] = [
          makeInstalled("qq", "0.4.1-rc.1", {
            enabled: true,
            permissions: ["ui:panel", "network:outbound"],
          }),
          makeInstalled("composer-mascots", "0.4.1-rc.1", {
            enabled: false,
            permissions: ["ui:panel"],
          }),
          makeInstalled("escalated", "0.4.1-rc.1", {
            enabled: true,
            permissions: ["ui:panel"],
            modelVisible: false,
          }),
          makeInstalled("local-dev", "0.1.0", {
            distribution: "local",
          }),
        ];

        const updater = new PluginVersionAutoUpdater({
          stateDir,
          hostVersion: "0.4.1-rc.2",
          listInstalledPlugins: async () => installed,
          loadOfficialCatalog: async () => {
            catalogCalls += 1;
            return makeCatalog([
              { id: "qq", version: "0.4.1-rc.2", permissions: ["ui:panel", "network:outbound"] },
              { id: "composer-mascots", version: "0.4.1-rc.2", permissions: ["ui:panel"] },
              {
                id: "escalated",
                version: "0.4.1-rc.2",
                permissions: ["ui:panel", "pty:spawn"],
                modelVisible: true,
              },
            ]);
          },
          upgradeOfficialPlugin: async (pluginId, opts) => {
            upgradedCalls.push({ pluginId, preserveDisabled: opts.preserveDisabled });
            return { version: "0.4.1-rc.2" };
          },
          recordPluginLog: (pluginId, level, _source, message) => {
            logs.push({ pluginId, level, message });
          },
        });

        const summary = await updater.runOnceIfHostVersionChanged();
        NodeAssert.equal(summary.triggered, true);
        NodeAssert.equal(summary.reason, "host-version-updated");
        NodeAssert.equal(summary.previousHostVersion, "0.4.1-rc.1");
        NodeAssert.equal(catalogCalls, 1);

        NodeAssert.deepEqual(upgradedCalls, [
          { pluginId: "qq", preserveDisabled: false },
          { pluginId: "composer-mascots", preserveDisabled: true },
        ]);

        const byId = new Map(summary.results.map((r) => [r.pluginId, r]));
        NodeAssert.equal(byId.get("qq")?.outcome, "upgraded");
        NodeAssert.equal(byId.get("composer-mascots")?.outcome, "upgraded");
        NodeAssert.equal(byId.get("escalated")?.outcome, "skipped-permission-escalation");
        NodeAssert.equal(byId.has("local-dev"), false);
        NodeAssert.ok(logs.some((l) => l.pluginId === "escalated" && l.level === "warn"));

        const second = await updater.runOnceIfHostVersionChanged();
        NodeAssert.equal(second.triggered, false);
        NodeAssert.equal(second.reason, "host-version-unchanged");
        NodeAssert.equal(catalogCalls, 1);
        NodeAssert.equal(upgradedCalls.length, 2);

        updater.dispose();
      },
    );

    NodeTest.test(
      "hasPluginPermissionEscalation catches added permissions and modelVisible escalation",
      () => {
        const installed = makeInstalled("demo", "1.0.0", {
          permissions: ["ui:panel"],
          modelVisible: false,
        });
        const safe = makeCatalog([
          { id: "demo", version: "1.0.1", permissions: ["ui:panel"], modelVisible: false },
        ]).plugins[0]!;
        NodeAssert.equal(hasPluginPermissionEscalation(installed, safe).escalated, false);

        const addedPerm = makeCatalog([
          {
            id: "demo",
            version: "1.0.1",
            permissions: ["ui:panel", "fs:write"],
            modelVisible: false,
          },
        ]).plugins[0]!;
        NodeAssert.equal(hasPluginPermissionEscalation(installed, addedPerm).escalated, true);

        const modelVis = makeCatalog([
          { id: "demo", version: "1.0.1", permissions: ["ui:panel"], modelVisible: true },
        ]).plugins[0]!;
        NodeAssert.equal(hasPluginPermissionEscalation(installed, modelVis).escalated, true);
      },
    );

    NodeTest.test(
      "marks needsRetry on transient failure and retries automatically on next launch until upgraded",
      async () => {
        const stateDir = createTempDir();
        let attempt = 0;
        const makeUpdater = () =>
          new PluginVersionAutoUpdater({
            stateDir,
            hostVersion: "0.4.3-rc.2",
            listInstalledPlugins: async () => [makeInstalled("qq", "0.4.2-rc.1")],
            loadOfficialCatalog: async () => makeCatalog([{ id: "qq", version: "0.4.3-rc.2" }]),
            upgradeOfficialPlugin: async () => {
              attempt += 1;
              if (attempt === 1) {
                throw new Error("SHA256 checksum mismatch (transient)");
              }
              return { version: "0.4.3-rc.2" };
            },
          });

        const firstUpdater = makeUpdater();
        const first = await firstUpdater.runOnceIfHostVersionChanged();
        NodeAssert.equal(first.triggered, true);
        NodeAssert.equal(first.results[0]?.outcome, "failed");
        NodeAssert.equal(firstUpdater.getStatus().needsRetry, true);
        firstUpdater.dispose();

        // Next Prismux launch on the SAME hostVersion must automatically retry and clear needsRetry.
        const secondUpdater = makeUpdater();
        NodeAssert.equal(secondUpdater.getStatus().needsRetry, true);
        const second = await secondUpdater.runOnceIfHostVersionChanged();
        NodeAssert.equal(second.triggered, true);
        NodeAssert.equal(second.reason, "retry-after-previous-failure");
        NodeAssert.equal(second.results[0]?.outcome, "upgraded");
        NodeAssert.equal(secondUpdater.getStatus().needsRetry, false);
        NodeAssert.equal(secondUpdater.scheduleIfHostVersionChanged(500), false);
        secondUpdater.dispose();
      },
    );

    NodeTest.test(
      "respects isEnabled policy predicate (defaults to true, skips cleanly when disabled)",
      async () => {
        const stateDir = createTempDir();
        let catalogCalls = 0;
        const updater = new PluginVersionAutoUpdater({
          stateDir,
          hostVersion: "0.4.3-rc.2",
          isEnabled: () => false,
          listInstalledPlugins: async () => [makeInstalled("qq", "0.4.2-rc.1")],
          loadOfficialCatalog: async () => {
            catalogCalls += 1;
            return makeCatalog([{ id: "qq", version: "0.4.3-rc.2" }]);
          },
          upgradeOfficialPlugin: async () => ({ version: "0.4.3-rc.2" }),
        });

        NodeAssert.equal(updater.getStatus().enabled, false);
        NodeAssert.equal(updater.scheduleIfHostVersionChanged(100), false);
        const summary = await updater.runOnceIfHostVersionChanged();
        NodeAssert.equal(summary.triggered, false);
        NodeAssert.equal(summary.reason, "auto-upgrade-disabled");
        NodeAssert.equal(catalogCalls, 0);
        updater.dispose();
      },
    );

    NodeTest.test(
      "never auto-installs uninstalled official atoll plugin, skips mismatched packageName collisions, and preserves disabled state for installed official atoll",
      async () => {
        const stateDir = createTempDir();
        const upgradedCalls: Array<{ pluginId: string; preserveDisabled: boolean }> = [];

        // Case 1: Only qq is installed (atoll was never installed or was uninstalled) -> never touches atoll
        const updaterWithoutAtoll = new PluginVersionAutoUpdater({
          stateDir,
          hostVersion: "1.0.5-beta.2",
          listInstalledPlugins: async () => [makeInstalled("qq", "1.0.5-beta.1")],
          loadOfficialCatalog: async () =>
            makeCatalog([
              { id: "qq", version: "1.0.5-beta.2" },
              {
                id: "atoll",
                version: "1.0.5-beta.2",
                permissions: ["approvals:respond", "network:outbound", "fs:read"],
              },
            ]),
          upgradeOfficialPlugin: async (pluginId, opts) => {
            upgradedCalls.push({ pluginId, preserveDisabled: opts.preserveDisabled });
            return { version: "1.0.5-beta.2" };
          },
        });
        const firstSummary = await updaterWithoutAtoll.runOnceIfHostVersionChanged();
        NodeAssert.deepEqual(upgradedCalls, [{ pluginId: "qq", preserveDisabled: false }]);
        NodeAssert.equal(
          firstSummary.results.some((r) => r.pluginId === "atoll"),
          false,
        );
        updaterWithoutAtoll.dispose();

        // Case 2: Foreign/legacy packageName colliding with official id "atoll" is skipped
        const stateDir2 = createTempDir();
        const collidedCalls: string[] = [];
        const mismatchedAtoll: InstalledPluginRecord = {
          ...makeInstalled("atoll", "1.0.0", {
            permissions: ["approvals:respond", "network:outbound", "fs:read"],
          }),
          packageName: "prismux-plugin-atoll",
        };
        const updaterMismatched = new PluginVersionAutoUpdater({
          stateDir: stateDir2,
          hostVersion: "1.0.5-beta.2",
          listInstalledPlugins: async () => [mismatchedAtoll],
          loadOfficialCatalog: async () =>
            makeCatalog([
              {
                id: "atoll",
                version: "1.0.5-beta.2",
                permissions: ["approvals:respond", "network:outbound", "fs:read"],
              },
            ]),
          upgradeOfficialPlugin: async (pluginId) => {
            collidedCalls.push(pluginId);
            return { version: "1.0.5-beta.2" };
          },
        });
        const mismatchedSummary = await updaterMismatched.runOnceIfHostVersionChanged();
        NodeAssert.deepEqual(collidedCalls, []);
        NodeAssert.equal(mismatchedSummary.results[0]?.outcome, "skipped-not-in-catalog");
        updaterMismatched.dispose();

        // Case 3: Installed disabled official @prismux/plugin-atoll upgrades with preserveDisabled=true
        const stateDir3 = createTempDir();
        const atollCalls: Array<{ pluginId: string; preserveDisabled: boolean }> = [];
        const updaterDisabledAtoll = new PluginVersionAutoUpdater({
          stateDir: stateDir3,
          hostVersion: "1.0.5-beta.2",
          listInstalledPlugins: async () => [
            makeInstalled("atoll", "1.0.5-beta.1", {
              enabled: false,
              permissions: ["approvals:respond", "network:outbound", "fs:read"],
            }),
          ],
          loadOfficialCatalog: async () =>
            makeCatalog([
              {
                id: "atoll",
                version: "1.0.5-beta.2",
                permissions: ["approvals:respond", "network:outbound", "fs:read"],
              },
            ]),
          upgradeOfficialPlugin: async (pluginId, opts) => {
            atollCalls.push({ pluginId, preserveDisabled: opts.preserveDisabled });
            return { version: "1.0.5-beta.2" };
          },
        });
        const disabledSummary = await updaterDisabledAtoll.runOnceIfHostVersionChanged();
        NodeAssert.deepEqual(atollCalls, [{ pluginId: "atoll", preserveDisabled: true }]);
        NodeAssert.equal(disabledSummary.results[0]?.outcome, "upgraded");
        updaterDisabledAtoll.dispose();
      },
    );
  },
);
