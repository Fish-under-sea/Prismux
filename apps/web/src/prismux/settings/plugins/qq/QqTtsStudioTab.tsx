/* oxlint-disable prismux/no-untranslated-copy -- Prismux QQBOT Optional Multi-Mode TTS Studio Panel */
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloudIcon,
  CpuIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  PlayIcon,
  RefreshCwIcon,
  SaveIcon,
  SearchIcon,
  SendIcon,
  ShieldCheckIcon,
  SparklesIcon,
  Trash2Icon,
  Volume2Icon,
  VolumeXIcon,
  WandSparklesIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "../../../../components/ui/badge";
import { Button } from "../../../../components/ui/button";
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
import { ContinuityDisclosure } from "../../../motion/ContinuityMotion";

const API_BASE = "/v1/plugins/runtime/qq";
const FISH_AUDIO_DEVELOPERS_FALLBACK_URL = "https://fish.audio/zh-CN/app/developers/";
const DEFAULT_PREVIEW_SAMPLE = "主人好呀，今天也是元气满满的一天，需要我用语音汇报进度吗？";

export type QqTtsProviderMode = "disabled" | "fish_audio_free" | "generic_api" | "local";
export type QqTtsGenericProtocol = "openai_speech" | "fish_audio" | "custom_json";
export type QqTtsAudioFormat = "mp3" | "wav" | "opus";

export interface QqTtsConfigView {
  mode: QqTtsProviderMode;
  trigger: {
    enableCommandTrigger: boolean;
    replyToIncomingVoice: boolean;
    autoVoiceForAllReplies: boolean;
    alsoSendText: boolean;
    maxChars: number;
    cooldownMs: number;
  };
  fishAudio: {
    model: "s3-pro-free";
    referenceId: string;
    voiceLabel: string;
    format: QqTtsAudioFormat;
  };
  genericApi: {
    protocol: QqTtsGenericProtocol;
    endpointUrl: string;
    model: string;
    voice: string;
    format: QqTtsAudioFormat;
    speed: number;
  };
  local: {
    protocol: QqTtsGenericProtocol;
    endpointUrl: string;
    model: string;
    voice: string;
    format: QqTtsAudioFormat;
    speed: number;
  };
}

interface QqTtsCredentialsStatusView {
  fishAudioConfigured: boolean;
  genericApiConfigured: boolean;
  localConfigured: boolean;
  fishAudioMasked?: string;
  genericApiMasked?: string;
  localMasked?: string;
}

interface FishAudioPresetView {
  id: string;
  label: string;
  query: string;
  tag: string;
  description: string;
}

interface FishAudioVoiceSearchItemView {
  id: string;
  title: string;
  description: string;
  author: string;
  taskCount: number;
  languages: string[];
  coverImage?: string;
}

export interface QqHardwareReportView {
  platform: string;
  systemMemoryGb: number;
  gpus: Array<{ name: string; vendor: string; vramMb: number; source: string }>;
  bestVramGb: number;
  tier: string;
  tierLabel: string;
  tierSummary: string;
  ffmpegAvailable: boolean;
  pythonAvailable: boolean;
  recommendations: Array<{
    id: string;
    name: string;
    tier: string;
    minVramGb: number;
    supportsVoiceClone: boolean;
    defaultPort: number;
    summary: string;
    repoUrl: string;
    recommended: boolean;
  }>;
}

export interface QqTtsStudioTabProps {
  readonly daemonRequestJson: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly hardware: QqHardwareReportView | null;
  readonly hardwareBusy: boolean;
  readonly onProbeHardware: () => Promise<void>;
  readonly onGenerateLocalTtsPrompt: (preferredTtsModelId?: string) => Promise<void>;
  readonly onModeSummaryChange?: (mode: QqTtsProviderMode) => void;
}

const DEFAULT_TTS_CONFIG_VIEW: QqTtsConfigView = {
  mode: "disabled",
  trigger: {
    enableCommandTrigger: true,
    replyToIncomingVoice: true,
    autoVoiceForAllReplies: false,
    alsoSendText: true,
    maxChars: 240,
    cooldownMs: 5_000,
  },
  fishAudio: {
    model: "s3-pro-free",
    referenceId: "",
    voiceLabel: "",
    format: "wav",
  },
  genericApi: {
    protocol: "openai_speech",
    endpointUrl: "",
    model: "tts-1",
    voice: "alloy",
    format: "wav",
    speed: 1.0,
  },
  local: {
    protocol: "openai_speech",
    endpointUrl: "",
    model: "breeze-tts-2",
    voice: "default",
    format: "wav",
    speed: 1.0,
  },
};

const FALLBACK_HOT_PRESETS: FishAudioPresetView[] = [
  {
    id: "preset-manbo",
    label: "曼波",
    query: "曼波",
    tag: "爆火二次元",
    description: "魔性活泼的高人气二次元语音风格，群聊气氛感拉满。",
  },
  {
    id: "preset-movie-narrator",
    label: "影视解说",
    query: "影视解说",
    tag: "经典热门",
    description: "清晰稳重、节奏感极佳的旁白解说音色，长汇报也耐听。",
  },
  {
    id: "preset-sweet-girl",
    label: "甜美少女",
    query: "少女",
    tag: "治愈陪伴",
    description: "软萌清甜的少女声线，贴合猫娘/贴心小秘书人设。",
  },
  {
    id: "preset-gentle-sister",
    label: "温柔御姐",
    query: "御姐",
    tag: "沉稳知性",
    description: "柔和大气的御姐声线，适合克制秘书与日常提醒。",
  },
];

const PROTOCOL_LABELS: Readonly<Record<QqTtsGenericProtocol, string>> = {
  openai_speech: "OpenAI 兼容（/v1/audio/speech）",
  fish_audio: "Fish Audio 协议（/v1/tts）",
  custom_json: "自定义 JSON 端点",
};

const FORMAT_LABELS: Readonly<Record<QqTtsAudioFormat, string>> = {
  wav: "WAV（推荐 · NeroNet 免 ffmpeg 直发 QQ 语音条）",
  mp3: "MP3（体积小 · 需协议端安装 ffmpeg）",
  opus: "Opus / OGG（需协议端安装 ffmpeg）",
};

function formatTaskCount(count: number): string {
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}w 次使用`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k 次使用`;
  return `${count} 次使用`;
}

function base64ToAudioBlobUrl(audioBase64: string, mimeType: string): string {
  const binary = atob(audioBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const normalizedMime = mimeType === "audio/opus" ? "audio/ogg" : mimeType;
  return URL.createObjectURL(new Blob([bytes], { type: normalizedMime }));
}

export const QqTtsStudioTab = memo(function QqTtsStudioTab({
  daemonRequestJson,
  hardware,
  hardwareBusy,
  onProbeHardware,
  onGenerateLocalTtsPrompt,
  onModeSummaryChange,
}: QqTtsStudioTabProps) {
  const [tts, setTts] = useState<QqTtsConfigView>(DEFAULT_TTS_CONFIG_VIEW);
  const [credentials, setCredentials] = useState<QqTtsCredentialsStatusView>({
    fishAudioConfigured: false,
    genericApiConfigured: false,
    localConfigured: false,
  });
  const [presets, setPresets] = useState<FishAudioPresetView[]>(FALLBACK_HOT_PRESETS);
  const [developersUrl, setDevelopersUrl] = useState(FISH_AUDIO_DEVELOPERS_FALLBACK_URL);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Ephemeral API key inputs (never persisted to JSON; stored encrypted via PluginCredentialsHandle)
  const [fishKeyInput, setFishKeyInput] = useState("");
  const [genericKeyInput, setGenericKeyInput] = useState("");
  const [localKeyInput, setLocalKeyInput] = useState("");
  const [showKeyText, setShowKeyText] = useState(false);

  // Fish Audio guide & online voice library search
  const [guideOpen, setGuideOpen] = useState(true);
  const [voiceQuery, setVoiceQuery] = useState("曼波");
  const [voiceSearching, setVoiceSearching] = useState(false);
  const [voiceResults, setVoiceResults] = useState<FishAudioVoiceSearchItemView[]>([]);
  const [voiceSearchMessage, setVoiceSearchMessage] = useState<string | null>(null);

  // Connectivity test & in-panel synthesis preview
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [previewText, setPreviewText] = useState(DEFAULT_PREVIEW_SAMPLE);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string | null>(null);
  const previewBlobUrlRef = useRef<string | null>(null);
  const [previewMeta, setPreviewMeta] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [sendTestBusy, setSendTestBusy] = useState(false);
  const [sendTestResult, setSendTestResult] = useState<{
    ok: boolean;
    message: string;
    usedWavFallback?: boolean;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (previewBlobUrlRef.current) {
        URL.revokeObjectURL(previewBlobUrlRef.current);
        previewBlobUrlRef.current = null;
      }
    };
  }, []);

  const loadTtsConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        tts?: QqTtsConfigView;
        credentials?: QqTtsCredentialsStatusView;
        presets?: FishAudioPresetView[];
        developersUrl?: string;
      }>(`${API_BASE}/tts/config`);
      if (res?.tts) {
        setTts(res.tts);
        onModeSummaryChange?.(res.tts.mode);
      }
      if (res?.credentials) {
        setCredentials(res.credentials);
        if (res.credentials.fishAudioConfigured) {
          setGuideOpen(false);
        }
      }
      if (Array.isArray(res?.presets) && res.presets.length > 0) {
        setPresets(res.presets);
      }
      if (typeof res?.developersUrl === "string" && res.developersUrl.trim()) {
        setDevelopersUrl(res.developersUrl.trim());
      }
    } catch {
      // Daemon runtime may be temporarily restarting.
    } finally {
      setLoading(false);
    }
  }, [daemonRequestJson, onModeSummaryChange]);

  useEffect(() => {
    void loadTtsConfig();
  }, [loadTtsConfig]);

  const activeApiKeyOverride =
    tts.mode === "fish_audio_free"
      ? fishKeyInput.trim()
      : tts.mode === "generic_api"
        ? genericKeyInput.trim()
        : tts.mode === "local"
          ? localKeyInput.trim()
          : "";

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload: {
        tts: QqTtsConfigView;
        apiKey?: string;
        apiKeyMode?: Exclude<QqTtsProviderMode, "disabled">;
      } = { tts };
      if (tts.mode !== "disabled" && activeApiKeyOverride) {
        payload.apiKey = activeApiKeyOverride;
        payload.apiKeyMode = tts.mode;
      }
      const res = await daemonRequestJson<{
        ok?: boolean;
        tts?: QqTtsConfigView;
        credentials?: QqTtsCredentialsStatusView;
      }>(`${API_BASE}/tts/config`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (res?.tts) {
        setTts(res.tts);
        onModeSummaryChange?.(res.tts.mode);
      }
      if (res?.credentials) {
        setCredentials(res.credentials);
      }
      if (tts.mode === "fish_audio_free") setFishKeyInput("");
      if (tts.mode === "generic_api") setGenericKeyInput("");
      if (tts.mode === "local") setLocalKeyInput("");
      toastManager.add({
        type: "success",
        title:
          tts.mode === "disabled"
            ? "已关闭 QQ 可选语音（恢复纯文字模式）"
            : "QQ 语音（TTS）配置与加密密钥已保存",
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "保存语音配置失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async (mode: Exclude<QqTtsProviderMode, "disabled">) => {
    setSaving(true);
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        credentials?: QqTtsCredentialsStatusView;
      }>(`${API_BASE}/tts/config`, {
        method: "POST",
        body: JSON.stringify({ clearApiKeyMode: mode }),
      });
      if (res?.credentials) {
        setCredentials(res.credentials);
      }
      if (mode === "fish_audio_free") setFishKeyInput("");
      if (mode === "generic_api") setGenericKeyInput("");
      if (mode === "local") setLocalKeyInput("");
      toastManager.add({ type: "success", title: "已从本地加密凭据库清除该 API 密钥" });
    } finally {
      setSaving(false);
    }
  };

  const handleSearchFishVoices = async (overrideQuery?: string) => {
    const query = (overrideQuery ?? voiceQuery).trim();
    if (overrideQuery !== undefined) {
      setVoiceQuery(overrideQuery);
    }
    setVoiceSearching(true);
    setVoiceSearchMessage(null);
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        voices?: FishAudioVoiceSearchItemView[];
        message?: string;
      }>(`${API_BASE}/tts/voices/search`, {
        method: "POST",
        body: JSON.stringify({
          query,
          pageSize: 10,
          ...(fishKeyInput.trim() ? { apiKeyOverride: fishKeyInput.trim() } : {}),
        }),
      });
      setVoiceResults(Array.isArray(res?.voices) ? res.voices : []);
      setVoiceSearchMessage(res?.message ?? null);
      if (!res?.ok) {
        toastManager.add({
          type: "warning",
          title: res?.message || "检索 Fish Audio 音色失败",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setVoiceSearchMessage(`检索音色异常：${msg}`);
    } finally {
      setVoiceSearching(false);
    }
  };

  const handleTestConnectivity = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await daemonRequestJson<{ ok?: boolean; message?: string }>(
        `${API_BASE}/tts/test`,
        {
          method: "POST",
          body: JSON.stringify({
            draftConfig: tts,
            ...(activeApiKeyOverride ? { apiKeyOverride: activeApiKeyOverride } : {}),
          }),
        },
      );
      setTestResult({
        ok: res?.ok === true,
        message: res?.message || (res?.ok ? "连通性检测通过" : "连通性检测未通过"),
      });
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const activeFormat: QqTtsAudioFormat =
    tts.mode === "fish_audio_free"
      ? tts.fishAudio.format
      : tts.mode === "generic_api"
        ? tts.genericApi.format
        : tts.mode === "local"
          ? tts.local.format
          : "wav";

  const showFfmpegFormatWarning =
    tts.mode !== "disabled" &&
    activeFormat !== "wav" &&
    hardware !== null &&
    hardware.ffmpegAvailable === false;

  const handleSwitchActiveFormatToWav = () => {
    setTts((prev) => {
      if (prev.mode === "fish_audio_free") {
        return { ...prev, fishAudio: { ...prev.fishAudio, format: "wav" } };
      }
      if (prev.mode === "generic_api") {
        return { ...prev, genericApi: { ...prev.genericApi, format: "wav" } };
      }
      if (prev.mode === "local") {
        return { ...prev, local: { ...prev.local, format: "wav" } };
      }
      return prev;
    });
  };

  const handleSendTestVoiceToQq = async () => {
    if (tts.mode === "disabled") {
      toastManager.add({ type: "warning", title: "请先选择一个语音模式再发送实测 QQ 语音条" });
      return;
    }
    setSendTestBusy(true);
    setSendTestResult(null);
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        message?: string;
        usedWavFallback?: boolean;
      }>(`${API_BASE}/tts/send-test`, {
        method: "POST",
        body: JSON.stringify({
          text: previewText.trim() || DEFAULT_PREVIEW_SAMPLE,
          draftConfig: tts,
          ...(activeApiKeyOverride ? { apiKeyOverride: activeApiKeyOverride } : {}),
        }),
      });
      const ok = res?.ok === true;
      const message =
        res?.message || (ok ? "已向主人 QQ 发送实测语音条" : "发送实测 QQ 语音条失败");
      setSendTestResult({
        ok,
        message,
        ...(res?.usedWavFallback !== undefined ? { usedWavFallback: res.usedWavFallback } : {}),
      });
      toastManager.add({
        type: ok ? "success" : "warning",
        title: ok ? "实测 QQ 语音条已发出" : "实测 QQ 语音条投递失败",
        description: message,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSendTestResult({ ok: false, message: msg });
      toastManager.add({
        type: "error",
        title: "实测 QQ 语音条发送异常",
        description: msg,
      });
    } finally {
      setSendTestBusy(false);
    }
  };

  const handlePreviewSynthesis = async () => {
    if (tts.mode === "disabled") {
      toastManager.add({ type: "warning", title: "请先选择一个语音模式再试听" });
      return;
    }
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const res = await daemonRequestJson<{
        ok?: boolean;
        audioBase64?: string;
        mimeType?: string;
        bytes?: number;
        latencyMs?: number;
        modelUsed?: string;
        message?: string;
      }>(`${API_BASE}/tts/preview`, {
        method: "POST",
        body: JSON.stringify({
          text: previewText.trim() || DEFAULT_PREVIEW_SAMPLE,
          draftConfig: tts,
          ...(activeApiKeyOverride ? { apiKeyOverride: activeApiKeyOverride } : {}),
        }),
      });
      if (res?.ok && res.audioBase64) {
        const mime = res.mimeType || "audio/wav";
        const nextBlobUrl = base64ToAudioBlobUrl(res.audioBase64, mime);
        if (previewBlobUrlRef.current) {
          URL.revokeObjectURL(previewBlobUrlRef.current);
        }
        previewBlobUrlRef.current = nextBlobUrl;
        setPreviewAudioUrl(nextBlobUrl);
        const kb = typeof res.bytes === "number" ? `${(res.bytes / 1024).toFixed(1)} KB` : "";
        setPreviewMeta(
          [res.modelUsed, typeof res.latencyMs === "number" ? `${res.latencyMs} ms` : "", kb]
            .filter(Boolean)
            .join(" · "),
        );
        toastManager.add({ type: "success", title: "试听语音合成成功，点击播放器即可收听" });
      } else {
        setPreviewError(res?.message || "语音合成失败");
      }
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  const modeCards: ReadonlyArray<{
    id: QqTtsProviderMode;
    title: string;
    badge?: string;
    badgeVariant?: "success" | "outline" | "info";
    desc: string;
    icon: typeof VolumeXIcon;
  }> = [
    {
      id: "disabled",
      title: "关闭语音（默认）",
      badge: "纯文字",
      badgeVariant: "outline",
      desc: "仅发送文字、卡片与表情包，零外部请求、零额外延迟。",
      icon: VolumeXIcon,
    },
    {
      id: "fish_audio_free",
      title: "Fish Audio 免费版",
      badge: "推荐 · 免费",
      badgeVariant: "success",
      desc: "硬锁 s3-pro-free 免费模型，零显存占用，支持曼波、影视解说等爆火音色。",
      icon: SparklesIcon,
    },
    {
      id: "generic_api",
      title: "通用协议 + Key / 云端",
      badge: "灵活兼容",
      badgeVariant: "info",
      desc: "接入 OpenAI 兼容 /v1/audio/speech、云端或局域网自建 TTS 服务。",
      icon: CloudIcon,
    },
    {
      id: "local",
      title: "本机显存部署",
      badge: hardware ? `${hardware.bestVramGb}GB` : "纯本地",
      badgeVariant: "outline",
      desc: "按本机 GPU 显存推荐开源 TTS（Breeze / CosyVoice 等），仅限 127.0.0.1。",
      icon: CpuIcon,
    },
  ];

  return (
    <div data-testid="qq-tts-studio-tab" className="space-y-4">
      {/* 1. 4-Mode Selector Strip */}
      <div className="space-y-3 rounded-xl border border-border/60 bg-background/45 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <Volume2Icon className="size-4 text-primary" />
              <span>QQ 可选语音合成（TTS）引擎模式</span>
              <Badge variant="outline" size="sm">
                完全可选 · 零模型 Prompt Token 消耗
              </Badge>
            </div>
            <p className="text-[11px] text-muted-foreground">
              支持免费云端推荐（Fish Audio s3-pro-free）、通用协议 + Key
              与本机显存部署；群聊与私聊等价可用，异常时自动静默降级为纯文字。
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={loading}
            onClick={() => void loadTtsConfig()}
          >
            <RefreshCwIcon className={loading ? "size-3 animate-spin" : "size-3"} />
            刷新配置
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
          {modeCards.map((card) => {
            const Icon = card.icon;
            const selected = tts.mode === card.id;
            return (
              <button
                key={card.id}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  setTts((prev) => ({ ...prev, mode: card.id }));
                  setTestResult(null);
                  setPreviewError(null);
                }}
                className={cn(
                  "pmx-continuity-card flex cursor-pointer flex-col gap-1.5 rounded-xl border p-3 text-left transition-colors",
                  selected
                    ? "border-primary/70 bg-primary/8 shadow-xs"
                    : "border-border/60 bg-background/55 hover:border-border hover:bg-background/80",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Icon
                      className={cn(
                        "size-3.5",
                        selected ? "text-primary" : "text-muted-foreground",
                      )}
                    />
                    {card.title}
                  </span>
                  {card.badge ? (
                    <Badge
                      variant={card.badgeVariant ?? "outline"}
                      size="sm"
                      className="text-[10px]"
                    >
                      {card.badge}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-[10.5px] leading-relaxed text-muted-foreground">{card.desc}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Mode-Specific Configuration Body */}
      {tts.mode === "disabled" ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border/70 bg-background/35 p-4">
          <div className="space-y-1">
            <div className="text-xs font-semibold text-foreground">
              当前处于纯文字模式（语音合成已关闭）
            </div>
            <p className="text-[11px] text-muted-foreground">
              不会产生任何额外网络请求或显存占用。如果你想让 QQ 助手开口说话，推荐直接使用免费的
              Fish Audio{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10.5px]">
                s3-pro-free
              </code>{" "}
              模型，几分钟就能配好「曼波」「影视解说」等热门音色！
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              onClick={() => {
                setTts((prev) => ({ ...prev, mode: "fish_audio_free" }));
                setGuideOpen(true);
              }}
            >
              <SparklesIcon className="size-3" />
              切换到免费 Fish Audio 推荐方案
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <SaveIcon className="size-3" />
              保存关闭状态
            </Button>
          </div>
        </div>
      ) : null}

      {tts.mode === "fish_audio_free" ? (
        <div className="space-y-4 rounded-xl border border-border/60 bg-background/45 p-3.5">
          {/* Anti-billing hard-lock banner */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/8 px-3 py-2">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <ShieldCheckIcon className="size-4 shrink-0 text-success" />
              <span>
                已强制锁定免费模型请求头{" "}
                <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-success">
                  model: s3-pro-free
                </code>
                ，杜绝误调付费模型扣费
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => setGuideOpen((prev) => !prev)}
            >
              {guideOpen ? (
                <>
                  收起 4 步申请教程 <ChevronUpIcon className="size-3" />
                </>
              ) : (
                <>
                  查看免费密钥教程 <ChevronDownIcon className="size-3" />
                </>
              )}
            </Button>
          </div>

          {/* 4-Step Collapsible Setup Guide */}
          <ContinuityDisclosure open={guideOpen}>
            <div className="space-y-2.5 rounded-xl border border-primary/35 bg-primary/5 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  免费 Fish Audio TTS 快速上手（4 步完成）
                </span>
                <a
                  href={developersUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-background/80 px-2.5 py-1 text-[11px] font-medium text-primary hover:bg-primary/10"
                >
                  打开 Fish Audio 开发者平台
                  <ExternalLinkIcon className="size-3" />
                </a>
              </div>
              <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-muted-foreground">
                <li>
                  打开 Fish Audio 开发者平台：
                  <span className="font-mono text-foreground">{developersUrl}</span>
                </li>
                <li>授权登录后，在页面左侧导航栏点击「开发者」。</li>
                <li>
                  点击「创建 API 密钥」并保存下来，粘贴到下方加密输入框（仅存于本机 0600 凭据库）。
                </li>
                <li>
                  Prismux 已为你自动锁定{" "}
                  <code className="font-mono text-foreground">s3-pro-free</code>{" "}
                  免费模型（切记在其他工具中也必须选{" "}
                  <code className="font-mono text-foreground">s3-pro-free</code>
                  ，否则会扣费）；推荐试试下方的热门音色「曼波」「影视解说」！
                </li>
              </ol>
            </div>
          </ContinuityDisclosure>

          {/* API Key & Format Row */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="space-y-1.5 md:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-foreground">
                  <KeyRoundIcon className="size-3 text-primary" />
                  Fish Audio API 密钥
                </label>
                {credentials.fishAudioConfigured ? (
                  <div className="flex items-center gap-1.5">
                    <Badge variant="success" size="sm" className="font-mono text-[10px]">
                      已加密保存：{credentials.fishAudioMasked ?? "已配置"}
                    </Badge>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-destructive"
                      disabled={saving}
                      onClick={() => void handleClearKey("fish_audio_free")}
                    >
                      <Trash2Icon className="size-3" />
                      清除
                    </Button>
                  </div>
                ) : (
                  <span className="text-[10.5px] text-muted-foreground">
                    尚未配置（明文绝不写入 JSON）
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  type={showKeyText ? "text" : "password"}
                  value={fishKeyInput}
                  onChange={(e) => setFishKeyInput(e.target.value)}
                  placeholder={
                    credentials.fishAudioConfigured
                      ? "留空保持已保存密钥不变，或粘贴新密钥覆盖"
                      : "粘贴从 Fish Audio 开发者平台创建的 API 密钥"
                  }
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  aria-label={showKeyText ? "隐藏密钥" : "显示密钥"}
                  onClick={() => setShowKeyText((prev) => !prev)}
                >
                  {showKeyText ? (
                    <EyeOffIcon className="size-3.5" />
                  ) : (
                    <EyeIcon className="size-3.5" />
                  )}
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-medium text-foreground">音频输出格式</label>
              <Select
                value={tts.fishAudio.format}
                onValueChange={(value) => {
                  if (value === "mp3" || value === "wav" || value === "opus") {
                    setTts((prev) => ({
                      ...prev,
                      fishAudio: { ...prev.fishAudio, format: value },
                    }));
                  }
                }}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue>{FORMAT_LABELS[tts.fishAudio.format]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(Object.keys(FORMAT_LABELS) as QqTtsAudioFormat[]).map((fmt) => (
                    <SelectItem key={fmt} value={fmt}>
                      {FORMAT_LABELS[fmt]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>

          {/* Hot Voice Presets & Online Voice Picker */}
          <div className="space-y-3 border-t border-border/50 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <span className="text-xs font-semibold text-foreground">
                  热门音色推荐与在线检索（曼波 / 影视解说 / 二次元声线）
                </span>
                <p className="text-[10.5px] text-muted-foreground">
                  点击下方热门标签自动搜索 Fish Audio 公开音色库，一键绑定对应的{" "}
                  <code className="font-mono">reference_id</code>，也可以直接手动填写。
                </p>
              </div>
              {tts.fishAudio.referenceId ? (
                <Badge variant="info" size="sm" className="max-w-full truncate">
                  当前音色：{tts.fishAudio.voiceLabel || "自定义音色"}（
                  {tts.fishAudio.referenceId.slice(0, 12)}…）
                </Badge>
              ) : (
                <Badge variant="outline" size="sm">
                  当前音色：平台默认
                </Badge>
              )}
            </div>

            {/* Curated Hot Preset Chips */}
            <div className="flex flex-wrap gap-1.5">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  title={preset.description}
                  disabled={voiceSearching}
                  onClick={() => void handleSearchFishVoices(preset.query)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
                    voiceQuery === preset.query
                      ? "border-primary/65 bg-primary/10 text-primary"
                      : "border-border/65 bg-background/60 text-foreground hover:border-primary/45",
                  )}
                >
                  <span>{preset.label}</span>
                  <span className="rounded-full bg-foreground/8 px-1.5 py-0.2 text-[9.5px] text-muted-foreground">
                    {preset.tag}
                  </span>
                </button>
              ))}
            </div>

            {/* Online Search Bar */}
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={voiceQuery}
                onChange={(e) => setVoiceQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSearchFishVoices();
                  }
                }}
                placeholder="输入音色关键词（如：曼波、影视解说、猫娘、雷军…）"
                className="min-w-48 flex-1 text-xs"
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={voiceSearching}
                onClick={() => void handleSearchFishVoices()}
              >
                <SearchIcon className={voiceSearching ? "size-3 animate-spin" : "size-3"} />
                检索在线音色
              </Button>
            </div>

            {voiceSearchMessage ? (
              <div className="text-[11px] text-muted-foreground">{voiceSearchMessage}</div>
            ) : null}

            {/* Search Result Grid */}
            {voiceResults.length > 0 ? (
              <div className="grid max-h-64 grid-cols-1 gap-2 overflow-y-auto pr-1 md:grid-cols-2">
                {voiceResults.map((voice) => {
                  const isSelected = tts.fishAudio.referenceId === voice.id;
                  return (
                    <div
                      key={voice.id}
                      className={cn(
                        "flex items-start justify-between gap-2.5 rounded-lg border p-2.5 transition-colors",
                        isSelected
                          ? "border-primary/70 bg-primary/8"
                          : "border-border/60 bg-background/60 hover:border-border",
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-semibold text-foreground">
                            {voice.title}
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {formatTaskCount(voice.taskCount)}
                          </span>
                        </div>
                        {voice.description ? (
                          <p className="line-clamp-2 text-[10.5px] leading-snug text-muted-foreground">
                            {voice.description}
                          </p>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10px] text-muted-foreground">
                          <span>作者：{voice.author}</span>
                          <span className="font-mono opacity-80">{voice.id.slice(0, 12)}…</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant={isSelected ? "default" : "outline"}
                        className="shrink-0"
                        onClick={() => {
                          setTts((prev) => ({
                            ...prev,
                            fishAudio: {
                              ...prev.fishAudio,
                              referenceId: voice.id,
                              voiceLabel: voice.title,
                            },
                          }));
                          toastManager.add({
                            type: "success",
                            title: `已选用音色「${voice.title}」，可点击下方试听并保存`,
                          });
                        }}
                      >
                        {isSelected ? (
                          <>
                            <CheckCircle2Icon className="size-3" /> 已选用
                          </>
                        ) : (
                          "选用"
                        )}
                      </Button>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {/* Manual Reference ID & Label */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  音色 Reference ID（留空使用平台默认音色）
                </label>
                <Input
                  value={tts.fishAudio.referenceId}
                  onChange={(e) =>
                    setTts((prev) => ({
                      ...prev,
                      fishAudio: { ...prev.fishAudio, referenceId: e.target.value },
                    }))
                  }
                  placeholder="可从上方检索一键填入，或粘贴 fish.audio 音色 ID"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  音色备注名（仅面板展示）
                </label>
                <Input
                  value={tts.fishAudio.voiceLabel}
                  onChange={(e) =>
                    setTts((prev) => ({
                      ...prev,
                      fishAudio: { ...prev.fishAudio, voiceLabel: e.target.value },
                    }))
                  }
                  placeholder="例如：曼波 / 影视解说"
                  className="text-xs"
                />
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {tts.mode === "generic_api" ? (
        <div className="space-y-3 rounded-xl border border-border/60 bg-background/45 p-3.5">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <CloudIcon className="size-4 text-primary" />
              <span>通用协议 + API Key（云端 / 局域网 TTS）</span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              支持 OpenAI 标准 <code className="font-mono">/v1/audio/speech</code>、SiliconFlow /
              Deepgram / Fish Audio 兼容网关或自建局域网语音服务；自动拦截云元数据 SSRF 地址。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">接口协议</label>
              <Select
                value={tts.genericApi.protocol}
                onValueChange={(value) => {
                  if (
                    value === "openai_speech" ||
                    value === "fish_audio" ||
                    value === "custom_json"
                  ) {
                    setTts((prev) => ({
                      ...prev,
                      genericApi: { ...prev.genericApi, protocol: value },
                    }));
                  }
                }}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue>{PROTOCOL_LABELS[tts.genericApi.protocol]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(Object.keys(PROTOCOL_LABELS) as QqTtsGenericProtocol[]).map((proto) => (
                    <SelectItem key={proto} value={proto}>
                      {PROTOCOL_LABELS[proto]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">
                TTS 服务端点 URL（可填根路径或完整路径）
              </label>
              <Input
                value={tts.genericApi.endpointUrl}
                onChange={(e) =>
                  setTts((prev) => ({
                    ...prev,
                    genericApi: { ...prev.genericApi, endpointUrl: e.target.value },
                  }))
                }
                placeholder="https://api.openai.com/v1/audio/speech"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1 md:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-[11px] text-muted-foreground">
                  API 密钥（Authorization: Bearer，可选）
                </label>
                {credentials.genericApiConfigured ? (
                  <div className="flex items-center gap-1.5">
                    <Badge variant="success" size="sm" className="font-mono text-[10px]">
                      已加密保存：{credentials.genericApiMasked ?? "已配置"}
                    </Badge>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost-destructive"
                      disabled={saving}
                      onClick={() => void handleClearKey("generic_api")}
                    >
                      <Trash2Icon className="size-3" />
                      清除
                    </Button>
                  </div>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Input
                  type={showKeyText ? "text" : "password"}
                  value={genericKeyInput}
                  onChange={(e) => setGenericKeyInput(e.target.value)}
                  placeholder={
                    credentials.genericApiConfigured
                      ? "留空保持已保存密钥不变，或粘贴新密钥覆盖"
                      : "输入 Bearer API Key（无鉴权的局域网端点可留空）"
                  }
                  className="font-mono text-xs"
                />
                <Button
                  type="button"
                  size="icon-xs"
                  variant="outline"
                  onClick={() => setShowKeyText((prev) => !prev)}
                >
                  {showKeyText ? (
                    <EyeOffIcon className="size-3.5" />
                  ) : (
                    <EyeIcon className="size-3.5" />
                  )}
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">模型名称（model）</label>
              <Input
                value={tts.genericApi.model}
                onChange={(e) =>
                  setTts((prev) => ({
                    ...prev,
                    genericApi: { ...prev.genericApi, model: e.target.value },
                  }))
                }
                placeholder="tts-1 / FunAudioLLM/CosyVoice2-0.5B"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">
                音色标识（voice / reference_id）
              </label>
              <Input
                value={tts.genericApi.voice}
                onChange={(e) =>
                  setTts((prev) => ({
                    ...prev,
                    genericApi: { ...prev.genericApi, voice: e.target.value },
                  }))
                }
                placeholder="alloy / alex / 自定义音色 ID"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">输出音频格式</label>
              <Select
                value={tts.genericApi.format}
                onValueChange={(value) => {
                  if (value === "mp3" || value === "wav" || value === "opus") {
                    setTts((prev) => ({
                      ...prev,
                      genericApi: { ...prev.genericApi, format: value },
                    }));
                  }
                }}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue>{FORMAT_LABELS[tts.genericApi.format]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(Object.keys(FORMAT_LABELS) as QqTtsAudioFormat[]).map((fmt) => (
                    <SelectItem key={fmt} value={fmt}>
                      {FORMAT_LABELS[fmt]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">语速倍率（0.5–2.0）</label>
              <Input
                type="number"
                min={0.5}
                max={2.0}
                step={0.05}
                value={tts.genericApi.speed}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setTts((prev) => ({
                    ...prev,
                    genericApi: {
                      ...prev.genericApi,
                      speed: Number.isFinite(val) ? Math.max(0.5, Math.min(2.0, val)) : 1.0,
                    },
                  }));
                }}
                className="font-mono text-xs"
              />
            </div>
          </div>
        </div>
      ) : null}

      {tts.mode === "local" ? (
        <div className="space-y-4 rounded-xl border border-border/60 bg-background/45 p-3.5">
          {/* Hardware Probe & 4-Tier Model Matrix */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                <CpuIcon className="size-4 text-primary" />
                <span>本机显存探测与本地开源 TTS 部署</span>
                <Badge variant="outline" size="sm">
                  仅限 127.0.0.1 / localhost 零外联
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground">
                实测本机 GPU 显存、ffmpeg 与 Python 环境，推荐最匹配的开源语音引擎并生成一键 Agent
                部署提示词。
              </p>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={hardwareBusy}
              onClick={() => void onProbeHardware()}
            >
              <RefreshCwIcon className={hardwareBusy ? "size-3 animate-spin" : "size-3"} />
              检测本机显存与环境
            </Button>
          </div>

          {hardware ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/35 bg-primary/6 px-3 py-2 text-xs">
                <Badge variant="info" size="sm">
                  {hardware.tierLabel}
                </Badge>
                <span className="text-foreground">
                  {hardware.gpus.length > 0
                    ? hardware.gpus
                        .map((g) =>
                          g.vramMb > 0
                            ? `${g.name} (${(g.vramMb / 1024).toFixed(1)} GB)`
                            : `${g.name} (共享显存)`,
                        )
                        .join(" / ")
                    : "未检测到独立显卡（CPU 模式）"}
                </span>
                <span className="ml-auto flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span>内存 {hardware.systemMemoryGb} GB</span>
                  <span>ffmpeg：{hardware.ffmpegAvailable ? "✓" : "未装"}</span>
                  <span>Python：{hardware.pythonAvailable ? "✓" : "未装"}</span>
                </span>
              </div>

              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                {hardware.recommendations.map((rec) => (
                  <div
                    key={rec.id}
                    className={cn(
                      "pmx-continuity-card flex flex-col justify-between gap-2 rounded-xl border p-3",
                      rec.recommended
                        ? "border-primary/55 bg-primary/6"
                        : "border-border/60 bg-background/55",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">{rec.name}</span>
                      {rec.recommended ? (
                        <Badge variant="success" size="sm">
                          本机推荐
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {rec.summary}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="font-mono text-[10.5px] text-muted-foreground">
                        127.0.0.1:{rec.defaultPort} ·{" "}
                        {rec.supportsVoiceClone ? "支持音色克隆" : "免克隆轻量"}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-muted"
                          onClick={() =>
                            setTts((prev) => ({
                              ...prev,
                              local: {
                                ...prev.local,
                                endpointUrl: `http://127.0.0.1:${rec.defaultPort}`,
                                model: rec.id,
                              },
                            }))
                          }
                        >
                          填入端点
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={rec.recommended ? "default" : "outline"}
                          onClick={() => void onGenerateLocalTtsPrompt(rec.id)}
                        >
                          <WandSparklesIcon className="size-3" />
                          生成部署提示词
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* Local Loopback Endpoint Fields */}
          <div className="grid grid-cols-1 gap-3 border-t border-border/50 pt-3 md:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">本机接口协议</label>
              <Select
                value={tts.local.protocol}
                onValueChange={(value) => {
                  if (
                    value === "openai_speech" ||
                    value === "fish_audio" ||
                    value === "custom_json"
                  ) {
                    setTts((prev) => ({
                      ...prev,
                      local: { ...prev.local, protocol: value },
                    }));
                  }
                }}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue>{PROTOCOL_LABELS[tts.local.protocol]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(Object.keys(PROTOCOL_LABELS) as QqTtsGenericProtocol[]).map((proto) => (
                    <SelectItem key={proto} value={proto}>
                      {PROTOCOL_LABELS[proto]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">
                本机端点 URL（仅允许 127.0.0.1 / localhost）
              </label>
              <Input
                value={tts.local.endpointUrl}
                onChange={(e) =>
                  setTts((prev) => ({
                    ...prev,
                    local: { ...prev.local, endpointUrl: e.target.value },
                  }))
                }
                placeholder="http://127.0.0.1:9880"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">本地模型标识（model）</label>
              <Input
                value={tts.local.model}
                onChange={(e) =>
                  setTts((prev) => ({
                    ...prev,
                    local: { ...prev.local, model: e.target.value },
                  }))
                }
                placeholder="breeze-tts-2 / cosyvoice-2"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">音色名 / 参考音色 ID</label>
              <Input
                value={tts.local.voice}
                onChange={(e) =>
                  setTts((prev) => ({
                    ...prev,
                    local: { ...prev.local, voice: e.target.value },
                  }))
                }
                placeholder="default"
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-muted-foreground">音频格式</label>
              <Select
                value={tts.local.format}
                onValueChange={(value) => {
                  if (value === "mp3" || value === "wav" || value === "opus") {
                    setTts((prev) => ({
                      ...prev,
                      local: { ...prev.local, format: value },
                    }));
                  }
                }}
              >
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue>{FORMAT_LABELS[tts.local.format]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {(Object.keys(FORMAT_LABELS) as QqTtsAudioFormat[]).map((fmt) => (
                    <SelectItem key={fmt} value={fmt}>
                      {FORMAT_LABELS[fmt]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-1">
                <label className="text-[11px] text-muted-foreground">本机密钥（可选）</label>
                {credentials.localConfigured ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-destructive"
                    disabled={saving}
                    onClick={() => void handleClearKey("local")}
                  >
                    清除已存密钥
                  </Button>
                ) : null}
              </div>
              <Input
                type={showKeyText ? "text" : "password"}
                value={localKeyInput}
                onChange={(e) => setLocalKeyInput(e.target.value)}
                placeholder={
                  credentials.localConfigured ? "已配置（留空保持不变）" : "大多数本机服务留空即可"
                }
                className="font-mono text-xs"
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* 3. Trigger Policy & Live In-Panel Audio Preview (Shown whenever enabled) */}
      {tts.mode !== "disabled" ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Left: Hybrid Trigger & Delivery Rules */}
          <div className="space-y-3 rounded-xl border border-border/60 bg-background/45 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                混合按需触发与发送规则（私聊 / 群聊等价）
              </span>
              <Badge variant="outline" size="sm">
                失败自动降级纯文字
              </Badge>
            </div>

            <div className="space-y-2">
              {(
                [
                  [
                    "enableCommandTrigger",
                    "响应显式语音口令（推荐）",
                    "消息含 /voice、发语音、语音回复、读给我听 等指令时用语音回复",
                  ],
                  [
                    "replyToIncomingVoice",
                    "收到语音消息自动语音回应（推荐）",
                    "主人或群友发 QQ 语音条时，回复自动附带语音条",
                  ],
                  [
                    "autoVoiceForAllReplies",
                    "日常短回复全部自动附带语音",
                    "默认关闭；开启后所有不超过字数上限的普通回复都将合成语音",
                  ],
                  [
                    "alsoSendText",
                    "发语音时同步保留文字气泡",
                    "推荐开启，方便搜索历史记录与不方便听语音时阅读",
                  ],
                ] as const
              ).map(([field, label, hint]) => (
                <div
                  key={field}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/60 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="text-[11.5px] font-medium text-foreground">{label}</div>
                    <div className="text-[10px] text-muted-foreground">{hint}</div>
                  </div>
                  <Switch
                    size="sm"
                    aria-label={label}
                    checked={tts.trigger[field]}
                    onCheckedChange={(checked) =>
                      setTts((prev) => ({
                        ...prev,
                        trigger: { ...prev.trigger, [field]: checked },
                      }))
                    }
                  />
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  单条语音字数上限（30–800）
                </label>
                <Input
                  type="number"
                  min={30}
                  max={800}
                  value={tts.trigger.maxChars}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    setTts((prev) => ({
                      ...prev,
                      trigger: {
                        ...prev.trigger,
                        maxChars: Number.isFinite(val) ? Math.max(30, Math.min(800, val)) : 240,
                      },
                    }));
                  }}
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">自动语音冷却（秒）</label>
                <Input
                  type="number"
                  min={0}
                  max={300}
                  value={Math.round(tts.trigger.cooldownMs / 1000)}
                  onChange={(e) => {
                    const sec = Number(e.target.value);
                    setTts((prev) => ({
                      ...prev,
                      trigger: {
                        ...prev.trigger,
                        cooldownMs: Number.isFinite(sec)
                          ? Math.max(0, Math.min(300, sec)) * 1000
                          : 5_000,
                      },
                    }));
                  }}
                  className="font-mono text-xs"
                />
              </div>
            </div>
            <p className="text-[10.5px] leading-relaxed text-muted-foreground">
              权限审批卡片、系统报错、纯代码块与超长文本会自动跳过语音，防止浪费额度或播报乱码。
            </p>
          </div>

          {/* Right: Live Synthesis Preview & Save Bar */}
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-border/60 bg-background/45 p-3.5">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">
                  面板内实时试听与连通检测
                </span>
                {previewMeta ? (
                  <Badge variant="success" size="sm" className="font-mono text-[10px]">
                    {previewMeta}
                  </Badge>
                ) : null}
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  试听台词（可直接用当前草稿配置和未保存密钥即时验证）
                </label>
                <Textarea
                  rows={3}
                  value={previewText}
                  onChange={(e) => setPreviewText(e.target.value)}
                  placeholder={DEFAULT_PREVIEW_SAMPLE}
                  className="text-xs leading-relaxed"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  disabled={previewBusy}
                  onClick={() => void handlePreviewSynthesis()}
                >
                  <PlayIcon className={previewBusy ? "size-3 animate-pulse" : "size-3"} />
                  {previewBusy ? "正在合成语音…" : "合成并试听"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={sendTestBusy}
                  onClick={() => void handleSendTestVoiceToQq()}
                >
                  <SendIcon className={sendTestBusy ? "size-3 animate-pulse" : "size-3"} />
                  {sendTestBusy ? "正在发送到 QQ…" : "发送实测语音到我的 QQ"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={testing}
                  onClick={() => void handleTestConnectivity()}
                >
                  <RefreshCwIcon className={testing ? "size-3 animate-spin" : "size-3"} />
                  {testing ? "检测中…" : "测试鉴权 / 连通性"}
                </Button>
              </div>

              {showFfmpegFormatWarning ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-2xs text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />
                    <span>
                      本机未检测到 ffmpeg，NeroNet 发送 {activeFormat.toUpperCase()}{" "}
                      语音条可能触发转码缺失（发送失败时会自动回退 WAV），建议直接选用 WAV。
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={handleSwitchActiveFormatToWav}
                  >
                    一键切换 WAV
                  </Button>
                </div>
              ) : null}

              {previewAudioUrl ? (
                <div className="rounded-lg border border-primary/35 bg-background/75 p-2">
                  <audio
                    controls
                    src={previewAudioUrl}
                    className="h-9 w-full"
                    onError={() =>
                      setPreviewError(
                        "试听音频解码失败，请尝试切换输出格式为 WAV（推荐）后重新合成试听。",
                      )
                    }
                  />
                </div>
              ) : null}

              {previewError ? (
                <div className="rounded-lg border border-destructive/40 bg-destructive/8 px-3 py-2 text-[11px] text-destructive">
                  {previewError}
                </div>
              ) : null}

              {sendTestResult ? (
                <div
                  className={cn(
                    "rounded-lg border px-3 py-2 text-2xs",
                    sendTestResult.ok
                      ? "border-success/40 bg-success/8 text-foreground"
                      : "border-destructive/40 bg-destructive/8 text-destructive",
                  )}
                >
                  {sendTestResult.message}
                </div>
              ) : null}

              {testResult ? (
                <div
                  className={cn(
                    "rounded-lg border px-3 py-2 text-[11px]",
                    testResult.ok
                      ? "border-success/40 bg-success/8 text-foreground"
                      : "border-warning/40 bg-warning/10 text-foreground",
                  )}
                >
                  {testResult.message}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
              <span className="text-[10.5px] text-muted-foreground">
                点击保存后立即对 QQ 私聊与群聊生效，无需重启主程序。
              </span>
              <Button type="button" size="sm" disabled={saving} onClick={() => void handleSave()}>
                <SaveIcon className="size-3.5" />
                {saving ? "保存中…" : "保存语音配置"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
