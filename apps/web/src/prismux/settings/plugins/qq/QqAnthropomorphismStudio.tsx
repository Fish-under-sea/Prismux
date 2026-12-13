/* oxlint-disable prismux/no-untranslated-copy -- Prismux v5 QQBOT Anthropomorphism, Sticker Studio & Optional Hardware-Tiered Extensions UI */
import { Link } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ClipboardCopyIcon,
  FolderSearchIcon,
  ImagePlusIcon,
  LayersIcon,
  LockIcon,
  MegaphoneIcon,
  PackageCheckIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SaveIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  TagIcon,
  Trash2Icon,
  Undo2Icon,
  UploadIcon,
  Volume2Icon,
  WandSparklesIcon,
} from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  SettingsSegmentedTabs,
  type SettingsSegmentedTabItem,
} from "../../../../components/settings/SettingsSegmentedTabs";
import { Badge } from "../../../../components/ui/badge";
import { Button } from "../../../../components/ui/button";
import { Checkbox } from "../../../../components/ui/checkbox";
import { Input } from "../../../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../../components/ui/select";
import { Switch } from "../../../../components/ui/switch";
import { Textarea } from "../../../../components/ui/textarea";
import { toastManager } from "../../../../components/ui/toast";
import { cn } from "../../../../lib/utils";
import { ContinuityDisclosure, ContinuityPillGroup } from "../../../motion/ContinuityMotion";
import { QqGroupLiveMonitorView } from "../../../qq/QqGroupLiveMonitorView";
import {
  QqTtsStudioTab,
  type QqHardwareReportView,
  type QqTtsProviderMode,
} from "./QqTtsStudioTab";

const API_BASE = "/v1/plugins/runtime/qq";

type AnthropomorphismPresetId = "restrained_secretary" | "group_buddy" | "immersive_companion";
type GroupTriggerMode = "at_only" | "at_and_keywords" | "at_keywords_and_chime";
type GroupResponderFilterMode = "all" | "allowlist";
type DeployPromptScenario = "tts_deploy" | "community_plugins" | "sticker_tagging";
type NeroNetPanelPosition = "top" | "sidebar" | "bottom";

const STICKER_EMOTION_LABELS: Readonly<Record<string, string>> = {
  happy: "开心",
  laugh: "大笑",
  cute: "卖萌",
  shy: "害羞",
  speechless: "无语",
  shocked: "震惊",
  sad: "委屈",
  angry: "生气",
  confused: "疑惑",
  tired: "摸鱼",
  agree: "赞同",
  greeting: "打招呼",
};

interface GovernancePayload {
  preset: AnthropomorphismPresetId;
  pacing: {
    triggerMode?: GroupTriggerMode;
    responderFilterMode?: GroupResponderFilterMode;
    includeOwnerInAllowedResponders?: boolean;
    allowedResponderQqIds?: string[];
    nonAllowedReplyTemplates?: string[];
    cooldownMs: number;
    keywords: string[];
    randomChimeProbability: number;
  };
  atmosphere: {
    staleCancelThreshold: number;
    quietHoursEnabled: boolean;
    quietStart: string;
    quietEnd: string;
    allowMentionDuringQuietHours: boolean;
    botQqBlacklist: string[];
  };
  features: {
    enableTypingIndicator: boolean;
    enableMarkRead: boolean;
    enableEmojiReaction: boolean;
    enableStickerReply: boolean;
    stickerReplyProbability?: number;
    enablePokeReply: boolean;
    enableMarkdownClean: boolean;
    enableMultiSegment: boolean;
    optionalTtsEnabled: boolean;
    optionalTtsEndpoint: string;
    optionalTtsVoice: string;
  };
  tts?: {
    mode: QqTtsProviderMode;
  };
}

interface CircuitBreakerView {
  open: boolean;
  consecutiveErrors: number;
  resumeAt: number | null;
  lastError: string | null;
}

interface CapabilitiesResponse {
  ok: true;
  live: {
    probed: boolean;
    implementation: string;
    supportedActions: string[];
    blacklistedActions: string[];
    supports: {
      groupNotice: boolean;
      groupAdmin: boolean;
      reaction: boolean;
      inputStatus: boolean;
      markRead: boolean;
      poke: boolean;
      essence: boolean;
      customFace: boolean;
      groupList: boolean;
    };
  };
  neronetActions: {
    found: boolean;
    configPath: string | null;
    categories: Record<string, boolean>;
    profiles?: string[];
    extraActions?: string[];
    legacyFormatDetected?: boolean;
    webCredentialsRiskDetected: boolean;
    strictSegments: boolean | null;
    livePolicySynced?: boolean | null;
    liveProfiles?: string[];
    needsRestart: boolean;
    warning?: string;
  };
}

interface NeroNetPackPluginView {
  id: string;
  name: string;
  shortName: string;
  description: string;
  ecosystemOrigin: string;
  category: string;
  enabled: boolean;
  order: number;
  linkedCategories: string[];
  linkedProfiles: string[];
  linkedExtraActions: string[];
}

interface NeroNetPackSnapshotView {
  packId: string;
  packVersion: string;
  targetNeroNetVersion: string;
  distribution: string;
  requiredNotice: string;
  licensePreservationNote: string;
  bundledAssetsAvailable: boolean;
  panelPosition: NeroNetPanelPosition;
  autoSyncActions: boolean;
  plugins: NeroNetPackPluginView[];
  lastDeployedAt: string | null;
  lastDeployedMode: string | null;
  lastDeployedTarget: string | null;
  overlayInjected: boolean;
  computedActionPolicy: {
    profiles: string[];
    extraActions: string[];
  };
}

interface NeroNetLegacyCleanupView {
  ok: boolean;
  removedCount: number;
  freedBytes: number;
  removedItems: string[];
  message: string;
}

interface StickerItem {
  id: string;
  fileName: string;
  emotion: string;
  scenes: string[];
  caption: string;
  character: string;
  scope: string;
  weight: number;
  enabled: boolean;
  source: string;
  previewDataUrl?: string | null;
}

interface DeployPromptView {
  scenario: DeployPromptScenario;
  title: string;
  targetDir: string;
  prompt: string;
  safetyNotes: string[];
}

export interface QqAnthropomorphismStudioProps {
  readonly daemonRequestJson: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly authorizedGroups: readonly string[];
  readonly ownerQqId?: string;
  readonly wsConnected: boolean;
  readonly onRestartRuntime?: () => Promise<void>;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

export const QqAnthropomorphismStudio = memo(function QqAnthropomorphismStudio({
  daemonRequestJson,
  authorizedGroups,
  ownerQqId = "",
  wsConnected,
  onRestartRuntime,
}: QqAnthropomorphismStudioProps) {
  const [governance, setGovernance] = useState<GovernancePayload | null>(null);
  const [groupCompliance, setGroupCompliance] = useState<{
    readonly effectiveProvider: string;
    readonly isPersonalSubscription: boolean;
    readonly isGooglePersonalSubscription: boolean;
    readonly ownerOnlyLockRequired: boolean;
    readonly canAddOtherResponders: boolean;
    readonly multiUserBlockedReason?: string;
    readonly summary: string;
  } | null>(null);
  const [advancedPacingOpen, setAdvancedPacingOpen] = useState(false);
  const [breaker, setBreaker] = useState<CircuitBreakerView | null>(null);
  const [caps, setCaps] = useState<CapabilitiesResponse | null>(null);
  const [neronetPack, setNeroNetPack] = useState<NeroNetPackSnapshotView | null>(null);
  const [lastCleanupReport, setLastCleanupReport] = useState<NeroNetLegacyCleanupView | null>(null);
  const [keywordsText, setKeywordsText] = useState("棱镜, Prismux, 早报");
  const [allowedRespondersText, setAllowedRespondersText] = useState("");
  const [nonAllowedRepliesText, setNonAllowedRepliesText] = useState("");
  const [botBlacklistText, setBotBlacklistText] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Per-group notice & read-only progress policy state
  const [selectedGroupId, setSelectedGroupId] = useState<string>(authorizedGroups[0] ?? "");
  const [groupNoticeText, setGroupNoticeText] = useState("");
  const [groupAllowProgress, setGroupAllowProgress] = useState(false);

  // Sticker Studio state
  const [stickers, setStickers] = useState<StickerItem[]>([]);
  const [stickerEmotionFilter, setStickerEmotionFilter] = useState<string>("all");
  const [stickerSearch, setStickerSearch] = useState("");
  const [stickerUploadEmotion, setStickerUploadEmotion] = useState("cute");
  const [stickerUploadScope, setStickerUploadScope] = useState("global");
  const [stickerFolderPath, setStickerFolderPath] = useState("");
  const [editingSticker, setEditingSticker] = useState<StickerItem | null>(null);
  const [editScenesText, setEditScenesText] = useState("");
  const [selectedStickerIds, setSelectedStickerIds] = useState<string[]>([]);
  const [batchEmotion, setBatchEmotion] = useState("cute");
  const [batchScope, setBatchScope] = useState("global");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Hardware, TTS Tab Summary & Deploy Prompts state
  const [activeStudioTab, setActiveStudioTab] = useState<string>("governance");
  const [ttsModeSummary, setTtsModeSummary] = useState<QqTtsProviderMode>("disabled");
  const [hardware, setHardware] = useState<QqHardwareReportView | null>(null);
  const [activePrompt, setActivePrompt] = useState<DeployPromptView | null>(null);

  // Sync selectedGroupId when authorizedGroups loads
  useEffect(() => {
    if (!selectedGroupId && authorizedGroups[0]) {
      setSelectedGroupId(authorizedGroups[0]);
    }
  }, [authorizedGroups, selectedGroupId]);

  const loadGovernanceAndCaps = useCallback(async () => {
    try {
      const [govRes, capRes, packRes] = await Promise.all([
        daemonRequestJson<{
          ok?: boolean;
          governance?: GovernancePayload;
          circuitBreaker?: CircuitBreakerView;
          compliance?: {
            effectiveProvider: string;
            isPersonalSubscription: boolean;
            isGooglePersonalSubscription: boolean;
            ownerOnlyLockRequired: boolean;
            canAddOtherResponders: boolean;
            multiUserBlockedReason?: string;
            summary: string;
          };
        }>(`${API_BASE}/governance`),
        daemonRequestJson<CapabilitiesResponse>(`${API_BASE}/neronet/capabilities`).catch(
          () => null,
        ),
        daemonRequestJson<{
          ok?: boolean;
          pack?: NeroNetPackSnapshotView;
          neronetActions?: CapabilitiesResponse["neronetActions"];
        }>(`${API_BASE}/neronet/pack`).catch(() => null),
      ]);
      if (govRes?.governance) {
        setGovernance(govRes.governance);
        setKeywordsText((govRes.governance.pacing.keywords ?? []).join(", "));
        setAllowedRespondersText((govRes.governance.pacing.allowedResponderQqIds ?? []).join(", "));
        setNonAllowedRepliesText(
          (govRes.governance.pacing.nonAllowedReplyTemplates ?? []).join("\n"),
        );
        setBotBlacklistText((govRes.governance.atmosphere.botQqBlacklist ?? []).join(", "));
        if (govRes.governance.tts?.mode) {
          setTtsModeSummary(govRes.governance.tts.mode);
        } else if (govRes.governance.features.optionalTtsEnabled) {
          setTtsModeSummary("local");
        }
      }
      if (govRes?.circuitBreaker) {
        setBreaker(govRes.circuitBreaker);
      }
      if (govRes?.compliance) {
        setGroupCompliance(govRes.compliance);
      }
      if (capRes?.ok) {
        setCaps(capRes);
      }
      if (packRes?.ok && packRes.pack) {
        setNeroNetPack(packRes.pack);
      }
    } catch {
      // Plugin may not be mounted yet.
    }
  }, [daemonRequestJson]);

  const loadStickers = useCallback(async () => {
    try {
      const res = await daemonRequestJson<{ ok?: boolean; stickers?: StickerItem[] }>(
        `${API_BASE}/stickers?includePreview=1`,
      );
      if (Array.isArray(res?.stickers)) {
        setStickers(res.stickers);
      }
    } catch {
      // Ignore transient errors.
    }
  }, [daemonRequestJson]);

  const loadGroupPolicy = useCallback(
    async (gid: string) => {
      if (!gid) return;
      try {
        const res = await daemonRequestJson<{
          policy?: { allowReadOnlyProgressQuery?: boolean };
        }>(`/v1/chief/qq-groups`);
        const list = (
          res as { groups?: Array<{ groupId: string; allowReadOnlyProgressQuery?: boolean }> }
        )?.groups;
        const found = list?.find((g) => g.groupId === gid);
        setGroupAllowProgress(found?.allowReadOnlyProgressQuery === true);
      } catch {
        setGroupAllowProgress(false);
      }
    },
    [daemonRequestJson],
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- loads QQ anthropomorphism studio state on mount
  useEffect(() => {
    void loadGovernanceAndCaps();
    void loadStickers();
  }, [loadGovernanceAndCaps, loadStickers]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- syncs per-group policy when selected group changes
  useEffect(() => {
    if (selectedGroupId) {
      void loadGroupPolicy(selectedGroupId);
    }
  }, [loadGroupPolicy, selectedGroupId]);

  const handleApplyPreset = async (preset: AnthropomorphismPresetId) => {
    setBusyKey("preset");
    try {
      const res = await daemonRequestJson<{ governance?: GovernancePayload }>(
        `${API_BASE}/governance/preset`,
        {
          method: "POST",
          body: JSON.stringify({ preset }),
        },
      );
      if (res?.governance) {
        setGovernance(res.governance);
        setKeywordsText((res.governance.pacing.keywords ?? []).join(", "));
        setAllowedRespondersText((res.governance.pacing.allowedResponderQqIds ?? []).join(", "));
        setNonAllowedRepliesText((res.governance.pacing.nonAllowedReplyTemplates ?? []).join("\n"));
        setBotBlacklistText((res.governance.atmosphere.botQqBlacklist ?? []).join(", "));
        toastManager.add({
          type: "success",
          title: `已切换至「${preset === "restrained_secretary" ? "克制秘书" : preset === "group_buddy" ? "群友搭子" : "沉浸拟人"}」预设`,
        });
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "切换预设失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const loadCapabilitiesOnly = useCallback(async () => {
    try {
      const capRes = await daemonRequestJson<CapabilitiesResponse>(
        `${API_BASE}/neronet/capabilities`,
      );
      if (capRes?.ok) {
        setCaps(capRes);
      }
    } catch {
      // Ignore transient probe errors.
    }
  }, [daemonRequestJson]);

  const persistGovernancePatch = useCallback(
    async (updater: (prev: GovernancePayload) => GovernancePayload, successHint?: string) => {
      if (!governance) return;
      const previous = governance;
      const next = updater(previous);
      setGovernance(next);
      try {
        const keywords = keywordsText
          .split(/[,，\n]/)
          .map((k) => k.trim())
          .filter(Boolean);
        const allowedResponderQqIds = allowedRespondersText
          .split(/[,，\s\n]/)
          .map((id) => id.trim())
          .filter((id) => /^\d{5,15}$/.test(id));
        const nonAllowedReplyTemplates = nonAllowedRepliesText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const botQqBlacklist = botBlacklistText
          .split(/[,，\s\n]/)
          .map((id) => id.trim())
          .filter(Boolean);
        const res = await daemonRequestJson<{
          ok?: boolean;
          error?: string;
          governance?: GovernancePayload;
          compliance?: {
            effectiveProvider: string;
            isPersonalSubscription: boolean;
            isGooglePersonalSubscription: boolean;
            ownerOnlyLockRequired: boolean;
            canAddOtherResponders: boolean;
            multiUserBlockedReason?: string;
            summary: string;
          };
        }>(`${API_BASE}/governance`, {
          method: "POST",
          body: JSON.stringify({
            preset: next.preset,
            pacing: {
              ...next.pacing,
              keywords,
              allowedResponderQqIds,
              nonAllowedReplyTemplates,
            },
            atmosphere: { ...next.atmosphere, botQqBlacklist },
            features: next.features,
          }),
        });
        if (res?.compliance) {
          setGroupCompliance(res.compliance);
        }
        if (res?.ok === false) {
          setGovernance(res.governance ?? previous);
          toastManager.add({
            type: "warning",
            title: "当前个人订阅号限制仅回复主人",
            description: res.error ?? "请先配置 API 群聊合规引擎或签署协议后再添加他人。",
          });
          return;
        }
        if (res?.governance) {
          setGovernance(res.governance);
        }
        if (successHint) {
          toastManager.add({ type: "success", title: successHint });
        }
      } catch (err) {
        setGovernance(previous);
        toastManager.add({
          type: "error",
          title: "保存开关失败，已自动回滚",
          description: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [
      allowedRespondersText,
      botBlacklistText,
      daemonRequestJson,
      governance,
      keywordsText,
      nonAllowedRepliesText,
    ],
  );

  const handleSaveGovernance = async () => {
    if (!governance) return;
    setBusyKey("save-gov");
    try {
      const keywords = keywordsText
        .split(/[,，\n]/)
        .map((k) => k.trim())
        .filter(Boolean);
      const allowedResponderQqIds = allowedRespondersText
        .split(/[,，\s\n]/)
        .map((id) => id.trim())
        .filter((id) => /^\d{5,15}$/.test(id));
      const nonAllowedReplyTemplates = nonAllowedRepliesText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const botQqBlacklist = botBlacklistText
        .split(/[,，\s\n]/)
        .map((id) => id.trim())
        .filter(Boolean);
      const res = await daemonRequestJson<{
        ok?: boolean;
        error?: string;
        governance?: GovernancePayload;
        compliance?: {
          effectiveProvider: string;
          isPersonalSubscription: boolean;
          isGooglePersonalSubscription: boolean;
          ownerOnlyLockRequired: boolean;
          canAddOtherResponders: boolean;
          multiUserBlockedReason?: string;
          summary: string;
        };
      }>(`${API_BASE}/governance`, {
        method: "POST",
        body: JSON.stringify({
          preset: governance.preset,
          pacing: {
            ...governance.pacing,
            keywords,
            allowedResponderQqIds: groupCompliance?.ownerOnlyLockRequired
              ? []
              : allowedResponderQqIds,
            nonAllowedReplyTemplates,
          },
          atmosphere: { ...governance.atmosphere, botQqBlacklist },
          features: governance.features,
        }),
      });
      if (res?.compliance) {
        setGroupCompliance(res.compliance);
      }
      if (res?.ok === false) {
        if (res.governance) {
          setGovernance(res.governance);
          setAllowedRespondersText((res.governance.pacing.allowedResponderQqIds ?? []).join(", "));
        }
        toastManager.add({
          type: "warning",
          title: "保存被单人订阅合规策略拦截",
          description: res.error ?? "当前个人订阅号仅限回复主人本人。",
        });
        setBusyKey(null);
        return;
      }
      if (res?.governance) {
        setGovernance(res.governance);
        setAllowedRespondersText((res.governance.pacing.allowedResponderQqIds ?? []).join(", "));
        setNonAllowedRepliesText((res.governance.pacing.nonAllowedReplyTemplates ?? []).join("\n"));
      }
      toastManager.add({ type: "success", title: "已保存群聊治理与拟人化配置" });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "保存失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleToggleNeroNetCategory = async (category: string, enabled: boolean) => {
    setBusyKey(`nn-${category}`);
    try {
      const res = await daemonRequestJson<{
        neronetActions: CapabilitiesResponse["neronetActions"];
      }>(`${API_BASE}/neronet/actions`, {
        method: "POST",
        body: JSON.stringify({ categories: { [category]: enabled } }),
      });
      if (res?.neronetActions) {
        setCaps((prev) => (prev ? { ...prev, neronetActions: res.neronetActions } : prev));
        toastManager.add({
          type: "info",
          title: `已按 NeroNet 原生 Schema 更新 ${category}`,
          description: res.neronetActions.needsRestart
            ? "已写入标准 profiles / extraActions，重启 NeroNet 实例后生效。"
            : "已与运行中 NeroNet 策略同步。",
        });
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "修改 NeroNet 动作开关被拦截",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleUpdateNeroNetPackConfig = async (
    body: Record<string, unknown>,
    successTitle: string,
  ) => {
    setBusyKey("nn-pack-config");
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        pack?: NeroNetPackSnapshotView;
        neronetActions?: CapabilitiesResponse["neronetActions"];
        deploy?: { message?: string };
      }>(`${API_BASE}/neronet/pack/config`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (res?.pack) {
        setNeroNetPack(res.pack);
      }
      if (res?.neronetActions) {
        setCaps((prev) => (prev ? { ...prev, neronetActions: res.neronetActions! } : prev));
      }
      toastManager.add({
        type: "success",
        title: successTitle,
        description: res?.deploy?.message,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "更新 NeroNet 装配插件配置失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleDeployNeroNetPack = async () => {
    setBusyKey("nn-pack-deploy");
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        message?: string;
        snapshot?: NeroNetPackSnapshotView;
      }>(`${API_BASE}/neronet/pack/deploy`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res?.snapshot) {
        setNeroNetPack(res.snapshot);
      }
      await loadCapabilitiesOnly();
      toastManager.add({
        type: "success",
        title: "已完成离线装配与面板同步",
        description: res?.message,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "同步装配到 NeroNet 失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleRestoreNeroNetPanel = async () => {
    setBusyKey("nn-pack-restore");
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        message?: string;
        snapshot?: NeroNetPackSnapshotView;
      }>(`${API_BASE}/neronet/pack/restore`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res?.snapshot) {
        setNeroNetPack(res.snapshot);
      }
      toastManager.add({
        type: "info",
        title: "已执行 NeroNet 原版面板还原",
        description: res?.message,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "还原原版面板失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleCleanupLegacyNeroNet = async () => {
    setBusyKey("nn-cleanup");
    try {
      const res = await daemonRequestJson<NeroNetLegacyCleanupView>(`${API_BASE}/neronet/cleanup`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res?.ok) {
        setLastCleanupReport(res);
        toastManager.add({
          type: "success",
          title:
            res.removedCount > 0
              ? `已清理 ${res.removedCount} 项旧版残留资源`
              : "运行目录已整洁，无需清理",
          description: res.message,
        });
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "清理旧版缓存与残留失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleResetBreaker = async () => {
    setBusyKey("reset-breaker");
    await Promise.resolve()
      .then(async () => {
        const res = await daemonRequestJson<{ circuitBreaker: CircuitBreakerView }>(
          `${API_BASE}/governance/reset-breaker`,
          { method: "POST", body: JSON.stringify({}) },
        );
        if (res?.circuitBreaker) setBreaker(res.circuitBreaker);
        toastManager.add({ type: "success", title: "风控熔断器已手动复位" });
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const handlePublishGroupNotice = async () => {
    const gid = selectedGroupId.trim();
    const content = groupNoticeText.trim();
    if (!gid || !content) {
      toastManager.add({ type: "warning", title: "请先选择授权群号并填写公告正文" });
      return;
    }
    setBusyKey("publish-notice");
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        method?: string;
        error?: string;
      }>(`${API_BASE}/group-notices/publish`, {
        method: "POST",
        body: JSON.stringify({ groupId: gid, content }),
      });
      if (res?.ok) {
        setGroupNoticeText("");
        toastManager.add({
          type: "success",
          title:
            res.method === "group_notice"
              ? "已通过原生群公告接口发布"
              : "已自动回退为【群公告】群消息发送",
        });
      } else {
        toastManager.add({
          type: "error",
          title: "发布群公告失败",
          description: res?.error ?? "请确认 OneBot 已连接",
        });
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "发布群公告失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleToggleGroupProgressOptIn = async (checked: boolean) => {
    const gid = selectedGroupId.trim();
    if (!gid) return;
    setGroupAllowProgress(checked);
    try {
      await daemonRequestJson(`/v1/chief/qq-groups/${encodeURIComponent(gid)}/policy`, {
        method: "PUT",
        body: JSON.stringify({ allowReadOnlyProgressQuery: checked }),
      });
      toastManager.add({
        type: "success",
        title: checked ? `群 ${gid} 已开启脱敏只读进度查询` : `群 ${gid} 已关闭只读进度查询`,
      });
    } catch {
      setGroupAllowProgress(!checked);
    }
  };

  // --- Sticker Studio Handlers ---
  const uploadFilesList = async (files: FileList | File[], source: "upload" | "clipboard") => {
    setBusyKey("sticker-upload");
    let imported = 0;
    let dedup = 0;
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("image/")) continue;
        const b64 = await fileToBase64(file);
        const res = await daemonRequestJson<{
          ok?: boolean;
          deduplicated?: boolean;
          error?: string;
        }>(`${API_BASE}/stickers/upload`, {
          method: "POST",
          body: JSON.stringify({
            base64Data: b64,
            fileName: file.name,
            mimeType: file.type,
            emotion: stickerUploadEmotion,
            scope: stickerUploadScope,
            source,
          }),
        });
        if (res?.ok) {
          if (res.deduplicated) dedup += 1;
          else imported += 1;
        }
      }
      await loadStickers();
      toastManager.add({
        type: "success",
        title: `表情包导入完成：新增 ${imported} 张${dedup > 0 ? `，自动去重 ${dedup} 张` : ""}`,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "上传表情包失败",
        description: err instanceof Error ? err.message : String(err),
      });
    }
    setBusyKey(null);
  };

  const handleStickerDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (event.dataTransfer.files?.length) {
      void uploadFilesList(event.dataTransfer.files, "upload");
    }
  };

  const handleStickerPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      event.preventDefault();
      void uploadFilesList(files, "clipboard");
    }
  };

  const handleScanStickerFolder = async () => {
    if (!stickerFolderPath.trim()) {
      toastManager.add({ type: "warning", title: "请填写本地表情包目录路径" });
      return;
    }
    setBusyKey("sticker-scan");
    await Promise.resolve()
      .then(async () => {
        const res = await daemonRequestJson<{
          ok?: boolean;
          imported?: number;
          deduplicated?: number;
          skipped?: number;
          error?: string;
        }>(`${API_BASE}/stickers/scan-folder`, {
          method: "POST",
          body: JSON.stringify({ folderPath: stickerFolderPath.trim(), scope: stickerUploadScope }),
        });
        if (res?.ok) {
          await loadStickers();
          toastManager.add({
            type: "success",
            title: `文件夹扫描完成：新增 ${res.imported ?? 0} 张（去重 ${res.deduplicated ?? 0}，跳过 ${res.skipped ?? 0}）`,
          });
        } else {
          toastManager.add({ type: "error", title: "扫描目录失败", description: res?.error });
        }
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const handleSyncQqFavorites = async () => {
    setBusyKey("sticker-qqfav");
    await Promise.resolve()
      .then(async () => {
        const res = await daemonRequestJson<{
          ok?: boolean;
          imported?: number;
          deduplicated?: number;
          error?: string;
        }>(`${API_BASE}/stickers/sync-qq-favorites`, {
          method: "POST",
          body: JSON.stringify({ count: 64 }),
        });
        if (res?.ok) {
          await loadStickers();
          toastManager.add({
            type: "success",
            title: `已只读同步 QQ 收藏表情：新增 ${res.imported ?? 0} 张`,
          });
        } else {
          toastManager.add({
            type: "warning",
            title: "当前后端暂不支持同步 QQ 收藏表情",
            description: res?.error,
          });
        }
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const handleSaveStickerEdit = async () => {
    if (!editingSticker) return;
    setBusyKey("sticker-save");
    await Promise.resolve()
      .then(async () => {
        const scenes = editScenesText
          .split(/[,，、\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        await daemonRequestJson(`${API_BASE}/stickers/update`, {
          method: "POST",
          body: JSON.stringify({
            id: editingSticker.id,
            patch: {
              emotion: editingSticker.emotion,
              scenes,
              caption: editingSticker.caption,
              character: editingSticker.character,
              scope: editingSticker.scope,
              weight: editingSticker.weight,
            },
          }),
        });
        setEditingSticker(null);
        await loadStickers();
        toastManager.add({ type: "success", title: "表情包详细标签已更新" });
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const handleBatchUpdateTags = async () => {
    if (selectedStickerIds.length === 0) return;
    setBusyKey("sticker-batch");
    await Promise.resolve()
      .then(async () => {
        await daemonRequestJson(`${API_BASE}/stickers/batch-tags`, {
          method: "POST",
          body: JSON.stringify({
            ids: selectedStickerIds,
            patch: { emotion: batchEmotion, scope: batchScope },
          }),
        });
        setSelectedStickerIds([]);
        await loadStickers();
        toastManager.add({
          type: "success",
          title: `已批量更新 ${selectedStickerIds.length} 张表情包标签`,
        });
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const handleDeleteSticker = async (id: string) => {
    await daemonRequestJson(`${API_BASE}/stickers/delete`, {
      method: "POST",
      body: JSON.stringify({ id }),
    });
    if (editingSticker?.id === id) setEditingSticker(null);
    setSelectedStickerIds((prev) => prev.filter((item) => item !== id));
    await loadStickers();
  };

  // --- Hardware Probe & Deploy Prompts ---
  const handleProbeHardware = async () => {
    setBusyKey("hw-probe");
    await Promise.resolve()
      .then(async () => {
        const res = await daemonRequestJson<{ ok?: boolean; hardware?: QqHardwareReportView }>(
          `${API_BASE}/hardware/recommend`,
        );
        if (res?.hardware) {
          setHardware(res.hardware);
          toastManager.add({
            type: "success",
            title: `硬件检测完成：${res.hardware.tierLabel}`,
          });
        }
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const handleGeneratePrompt = async (
    scenario: DeployPromptScenario,
    preferredTtsModelId?: string,
  ) => {
    setBusyKey(`prompt-${scenario}`);
    await Promise.resolve()
      .then(async () => {
        const res = await daemonRequestJson<{ ok?: boolean; result?: DeployPromptView }>(
          `${API_BASE}/deploy-prompt`,
          {
            method: "POST",
            body: JSON.stringify({
              scenario,
              preferredTtsModelId,
              includeHardware: scenario === "tts_deploy",
            }),
          },
        );
        if (res?.result) {
          setActivePrompt(res.result);
        }
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const ttsModeBadge =
    ttsModeSummary === "fish_audio_free"
      ? "Fish 免费"
      : ttsModeSummary === "generic_api"
        ? "云端 API"
        : ttsModeSummary === "local"
          ? "本机"
          : "关闭";

  const visibleStickers = stickers.filter((s) => {
    if (stickerEmotionFilter !== "all" && s.emotion !== stickerEmotionFilter) return false;
    if (stickerSearch.trim()) {
      const q = stickerSearch.trim().toLowerCase();
      return (
        s.caption.toLowerCase().includes(q) ||
        s.character.toLowerCase().includes(q) ||
        s.scenes.some((sc) => sc.toLowerCase().includes(q)) ||
        s.emotion.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const tabs: SettingsSegmentedTabItem[] = [
    {
      id: "governance",
      label: "群聊治理与拟人化",
      badge:
        governance?.preset === "restrained_secretary"
          ? "克制"
          : governance?.preset === "group_buddy"
            ? "搭子"
            : "沉浸",
      content: (
        <div className="space-y-4">
          {/* 3-Tier Anthropomorphism Preset Strip */}
          <div className="pmx-continuity-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-background/50 p-3.5">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <SparklesIcon className="size-3.5 text-primary" />
                <span>拟人化档位预设</span>
                <Badge variant="outline" size="sm">
                  受防注入沙箱与风控熔断保护
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground">
                默认「克制秘书」（仅 @ 触发、零随机插话），可按群氛围一键切换并微调。
              </p>
            </div>
            <ContinuityPillGroup
              ariaLabel="拟人化档位预设"
              value={governance?.preset ?? "restrained_secretary"}
              onChange={(preset) => void handleApplyPreset(preset)}
              options={[
                { id: "restrained_secretary", label: "克制秘书（推荐）" },
                { id: "group_buddy", label: "群友搭子" },
                { id: "immersive_companion", label: "沉浸拟人" },
              ]}
            />
          </div>

          {/* 2-Column Equal-Height Grid: Streamlined Trigger/Allowlist + Humanize & Capabilities */}
          {governance ? (
            <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
              <div className="pmx-step-card flex h-full flex-col gap-3 rounded-2xl p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    触发节奏与群氛围保护
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    disabled={busyKey !== null}
                    onClick={() => void handleSaveGovernance()}
                  >
                    <SaveIcon className="size-3" />
                    保存治理配置
                  </Button>
                </div>

                {/* 1. Core Trigger Mode */}
                <div className="space-y-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    群聊触发模式
                  </span>
                  <ContinuityPillGroup
                    ariaLabel="群聊触发模式"
                    size="sm"
                    fullWidth
                    value={governance.pacing.triggerMode ?? "at_only"}
                    onChange={(mode) =>
                      void persistGovernancePatch((prev) => ({
                        ...prev,
                        pacing: {
                          ...prev.pacing,
                          triggerMode: mode,
                          randomChimeProbability:
                            mode === "at_keywords_and_chime"
                              ? prev.pacing.randomChimeProbability > 0
                                ? prev.pacing.randomChimeProbability
                                : 0.06
                              : 0,
                        },
                      }))
                    }
                    options={[
                      { id: "at_only", label: "仅 @ 触发" },
                      { id: "at_and_keywords", label: "@ + 关键词" },
                      { id: "at_keywords_and_chime", label: "+ 低频接茬" },
                    ]}
                  />
                  <p className="text-[10.5px] text-muted-foreground">
                    {(governance.pacing.triggerMode ?? "at_only") === "at_only"
                      ? "严格仅响应真正的 @机器人，忽略关键词与随机接茬。"
                      : governance.pacing.triggerMode === "at_and_keywords"
                        ? "响应 @机器人、引用机器人及自定义触发词，不随机接茬。"
                        : "支持 @机器人、关键词与低频随机接茬（受冷却与 Stale-Cancel 保护）。"}
                  </p>
                  {(governance.pacing.triggerMode ?? "at_only") !== "at_only" ? (
                    <div className="space-y-1 pt-1">
                      <label className="text-[10.5px] text-muted-foreground">
                        自定义群触发词（逗号分隔）
                      </label>
                      <Input
                        className="h-8 text-xs"
                        value={keywordsText}
                        onChange={(e) => setKeywordsText(e.target.value)}
                        placeholder="棱镜, Prismux, 早报"
                      />
                    </div>
                  ) : null}
                </div>

                {/* 2. Core Responder Scope & Personal Subscription Owner-Only Gate */}
                {(() => {
                  const ownerOnlyLocked = groupCompliance?.ownerOnlyLockRequired === true;
                  const effectiveResponderMode: GroupResponderFilterMode = ownerOnlyLocked
                    ? "allowlist"
                    : (governance.pacing.responderFilterMode ?? "allowlist");
                  const nonAllowedTemplateCount = nonAllowedRepliesText
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean).length;
                  const blacklistCount = botBlacklistText
                    .split(/[,，\s\n]/)
                    .map((id) => id.trim())
                    .filter(Boolean).length;

                  return (
                    <>
                      <div className="space-y-2 rounded-xl border border-border/60 bg-background/55 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11.5px] font-medium text-foreground">
                              回复对象
                            </span>
                            {ownerOnlyLocked ? (
                              <Badge variant="success" size="sm" className="gap-1 text-[10px]">
                                <LockIcon className="size-2.5" />
                                个人订阅 · 免签仅主人
                              </Badge>
                            ) : null}
                          </div>
                          <ContinuityPillGroup
                            ariaLabel="群聊指定回复人员模式"
                            size="sm"
                            value={effectiveResponderMode}
                            onChange={(mode) => {
                              if (ownerOnlyLocked && mode === "all") {
                                toastManager.add({
                                  type: "warning",
                                  title: "当前个人订阅号仅限回复主人",
                                  description:
                                    groupCompliance?.summary ??
                                    "请先配置 API 群聊合规引擎或签署协议后再开启全群成员。",
                                });
                                return;
                              }
                              void persistGovernancePatch((prev) => ({
                                ...prev,
                                pacing: {
                                  ...prev.pacing,
                                  responderFilterMode: mode,
                                },
                              }));
                            }}
                            options={[
                              { id: "allowlist", label: "仅指定人员" },
                              {
                                id: "all",
                                label: ownerOnlyLocked ? "全群成员（需 API）" : "全群成员",
                              },
                            ]}
                          />
                        </div>

                        {effectiveResponderMode === "allowlist" ? (
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/65 px-2.5 py-1.5">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="text-[11px] font-medium text-foreground">
                                  纳入主人
                                </span>
                                {ownerQqId ? (
                                  <Badge
                                    variant="success"
                                    size="sm"
                                    className="font-mono text-[10px]"
                                  >
                                    {ownerQqId}
                                  </Badge>
                                ) : (
                                  <Badge variant="warning" size="sm" className="text-[10px]">
                                    待绑定主人 QQ
                                  </Badge>
                                )}
                              </div>
                              <Switch
                                size="sm"
                                aria-label="默认纳入主人 QQ"
                                disabled={ownerOnlyLocked}
                                checked={
                                  ownerOnlyLocked ||
                                  governance.pacing.includeOwnerInAllowedResponders !== false
                                }
                                onCheckedChange={(checked) =>
                                  void persistGovernancePatch((prev) => ({
                                    ...prev,
                                    pacing: {
                                      ...prev.pacing,
                                      includeOwnerInAllowedResponders: checked,
                                    },
                                  }))
                                }
                              />
                            </div>

                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <label className="text-[10.5px] text-muted-foreground">
                                  额外允许回复的 QQ 号（逗号分隔；留空仅回复主人）
                                </label>
                              </div>
                              <Input
                                className="h-8 font-mono text-xs"
                                disabled={ownerOnlyLocked}
                                value={ownerOnlyLocked ? "" : allowedRespondersText}
                                onChange={(e) => setAllowedRespondersText(e.target.value)}
                                placeholder={
                                  ownerOnlyLocked
                                    ? "个人订阅未签协议锁定：不可添加主人以外的白名单"
                                    : "留空则群聊只回复主人；可追加如 123456, 789012"
                                }
                              />
                            </div>

                            {ownerOnlyLocked ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/55 bg-muted/35 px-2.5 py-1.5 text-[10.5px] text-muted-foreground">
                                <span className="min-w-0 flex-1 leading-relaxed">
                                  {groupCompliance?.isGooglePersonalSubscription
                                    ? `当前群聊复用 ${groupCompliance.effectiveProvider} 个人订阅，免签仅回复主人；非白名单群友 @ 触发 0 Token 俏皮婉拒。`
                                    : `当前群聊复用 ${groupCompliance?.effectiveProvider} 个人订阅且未签协议，仅回复主人；配置 API 引擎或签协议可加他人。`}
                                </span>
                                <div className="flex shrink-0 items-center gap-1">
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    render={<Link to="/settings/memory" />}
                                  >
                                    API 引擎
                                  </Button>
                                  {!groupCompliance?.isGooglePersonalSubscription ? (
                                    <Button
                                      size="xs"
                                      variant="ghost-muted"
                                      render={
                                        <Link
                                          to="/settings/providers"
                                          hash="subscription-risk-waiver"
                                        />
                                      }
                                    >
                                      签协议
                                    </Button>
                                  ) : null}
                                </div>
                              </div>
                            ) : (
                              <p className="text-[10px] leading-relaxed text-muted-foreground">
                                非白名单群友普通发言静默记录不打扰，主动 @ 将零 Token
                                回复俏皮婉拒文案（可在下方高级区自定义）。
                              </p>
                            )}
                          </div>
                        ) : (
                          <p className="text-[10.5px] text-muted-foreground">
                            授权群内所有非黑名单成员均可按触发模式互动，仍受防注入沙箱与频控保护。
                          </p>
                        )}
                      </div>

                      {/* 3. Quiet Hours Compact Row */}
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-border/55 bg-background/55 px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-foreground">
                            群聊夜间静音（{governance.atmosphere.quietStart}–
                            {governance.atmosphere.quietEnd}）
                          </div>
                          <div className="text-[10.5px] text-muted-foreground">
                            仅抑制群聊打扰，永不阻塞主人私聊
                          </div>
                        </div>
                        <Switch
                          size="sm"
                          aria-label="群聊夜间静音"
                          checked={governance.atmosphere.quietHoursEnabled}
                          onCheckedChange={(checked) =>
                            void persistGovernancePatch((prev) => ({
                              ...prev,
                              atmosphere: { ...prev.atmosphere, quietHoursEnabled: checked },
                            }))
                          }
                        />
                      </div>

                      {/* 4. Collapsible Advanced Pacing, Custom Refusal Copy & Anti-Loop Blacklist */}
                      <div className="mt-auto rounded-xl border border-border/55 bg-background/45">
                        <button
                          type="button"
                          onClick={() => setAdvancedPacingOpen((prev) => !prev)}
                          aria-expanded={advancedPacingOpen}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-background/70 rounded-xl"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <SlidersHorizontalIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="text-[11.5px] font-medium text-foreground">
                              高级节奏与风控微调
                            </span>
                            <span className="truncate font-mono text-[10px] text-muted-foreground">
                              冷却 {Math.round(governance.pacing.cooldownMs / 1000)}s · 过期{" "}
                              {governance.atmosphere.staleCancelThreshold} 条
                              {nonAllowedTemplateCount > 0
                                ? ` · 婉拒 ${nonAllowedTemplateCount} 条`
                                : ""}
                              {blacklistCount > 0 ? ` · 黑名单 ${blacklistCount}` : ""}
                            </span>
                          </div>
                          <ChevronDownIcon
                            className={cn(
                              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
                              advancedPacingOpen && "rotate-180",
                            )}
                          />
                        </button>

                        <ContinuityDisclosure open={advancedPacingOpen}>
                          <div className="space-y-2.5 border-t border-border/50 px-3 pb-3 pt-2.5">
                            <div className="grid grid-cols-2 gap-2.5">
                              <div className="space-y-1">
                                <label className="text-[10.5px] text-muted-foreground">
                                  群发言冷却（秒）
                                </label>
                                <Input
                                  type="number"
                                  min={5}
                                  max={300}
                                  className="h-8 font-mono text-xs"
                                  value={Math.round(governance.pacing.cooldownMs / 1000)}
                                  onChange={(e) =>
                                    setGovernance((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            pacing: {
                                              ...prev.pacing,
                                              cooldownMs:
                                                Math.max(5, Number(e.target.value) || 15) * 1000,
                                            },
                                          }
                                        : prev,
                                    )
                                  }
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-[10.5px] text-muted-foreground">
                                  Stale-Cancel 过期条数
                                </label>
                                <Input
                                  type="number"
                                  min={1}
                                  max={15}
                                  className="h-8 font-mono text-xs"
                                  value={governance.atmosphere.staleCancelThreshold}
                                  onChange={(e) =>
                                    setGovernance((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            atmosphere: {
                                              ...prev.atmosphere,
                                              staleCancelThreshold: Math.max(
                                                1,
                                                Number(e.target.value) || 3,
                                              ),
                                            },
                                          }
                                        : prev,
                                    )
                                  }
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-[10.5px] text-muted-foreground">
                                  低频接茬概率（0–30%）
                                </label>
                                <Input
                                  type="number"
                                  min={0}
                                  max={30}
                                  step={1}
                                  disabled={
                                    governance.pacing.triggerMode !== "at_keywords_and_chime"
                                  }
                                  className="h-8 font-mono text-xs"
                                  value={Math.round(
                                    (governance.pacing.randomChimeProbability ?? 0) * 100,
                                  )}
                                  onChange={(e) => {
                                    const rawPct = Number(e.target.value);
                                    const clampedPct = Number.isFinite(rawPct)
                                      ? Math.max(0, Math.min(30, rawPct))
                                      : 0;
                                    setGovernance((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            pacing: {
                                              ...prev.pacing,
                                              randomChimeProbability: clampedPct / 100,
                                            },
                                          }
                                        : prev,
                                    );
                                  }}
                                />
                              </div>
                              <div className="space-y-1">
                                <label className="text-[10.5px] text-muted-foreground">
                                  表情包触发概率（0–100%）
                                </label>
                                <Input
                                  type="number"
                                  min={0}
                                  max={100}
                                  step={5}
                                  disabled={!governance.features.enableStickerReply}
                                  className="h-8 font-mono text-xs"
                                  value={Math.round(
                                    (governance.features.stickerReplyProbability ?? 0.45) * 100,
                                  )}
                                  onChange={(e) => {
                                    const rawPct = Number(e.target.value);
                                    const clampedPct = Number.isFinite(rawPct)
                                      ? Math.max(0, Math.min(100, rawPct))
                                      : 0;
                                    setGovernance((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            features: {
                                              ...prev.features,
                                              stickerReplyProbability: clampedPct / 100,
                                            },
                                          }
                                        : prev,
                                    );
                                  }}
                                />
                              </div>
                            </div>

                            <div className="space-y-1">
                              <label className="text-[10.5px] text-muted-foreground">
                                非白名单触发时的自定义俏皮婉拒文案（每行一条轮换；留空用内置，0
                                Token）
                              </label>
                              <Textarea
                                rows={2}
                                className="min-h-12 text-xs leading-relaxed"
                                value={nonAllowedRepliesText}
                                onChange={(e) => setNonAllowedRepliesText(e.target.value)}
                                placeholder="例如：略略略，才不想理你呢～&#10;哼，主人没把你写进小本本，本喵先装作没看见～"
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="text-[10.5px] text-muted-foreground">
                                机器人防互回黑名单（逗号分隔 QQ 号）
                              </label>
                              <Input
                                className="h-8 font-mono text-xs"
                                value={botBlacklistText}
                                onChange={(e) => setBotBlacklistText(e.target.value)}
                                placeholder="例如：2854196310"
                              />
                            </div>
                          </div>
                        </ContinuityDisclosure>
                      </div>
                    </>
                  );
                })()}
              </div>

              {/* Right Column: Humanize Features + Live Capabilities & NeroNet Actions */}
              <div className="pmx-step-card flex h-full flex-col gap-3 rounded-2xl p-4">
                <div className="text-xs font-semibold text-foreground">拟人化行为开关</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(
                    [
                      ["enableMarkdownClean", "QQ 去 Markdown 清洗", "去除 ** / ### 保持自然口语"],
                      ["enableMultiSegment", "自然短句分段发送", "带打字节奏避免整墙刷屏"],
                      ["enableTypingIndicator", "私聊「对方正在输入」", "建连支持时自动显示"],
                      ["enableMarkRead", "自动上报消息已读", "降低机器感"],
                      ["enableEmojiReaction", "群消息贴表情回应", "内置 NeroNet 自动适配"],
                      ["enableStickerReply", "按语境发表情包", "按情绪 O(1) 零污染选图 · 严守隔离"],
                      ["enablePokeReply", "戳一戳轻互动回戳", "受每 2 分钟 1 次频控保护"],
                    ] as const
                  ).map(([key, label, hint]) => (
                    <div
                      key={key}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/60 px-2.5 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[11.5px] font-medium text-foreground">
                          {label}
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground">{hint}</div>
                      </div>
                      <Switch
                        size="sm"
                        aria-label={label}
                        checked={governance.features[key]}
                        onCheckedChange={(checked) =>
                          void persistGovernancePatch((prev) => ({
                            ...prev,
                            features: { ...prev.features, [key]: checked },
                          }))
                        }
                      />
                    </div>
                  ))}
                </div>

                {/* Live OneBot Capabilities + NeroNet Actions Sync */}
                <div className="rounded-lg border border-border/60 bg-background/60 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11.5px] font-semibold text-foreground">
                      OneBot 实时能力灯 & NeroNet 动作开关
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => void loadCapabilitiesOnly()}
                    >
                      <RefreshCwIcon className="size-3" />
                      重探能力
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ["群列表", caps?.live.supports.groupList],
                        ["群公告", caps?.live.supports.groupNotice],
                        ["表情回应", caps?.live.supports.reaction],
                        ["输入态", caps?.live.supports.inputStatus],
                        ["已读", caps?.live.supports.markRead],
                        ["戳一戳", caps?.live.supports.poke],
                        ["精华消息", caps?.live.supports.essence],
                        ["收藏表情", caps?.live.supports.customFace],
                      ] as const
                    ).map(([label, ok]) => (
                      <Badge
                        key={label}
                        size="sm"
                        variant={wsConnected && ok ? "success" : "outline"}
                      >
                        {label}
                      </Badge>
                    ))}
                  </div>
                  {caps?.neronetActions ? (
                    <div className="space-y-1.5 border-t border-border/50 pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground">
                        <span>
                          原生策略：
                          <code className="font-mono text-foreground">
                            {(caps.neronetActions.profiles ?? []).join(", ") || "默认基础动作"}
                          </code>
                          {(caps.neronetActions.extraActions?.length ?? 0) > 0
                            ? ` + ${caps.neronetActions.extraActions!.length} 项扩展动作`
                            : ""}
                        </span>
                        <Badge
                          size="sm"
                          variant={
                            caps.neronetActions.legacyFormatDetected
                              ? "warning"
                              : caps.neronetActions.livePolicySynced === true
                                ? "success"
                                : "outline"
                          }
                        >
                          {caps.neronetActions.legacyFormatDetected
                            ? "待迁移旧格式"
                            : caps.neronetActions.livePolicySynced === true
                              ? "面板已实机同步"
                              : caps.neronetActions.needsRestart
                                ? "已落盘 · 待重启生效"
                                : "原生 Schema 就绪"}
                        </Badge>
                      </div>
                      {(
                        [
                          ["group-notice", "group-notice", "原生群公告发布/管理"],
                          ["file-ops", "file-ops", "私聊/群文件收发 (group-files)"],
                          ["message-extended", "message-extended", "戳一戳/表情回应/转发解析"],
                          ["friend-ops", "friend-ops", "入群与好友请求审批 (requests)"],
                          ["group-admin", "group-admin", "仅主人授权群管 (group-admin)"],
                        ] as const
                      ).map(([key, codeLabel, desc]) => (
                        <div
                          key={key}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <span className="text-2xs text-muted-foreground">
                            NeroNet <code className="font-mono">{codeLabel}</code>（{desc}）
                          </span>
                          <Switch
                            size="sm"
                            aria-label={`NeroNet ${key}`}
                            checked={caps.neronetActions.categories[key] === true}
                            disabled={busyKey !== null}
                            onCheckedChange={(v) => void handleToggleNeroNetCategory(key, v)}
                          />
                        </div>
                      ))}
                      <div className="flex items-center justify-between gap-2 pt-1 text-2xs text-destructive/90">
                        <span className="inline-flex items-center gap-1">
                          <LockIcon className="size-3" />
                          <code>web-credentials</code> 已永久硬锁禁止开启（防泄露 QQ Cookie）
                        </span>
                        {caps.neronetActions.needsRestart && onRestartRuntime ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="warning-outline"
                            onClick={() => void onRestartRuntime()}
                          >
                            重启生效
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {/* Bottom Row: Group Notice Publisher + Circuit Breaker */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="space-y-2.5 rounded-xl border border-border/60 bg-background/45 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <MegaphoneIcon className="size-3.5 text-primary" />
                  授权群公告发布与单群进度授权
                </span>
                <Select
                  value={selectedGroupId || "__none__"}
                  onValueChange={(next) => {
                    if (typeof next !== "string") return;
                    setSelectedGroupId(next === "__none__" ? "" : next);
                  }}
                >
                  <SelectTrigger
                    size="compact"
                    aria-label="选择授权群号"
                    className="w-auto min-w-32 font-mono text-xs"
                  >
                    <SelectValue>
                      {selectedGroupId ? `群 ${selectedGroupId}` : "请先添加授权群号"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {authorizedGroups.length === 0 ? (
                      <SelectItem value="__none__" disabled>
                        请先添加授权群号
                      </SelectItem>
                    ) : (
                      authorizedGroups.map((gid) => (
                        <SelectItem key={gid} value={gid}>
                          群 {gid}
                        </SelectItem>
                      ))
                    )}
                  </SelectPopup>
                </Select>
              </div>
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/55 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-[11.5px] font-medium text-foreground">
                    允许本群查询脱敏公开进度（默认关闭）
                  </div>
                  <div className="text-[10.5px] leading-relaxed text-muted-foreground">
                    仅返回主人主动发布的脱敏条目，绝不暴露工作区路径、代码或私聊内容
                  </div>
                </div>
                <Switch
                  size="sm"
                  aria-label="允许本群查询脱敏公开进度"
                  checked={groupAllowProgress}
                  disabled={!selectedGroupId}
                  onCheckedChange={(checked) => void handleToggleGroupProgressOptIn(checked)}
                />
              </div>
              <div className="space-y-2">
                <Textarea
                  rows={2}
                  value={groupNoticeText}
                  onChange={(e) => setGroupNoticeText(e.target.value)}
                  placeholder="输入纯文本群公告内容（未开 group-notice 时自动降级为【群公告】消息）"
                  className="min-h-16 w-full resize-y text-xs leading-relaxed"
                />
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="xs"
                    disabled={!selectedGroupId || !groupNoticeText.trim() || busyKey !== null}
                    onClick={() => void handlePublishGroupNotice()}
                  >
                    发布公告
                  </Button>
                </div>
              </div>
            </div>

            <div className="flex flex-col justify-between gap-2.5 rounded-xl border border-border/60 bg-background/45 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  {breaker?.open ? (
                    <ShieldAlertIcon className="size-3.5 text-destructive" />
                  ) : (
                    <ShieldCheckIcon className="size-3.5 text-success" />
                  )}
                  反风控频控与 30 分钟熔断器
                </span>
                <Badge variant={breaker?.open ? "destructive" : "success"} size="sm">
                  {breaker?.open ? "已熔断暂停" : "运行正常"}
                </Badge>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                单群上限：消息 4 次/分 · 表情回应 2 次/分 · 戳一戳 1 次/2分 · 表情包 1
                次/3分；连续发信失败 3 次自动熔断 30 分钟保护账号。
              </p>
              <div className="flex items-center justify-between border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                <span>
                  连续错误计数：
                  <strong className="font-mono text-foreground">
                    {breaker?.consecutiveErrors ?? 0}
                  </strong>
                  {breaker?.lastError ? ` · 最近：${breaker.lastError}` : ""}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busyKey !== null}
                  onClick={() => void handleResetBreaker()}
                >
                  <RotateCcwIcon className="size-3" />
                  手动复位
                </Button>
              </div>
            </div>
          </div>
        </div>
      ),
    },
    {
      id: "group-live-feed",
      label: "群聊实况",
      ...(authorizedGroups.length > 0 ? { badge: `${authorizedGroups.length} 群` } : {}),
      content: <QqGroupLiveMonitorView daemonRequestJson={daemonRequestJson} />,
    },
    {
      id: "neronet-pack",
      label: "NeroNet 装配插件",
      badge: neronetPack
        ? `${neronetPack.plugins.filter((p) => p.enabled).length}/${neronetPack.plugins.length}`
        : "离线",
      content: (
        <div className="space-y-4">
          {/* Top Overview & Sync Action Bar */}
          <div className="pmx-continuity-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/60 bg-background/50 p-3.5">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-foreground">
                <PackageCheckIcon className="size-4 text-primary" />
                <span>Prismux 二改内置版 NeroNet 插件装配与重构面板</span>
                <Badge variant="outline" size="sm">
                  随 @prismux/plugin-qq 本地离线分发
                </Badge>
                {neronetPack ? (
                  <Badge variant={neronetPack.overlayInjected ? "success" : "outline"} size="sm">
                    {neronetPack.overlayInjected ? "重构面板已同步" : "等待装配同步"}
                  </Badge>
                ) : null}
              </div>
              <p className="text-2xs text-muted-foreground">
                统一内置整合 NapCat / SnowLuma / Lagrange 与社区精华能力插件，以及整站重构版 NeroNet
                WebUI 面板，零外网拉取外部插件依赖。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="xs"
                disabled={busyKey !== null}
                onClick={() => void handleDeployNeroNetPack()}
              >
                <RefreshCwIcon
                  className={busyKey === "nn-pack-deploy" ? "size-3 animate-spin" : "size-3"}
                />
                立即同步装配到 NeroNet
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busyKey !== null}
                onClick={() => void handleCleanupLegacyNeroNet()}
              >
                <Trash2Icon className="size-3" />
                清理旧版缓存与残留资源
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                disabled={busyKey !== null}
                onClick={() => void handleRestoreNeroNetPanel()}
              >
                <Undo2Icon className="size-3" />
                还原原版面板
              </Button>
            </div>
          </div>

          {/* Panel Position & Action Policy Binding Strip */}
          {neronetPack ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-background/45 p-3 lg:col-span-7">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <LayersIcon className="size-3.5 text-primary" />
                    <span>NeroNet 面板中 Prismux 扩展条显示位置</span>
                  </div>
                  <p className="text-2xs text-muted-foreground">
                    切换后立即写入 <code className="font-mono">prismux-pack-state.json</code>，刷新
                    NeroNet 控制台即刻生效。
                  </p>
                </div>
                <ContinuityPillGroup
                  ariaLabel="NeroNet 面板显示位置"
                  size="sm"
                  value={neronetPack.panelPosition}
                  onChange={(pos) =>
                    void handleUpdateNeroNetPackConfig(
                      { panelPosition: pos, autoDeploy: true },
                      `已将 NeroNet 扩展条切换至「${pos === "top" ? "顶部栏" : pos === "sidebar" ? "侧边栏" : "底部抽屉"}」`,
                    )
                  }
                  options={[
                    { id: "top", label: "顶部栏" },
                    { id: "sidebar", label: "右侧边栏" },
                    { id: "bottom", label: "底部抽屉" },
                  ]}
                />
              </div>

              <div className="flex flex-col justify-between gap-2 rounded-xl border border-border/60 bg-background/45 p-3 lg:col-span-5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    启停插件自动联动同步 <code className="font-mono">neronet-actions.json</code>
                  </span>
                  <Switch
                    size="sm"
                    aria-label="自动联动同步 neronet-actions.json"
                    checked={neronetPack.autoSyncActions}
                    disabled={busyKey !== null}
                    onCheckedChange={(checked) =>
                      void handleUpdateNeroNetPackConfig(
                        { autoSyncActions: checked, autoDeploy: false },
                        checked ? "已开启插件策略联动同步" : "已暂停自动联动同步",
                      )
                    }
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1.5 text-2xs text-muted-foreground">
                  <span>
                    当前目标 profiles：
                    <code className="font-mono text-foreground">
                      {neronetPack.computedActionPolicy.profiles.join(", ") || "默认"}
                    </code>
                    {neronetPack.computedActionPolicy.extraActions.length > 0
                      ? ` · extraActions ${neronetPack.computedActionPolicy.extraActions.length} 项`
                      : ""}
                  </span>
                  {caps?.neronetActions.needsRestart && onRestartRuntime ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="warning-outline"
                      onClick={() => void onRestartRuntime()}
                    >
                      重启 NeroNet 生效
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {lastCleanupReport ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/35 bg-primary/6 px-3.5 py-2 text-xs text-foreground">
              <span>{lastCleanupReport.message}</span>
              <span className="font-mono text-2xs text-muted-foreground">
                已物理保护账号绑定与核心配置
              </span>
            </div>
          ) : null}

          {/* Ordered Built-In Adapted Plugins List */}
          {neronetPack ? (
            <div className="space-y-2">
              {neronetPack.plugins.map((plugin, idx) => (
                <div
                  key={plugin.id}
                  className={cn(
                    "pmx-continuity-card flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5",
                    plugin.enabled
                      ? "border-border/65 bg-background/60"
                      : "border-border/45 bg-background/30 opacity-75",
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-2xs font-semibold text-primary">
                        #{idx + 1}
                      </span>
                      <span className="text-xs font-semibold text-foreground">{plugin.name}</span>
                      <Badge variant="outline" size="sm">
                        {plugin.ecosystemOrigin}
                      </Badge>
                      {plugin.linkedProfiles.map((prof) => (
                        <Badge key={prof} variant="info" size="sm">
                          {prof}
                        </Badge>
                      ))}
                      {plugin.linkedExtraActions.length > 0 ? (
                        <Badge variant="outline" size="sm">
                          +{plugin.linkedExtraActions.length} actions
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-2xs leading-relaxed text-muted-foreground">
                      {plugin.description}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={`上移 ${plugin.name}`}
                      disabled={busyKey !== null || idx === 0}
                      onClick={() =>
                        void handleUpdateNeroNetPackConfig(
                          { move: { id: plugin.id, direction: "up" }, autoDeploy: true },
                          `已上移「${plugin.shortName}」并同步装配`,
                        )
                      }
                    >
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={`下移 ${plugin.name}`}
                      disabled={busyKey !== null || idx === neronetPack.plugins.length - 1}
                      onClick={() =>
                        void handleUpdateNeroNetPackConfig(
                          { move: { id: plugin.id, direction: "down" }, autoDeploy: true },
                          `已下移「${plugin.shortName}」并同步装配`,
                        )
                      }
                    >
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <Switch
                      size="sm"
                      aria-label={`开关 ${plugin.name}`}
                      checked={plugin.enabled}
                      disabled={busyKey !== null}
                      onCheckedChange={(checked) =>
                        void handleUpdateNeroNetPackConfig(
                          { pluginToggle: { id: plugin.id, enabled: checked }, autoDeploy: true },
                          `${checked ? "已启用" : "已停用"}「${plugin.shortName}」并同步到 NeroNet`,
                        )
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="flex min-h-24 items-center justify-center rounded-xl border border-dashed border-border/60 bg-background/30 text-xs text-muted-foreground">
              正在加载随 @prismux/plugin-qq 本地分发的 NeroNet 装配插件清单…
            </div>
          )}

          {/* Compliance & License Retention Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/40 px-3 py-2 text-2xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LockIcon className="size-3 text-destructive/85" />
              <span>
                {neronetPack?.licensePreservationNote ??
                  "完整保留 NeroNet 原始 LICENSE、EULA.md 与 Required Notice: Copyright 2026 NeroNet 项目组，严禁开启高危 web-credentials。"}
              </span>
            </span>
            {neronetPack?.lastDeployedAt ? (
              <span className="font-mono text-2xs">
                最近装配：
                {new Date(neronetPack.lastDeployedAt).toLocaleString("zh-CN", { hour12: false })}
              </span>
            ) : null}
          </div>
        </div>
      ),
    },
    {
      id: "stickers",
      label: "表情包工坊",
      badge: stickers.length,
      content: (
        <div className="space-y-4">
          {/* 4-Way Convenient Import Strip */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            {/* Drag & Drop + Ctrl+V Paste + File Picker */}
            <div
              tabIndex={0}
              onDragOver={(e) => e.preventDefault()}
              onDrop={handleStickerDrop}
              onPaste={handleStickerPaste}
              className="pmx-continuity-card flex flex-col justify-between gap-3 rounded-xl border-2 border-dashed border-border/80 bg-background/45 p-3.5 outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring lg:col-span-7"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <ImagePlusIcon className="size-4 text-primary" />
                  <span>拖拽图片、选文件或聚焦此处直接 Ctrl + V 粘贴入库</span>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      void uploadFilesList(e.target.files, "upload");
                      e.target.value = "";
                    }
                  }}
                />
                <Button
                  type="button"
                  size="xs"
                  disabled={busyKey !== null}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <UploadIcon className="size-3" />
                  选择图片
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span>默认情绪：</span>
                <Select
                  value={stickerUploadEmotion}
                  onValueChange={(next) => {
                    if (typeof next === "string") setStickerUploadEmotion(next);
                  }}
                >
                  <SelectTrigger
                    size="compact"
                    aria-label="导入默认情绪"
                    className="w-auto min-w-28"
                  >
                    <SelectValue>
                      {STICKER_EMOTION_LABELS[stickerUploadEmotion]
                        ? `${STICKER_EMOTION_LABELS[stickerUploadEmotion]} (${stickerUploadEmotion})`
                        : stickerUploadEmotion}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {Object.entries(STICKER_EMOTION_LABELS).map(([k, label]) => (
                      <SelectItem key={k} value={k}>
                        {label} ({k})
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <span>可见域：</span>
                <Select
                  value={stickerUploadScope}
                  onValueChange={(next) => {
                    if (typeof next === "string") setStickerUploadScope(next);
                  }}
                >
                  <SelectTrigger size="compact" aria-label="导入可见域" className="w-auto min-w-32">
                    <SelectValue>
                      {stickerUploadScope === "global"
                        ? "全局可用 (global)"
                        : stickerUploadScope === "private_only"
                          ? "仅主人私聊 (private_only)"
                          : stickerUploadScope.startsWith("group:")
                            ? `仅群 ${stickerUploadScope.slice("group:".length)}`
                            : stickerUploadScope}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="global">全局可用 (global)</SelectItem>
                    <SelectItem value="private_only">仅主人私聊 (private_only)</SelectItem>
                    {authorizedGroups.map((gid) => (
                      <SelectItem key={gid} value={`group:${gid}`}>
                        仅群 {gid}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <span className="ml-auto text-[10.5px]">SHA-256 自动去重 · 单张 ≤ 2 MB</span>
              </div>
            </div>

            {/* Folder Scan + QQ Favorites Sync + Agent Visual Tagging Prompt */}
            <div className="flex flex-col justify-between gap-2.5 rounded-xl border border-border/60 bg-background/45 p-3.5 lg:col-span-5">
              <div className="flex gap-2">
                <Input
                  value={stickerFolderPath}
                  onChange={(e) => setStickerFolderPath(e.target.value)}
                  placeholder="本地表情包文件夹（按子目录名自动标情绪）"
                  className="min-w-0 flex-1 text-xs"
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busyKey !== null}
                  onClick={() => void handleScanStickerFolder()}
                >
                  <FolderSearchIcon className="size-3" />
                  扫描导入
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!wsConnected || busyKey !== null}
                  onClick={() => void handleSyncQqFavorites()}
                >
                  <RefreshCwIcon className="size-3" />
                  只读同步 QQ 收藏表情
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busyKey !== null}
                  onClick={() => {
                    void handleGeneratePrompt("sticker_tagging").then(async () => {
                      toastManager.add({
                        type: "info",
                        title: "已生成表情包批量视觉打标提示词",
                        description: "请切换到「可选增强与社区部署」查看或复制。",
                      });
                    });
                  }}
                >
                  <WandSparklesIcon className="size-3" />
                  生成 Agent 批量打标提示词
                </Button>
              </div>
            </div>
          </div>

          {/* Filter Bar + Batch Tag Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={stickerEmotionFilter === "all" ? "default" : "outline"}
                onClick={() => setStickerEmotionFilter("all")}
              >
                全部 ({stickers.length})
              </Button>
              {Object.entries(STICKER_EMOTION_LABELS).map(([key, label]) => (
                <Button
                  key={key}
                  type="button"
                  size="xs"
                  variant={stickerEmotionFilter === key ? "default" : "ghost-muted"}
                  onClick={() => setStickerEmotionFilter(key)}
                >
                  {label}
                </Button>
              ))}
            </div>
            <Input
              value={stickerSearch}
              onChange={(e) => setStickerSearch(e.target.value)}
              placeholder="搜索场景/画面/角色…"
              className="w-44 text-xs"
            />
          </div>

          <ContinuityDisclosure open={selectedStickerIds.length > 0}>
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/40 bg-primary/8 px-3 py-2 text-xs">
              <span className="font-medium text-foreground">
                已选中 {selectedStickerIds.length} 张表情包：
              </span>
              <Select
                value={batchEmotion}
                onValueChange={(next) => {
                  if (typeof next === "string") setBatchEmotion(next);
                }}
              >
                <SelectTrigger size="compact" aria-label="批量情绪标签" className="w-auto min-w-24">
                  <SelectValue>{STICKER_EMOTION_LABELS[batchEmotion] ?? batchEmotion}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {Object.entries(STICKER_EMOTION_LABELS).map(([k, label]) => (
                    <SelectItem key={k} value={k}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Select
                value={batchScope}
                onValueChange={(next) => {
                  if (typeof next === "string") setBatchScope(next);
                }}
              >
                <SelectTrigger size="compact" aria-label="批量可见域" className="w-auto min-w-24">
                  <SelectValue>
                    {batchScope === "global"
                      ? "全局"
                      : batchScope === "private_only"
                        ? "仅私聊"
                        : batchScope.startsWith("group:")
                          ? `仅群 ${batchScope.slice("group:".length)}`
                          : batchScope}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="global">全局</SelectItem>
                  <SelectItem value="private_only">仅私聊</SelectItem>
                  {authorizedGroups.map((gid) => (
                    <SelectItem key={gid} value={`group:${gid}`}>
                      仅群 {gid}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button type="button" size="xs" onClick={() => void handleBatchUpdateTags()}>
                批量应用标签
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                onClick={() => setSelectedStickerIds([])}
              >
                取消选择
              </Button>
            </div>
          </ContinuityDisclosure>

          {/* Inline Detailed Tag Editor */}
          <ContinuityDisclosure open={editingSticker !== null}>
            {editingSticker ? (
              <div className="space-y-2.5 rounded-xl border border-primary/45 bg-card/85 p-3.5">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <TagIcon className="size-3.5 text-primary" />
                    编辑表情包详细标签（{editingSticker.id}）
                  </span>
                  <div className="flex gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => setEditingSticker(null)}
                    >
                      取消
                    </Button>
                    <Button type="button" size="xs" onClick={() => void handleSaveStickerEdit()}>
                      <SaveIcon className="size-3" />
                      保存标签
                    </Button>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1">
                    <label className="text-[11px] text-muted-foreground">主情绪（12 选 1）</label>
                    <Select
                      value={editingSticker.emotion}
                      onValueChange={(next) => {
                        if (typeof next === "string") {
                          setEditingSticker({ ...editingSticker, emotion: next });
                        }
                      }}
                    >
                      <SelectTrigger size="sm" aria-label="编辑主情绪" className="w-full text-xs">
                        <SelectValue>
                          {STICKER_EMOTION_LABELS[editingSticker.emotion]
                            ? `${STICKER_EMOTION_LABELS[editingSticker.emotion]} (${editingSticker.emotion})`
                            : editingSticker.emotion}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {Object.entries(STICKER_EMOTION_LABELS).map(([k, label]) => (
                          <SelectItem key={k} value={k}>
                            {label} ({k})
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-muted-foreground">
                      触发语境词（逗号分隔）
                    </label>
                    <Input
                      value={editScenesText}
                      onChange={(e) => setEditScenesText(e.target.value)}
                      placeholder="夸奖, 晚安, 修好Bug"
                      className="text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-muted-foreground">作用域物理隔离</label>
                    <Select
                      value={editingSticker.scope}
                      onValueChange={(next) => {
                        if (typeof next === "string") {
                          setEditingSticker({ ...editingSticker, scope: next });
                        }
                      }}
                    >
                      <SelectTrigger size="sm" aria-label="编辑作用域" className="w-full text-xs">
                        <SelectValue>
                          {editingSticker.scope === "global"
                            ? "全局可用 (global)"
                            : editingSticker.scope === "private_only"
                              ? "仅主人私聊 (private_only)"
                              : editingSticker.scope.startsWith("group:")
                                ? `仅群 ${editingSticker.scope.slice("group:".length)}`
                                : editingSticker.scope}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        <SelectItem value="global">全局可用 (global)</SelectItem>
                        <SelectItem value="private_only">仅主人私聊 (private_only)</SelectItem>
                        {authorizedGroups.map((gid) => (
                          <SelectItem key={gid} value={`group:${gid}`}>
                            仅群 {gid}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <label className="text-[11px] text-muted-foreground">
                      单行画面描述（供模型精准挑选，自动防注入清洗）
                    </label>
                    <Input
                      value={editingSticker.caption}
                      onChange={(e) =>
                        setEditingSticker({ ...editingSticker, caption: e.target.value })
                      }
                      placeholder="例如：猫猫竖起大拇指比赞"
                      className="text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-muted-foreground">角色名（可选）</label>
                    <Input
                      value={editingSticker.character}
                      onChange={(e) =>
                        setEditingSticker({ ...editingSticker, character: e.target.value })
                      }
                      placeholder="例如：兰度若"
                      className="text-xs"
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </ContinuityDisclosure>

          {/* Sticker Thumbnail Grid */}
          {visibleStickers.length === 0 ? (
            <div className="flex min-h-24 items-center justify-center rounded-xl border border-dashed border-border/60 bg-background/30 text-xs text-muted-foreground">
              暂无匹配的表情包。试试拖拽图片、按 Ctrl + V 粘贴或扫描本地表情目录！
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
              {visibleStickers.map((stk) => {
                const selected = selectedStickerIds.includes(stk.id);
                return (
                  <div
                    key={stk.id}
                    className={cn(
                      "pmx-continuity-card group flex flex-col gap-1.5 rounded-xl border p-2",
                      selected
                        ? "border-primary/70 bg-primary/8"
                        : "border-border/60 bg-background/55 hover:border-border",
                    )}
                  >
                    <div className="relative flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-muted/40">
                      {stk.previewDataUrl ? (
                        <img
                          src={stk.previewDataUrl}
                          alt={stk.caption || stk.fileName}
                          className="size-full object-contain"
                          loading="lazy"
                        />
                      ) : (
                        <ImagePlusIcon className="size-6 text-muted-foreground/50" />
                      )}
                      <Checkbox
                        aria-label={`选择表情包 ${stk.id}`}
                        checked={selected}
                        onCheckedChange={(checked) =>
                          setSelectedStickerIds((prev) =>
                            checked
                              ? prev.includes(stk.id)
                                ? prev
                                : [...prev, stk.id]
                              : prev.filter((item) => item !== stk.id),
                          )
                        }
                        className="absolute top-1.5 left-1.5 cursor-pointer"
                      />
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <Badge variant="outline" size="sm" className="text-[10px]">
                        {STICKER_EMOTION_LABELS[stk.emotion] ?? stk.emotion}
                      </Badge>
                      <span className="truncate text-[10px] text-muted-foreground">
                        {stk.scope === "global"
                          ? "全局"
                          : stk.scope === "private_only"
                            ? "仅私聊"
                            : stk.scope}
                      </span>
                    </div>
                    <div className="truncate text-[11px] font-medium text-foreground">
                      {stk.caption || stk.fileName}
                    </div>
                    {stk.scenes.length > 0 ? (
                      <div className="truncate text-[10px] text-muted-foreground">
                        {stk.scenes.join(" · ")}
                      </div>
                    ) : null}
                    <div className="mt-auto flex items-center justify-between pt-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        onClick={() => {
                          setEditingSticker(stk);
                          setEditScenesText(stk.scenes.join(", "));
                        }}
                      >
                        <TagIcon className="size-3" />
                        标签
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-destructive"
                        aria-label="删除表情包"
                        onClick={() => void handleDeleteSticker(stk.id)}
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ),
    },
    {
      id: "tts",
      label: "语音与 TTS",
      badge: ttsModeBadge,
      content: (
        <QqTtsStudioTab
          daemonRequestJson={daemonRequestJson}
          hardware={hardware}
          hardwareBusy={busyKey === "hw-probe"}
          onProbeHardware={handleProbeHardware}
          onGenerateLocalTtsPrompt={(modelId) => handleGeneratePrompt("tts_deploy", modelId)}
          onModeSummaryChange={setTtsModeSummary}
        />
      ),
    },
    {
      id: "extensions",
      label: "可选增强与社区部署",
      badge: "辅助提示词",
      content: (
        <div className="space-y-4">
          {/* Redirect Card to Dedicated Voice & TTS Tab */}
          <div className="pmx-continuity-card flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/35 bg-primary/5 p-3.5">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <Volume2Icon className="size-4 text-primary" />
                <span>可选语音（TTS）已升级至独立「语音与 TTS」工作台</span>
                <Badge variant="success" size="sm">
                  推荐免费 Fish Audio s3-pro-free
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground">
                支持免费云端 Fish Audio（曼波 / 影视解说等热门音色在线检索试听）、通用协议 + Key
                与本机显存部署，群聊私聊等价可用。
              </p>
            </div>
            <Button type="button" size="xs" onClick={() => setActiveStudioTab("tts")}>
              前往语音与 TTS 配置
              <ArrowRightIcon className="size-3" />
            </Button>
          </div>

          {/* 3 One-Click Personalized Agent Deploy Prompts */}
          <div className="space-y-3 rounded-xl border border-border/60 bg-background/45 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <WandSparklesIcon className="size-3.5 text-primary" />
                  <span>
                    一键复制 Agent 辅助部署提示词（固定落盘至 ~/.prismux/plugin-data/qq/）
                  </span>
                </div>
                <p className="text-2xs text-muted-foreground">
                  已全面统一使用「Prismux 二改内置版
                  NeroNet（含改造插件集与重构面板）」，此处提供可选
                  TTS、社区人设审计与表情包批量打标提示词。
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  ["tts_deploy", "1. 部署本机可选 TTS"],
                  ["community_plugins", "2. 社区插件与人设安全审计"],
                  ["sticker_tagging", "3. 表情包视觉批量打标"],
                ] as const
              ).map(([scenario, label]) => (
                <Button
                  key={scenario}
                  type="button"
                  size="sm"
                  variant={activePrompt?.scenario === scenario ? "default" : "outline"}
                  disabled={busyKey !== null}
                  onClick={() => void handleGeneratePrompt(scenario)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
        </div>
      ),
    },
  ];

  return (
    <section data-testid="qq-anthropomorphism-studio" className="pmx-step-card rounded-2xl p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <SparklesIcon className="size-4 text-primary" />
            <span>QQBOT 拟人化治理、表情包工坊与可选语音中心</span>
          </div>
          <p className="text-xs text-muted-foreground">
            统一管理群聊防注入沙箱与拟人节奏、二改内置版 NeroNet 装配插件与重构面板同步、4
            通道表情包打标以及免费 Fish Audio / 通用 API / 本机多模式可选语音。
          </p>
        </div>
      </div>

      <SettingsSegmentedTabs
        tabs={tabs}
        defaultTabId="governance"
        activeTabId={activeStudioTab}
        onTabChange={setActiveStudioTab}
        syncHash={false}
        ariaLabel="QQBOT 拟人化与扩展分区"
      />

      {/* Shared Agent Deploy Prompt Drawer (visible from both TTS local mode & Extensions tab) */}
      <ContinuityDisclosure open={activePrompt !== null}>
        {activePrompt ? (
          <div className="mt-4 space-y-2 rounded-xl border border-primary/40 bg-background/70 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground">{activePrompt.title}</div>
                <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                  目标目录：{activePrompt.targetDir}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  onClick={() => {
                    void copyToClipboard(activePrompt.prompt).then((ok) => {
                      toastManager.add({
                        type: ok ? "success" : "warning",
                        title: ok
                          ? "已复制提示词，可直接发给 Agent 执行"
                          : "请手动选中下方文本复制",
                      });
                    });
                  }}
                >
                  <ClipboardCopyIcon className="size-3" />
                  一键复制提示词
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => setActivePrompt(null)}
                >
                  收起
                </Button>
              </div>
            </div>
            <Textarea
              readOnly
              rows={8}
              value={activePrompt.prompt}
              className="font-mono text-[11px] leading-relaxed"
            />
            <div className="flex flex-wrap gap-2">
              {activePrompt.safetyNotes.map((note) => (
                <span
                  key={note}
                  className="inline-flex items-center gap-1 text-[10.5px] text-muted-foreground"
                >
                  <CheckCircle2Icon className="size-3 text-success" />
                  {note}
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </ContinuityDisclosure>
    </section>
  );
});
