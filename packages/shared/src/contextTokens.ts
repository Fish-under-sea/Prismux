/**
 * Shared CJK-aware text token estimator used across server (`contextBreakdownSummary`)
 * and web (`sessionTelemetry.logic`) so full-history baseline totals and live incremental
 * turn deltas agree without drift.
 *
 * Calibrated against modern BPE tokenizers (DeepSeek V3/V4, Claude 4, GPT-4o, Gemini 2.5):
 * CJK averages ~0.65 tok/char (common 2-char words merge into single BPE tokens) and
 * Latin/JSON/code averages ~0.25 tok/char (~4.0 chars/tok).
 */

export const ATTACHMENT_TOKEN_ALLOWANCE = 160;
/** Calibrated from real 41-tool DSH/MCP JSON schemas (~206 tok/built-in tool, ~242 tok/MCP tool). */
export const ESTIMATED_TOKENS_PER_BUILTIN_TOOL_SCHEMA = 205;
export const ESTIMATED_TOKENS_PER_MCP_TOOL_SCHEMA = 240;

export function estimateContextTextTokens(text: string | null | undefined): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.65 + other / 4.0);
}

/**
 * Returns true for host-emitted lifecycle placeholder items (e.g. `workspace-preparation`)
 * that are never part of the LLM prompt or tool-call transcript.
 */
export function isSyntheticHostToolItem(item: {
  readonly id?: string | null | undefined;
  readonly type?: string | null | undefined;
  readonly input?: unknown;
  readonly title?: unknown;
}): boolean {
  const id = typeof item.id === "string" ? item.id.toLowerCase() : "";
  if (id.includes("workspace-preparation") || id.includes("workspace_preparation")) {
    return true;
  }
  if (item.type === "command_execution") {
    const input = typeof item.input === "string" ? item.input.trim() : "";
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (
      input === "Preparing workspace" &&
      (title === "" || title === "Workspace ready" || title === "Preparing workspace")
    ) {
      return true;
    }
  }
  return false;
}

export function estimateUnknownPayloadTokens(value: unknown, maxChars = 24_000): number {
  if (typeof value === "string") {
    return estimateContextTextTokens(value.length > maxChars ? value.slice(0, maxChars) : value);
  }
  if (value === null || value === undefined) return 0;
  try {
    const serialized = JSON.stringify(value);
    if (!serialized) return 0;
    return estimateContextTextTokens(
      serialized.length > maxChars ? serialized.slice(0, maxChars) : serialized,
    );
  } catch {
    return 0;
  }
}
