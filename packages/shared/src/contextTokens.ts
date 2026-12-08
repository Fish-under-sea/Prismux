/**
 * Shared CJK-aware text token estimator used across server (`contextBreakdownSummary`)
 * and web (`sessionTelemetry.logic`) so full-history baseline totals and live incremental
 * turn deltas agree without drift.
 */

export const ATTACHMENT_TOKEN_ALLOWANCE = 160;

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
  return Math.ceil(cjk * 1.15 + other / 3.8);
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
