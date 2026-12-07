import type { QqTtsConfig } from "./types.js";

export type QqVoiceTriggerReason = "command" | "incoming_voice" | "auto";

export interface InboundVoiceTriggerIntent {
  readonly reason: Exclude<QqVoiceTriggerReason, "auto">;
  readonly requestedAtMs: number;
}

const EXPLICIT_VOICE_COMMAND_RE =
  /(?:^|[\s,，。！？!?:：;；、()（）【】[\]])\/(?:voice|tts|speak)\b|(?:用语音|发语音|发个语音|语音回复|语音发给我|语音打个招呼|语音打招呼|语音说(?:一句|句话|一下|声)|语音来(?:一句|一段|个)|语音聊(?:两句|一下)|语音回(?:我|一下)|语音给(?:我|大家)|说句语音|转语音|读给我听|念给我听|说给我听|来段语音|给我来段语音|发条语音)/i;

const NON_SPEECH_SYSTEM_REPLY_RE =
  /^\s*【[^】]{0,24}(?:权限审批请求|审批回执|错误|告警|安全护栏|系统通知|群公告)[^】]{0,20}】/;

const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const URL_RE = /https?:\/\/[^\s<>()[\]"'，。！？；：、]+/gi;
const CONTROL_TOKEN_RE = /\[(?:SILENT|REPLY|POKE|AT:[^\]]*|REACT:[^\]]*|STICKER:[^\]]*)\]/gi;
const DELIVERY_DIRECTIVE_RE =
  /<<<(?:MSG|CARD|END_CARD|HTML_CARD|END_HTML_CARD|FORWARD(?::[^>\r\n]+)?|END_FORWARD|NODE(?::[^>\r\n]+)?|ATTACH:[^>\r\n]+)>>>/gi;
const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\(([^)\n]+)\)/g;
const MARKDOWN_FORMATTING_RE = /(?:^|\n)\s*#{1,6}\s+|[*_~]{1,3}([^*_~\n]+)[*_~]{1,3}|^\s*>\s?/gm;

/**
 * 识别入站 QQ 消息是否触发了按需语音意图：
 * - 显式口令（`/voice`、`发语音`、`语音回复`、`读给我听` 等）
 * - 入站包含 QQ 语音段（`record`）
 */
export function detectInboundVoiceTriggerIntent(
  rawText: string,
  hasIncomingVoiceSegment: boolean,
  nowMs: number = Date.now(),
): InboundVoiceTriggerIntent | null {
  if (EXPLICIT_VOICE_COMMAND_RE.test(rawText.trim())) {
    return { reason: "command", requestedAtMs: nowMs };
  }
  if (hasIncomingVoiceSegment) {
    return { reason: "incoming_voice", requestedAtMs: nowMs };
  }
  return null;
}

/**
 * 将回复正文清洗为适合 TTS 朗读的自然口语文本（剥离代码块、URL、控制令牌与 Markdown 语法）。
 */
export function extractSpeechText(rawText: string): string {
  const withoutBlocks = rawText
    .replace(FENCED_CODE_RE, " ")
    .replace(DELIVERY_DIRECTIVE_RE, " ")
    .replace(CONTROL_TOKEN_RE, " ")
    .replace(MARKDOWN_LINK_RE, "$1")
    .replace(URL_RE, " ")
    .replace(INLINE_CODE_RE, "$1")
    .replace(MARKDOWN_FORMATTING_RE, (_match, inner?: string) =>
      inner !== undefined ? inner : "\n",
    )
    .replace(/[|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return withoutBlocks;
}

export interface ShouldSynthesizeQqVoiceInput {
  readonly config: QqTtsConfig;
  readonly replyText: string;
  readonly pendingIntentReason?: Exclude<QqVoiceTriggerReason, "auto"> | null;
  /** 显式要求通过当前配置的 QQ 插件 TTS 合成语音（如主秘书调用 `prismux_chief_reply_channel(voice: true)`）。 */
  readonly explicitVoice?: boolean;
  /** 可选：显式指定待朗读口语正文（优先于 `replyText`）。 */
  readonly explicitVoiceText?: string;
  readonly lastVoiceSentAtMs?: number | null;
  readonly nowMs?: number;
}

export interface ShouldSynthesizeQqVoiceDecision {
  readonly shouldSpeak: boolean;
  readonly reason?: QqVoiceTriggerReason;
  readonly skipReason?: string;
  readonly speechText?: string;
}

/**
 * 纯函数判定：当前出站回复是否应调用 TTS 合成语音条（群聊与私聊对主人完全等价执行）。
 */
export function shouldSynthesizeQqVoice(
  input: ShouldSynthesizeQqVoiceInput,
): ShouldSynthesizeQqVoiceDecision {
  const { config } = input;
  if (config.mode === "disabled") {
    return { shouldSpeak: false, skipReason: "disabled" };
  }

  const candidateRaw =
    typeof input.explicitVoiceText === "string" && input.explicitVoiceText.trim().length > 0
      ? input.explicitVoiceText.trim()
      : input.replyText.trim();
  if (!candidateRaw || (!input.explicitVoice && NON_SPEECH_SYSTEM_REPLY_RE.test(candidateRaw))) {
    return { shouldSpeak: false, skipReason: "system_or_empty" };
  }

  let matchedReason: QqVoiceTriggerReason | null = null;
  if (input.explicitVoice === true) {
    matchedReason = "command";
  } else if (input.pendingIntentReason === "command" && config.trigger.enableCommandTrigger) {
    matchedReason = "command";
  } else if (
    input.pendingIntentReason === "incoming_voice" &&
    config.trigger.replyToIncomingVoice
  ) {
    matchedReason = "incoming_voice";
  } else if (config.trigger.autoVoiceForAllReplies) {
    matchedReason = "auto";
  }

  if (matchedReason === null) {
    return { shouldSpeak: false, skipReason: "not_triggered" };
  }

  const nowMs = input.nowMs ?? Date.now();
  // 显式口令与显式 MCP 语音发送不受自动冷却限制；自动语音与语音回应遵守冷却防止连续刷屏语音。
  if (
    matchedReason !== "command" &&
    config.trigger.cooldownMs > 0 &&
    typeof input.lastVoiceSentAtMs === "number" &&
    nowMs - input.lastVoiceSentAtMs < config.trigger.cooldownMs
  ) {
    return { shouldSpeak: false, skipReason: "cooldown" };
  }

  const speechText = extractSpeechText(candidateRaw);
  if (!speechText) {
    return { shouldSpeak: false, skipReason: "empty_after_clean" };
  }
  if (speechText.length > config.trigger.maxChars) {
    return { shouldSpeak: false, skipReason: "exceeds_max_chars" };
  }

  return {
    shouldSpeak: true,
    reason: matchedReason,
    speechText,
  };
}
