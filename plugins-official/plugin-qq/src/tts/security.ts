import {
  FISH_AUDIO_API_ORIGIN,
  FISH_AUDIO_TTS_ENDPOINT,
  type QqTtsGenericProtocol,
  type QqTtsProviderMode,
} from "./types.js";

export interface TtsEndpointValidationResult {
  readonly ok: boolean;
  readonly normalizedUrl?: string;
  readonly message?: string;
}

const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
  "fd00:ec2::254",
]);

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1";
}

function isCloudMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (CLOUD_METADATA_HOSTS.has(lower)) return true;
  if (lower.startsWith("169.254.")) return true;
  return false;
}

/**
 * 针对不同部署模式执行分级的 SSRF 与协议安全校验：
 * - `fish_audio_free`：硬锁 `https://api.fish.audio/v1/tts`，防止密钥外泄到第三方主机。
 * - `local`：严格限制回环主机（127.0.0.1 / localhost / ::1）。
 * - `generic_api`：允许 HTTPS 或显式 HTTP 云端/私有部署，但永久封禁云厂商元数据地址与非 HTTP(S) 协议。
 */
export function validateTtsEndpointUrl(
  mode: QqTtsProviderMode,
  rawUrl: string,
): TtsEndpointValidationResult {
  if (mode === "disabled") {
    return { ok: false, message: "语音（TTS）当前处于关闭状态。" };
  }
  if (mode === "fish_audio_free") {
    return { ok: true, normalizedUrl: FISH_AUDIO_TTS_ENDPOINT };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      message:
        mode === "local"
          ? "请填写本机 TTS 服务地址（如 http://127.0.0.1:9880）。"
          : "请填写云端或通用协议 TTS 接口地址。",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "无效的 TTS 服务 URL，请检查协议与格式。" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "仅支持 http:// 或 https:// 协议的 TTS 端点。" };
  }

  if (isCloudMetadataHost(parsed.hostname)) {
    return {
      ok: false,
      message:
        "安全拦截：禁止访问云实例元数据地址（如 169.254.169.254 / metadata.google.internal）。",
    };
  }

  if (mode === "local" && !isLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      message:
        "本机模式安全限制：仅允许访问回环地址（127.0.0.1 / localhost / ::1）；如需云端服务请切换至「通用协议 + Key / 云端」。",
    };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

/**
 * 为 OpenAI 兼容协议自动补全 `/v1/audio/speech` 或 `/audio/speech` 路径；
 * 为 Fish 兼容协议自动补全 `/v1/tts`。
 */
export function resolveTtsSynthesisUrl(
  mode: QqTtsProviderMode,
  rawUrl: string,
  protocol: QqTtsGenericProtocol,
): TtsEndpointValidationResult {
  if (mode === "fish_audio_free") {
    return { ok: true, normalizedUrl: FISH_AUDIO_TTS_ENDPOINT };
  }
  const baseCheck = validateTtsEndpointUrl(mode, rawUrl);
  if (!baseCheck.ok || !baseCheck.normalizedUrl) {
    return baseCheck;
  }

  const parsed = new URL(baseCheck.normalizedUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");

  if (protocol === "openai_speech") {
    if (!cleanPath || cleanPath === "") {
      parsed.pathname = "/v1/audio/speech";
    } else if (cleanPath === "/v1") {
      parsed.pathname = "/v1/audio/speech";
    }
  } else if (protocol === "fish_audio") {
    if (parsed.origin === FISH_AUDIO_API_ORIGIN) {
      parsed.pathname = "/v1/tts";
    } else if (!cleanPath || cleanPath === "") {
      parsed.pathname = "/v1/tts";
    } else if (cleanPath === "/v1") {
      parsed.pathname = "/v1/tts";
    }
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}
