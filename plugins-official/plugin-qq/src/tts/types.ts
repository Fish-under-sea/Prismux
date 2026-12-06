export type QqTtsProviderMode = "disabled" | "fish_audio_free" | "generic_api" | "local";
export type QqTtsGenericProtocol = "openai_speech" | "fish_audio" | "custom_json";
export type QqTtsAudioFormat = "mp3" | "wav" | "opus";

export const FISH_AUDIO_API_ORIGIN = "https://api.fish.audio";
export const FISH_AUDIO_TTS_ENDPOINT = `${FISH_AUDIO_API_ORIGIN}/v1/tts`;
export const FISH_AUDIO_MODEL_SEARCH_ENDPOINT = `${FISH_AUDIO_API_ORIGIN}/model`;
export const FISH_AUDIO_DEVELOPERS_URL = "https://fish.audio/zh-CN/app/developers/";
/** 强制锁定 Fish Audio 免费模型，杜绝意外扣费。 */
export const FISH_AUDIO_FREE_MODEL = "s3-pro-free" as const;

export interface FishAudioHotVoicePreset {
  readonly id: string;
  readonly label: string;
  readonly query: string;
  readonly tag: string;
  readonly description: string;
}

export const FISH_AUDIO_HOT_VOICE_PRESETS: ReadonlyArray<FishAudioHotVoicePreset> = [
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
  {
    id: "preset-anime-catgirl",
    label: "动漫猫娘",
    query: "猫娘",
    tag: "角色扮演",
    description: "元气可爱的动漫猫娘音色，配合表情包效果极佳。",
  },
  {
    id: "preset-news-anchor",
    label: "新闻播报",
    query: "播音",
    tag: "专业清晰",
    description: "字正腔圆的播音腔，适合日报摘要与任务播报。",
  },
];

export interface QqTtsTriggerConfig {
  /** 识别显式语音口令（/voice、发语音、语音回复、读给我听等）。 */
  enableCommandTrigger: boolean;
  /** 收到对方 QQ 语音消息时自动使用语音回应。 */
  replyToIncomingVoice: boolean;
  /** 可选：日常回复自动附带语音（默认 false，防打扰与省配额）。 */
  autoVoiceForAllReplies: boolean;
  /** 发语音时同步保留文字气泡（默认 true，便于搜索与听不清时对照）。 */
  alsoSendText: boolean;
  /** 触发 TTS 的最大正文字符数（默认 240，范围 30–800）。 */
  maxChars: number;
  /** 同一会话自动语音冷却毫秒数（默认 5000 ms）。 */
  cooldownMs: number;
}

export interface QqTtsFishAudioConfig {
  /** 固定锁定 "s3-pro-free"，运行时硬校验防误调付费模型。 */
  model: typeof FISH_AUDIO_FREE_MODEL;
  /** 选中的音色 reference_id（留空时使用平台默认音色）。 */
  referenceId: string;
  /** 面板回显用音色名称（如「曼波」「影视解说」）。 */
  voiceLabel: string;
  /** 输出音频格式（默认 wav：NeroNet 等协议端免 ffmpeg 原生直发 QQ 语音条）。 */
  format: QqTtsAudioFormat;
}

export interface QqTtsEndpointBackendConfig {
  protocol: QqTtsGenericProtocol;
  endpointUrl: string;
  model: string;
  voice: string;
  format: QqTtsAudioFormat;
  speed: number;
}

export interface QqTtsConfig {
  mode: QqTtsProviderMode;
  trigger: QqTtsTriggerConfig;
  fishAudio: QqTtsFishAudioConfig;
  genericApi: QqTtsEndpointBackendConfig;
  local: QqTtsEndpointBackendConfig;
}

export interface QqTtsConfigPatch {
  mode?: QqTtsProviderMode;
  trigger?: Partial<QqTtsTriggerConfig>;
  fishAudio?: Partial<QqTtsFishAudioConfig>;
  genericApi?: Partial<QqTtsEndpointBackendConfig>;
  local?: Partial<QqTtsEndpointBackendConfig>;
}

export interface LegacyOptionalTtsFields {
  readonly optionalTtsEnabled?: boolean;
  readonly optionalTtsEndpoint?: string;
  readonly optionalTtsVoice?: string;
}

export const DEFAULT_QQ_TTS_CONFIG: QqTtsConfig = {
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
    model: FISH_AUDIO_FREE_MODEL,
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

function normalizeMode(value: unknown): QqTtsProviderMode {
  if (
    value === "disabled" ||
    value === "fish_audio_free" ||
    value === "generic_api" ||
    value === "local"
  ) {
    return value;
  }
  return "disabled";
}

function normalizeProtocol(value: unknown, fallback: QqTtsGenericProtocol): QqTtsGenericProtocol {
  if (value === "openai_speech" || value === "fish_audio" || value === "custom_json") {
    return value;
  }
  return fallback;
}

function normalizeFormat(value: unknown, fallback: QqTtsAudioFormat): QqTtsAudioFormat {
  if (value === "mp3" || value === "wav" || value === "opus") {
    return value;
  }
  return fallback;
}

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function cleanString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

export function normalizeQqTtsConfig(
  raw?: QqTtsConfigPatch | Partial<QqTtsConfig> | null,
  base: QqTtsConfig = DEFAULT_QQ_TTS_CONFIG,
): QqTtsConfig {
  const input = raw ?? {};
  return {
    mode: input.mode !== undefined ? normalizeMode(input.mode) : base.mode,
    trigger: {
      enableCommandTrigger:
        typeof input.trigger?.enableCommandTrigger === "boolean"
          ? input.trigger.enableCommandTrigger
          : base.trigger.enableCommandTrigger,
      replyToIncomingVoice:
        typeof input.trigger?.replyToIncomingVoice === "boolean"
          ? input.trigger.replyToIncomingVoice
          : base.trigger.replyToIncomingVoice,
      autoVoiceForAllReplies:
        typeof input.trigger?.autoVoiceForAllReplies === "boolean"
          ? input.trigger.autoVoiceForAllReplies
          : base.trigger.autoVoiceForAllReplies,
      alsoSendText:
        typeof input.trigger?.alsoSendText === "boolean"
          ? input.trigger.alsoSendText
          : base.trigger.alsoSendText,
      maxChars: Math.round(clampFinite(input.trigger?.maxChars, base.trigger.maxChars, 30, 800)),
      cooldownMs: Math.round(
        clampFinite(input.trigger?.cooldownMs, base.trigger.cooldownMs, 0, 300_000),
      ),
    },
    fishAudio: {
      // 无论入参为何，免费模式始终硬锁 "s3-pro-free"，严禁意外扣费。
      model: FISH_AUDIO_FREE_MODEL,
      referenceId: cleanString(input.fishAudio?.referenceId, base.fishAudio.referenceId),
      voiceLabel: cleanString(input.fishAudio?.voiceLabel, base.fishAudio.voiceLabel),
      format: normalizeFormat(input.fishAudio?.format, base.fishAudio.format),
    },
    genericApi: {
      protocol: normalizeProtocol(input.genericApi?.protocol, base.genericApi.protocol),
      endpointUrl: cleanString(input.genericApi?.endpointUrl, base.genericApi.endpointUrl),
      model: cleanString(input.genericApi?.model, base.genericApi.model) || "tts-1",
      voice: cleanString(input.genericApi?.voice, base.genericApi.voice),
      format: normalizeFormat(input.genericApi?.format, base.genericApi.format),
      speed:
        Math.round(clampFinite(input.genericApi?.speed, base.genericApi.speed, 0.5, 2.0) * 100) /
        100,
    },
    local: {
      protocol: normalizeProtocol(input.local?.protocol, base.local.protocol),
      endpointUrl: cleanString(input.local?.endpointUrl, base.local.endpointUrl),
      model: cleanString(input.local?.model, base.local.model),
      voice: cleanString(input.local?.voice, base.local.voice),
      format: normalizeFormat(input.local?.format, base.local.format),
      speed: Math.round(clampFinite(input.local?.speed, base.local.speed, 0.5, 2.0) * 100) / 100,
    },
  };
}

/**
 * 将历史 `features.optionalTts*` 扁平字段平滑迁移到新版 `QqTtsConfig`。
 */
export function migrateLegacyTtsConfig(legacy?: LegacyOptionalTtsFields | null): QqTtsConfig {
  const endpoint = cleanString(legacy?.optionalTtsEndpoint, "");
  const voice = cleanString(legacy?.optionalTtsVoice, "");
  const enabled = legacy?.optionalTtsEnabled === true && endpoint.length > 0;
  return normalizeQqTtsConfig({
    mode: enabled ? "local" : "disabled",
    local: {
      endpointUrl: endpoint,
      ...(voice ? { voice } : {}),
    },
  });
}

/**
 * 同步一份向下兼容的旧摘要字段，便于老版快照读取器继续展示。
 */
export function deriveLegacyOptionalTtsFields(config: QqTtsConfig): {
  optionalTtsEnabled: boolean;
  optionalTtsEndpoint: string;
  optionalTtsVoice: string;
} {
  if (config.mode === "disabled") {
    return {
      optionalTtsEnabled: false,
      optionalTtsEndpoint: config.local.endpointUrl,
      optionalTtsVoice: config.local.voice,
    };
  }
  if (config.mode === "fish_audio_free") {
    return {
      optionalTtsEnabled: true,
      optionalTtsEndpoint: FISH_AUDIO_TTS_ENDPOINT,
      optionalTtsVoice:
        config.fishAudio.voiceLabel || config.fishAudio.referenceId || "s3-pro-free",
    };
  }
  if (config.mode === "generic_api") {
    return {
      optionalTtsEnabled: true,
      optionalTtsEndpoint: config.genericApi.endpointUrl,
      optionalTtsVoice: config.genericApi.voice || config.genericApi.model,
    };
  }
  return {
    optionalTtsEnabled: true,
    optionalTtsEndpoint: config.local.endpointUrl,
    optionalTtsVoice: config.local.voice,
  };
}

export function getActiveTtsAudioFormat(config: QqTtsConfig): QqTtsAudioFormat {
  if (config.mode === "fish_audio_free") return config.fishAudio.format;
  if (config.mode === "generic_api") return config.genericApi.format;
  if (config.mode === "local") return config.local.format;
  return "wav";
}

/**
 * 返回将当前激活模式音频格式覆写为指定格式的新配置（用于协议端缺少 ffmpeg 时无副作用回退 WAV）。
 */
export function withTtsAudioFormat(config: QqTtsConfig, format: QqTtsAudioFormat): QqTtsConfig {
  if (config.mode === "fish_audio_free") {
    return { ...config, fishAudio: { ...config.fishAudio, format } };
  }
  if (config.mode === "generic_api") {
    return { ...config, genericApi: { ...config.genericApi, format } };
  }
  if (config.mode === "local") {
    return { ...config, local: { ...config.local, format } };
  }
  return config;
}
