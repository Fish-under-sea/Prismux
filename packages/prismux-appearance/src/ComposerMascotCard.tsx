import type { ReactNode } from "react";

export type MascotCardDisplayMode = "peek-first" | "full";
export type MascotCardPixelSize = 48 | 64 | 80;
export type MascotCardInstallState =
  | "loading"
  | "active"
  | "disabled"
  | "not-installed"
  | "offline";

export interface MascotCardConfig {
  readonly enabled: boolean;
  readonly mode: MascotCardDisplayMode;
  readonly sizePx: MascotCardPixelSize;
  readonly positionXRatio: number;
  readonly overrideHarnessId: string | null;
  readonly seasonalInteractionEnabled: boolean;
}

export interface MascotCardCatalogEntry {
  readonly harnessId: string;
  readonly displayName: string;
  readonly status: "ready" | "pending";
  readonly hasAtlas: boolean;
  readonly accentColor?: string;
}

export interface ComposerMascotCardProps {
  readonly labels?: typeof DEFAULT_LABELS;
  readonly id?: string;
  readonly installState: MascotCardInstallState;
  readonly config: MascotCardConfig;
  readonly catalog: ReadonlyArray<MascotCardCatalogEntry>;
  readonly defaultPositionRatio?: number;
  readonly onPatchConfig: (patch: Partial<MascotCardConfig>) => void;
  readonly onOpenPluginCenter?: () => void;
  /** Live active/detected harness ID so the card mirrors the roof mascot identity strip. */
  readonly detectedHarnessId?: string | null;
  readonly detectedHarnessLabel?: string | null;
  /** Optional host renderer for real AI brand logos (e.g. `<AgentBrandLogo />`). */
  readonly renderBrandIcon?: (harnessId: string, size: number) => ReactNode;
  /** Optional seasonal status & roof-prop trigger mirrored from the old quick menu. */
  readonly seasonalActive?: boolean;
  readonly seasonalBadgeLabel?: string | null;
  readonly seasonalPropLabel?: string | null;
  readonly canPlayWithSeasonalProp?: boolean;
  readonly onPlayWithSeasonalProp?: () => void;
  readonly onResetPosition?: () => void;
  readonly onRest?: () => void;
  /** Compact variant tailored for the narrow 320–420px right sidebar Extensions tab. */
  readonly compact?: boolean;
  readonly className?: string;
}

const DEFAULT_LABELS = {
  title: "输入框伴宠",
  off: "开启后，伴宠会出现在输入框上方。",
  source: "角色选择",
  auto: "跟随模型",
  fixed: "固定角色",
  pose: "显示姿势",
  "peek-first": "默认探头",
  full: "始终站立",
  size: "大小",
  seasonal: "节气互动",
  play: "和装饰互动",
  reset: "重置位置",
  rest: "去休息",
};
const MODE_OPTIONS = ["peek-first", "full"] as const;
const SIZE_OPTIONS = [48, 64, 80] as const;

/** 完整设置和侧栏共用，伴宠插件未启用时不占据界面。 */
export function ComposerMascotCard({
  labels = DEFAULT_LABELS,
  id,
  installState,
  config,
  catalog,
  defaultPositionRatio = 0.14,
  onPatchConfig,
  detectedHarnessId = null,
  detectedHarnessLabel = null,
  renderBrandIcon,
  seasonalActive = false,
  seasonalPropLabel = null,
  canPlayWithSeasonalProp = false,
  onPlayWithSeasonalProp,
  onResetPosition,
  onRest,
  compact = false,
  className,
}: ComposerMascotCardProps) {
  if (installState !== "active") {
    return null;
  }

  const readyMascots = catalog.filter((item) => item.status === "ready" && item.hasAtlas);
  const isOverridden = config.overrideHarnessId !== null;
  const effectiveDetectedId = detectedHarnessId ?? readyMascots[0]?.harnessId ?? "claude";
  const effectiveActiveId = config.overrideHarnessId ?? effectiveDetectedId;
  const activeEntry = readyMascots.find((item) => item.harnessId === effectiveActiveId) ?? null;
  const activeLabel = activeEntry?.displayName ?? detectedHarnessLabel ?? effectiveActiveId;

  const rootClassName = [
    compact ? "pmx-inline-section" : "pmx-appearance ilook-sec-card",
    "pmx-seasonal-card",
    "pmx-mascot-card",
    compact ? "is-compact" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section
      id={id}
      className={rootClassName}
      data-pmx-mascot-settings-card="1"
      data-pmx-mascot-install-state={installState}
      data-pmx-mascot-surface={compact ? "sidebar" : "settings"}
    >
      <div className="pmx-seasonal-header">
        <div className="pmx-seasonal-header-copy">
          <span className={compact ? "pmx-inline-section__title" : "ilook-box-title"}>
            {labels.title}
          </span>
          <span className="ilook-box-note">
            {config.enabled ? (
              <>
                {isOverridden ? labels.fixed : labels.auto}
                {(isOverridden || detectedHarnessId) && (
                  <>
                    {" · "}
                    {renderBrandIcon?.(effectiveActiveId, 14)}
                    {activeLabel}
                  </>
                )}
              </>
            ) : (
              labels.off
            )}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label={labels.title}
          className="pmx-switch"
          data-pmx-mascot-enabled-toggle="1"
          data-checked={config.enabled ? "1" : "0"}
          onClick={() => onPatchConfig({ enabled: !config.enabled })}
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      {config.enabled && (
        <>
          <div className="pmx-seasonal-controls-surface">
            <div className="pmx-seasonal-control-row">
              <span>{labels.source}</span>
              <div className="pmx-seasonal-seg" role="group" aria-label={labels.source}>
                <button
                  type="button"
                  data-pmx-mascot-harness="auto"
                  aria-pressed={!isOverridden}
                  className="pmx-seasonal-seg-btn"
                  onClick={() => onPatchConfig({ overrideHarnessId: null })}
                >
                  {labels.auto}
                </button>
                <button
                  type="button"
                  data-pmx-mascot-harness="fixed"
                  aria-pressed={isOverridden}
                  className="pmx-seasonal-seg-btn"
                  disabled={!readyMascots.length}
                  onClick={() =>
                    onPatchConfig({
                      overrideHarnessId:
                        activeEntry?.harnessId ?? readyMascots[0]?.harnessId ?? null,
                    })
                  }
                >
                  {labels.fixed}
                </button>
              </div>
            </div>
            {isOverridden && readyMascots.length > 0 && (
              <div
                data-pmx-mascot-grid="1"
                className="pmx-mascot-model-grid"
                role="group"
                aria-label={labels.fixed}
              >
                {readyMascots.map((entry) => (
                  <button
                    type="button"
                    key={entry.harnessId}
                    className="pmx-mascot-model"
                    aria-pressed={entry.harnessId === effectiveActiveId}
                    aria-label={entry.displayName}
                    data-pmx-mascot-harness={entry.harnessId}
                    onClick={() => onPatchConfig({ overrideHarnessId: entry.harnessId })}
                  >
                    {renderBrandIcon?.(entry.harnessId, 16)}
                    <span>{entry.displayName}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="pmx-seasonal-control-row">
              <span>{labels.pose}</span>
              <div className="pmx-seasonal-seg" role="group" aria-label={labels.pose}>
                {MODE_OPTIONS.map((mode) => (
                  <button
                    type="button"
                    key={mode}
                    data-pmx-mascot-mode={mode}
                    aria-pressed={config.mode === mode}
                    className="pmx-seasonal-seg-btn"
                    onClick={() => onPatchConfig({ mode })}
                  >
                    {labels[mode]}
                  </button>
                ))}
              </div>
            </div>
            <div className="pmx-seasonal-control-row">
              <span>{labels.size}</span>
              <div className="pmx-seasonal-seg" role="group" aria-label={labels.size}>
                {SIZE_OPTIONS.map((sizePx) => (
                  <button
                    type="button"
                    key={sizePx}
                    data-pmx-mascot-size={sizePx}
                    aria-pressed={config.sizePx === sizePx}
                    className="pmx-seasonal-seg-btn"
                    onClick={() => onPatchConfig({ sizePx })}
                  >
                    {sizePx} px
                  </button>
                ))}
              </div>
            </div>
            {seasonalActive && (
              <div className="pmx-seasonal-control-row pmx-mascot-interaction">
                <span>{labels.seasonal}</span>
                <button
                  type="button"
                  role="switch"
                  aria-label={labels.seasonal}
                  aria-checked={config.seasonalInteractionEnabled}
                  className="pmx-switch"
                  data-pmx-mascot-seasonal-toggle="1"
                  data-checked={config.seasonalInteractionEnabled ? "1" : "0"}
                  onClick={() =>
                    onPatchConfig({
                      seasonalInteractionEnabled: !config.seasonalInteractionEnabled,
                    })
                  }
                >
                  <span className="pmx-switch-thumb" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
          <div className="pmx-seasonal-actions">
            <button
              type="button"
              className="pbtn sm"
              data-pmx-mascot-reset-position="1"
              onClick={() => {
                if (onResetPosition) onResetPosition();
                else onPatchConfig({ positionXRatio: defaultPositionRatio });
              }}
            >
              {labels.reset}
            </button>
            <button
              type="button"
              className="pbtn sm"
              data-pmx-mascot-rest="1"
              onClick={() => {
                if (onRest) onRest();
                else onPatchConfig({ enabled: false });
              }}
            >
              {labels.rest}
            </button>
            {seasonalActive && config.seasonalInteractionEnabled && onPlayWithSeasonalProp && (
              <button
                type="button"
                className="pbtn sm"
                data-pmx-mascot-play-prop="1"
                disabled={!canPlayWithSeasonalProp}
                onClick={onPlayWithSeasonalProp}
              >
                {labels.play}
                {seasonalPropLabel ? ` · ${seasonalPropLabel}` : ""}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
