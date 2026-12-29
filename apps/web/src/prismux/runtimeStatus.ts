import { shallow } from "zustand/vanilla/shallow";
import { isPlainRecord } from "./appearanceHydrateMerge";
import type { DaemonChiefStatusResponse, DaemonUpdaterStatusResponse } from "./daemonClient";

export type PrismuxDialMode = "agent" | "oracle" | "review";

export interface PrismuxChiefSlotState {
  readonly provider: string;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly dialMode: PrismuxDialMode;
  readonly secretaryName: string | null;
  readonly avatarRevision: string | null;
  readonly agentsMdPath: string | null;
  readonly threadId: string | null;
  readonly serverThreadId: string | null;
  readonly hydrated: boolean;
}

export const CHIEF_SLOT_SYNC_EVENT = "prismux:chief-slot-updated";

export const DEFAULT_CHIEF_SLOT_STATE: PrismuxChiefSlotState = {
  provider: "codex",
  model: null,
  reasoningEffort: null,
  dialMode: "agent",
  secretaryName: null,
  avatarRevision: null,
  agentsMdPath: null,
  threadId: null,
  serverThreadId: null,
  hydrated: false,
};

export interface PrismuxUpdaterBadgeState {
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
  readonly hasUpdate: boolean;
  readonly installState:
    | "idle"
    | "checking"
    | "available"
    | "up-to-date"
    | "downloading"
    | "extracting"
    | "verifying"
    | "ready"
    | "installing"
    | "error";
  readonly downloadPercent: number | null;
  readonly portableMode: boolean;
  readonly downloadedFilePath: string | null;
  readonly downloadedSha256: string | null;
  readonly sourceUsed: string | null;
  readonly checking: boolean;
}

export function normalizeDialMode(raw: unknown): PrismuxDialMode {
  if (raw === "oracle" || raw === "review" || raw === "agent") {
    return raw;
  }
  return "agent";
}

export const DEFAULT_UPDATER_BADGE: PrismuxUpdaterBadgeState = Object.freeze({
  currentVersion: null,
  latestVersion: null,
  hasUpdate: false,
  installState: "idle",
  downloadPercent: null,
  portableMode: false,
  downloadedFilePath: null,
  downloadedSha256: null,
  sourceUsed: null,
  checking: false,
});

export function deriveUpdaterBadgeFromPayload(
  raw: unknown,
  prev: PrismuxUpdaterBadgeState,
): PrismuxUpdaterBadgeState {
  if (!isPlainRecord(raw)) return prev;
  const status = raw as DaemonUpdaterStatusResponse;
  const lastCheck = isPlainRecord(status.lastCheck) ? status.lastCheck : null;
  const lastDownload = isPlainRecord(status.lastDownload) ? status.lastDownload : null;
  const progress = isPlainRecord(status.progress) ? status.progress : null;

  const currentVersion =
    typeof status.currentVersion === "string" && status.currentVersion.trim().length > 0
      ? status.currentVersion.trim()
      : prev.currentVersion;
  const latestVersion =
    typeof lastCheck?.latestVersion === "string" && lastCheck.latestVersion.trim().length > 0
      ? lastCheck.latestVersion.trim()
      : typeof status.version === "string" && status.version.trim().length > 0
        ? status.version.trim()
        : prev.latestVersion;
  const hasUpdate =
    typeof lastCheck?.hasUpdate === "boolean"
      ? lastCheck.hasUpdate
      : typeof status.hasUpdate === "boolean"
        ? status.hasUpdate
        : prev.hasUpdate;
  const checking = typeof status.checking === "boolean" ? status.checking : prev.checking;
  const portableMode =
    typeof status.portableMode === "boolean" ? status.portableMode : prev.portableMode;
  const downloadedFilePath =
    typeof status.downloadedFilePath === "string"
      ? status.downloadedFilePath
      : typeof lastDownload?.filePath === "string"
        ? lastDownload.filePath
        : prev.downloadedFilePath;
  const downloadedSha256 =
    typeof status.downloadedSha256 === "string"
      ? status.downloadedSha256
      : typeof lastDownload?.sha256 === "string"
        ? lastDownload.sha256
        : prev.downloadedSha256;
  const sourceUsed =
    typeof lastCheck?.sourceUsed === "string"
      ? lastCheck.sourceUsed
      : typeof lastDownload?.sourceUsed === "string"
        ? lastDownload.sourceUsed
        : prev.sourceUsed;

  const rawPercent =
    typeof progress?.percent === "number" && Number.isFinite(progress.percent)
      ? Math.max(0, Math.min(100, Math.round(progress.percent)))
      : typeof status.percent === "number" && Number.isFinite(status.percent)
        ? Math.max(0, Math.min(100, Math.round(status.percent)))
        : typeof progress?.bytesDownloaded === "number" &&
            typeof progress?.totalBytes === "number" &&
            progress.totalBytes > 0
          ? Math.max(
              0,
              Math.min(100, Math.round((progress.bytesDownloaded / progress.totalBytes) * 100)),
            )
          : prev.downloadPercent;

  const rawStage =
    typeof status.installState === "string"
      ? status.installState
      : typeof progress?.stage === "string"
        ? progress.stage
        : typeof progress?.phase === "string"
          ? progress.phase
          : typeof status.stage === "string"
            ? status.stage
            : null;

  let installState: PrismuxUpdaterBadgeState["installState"] = prev.installState;
  if (
    rawStage === "idle" ||
    rawStage === "checking" ||
    rawStage === "available" ||
    rawStage === "up-to-date" ||
    rawStage === "downloading" ||
    rawStage === "extracting" ||
    rawStage === "verifying" ||
    rawStage === "ready" ||
    rawStage === "installing" ||
    rawStage === "error"
  ) {
    installState = rawStage;
  } else if (downloadedFilePath && downloadedSha256) {
    installState = "ready";
  } else if (status.downloading === true) {
    installState = "downloading";
  } else if (checking) {
    installState = "checking";
  } else if (hasUpdate) {
    installState = "available";
  } else if (lastCheck !== null) {
    installState = "up-to-date";
  }

  const next: PrismuxUpdaterBadgeState = {
    currentVersion,
    latestVersion,
    hasUpdate: hasUpdate || installState === "ready",
    installState,
    downloadPercent:
      installState === "downloading" ||
      installState === "extracting" ||
      installState === "verifying"
        ? rawPercent
        : installState === "ready"
          ? 100
          : null,
    portableMode,
    downloadedFilePath,
    downloadedSha256,
    sourceUsed,
    checking,
  };
  return shallow(prev, next) ? prev : next;
}

function readDaemonChiefProvider(slot: Record<string, unknown> | null | undefined): string | null {
  if (!slot) return null;
  if (typeof slot.activeProvider === "string" && slot.activeProvider.trim().length > 0) {
    return slot.activeProvider.trim();
  }
  if (typeof slot.provider === "string" && slot.provider.trim().length > 0) {
    return slot.provider.trim();
  }
  return null;
}

export function normalizeChiefSlotFromDaemonResponse(
  res: DaemonChiefStatusResponse | null | undefined,
  fallback: PrismuxChiefSlotState,
): PrismuxChiefSlotState {
  const slotRec = isPlainRecord(res?.slot) ? res.slot : null;
  const nextProvider = readDaemonChiefProvider(slotRec) ?? fallback.provider;
  const nextModel =
    typeof slotRec?.model === "string" ? slotRec.model.trim() || null : fallback.model;
  const rawEffort =
    typeof slotRec?.reasoningEffort === "string"
      ? slotRec.reasoningEffort.trim()
      : typeof slotRec?.defaultEffort === "string"
        ? slotRec.defaultEffort.trim()
        : null;
  const nextEffort =
    rawEffort !== null ? (rawEffort.length > 0 ? rawEffort : null) : fallback.reasoningEffort;
  const nextDialMode = res?.dialMode ? normalizeDialMode(res.dialMode) : fallback.dialMode;
  const rawSecretaryName =
    typeof res?.secretaryName === "string"
      ? res.secretaryName.trim() || null
      : typeof slotRec?.secretaryName === "string"
        ? slotRec.secretaryName.trim() || null
        : fallback.secretaryName;
  const rawAvatarRevision =
    res?.avatarRevision !== undefined
      ? typeof res.avatarRevision === "string" && res.avatarRevision.trim().length > 0
        ? res.avatarRevision.trim()
        : null
      : slotRec && "avatarRevision" in slotRec
        ? typeof slotRec.avatarRevision === "string" && slotRec.avatarRevision.trim().length > 0
          ? slotRec.avatarRevision.trim()
          : null
        : fallback.avatarRevision;
  const rawAgentsMdPath =
    typeof res?.agentsMdPath === "string"
      ? res.agentsMdPath.trim() || null
      : typeof slotRec?.agentsMdPath === "string"
        ? slotRec.agentsMdPath.trim() || null
        : fallback.agentsMdPath;
  const rawThreadId =
    typeof slotRec?.threadId === "string" && slotRec.threadId.trim().length > 0
      ? slotRec.threadId.trim()
      : fallback.threadId;
  const rawServerThreadId =
    typeof slotRec?.serverThreadId === "string" && slotRec.serverThreadId.trim().length > 0
      ? slotRec.serverThreadId.trim()
      : fallback.serverThreadId;
  return {
    provider: nextProvider,
    model: nextModel,
    reasoningEffort: nextEffort,
    dialMode: nextDialMode,
    secretaryName: rawSecretaryName,
    avatarRevision: rawAvatarRevision,
    agentsMdPath: rawAgentsMdPath,
    threadId: rawThreadId,
    serverThreadId: rawServerThreadId,
    hydrated: true,
  };
}
