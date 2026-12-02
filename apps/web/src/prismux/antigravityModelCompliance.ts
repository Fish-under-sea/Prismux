const ANTIGRAVITY_FIRST_PARTY_MODEL_RE =
  /^(?:gemini|gemma|orchestrator|antigravity)(?:$|[.\-_:\s/])/i;

/**
 * Leaf SSOT helper (zero runtime imports) classifying whether a model slug under
 * Google Antigravity (`agy`) is a bundled third-party model (e.g. `claude-opus-5-5-*`,
 * `claude-sonnet-5-5-*`, `gpt-*`) rather than a Google first-party Gemini / default model.
 *
 * Under 2026-12-01 Google Antigravity Section 6, Gemini models are exempt in third-party
 * ACP clients without waiver, while bundled third-party models remain locked unless the
 * user signs the unified risk waiver and enables high-risk Antigravity extensions (Switch A).
 */
export function isAntigravityThirdPartyModelSlug(modelId: string | null | undefined): boolean {
  if (typeof modelId !== "string") return false;
  const trimmed = modelId.trim().toLowerCase();
  if (
    trimmed.length === 0 ||
    trimmed === "default" ||
    trimmed === "auto" ||
    trimmed === "antigravity-default" ||
    trimmed === "antigravity-commander"
  ) {
    return false;
  }
  const normalized = trimmed.replace(/^(?:google|vertex|models)\//, "");
  return !ANTIGRAVITY_FIRST_PARTY_MODEL_RE.test(normalized);
}
