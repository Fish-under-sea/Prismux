import type {
  CordisPluginHost,
  CordisPluginModule,
  CordisStreamingInstaller,
  EncryptedPluginCredentialStore,
} from "@prismux/cordis-kernel";
import type { SqliteMemoryStore } from "@prismux/memory-core";
import type { InstalledPluginRecord, PrismuxPluginModule } from "@prismux/protocol";
import type { SyncDomainMatrix, SyncVaultEngine } from "@prismux/sync-vault";
import type { AppearanceConfigStore } from "../../appearance/AppearanceConfigStore.js";
import type { ChiefSessionManager } from "../../chief/ChiefSessionManager.js";
import type { ChiefThreadManager } from "../../chief/ChiefThreadManager.js";
import type { CoreRpcClient } from "../../core/CoreRpcClient.js";
import type { HandoffEngine } from "../../handoff/HandoffEngine.js";
import type { PluginVersionAutoUpdaterStatus } from "../../plugins/PluginVersionAutoUpdater.js";
import type { AntigravityPolicyGuard } from "../../security/AntigravityPolicyGuard.js";
import type { ResourceMonitorService } from "../../system/ResourceMonitorService.js";
import type { AppUpdater } from "../../updater/AppUpdater.js";
import type { OfficialPluginSourceConfig } from "../OfficialPluginDownloader.js";

export interface PersistedSanitizedSyncConfig {
  schemaVersion: 1;
  updatedAt: number;
  channels: {
    webdav?: {
      enabled: boolean;
      endpointUrl: string;
      username: string;
      remotePath?: string;
      allowSelfSignedTls?: boolean;
      stallTimeoutMs?: number;
      metadataTimeoutMs?: number;
      passwordRef?: string;
    };
    s3?: {
      enabled: boolean;
      endpointUrl: string;
      region: string;
      bucket: string;
      forcePathStyle: boolean;
      allowSelfSignedTls: boolean;
      accessKeyId: string;
      keyPrefix?: string;
      remoteKey?: string;
      stallTimeoutMs?: number;
      metadataTimeoutMs?: number;
      secretKeyRef?: string;
    };
    github?: {
      enabled: boolean;
      owner: string;
      repo: string;
      branch: string;
      apiBaseUrl?: string;
      filePath?: string;
      stallTimeoutMs?: number;
      metadataTimeoutMs?: number;
      tokenRef?: string;
    };
  };
  syncMatrix: SyncDomainMatrix;
}

export interface DaemonBusinessContext {
  appearanceStore?: AppearanceConfigStore;
  dataDir: string;
  hostVersion: string;
  machineId?: string;
  officialCatalogPath?: string;
  chiefManager?: ChiefThreadManager;
  chiefSessionManager?: ChiefSessionManager;
  handoffEngine?: HandoffEngine;
  policyGuard?: AntigravityPolicyGuard;
  coreRpcClient?: CoreRpcClient;
  /** @deprecated Use coreRpcClient */
  t3RpcClient?: CoreRpcClient;
  memoryStore?: SqliteMemoryStore;
  memoryDbPath?: string;
  syncVault?: SyncVaultEngine;
  pluginHost?: CordisPluginHost;
  pluginInstaller?: CordisStreamingInstaller;
  pluginCredentialStore?: EncryptedPluginCredentialStore;
  appUpdater?: AppUpdater;
  officialPluginSources?: OfficialPluginSourceConfig;
  resourceMonitorService?: ResourceMonitorService;
  onMountPlugin?: (
    record: InstalledPluginRecord,
    module: PrismuxPluginModule | CordisPluginModule,
  ) => Promise<void>;
  onTogglePlugin?: (
    pluginId: string,
    enabled: boolean,
  ) => Promise<{ pluginId: string; enabled: boolean }>;
  onUninstallPlugin?: (pluginId: string, options?: { purgeData?: boolean }) => Promise<void>;
  getPluginAutoUpgradeStatus?: () => PluginVersionAutoUpdaterStatus;
}

export interface PluginRuntimeLogRecord {
  id: string;
  pluginId: string;
  timestamp: number;
  level: "info" | "warn" | "error";
  source: string;
  message: string;
}

export type MergedInstalledPluginRecord = InstalledPluginRecord & {
  mounted: boolean;
  iconUrl?: string;
};
