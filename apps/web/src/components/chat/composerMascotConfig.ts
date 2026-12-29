import { getBrowserLocalStorage } from "../../lib/storageFacade";
import { resolveAgentBrandId, type AgentBrandId } from "../../prismux/agentBrand";
import { normalizeMascotOverrideHarnessId } from "./composerMascotHarness";
import {
  clampMascotPositionRatio,
  MASCOT_DEFAULT_POSITION_RATIO,
  type MascotDisplayMode,
} from "./composerMascotFsm";
import {
  COMPOSER_MASCOTS_PLUGIN_ID,
  COMPOSER_MASCOT_CONFIG_CHANGED_EVENT,
  type ActiveComposerMascotPlugin,
} from "./useComposerMascotPlugin";

export const COMPOSER_MASCOT_ACTION_EVENT = "prismux:composer-mascot-action";

export type ComposerMascotActionType = "play-prop" | "reset-position" | "rest";

export function dispatchComposerMascotAction(action: ComposerMascotActionType): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(COMPOSER_MASCOT_ACTION_EVENT, { detail: { action } }));
}

const LOCAL_OVERRIDE_STORAGE_KEY = "prismux:composer-mascot:override-harness";
const VALID_MASCOT_SIZES = [48, 64, 80] as const;
type MascotPixelSize = (typeof VALID_MASCOT_SIZES)[number];
export interface MascotPluginConfig {
  readonly enabled: boolean;
  readonly mode: MascotDisplayMode;
  readonly sizePx: MascotPixelSize;
  readonly positionXRatio: number;
  /** 手动指定的角色，留空时跟随当前模型。 */
  readonly overrideHarnessId: string | null;
  /** 允许节日和节气动画以及屋檐道具互动。 */
  readonly seasonalInteractionEnabled: boolean;
}

export const DEFAULT_MASCOT_PLUGIN_CONFIG: MascotPluginConfig = {
  enabled: true,
  mode: "peek-first",
  sizePx: 64,
  positionXRatio: MASCOT_DEFAULT_POSITION_RATIO,
  overrideHarnessId: null,
  seasonalInteractionEnabled: true,
};
const DEFAULT_PLUGIN_CONFIG = DEFAULT_MASCOT_PLUGIN_CONFIG;

let memoryOverrideState: { hasValue: boolean; value: string | null } = {
  hasValue: false,
  value: null,
};
export function readLocalOverrideHarnessId(): string | null {
  if (memoryOverrideState.hasValue) {
    return memoryOverrideState.value;
  }
  if (typeof window === "undefined") return null;
  try {
    const resolved = normalizeMascotOverrideHarnessId(
      getBrowserLocalStorage()?.getItem(LOCAL_OVERRIDE_STORAGE_KEY),
    );
    memoryOverrideState = { hasValue: true, value: resolved };
    return resolved;
  } catch {
    return null;
  }
}

export function writeLocalOverrideHarnessId(value: string | null): void {
  const normalized = normalizeMascotOverrideHarnessId(value);
  memoryOverrideState = { hasValue: true, value: normalized };
  if (typeof window === "undefined") return;
  try {
    if (normalized === null) {
      getBrowserLocalStorage()?.removeItem(LOCAL_OVERRIDE_STORAGE_KEY);
    } else {
      getBrowserLocalStorage()?.setItem(LOCAL_OVERRIDE_STORAGE_KEY, normalized);
    }
  } catch {
    // 受限存储下使用内存中的设置。
  }
}
export function normalizeMascotConfig(
  raw?: Partial<MascotPluginConfig> | null,
  fallbackOverrideHarnessId: string | null = null,
): MascotPluginConfig {
  const sizeCandidate = raw?.sizePx;
  const sizePx: MascotPixelSize =
    sizeCandidate === 48 || sizeCandidate === 64 || sizeCandidate === 80
      ? sizeCandidate
      : DEFAULT_PLUGIN_CONFIG.sizePx;
  const mode: MascotDisplayMode = raw?.mode === "full" ? "full" : "peek-first";
  const enabled = typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULT_PLUGIN_CONFIG.enabled;
  const positionXRatio = clampMascotPositionRatio(
    typeof raw?.positionXRatio === "number"
      ? raw.positionXRatio
      : DEFAULT_PLUGIN_CONFIG.positionXRatio,
  );
  const hasExplicitOverride =
    raw !== null &&
    raw !== undefined &&
    Object.prototype.hasOwnProperty.call(raw, "overrideHarnessId");
  const overrideHarnessId = hasExplicitOverride
    ? normalizeMascotOverrideHarnessId(raw.overrideHarnessId)
    : normalizeMascotOverrideHarnessId(fallbackOverrideHarnessId);
  const seasonalInteractionEnabled =
    typeof raw?.seasonalInteractionEnabled === "boolean"
      ? raw.seasonalInteractionEnabled
      : DEFAULT_PLUGIN_CONFIG.seasonalInteractionEnabled;
  return {
    enabled,
    mode,
    sizePx,
    positionXRatio,
    overrideHarnessId,
    seasonalInteractionEnabled,
  };
}

export function resolveMascotBrandId(harnessId: string | null | undefined): AgentBrandId {
  const normalized = (harnessId ?? "").trim().toLowerCase();
  switch (normalized) {
    case "claude":
      return "claude-code";
    case "gpt":
    case "openai":
      return "codex";
    case "deepseek":
      return "dsh";
    case "gemini":
    case "glm":
    case "qwen":
    case "grok":
    case "minimax":
    case "kimi":
    case "hunyuan":
    case "muse":
    case "mimo":
      return normalized;
    default:
      return resolveAgentBrandId(normalized);
  }
}

export function readMascotPluginConfig({
  manifest,
}: ActiveComposerMascotPlugin): MascotPluginConfig {
  return normalizeMascotConfig(manifest.config, readLocalOverrideHarnessId());
}

export function patchMascotPluginConfig(
  plugin: ActiveComposerMascotPlugin,
  patch: Partial<MascotPluginConfig>,
): void {
  const config = readMascotPluginConfig(plugin);
  const next = normalizeMascotConfig({ ...config, ...patch }, config.overrideHarnessId);
  if (Object.prototype.hasOwnProperty.call(patch, "overrideHarnessId")) {
    writeLocalOverrideHarnessId(next.overrideHarnessId);
  }
  window.dispatchEvent(
    new CustomEvent(COMPOSER_MASCOT_CONFIG_CHANGED_EVENT, { detail: { config: next } }),
  );
  void plugin.daemon
    .requestJson(`/v1/plugins/runtime/${COMPOSER_MASCOTS_PLUGIN_ID}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    })
    .catch(() => undefined);
}
