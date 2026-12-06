import { resolveTtsSynthesisUrl, validateTtsEndpointUrl } from "./security.js";
import { extractSpeechText } from "./trigger.js";
import {
  FISH_AUDIO_FREE_MODEL,
  FISH_AUDIO_MODEL_SEARCH_ENDPOINT,
  FISH_AUDIO_TTS_ENDPOINT,
  type QqTtsAudioFormat,
  type QqTtsConfig,
} from "./types.js";

const TTS_REQUEST_TIMEOUT_MS = 18_000;
const TTS_MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MiB hard cap

export interface QqTtsSynthesisResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly audioBase64?: string;
  readonly mimeType?: string;
  readonly formatUsed?: QqTtsAudioFormat;
  readonly bytes?: number;
  readonly latencyMs: number;
  readonly modelUsed?: string;
  readonly message: string;
  readonly error?: string;
}

/**
 * 根据音频魔数与期望格式推断扩展名，便于无扩展名 `base64://` 被协议端拒收时落盘带准确后缀的短生命周期临时文件。
 */
export function inferAudioExtensionFromBuffer(
  buf: Buffer,
  fallbackFormat: QqTtsAudioFormat = "wav",
): ".wav" | ".silk" | ".mp3" | ".ogg" {
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return ".wav";
  }
  if (
    (buf.length >= 10 &&
      buf[0] === 0x02 &&
      buf.subarray(1, 10).toString("ascii") === "#!SILK_V3") ||
    (buf.length >= 9 && buf.subarray(0, 9).toString("ascii") === "#!SILK_V3")
  ) {
    return ".silk";
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return ".ogg";
  }
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)
  ) {
    return ".mp3";
  }
  if (fallbackFormat === "wav") return ".wav";
  if (fallbackFormat === "opus") return ".ogg";
  return ".mp3";
}

/**
 * 识别 OneBot 协议端因缺少 ffmpeg / 语音转码器导致的 `record` 发送失败（如 NeroNet `NERONET_RECORD_CONVERTER_MISSING`）。
 */
export function isOneBotRecordConverterMissingError(errorText: string): boolean {
  return /NERONET_RECORD_CONVERTER_MISSING|ffmpeg|converter|transcode|silk.*convert|转码|编码器缺失/i.test(
    errorText,
  );
}

export interface FishAudioVoiceSearchItem {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly author: string;
  readonly taskCount: number;
  readonly languages: readonly string[];
  readonly coverImage?: string;
}

export interface FishAudioVoiceSearchResult {
  readonly ok: boolean;
  readonly voices: readonly FishAudioVoiceSearchItem[];
  readonly message: string;
  readonly error?: string;
}

function mimeTypeForFormat(
  format: QqTtsAudioFormat,
  headerContentType?: string | null,
  audioBuf?: Buffer,
): string {
  const ct = headerContentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  // Chromium `<audio>` requires `audio/ogg` for Ogg/Opus streams instead of bare `audio/opus`.
  if (
    ct === "audio/opus" ||
    (audioBuf && audioBuf.length >= 4 && audioBuf.subarray(0, 4).toString("ascii") === "OggS")
  ) {
    return "audio/ogg";
  }
  if (ct.startsWith("audio/") || ct === "application/octet-stream") {
    return ct === "application/octet-stream" ? mimeTypeForFormat(format, null) : ct;
  }
  switch (format) {
    case "wav":
      return "audio/wav";
    case "opus":
      return "audio/ogg";
    default:
      return "audio/mpeg";
  }
}

async function readResponseWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function extractReadableHttpError(status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const detail =
      typeof parsed["message"] === "string"
        ? parsed["message"]
        : typeof parsed["detail"] === "string"
          ? parsed["detail"]
          : typeof parsed["error"] === "string"
            ? parsed["error"]
            : typeof parsed["error"] === "object" &&
                parsed["error"] !== null &&
                typeof (parsed["error"] as Record<string, unknown>)["message"] === "string"
              ? String((parsed["error"] as Record<string, unknown>)["message"])
              : "";
    if (detail) return `HTTP ${status}: ${detail.slice(0, 180)}`;
  } catch {
    // plain text body
  }
  return `HTTP ${status}: ${trimmed.slice(0, 180)}`;
}

/**
 * 统一多模式 QQ 语音合成入口（Fish Audio s3-pro-free / 通用协议 + Key / 本机部署）。
 * 绝不抛未捕获异常，始终返回结构化结果，便于出站链路无感降级为纯文字。
 */
export async function synthesizeQqSpeech(input: {
  readonly text: string;
  readonly config: QqTtsConfig;
  readonly apiKey?: string | null;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly skipLengthCheck?: boolean;
}): Promise<QqTtsSynthesisResult> {
  const startedAt = Date.now();
  const fetchFn = input.fetchFn ?? fetch;
  const timeoutMs = input.timeoutMs ?? TTS_REQUEST_TIMEOUT_MS;
  const { config } = input;

  if (config.mode === "disabled") {
    return {
      ok: false,
      skipped: true,
      latencyMs: 0,
      message: "可选语音（TTS）当前未启用。",
    };
  }

  const speechText = extractSpeechText(input.text);
  if (!speechText) {
    return {
      ok: false,
      skipped: true,
      latencyMs: 0,
      message: "清洗后无可朗读正文，已跳过语音合成。",
    };
  }
  if (!input.skipLengthCheck && speechText.length > config.trigger.maxChars) {
    return {
      ok: false,
      skipped: true,
      latencyMs: 0,
      message: `正文长度（${speechText.length} 字）超出单条语音上限（${config.trigger.maxChars} 字），已自动跳过。`,
    };
  }

  const apiKey = input.apiKey?.trim() ?? "";

  let targetUrl: string;
  let headers: Record<string, string>;
  let body: Record<string, unknown>;
  let expectedFormat: QqTtsAudioFormat;
  let modelUsed: string;

  if (config.mode === "fish_audio_free") {
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        message: "请先在面板中配置 Fish Audio API 密钥（从开发者平台免费创建）。",
        error: "missing_fish_audio_api_key",
      };
    }
    targetUrl = FISH_AUDIO_TTS_ENDPOINT;
    expectedFormat = config.fishAudio.format;
    modelUsed = FISH_AUDIO_FREE_MODEL;
    headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // 硬锁免费模型请求头，杜绝任何情况误扣费。
      model: FISH_AUDIO_FREE_MODEL,
    };
    body = {
      text: speechText,
      format: expectedFormat,
      ...(config.fishAudio.referenceId ? { reference_id: config.fishAudio.referenceId } : {}),
    };
  } else {
    const backend = config.mode === "generic_api" ? config.genericApi : config.local;
    const resolved = resolveTtsSynthesisUrl(config.mode, backend.endpointUrl, backend.protocol);
    if (!resolved.ok || !resolved.normalizedUrl) {
      return {
        ok: false,
        latencyMs: 0,
        message: resolved.message ?? "TTS 端点校验未通过。",
        error: resolved.message ?? "invalid_endpoint",
      };
    }
    targetUrl = resolved.normalizedUrl;
    expectedFormat = backend.format;
    modelUsed =
      backend.model || (backend.protocol === "fish_audio" ? FISH_AUDIO_FREE_MODEL : "tts-1");
    headers = {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(backend.protocol === "fish_audio" ? { model: modelUsed } : {}),
    };
    if (backend.protocol === "fish_audio") {
      body = {
        text: speechText,
        format: expectedFormat,
        ...(backend.voice ? { reference_id: backend.voice } : {}),
      };
    } else if (backend.protocol === "custom_json") {
      body = {
        text: speechText,
        ...(backend.model ? { model: backend.model } : {}),
        ...(backend.voice ? { voice: backend.voice } : {}),
        format: expectedFormat,
        speed: backend.speed,
      };
    } else {
      body = {
        model: modelUsed,
        input: speechText,
        voice: backend.voice || "alloy",
        response_format: expectedFormat,
        speed: backend.speed,
      };
    }
  }

  try {
    const response = await readResponseWithTimeout(
      targetUrl,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      },
      timeoutMs,
      fetchFn,
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!response.ok) {
      const errBody = await response.text().catch(() => "");
      const detail = extractReadableHttpError(response.status, errBody);
      return {
        ok: false,
        latencyMs,
        modelUsed,
        message: `语音合成失败（${detail}）。`,
        error: detail,
      };
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("application/json")) {
      const jsonText = await response.text().catch(() => "");
      return {
        ok: false,
        latencyMs,
        modelUsed,
        message: `TTS 服务返回了 JSON 而非音频流：${extractReadableHttpError(response.status, jsonText)}`,
        error: "unexpected_json_response",
      };
    }

    const arrayBuf = await response.arrayBuffer();
    if (arrayBuf.byteLength === 0) {
      return {
        ok: false,
        latencyMs,
        modelUsed,
        message: "TTS 服务返回了空音频数据。",
        error: "empty_audio",
      };
    }
    if (arrayBuf.byteLength > TTS_MAX_AUDIO_BYTES) {
      return {
        ok: false,
        latencyMs,
        modelUsed,
        message: `合成音频超过体积上限（${(arrayBuf.byteLength / (1024 * 1024)).toFixed(1)} MB > 8 MB）。`,
        error: "audio_too_large",
      };
    }

    const buf = Buffer.from(arrayBuf);
    const mimeType = mimeTypeForFormat(expectedFormat, contentType, buf);
    return {
      ok: true,
      audioBase64: buf.toString("base64"),
      mimeType,
      formatUsed: expectedFormat,
      bytes: buf.byteLength,
      latencyMs,
      modelUsed,
      message: `合成成功（${modelUsed} · ${expectedFormat.toUpperCase()} · ${latencyMs} ms · ${(buf.byteLength / 1024).toFixed(1)} KB）。`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      latencyMs,
      modelUsed,
      message: `语音合成请求异常：${reason}`,
      error: reason,
    };
  }
}

/**
 * 调用 Fish Audio 官方 `/model` 接口按关键词检索热门音色（如「曼波」「影视解说」），
 * 返回可直接填入 `reference_id` 的音色清单。
 */
export async function searchFishAudioVoices(input: {
  readonly query: string;
  readonly apiKey?: string | null;
  readonly pageSize?: number;
  readonly fetchFn?: typeof fetch;
}): Promise<FishAudioVoiceSearchResult> {
  const fetchFn = input.fetchFn ?? fetch;
  const apiKey = input.apiKey?.trim() ?? "";
  const query = input.query.trim();
  const pageSize = Math.max(1, Math.min(20, Math.round(input.pageSize ?? 12)));

  const params = new URLSearchParams({
    page_size: String(pageSize),
    sort_by: "task_count",
  });
  if (query) {
    params.set("title", query);
  }
  const url = `${FISH_AUDIO_MODEL_SEARCH_ENDPOINT}?${params.toString()}`;

  try {
    const response = await readResponseWithTimeout(
      url,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
      },
      10_000,
      fetchFn,
    );
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const detail = extractReadableHttpError(response.status, errText);
      return {
        ok: false,
        voices: [],
        message:
          response.status === 401
            ? "Fish Audio API 密钥无效或未填写，请先填入密钥后再搜索音色。"
            : `检索 Fish Audio 音色失败（${detail}）。`,
        error: detail,
      };
    }

    const data = (await response.json()) as {
      readonly items?: ReadonlyArray<Record<string, unknown>>;
    };
    const rawItems = Array.isArray(data?.items) ? data.items : [];
    const voices: FishAudioVoiceSearchItem[] = [];
    for (const item of rawItems) {
      const id =
        typeof item["_id"] === "string"
          ? item["_id"].trim()
          : typeof item["id"] === "string"
            ? item["id"].trim()
            : "";
      const title = typeof item["title"] === "string" ? item["title"].trim() : "";
      if (!id || !title) continue;
      const authorObj =
        typeof item["author"] === "object" && item["author"] !== null
          ? (item["author"] as Record<string, unknown>)
          : null;
      const author =
        typeof authorObj?.["nickname"] === "string"
          ? authorObj["nickname"].trim()
          : typeof authorObj?.["name"] === "string"
            ? authorObj["name"].trim()
            : "Fish Audio";
      const description =
        typeof item["description"] === "string" ? item["description"].trim().slice(0, 120) : "";
      const taskCount =
        typeof item["task_count"] === "number" && Number.isFinite(item["task_count"])
          ? Math.max(0, Math.round(item["task_count"]))
          : 0;
      const languages = Array.isArray(item["languages"])
        ? item["languages"].filter((lang): lang is string => typeof lang === "string")
        : [];
      const coverImage =
        typeof item["cover_image"] === "string" && /^https?:\/\//i.test(item["cover_image"])
          ? item["cover_image"]
          : undefined;
      voices.push({
        id,
        title,
        description,
        author,
        taskCount,
        languages,
        ...(coverImage ? { coverImage } : {}),
      });
    }

    return {
      ok: true,
      voices,
      message:
        voices.length > 0
          ? `已找到 ${voices.length} 个热门音色（按热度排序）。`
          : `未检索到与「${query}」匹配的公开音色，可尝试换个关键词或直接粘贴 reference_id。`,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      voices: [],
      message: `无法连接 Fish Audio 音色库：${reason}`,
      error: reason,
    };
  }
}

/**
 * 统一连通性测试：
 * - `fish_audio_free`：校验 API 密钥并通过 `/model?page_size=1` 验证授权连通（零额度消耗）
 * - `generic_api` / `local`：校验端点安全性并探测连通状态
 */
export async function testQqTtsConfiguration(input: {
  readonly config: QqTtsConfig;
  readonly apiKey?: string | null;
  readonly fetchFn?: typeof fetch;
}): Promise<{ ok: boolean; status?: number; latencyMs: number; message: string }> {
  const startedAt = Date.now();
  const fetchFn = input.fetchFn ?? fetch;
  const { config } = input;
  const apiKey = input.apiKey?.trim() ?? "";

  if (config.mode === "disabled") {
    return {
      ok: false,
      latencyMs: 0,
      message: "语音（TTS）当前为关闭状态，请先选择一个语音模式。",
    };
  }

  if (config.mode === "fish_audio_free") {
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        message: "请先粘贴 Fish Audio API 密钥（免费创建），再测试连通性。",
      };
    }
    const probe = await searchFishAudioVoices({ query: "曼波", pageSize: 1, apiKey, fetchFn });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (probe.ok) {
      return {
        ok: true,
        status: 200,
        latencyMs,
        message: `Fish Audio API 鉴权通过（${latencyMs} ms），已硬锁免费模型 s3-pro-free。`,
      };
    }
    return {
      ok: false,
      latencyMs,
      message: probe.message,
    };
  }

  const backend = config.mode === "generic_api" ? config.genericApi : config.local;
  const check = validateTtsEndpointUrl(config.mode, backend.endpointUrl);
  if (!check.ok || !check.normalizedUrl) {
    return { ok: false, latencyMs: 0, message: check.message ?? "无效的 TTS 端点 URL。" };
  }

  try {
    const res = await readResponseWithTimeout(
      check.normalizedUrl,
      {
        method: "GET",
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      },
      6_000,
      fetchFn,
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    // 很多 /v1/audio/speech 仅接受 POST（GET 返回 405/404/401 均说明网络已通达）
    const reachable = res.status < 500;
    return {
      ok: reachable,
      status: res.status,
      latencyMs,
      message: reachable
        ? `${config.mode === "local" ? "本机" : "云端/通用"} TTS 端点已响应（HTTP ${res.status}，${latencyMs} ms），建议点击「合成并试听」做全链路验证。`
        : `TTS 端点返回服务端错误（HTTP ${res.status}）。`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      ok: false,
      latencyMs,
      message: `无法连接 TTS 端点：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
