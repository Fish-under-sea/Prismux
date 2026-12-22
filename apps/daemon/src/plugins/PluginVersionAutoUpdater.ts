import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  InstalledPluginRecord,
  OfficialPluginCatalog,
  OfficialPluginCatalogEntry,
} from "@prismux/protocol";

export const PLUGIN_AUTO_UPGRADE_STATE_FILENAME = ".plugin-auto-upgrade-state.json" as const;

export type PluginAutoUpgradeItemOutcome =
  | "upgraded"
  | "up-to-date"
  | "skipped-permission-escalation"
  | "skipped-not-in-catalog"
  | "failed";

export interface PluginAutoUpgradeItemResult {
  readonly pluginId: string;
  readonly fromVersion: string;
  readonly toVersion?: string;
  readonly outcome: PluginAutoUpgradeItemOutcome;
  readonly detail?: string;
}

export interface PluginAutoUpgradeRunSummary {
  readonly hostVersion: string;
  readonly previousHostVersion: string | null;
  readonly checkedAt: number;
  readonly triggered: boolean;
  readonly reason: string;
  readonly results: readonly PluginAutoUpgradeItemResult[];
}

interface PersistedAutoUpgradeState {
  readonly schemaVersion: 1;
  readonly lastCheckedHostVersion: string;
  readonly lastCheckedAt: number;
  readonly needsRetry?: boolean;
  readonly lastRunSummary?: PluginAutoUpgradeRunSummary;
}

export interface PluginVersionAutoUpdaterDeps {
  readonly stateDir: string;
  readonly hostVersion: string;
  /** Optional policy predicate; defaults to `true` (auto-upgrade installed official plugins on software update). */
  readonly isEnabled?: () => boolean;
  readonly listInstalledPlugins: () => Promise<readonly InstalledPluginRecord[]>;
  readonly loadOfficialCatalog: () => Promise<OfficialPluginCatalog | null>;
  readonly upgradeOfficialPlugin: (
    pluginId: string,
    options: { readonly preserveDisabled: boolean },
  ) => Promise<{ readonly version: string }>;
  readonly recordPluginLog?: (
    pluginId: string,
    level: "info" | "warn" | "error",
    source: string,
    message: string,
  ) => void;
  readonly now?: () => number;
}

export interface PluginVersionAutoUpdaterStatus {
  readonly hostVersion: string;
  readonly enabled: boolean;
  readonly lastCheckedHostVersion: string | null;
  readonly lastCheckedAt: number | null;
  readonly needsRetry: boolean;
  readonly running: boolean;
  readonly scheduled: boolean;
  readonly lastRunSummary: PluginAutoUpgradeRunSummary | null;
}

/**
 * Lightweight SemVer 2.0 comparator returning -1, 0, or 1.
 * Handles prerelease identifiers (e.g. `0.4.1-rc.2` < `0.4.1-rc.3` < `0.4.1`).
 */
export function comparePluginVersions(a: string, b: string): number {
  const parse = (raw: string) => {
    const cleaned = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
    const [corePart = "", prePart = ""] = cleaned.split("-", 2);
    const nums = corePart.split(".").map((segment) => Number.parseInt(segment, 10));
    if (nums.length < 3 || nums.some((n) => !Number.isFinite(n) || n < 0)) {
      return null;
    }
    return {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
      pre: prePart ? prePart.split(".") : [],
    };
  };

  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) {
    return a.localeCompare(b);
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;

  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const idA = pa.pre[i];
    const idB = pb.pre[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (idA !== idB) {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Prevents silent privilege escalation during background upgrades:
 * any newly introduced permission or transition from `modelVisible: false` to `true`
 * must be reviewed and confirmed manually in the Plugin Center.
 */
export function hasPluginPermissionEscalation(
  installed: InstalledPluginRecord,
  candidate: OfficialPluginCatalogEntry,
): { readonly escalated: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (candidate.modelVisible && !installed.manifest.modelVisible) {
    reasons.push("modelVisible changed from false to true");
  }
  const existingPerms = new Set(installed.manifest.permissions);
  const addedPerms = candidate.permissions.filter((perm) => !existingPerms.has(perm));
  if (addedPerms.length > 0) {
    reasons.push(`new permissions requested: ${addedPerms.join(", ")}`);
  }
  return {
    escalated: reasons.length > 0,
    reasons,
  };
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      NodeFS.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Strictly one-shot plugin auto-updater triggered only when the host version changes
 * (zero `setInterval` polling, zero network calls when version is unchanged or no managed plugins exist).
 */
export class PluginVersionAutoUpdater {
  private readonly statePath: string;
  private readonly hostVersion: string;
  private readonly deps: PluginVersionAutoUpdaterDeps;
  private readonly now: () => number;

  private cachedState: PersistedAutoUpgradeState | null = null;
  private stateLoaded = false;
  private delayTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<PluginAutoUpgradeRunSummary> | null = null;
  private disposed = false;

  constructor(deps: PluginVersionAutoUpdaterDeps) {
    this.deps = deps;
    this.hostVersion = deps.hostVersion.trim();
    this.statePath = NodePath.join(deps.stateDir, PLUGIN_AUTO_UPGRADE_STATE_FILENAME);
    this.now = deps.now ?? Date.now;
  }

  private readState(): PersistedAutoUpgradeState | null {
    if (this.stateLoaded) {
      return this.cachedState;
    }
    this.stateLoaded = true;
    try {
      if (!NodeFS.existsSync(this.statePath)) {
        this.cachedState = null;
        return null;
      }
      const raw = JSON.parse(NodeFS.readFileSync(this.statePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.cachedState = null;
        return null;
      }
      const rec = raw as Record<string, unknown>;
      const lastVer =
        typeof rec["lastCheckedHostVersion"] === "string"
          ? rec["lastCheckedHostVersion"].trim()
          : "";
      const lastAt =
        typeof rec["lastCheckedAt"] === "number" && Number.isFinite(rec["lastCheckedAt"])
          ? rec["lastCheckedAt"]
          : 0;
      if (!lastVer) {
        this.cachedState = null;
        return null;
      }
      this.cachedState = {
        schemaVersion: 1,
        lastCheckedHostVersion: lastVer,
        lastCheckedAt: lastAt,
        ...(rec["needsRetry"] === true ? { needsRetry: true } : {}),
        ...(rec["lastRunSummary"] && typeof rec["lastRunSummary"] === "object"
          ? { lastRunSummary: rec["lastRunSummary"] as PluginAutoUpgradeRunSummary }
          : {}),
      };
      return this.cachedState;
    } catch {
      this.cachedState = null;
      return null;
    }
  }

  private isEnabled(): boolean {
    return this.deps.isEnabled ? this.deps.isEnabled() !== false : true;
  }

  private static summaryHasUnresolvedFailure(summary: PluginAutoUpgradeRunSummary): boolean {
    if (
      summary.reason.startsWith("catalog-") ||
      summary.reason.startsWith("list-installed-failed")
    ) {
      return true;
    }
    return summary.results.some((item) => item.outcome === "failed");
  }

  private persistState(summary: PluginAutoUpgradeRunSummary): void {
    const needsRetry = PluginVersionAutoUpdater.summaryHasUnresolvedFailure(summary);
    const next: PersistedAutoUpgradeState = {
      schemaVersion: 1,
      lastCheckedHostVersion: this.hostVersion,
      lastCheckedAt: summary.checkedAt,
      ...(needsRetry ? { needsRetry: true } : {}),
      lastRunSummary: summary,
    };
    this.cachedState = next;
    this.stateLoaded = true;
    try {
      writeJsonAtomicSync(this.statePath, next);
    } catch {
      // Non-fatal: keep in-memory state so current process still runs at most once.
    }
  }

  getStatus(): PluginVersionAutoUpdaterStatus {
    const state = this.readState();
    return {
      hostVersion: this.hostVersion,
      enabled: this.isEnabled(),
      lastCheckedHostVersion: state?.lastCheckedHostVersion ?? null,
      lastCheckedAt: state?.lastCheckedAt ?? null,
      needsRetry: state?.needsRetry === true,
      running: this.inFlight !== null,
      scheduled: this.delayTimer !== null,
      lastRunSummary: state?.lastRunSummary ?? null,
    };
  }

  /**
   * Schedules a single deferred check ONLY when auto-upgrade is enabled AND either:
   * - the persisted `lastCheckedHostVersion` differs from the current `hostVersion`, OR
   * - the previous check for this host version ended with an unresolved transient failure (`needsRetry: true`).
   * On normal launches of the same version with no pending retry, returns `false` synchronously
   * without allocating a `setTimeout` timer or making any network call.
   */
  scheduleIfHostVersionChanged(delayMs = 3_500): boolean {
    if (this.disposed || this.hostVersion.length === 0 || !this.isEnabled()) {
      return false;
    }
    if (this.inFlight !== null || this.delayTimer !== null) {
      return false;
    }
    const state = this.readState();
    if (state?.lastCheckedHostVersion === this.hostVersion && state.needsRetry !== true) {
      return false;
    }

    const safeDelay = Math.max(0, Math.min(delayMs, 30_000));
    if (safeDelay === 0) {
      void this.runOnceIfHostVersionChanged().catch(() => undefined);
      return true;
    }

    this.delayTimer = setTimeout(() => {
      this.delayTimer = null;
      if (this.disposed) return;
      void this.runOnceIfHostVersionChanged().catch(() => undefined);
    }, safeDelay);
    if (typeof this.delayTimer.unref === "function") {
      this.delayTimer.unref();
    }
    return true;
  }

  async runOnceIfHostVersionChanged(): Promise<PluginAutoUpgradeRunSummary> {
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    const run = this.executeRunOnce();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    }
  }

  private async executeRunOnce(): Promise<PluginAutoUpgradeRunSummary> {
    const checkedAt = this.now();
    const state = this.readState();
    const previousHostVersion = state?.lastCheckedHostVersion ?? null;

    if (this.disposed) {
      return {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: false,
        reason: "disposed",
        results: [],
      };
    }

    if (!this.isEnabled()) {
      return {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: false,
        reason: "auto-upgrade-disabled",
        results: [],
      };
    }

    const isRetryAfterFailure =
      previousHostVersion === this.hostVersion && state?.needsRetry === true;
    if (previousHostVersion === this.hostVersion && !isRetryAfterFailure) {
      return {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: false,
        reason: "host-version-unchanged",
        results: [],
      };
    }

    let installedList: readonly InstalledPluginRecord[];
    try {
      installedList = await this.deps.listInstalledPlugins();
    } catch (err) {
      const summary: PluginAutoUpgradeRunSummary = {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: false,
        reason: `list-installed-failed:${err instanceof Error ? err.message : String(err)}`,
        results: [],
      };
      this.persistState(summary);
      return summary;
    }

    const managedPlugins = installedList.filter((rec) => rec.distribution === "managed");
    if (managedPlugins.length === 0) {
      const summary: PluginAutoUpgradeRunSummary = {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: false,
        reason: "no-managed-plugins",
        results: [],
      };
      this.persistState(summary);
      return summary;
    }

    if (this.disposed) {
      return {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: false,
        reason: "disposed",
        results: [],
      };
    }

    let catalog: OfficialPluginCatalog | null = null;
    try {
      catalog = await this.deps.loadOfficialCatalog();
    } catch (err) {
      const summary: PluginAutoUpgradeRunSummary = {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: true,
        reason: `catalog-load-failed:${err instanceof Error ? err.message : String(err)}`,
        results: [],
      };
      this.persistState(summary);
      return summary;
    }

    if (!catalog) {
      const summary: PluginAutoUpgradeRunSummary = {
        hostVersion: this.hostVersion,
        previousHostVersion,
        checkedAt,
        triggered: true,
        reason: "catalog-unavailable",
        results: [],
      };
      this.persistState(summary);
      return summary;
    }

    const activeCatalogById = new Map<string, OfficialPluginCatalogEntry>();
    for (const entry of catalog.plugins) {
      if (entry.status !== "deprecated") {
        activeCatalogById.set(entry.id, entry);
      }
    }

    const results: PluginAutoUpgradeItemResult[] = [];
    for (const installed of managedPlugins) {
      if (this.disposed) break;
      const pluginId = installed.manifest.id;
      const fromVersion = installed.manifest.version;
      const candidate = activeCatalogById.get(pluginId);

      if (!candidate || installed.packageName !== candidate.packageName) {
        results.push({
          pluginId,
          fromVersion,
          outcome: "skipped-not-in-catalog",
        });
        continue;
      }

      if (comparePluginVersions(candidate.version, fromVersion) <= 0) {
        results.push({
          pluginId,
          fromVersion,
          toVersion: candidate.version,
          outcome: "up-to-date",
        });
        continue;
      }

      const escalation = hasPluginPermissionEscalation(installed, candidate);
      if (escalation.escalated) {
        const detail = `新版本 v${candidate.version} 存在权限变更（${escalation.reasons.join("；")}），已跳过静默更新，请在插件中心手动确认。`;
        this.deps.recordPluginLog?.(pluginId, "warn", "auto-upgrade", detail);
        results.push({
          pluginId,
          fromVersion,
          toVersion: candidate.version,
          outcome: "skipped-permission-escalation",
          detail,
        });
        continue;
      }

      try {
        const upgraded = await this.deps.upgradeOfficialPlugin(pluginId, {
          preserveDisabled: !installed.enabled,
        });
        const detail = previousHostVersion
          ? `检测到 Prismux 更新（v${previousHostVersion} → v${this.hostVersion}），已自动静默更新插件至 v${upgraded.version}。`
          : `检测到 Prismux 版本 v${this.hostVersion}，已自动静默更新插件至 v${upgraded.version}。`;
        this.deps.recordPluginLog?.(pluginId, "info", "auto-upgrade", detail);
        results.push({
          pluginId,
          fromVersion,
          toVersion: upgraded.version,
          outcome: "upgraded",
          detail,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const detail = `静默更新至 v${candidate.version} 失败（已保留旧版 v${fromVersion}）：${msg}`;
        this.deps.recordPluginLog?.(pluginId, "warn", "auto-upgrade", detail);
        results.push({
          pluginId,
          fromVersion,
          toVersion: candidate.version,
          outcome: "failed",
          detail,
        });
      }
    }

    const summary: PluginAutoUpgradeRunSummary = {
      hostVersion: this.hostVersion,
      previousHostVersion,
      checkedAt,
      triggered: true,
      reason: isRetryAfterFailure
        ? "retry-after-previous-failure"
        : previousHostVersion
          ? "host-version-updated"
          : "initial-version-check",
      results,
    };
    this.persistState(summary);
    return summary;
  }

  dispose(): void {
    this.disposed = true;
    if (this.delayTimer !== null) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
  }
}
