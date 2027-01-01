import { useMemo, useState, type CSSProperties } from "react";
import type { AppearanceConfig } from "../types.js";
import { resolveSeasonalSnapshot } from "./calendarEngine.js";
import {
  DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
  SEASONAL_PREVIEW_PRESETS,
  SOLAR_TERMS,
  SEASONS_CATALOG,
  normalizeSeasonalAtmosphereConfig,
  type SeasonalAtmosphereConfig,
  type SeasonalPreviewPresetId,
} from "./seasonalCatalog.js";

const DEFAULT_LABELS = {
  title: "节气与节日彩蛋",
  off: "已关闭，不显示节日问候、装饰和徽标。",
  auto: "跟随日期",
  manual: "正在预览",
  reset: "恢复自动",
  intensity: "显示内容",
  full: "全部效果",
  "props-only": "装饰和徽标",
  "badge-only": "仅徽标",
  scope: "节日范围",
  all: "全部节日",
  chinese: "中国节日",
  western: "西方节日",
  "solar-only": "仅节气",
  presets: "预览节气与节日",
  tools: "测试互动效果",
  seasons: "四季",
  festivals: "节日",
  terms: "二十四节气",
  previewHint: "选择后会持续预览，点「恢复自动」可切回当天。",
  context: "模拟上下文用量",
  live: "跟随对话",
  greeting: "换一句问候",
  compact: "模拟上下文压缩",
  play: "触发装饰互动",
};

export interface SeasonalAtmosphereLiveBridge {
  readonly labels?: typeof DEFAULT_LABELS;
  readonly locale?: string;
  readonly contextPercent?: number | null;
  readonly previewContextPercent?: number | null;
  readonly onPreviewContextPercentChange?: (percent: number | null) => void;
  readonly onRefreshSlogan?: () => void;
  readonly onSimulateCompaction?: () => void;
  readonly onTriggerRoofProp?: () => void;
}

export interface SeasonalAtmosphereCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  liveBridge?: SeasonalAtmosphereLiveBridge | null;
  compact?: boolean;
  className?: string;
}

const INTENSITY_OPTIONS = ["full", "props-only", "badge-only"] as const;
const SCOPE_OPTIONS = ["all", "chinese", "western", "solar-only"] as const;
const PREVIEW_GROUPS = ["seasons", "festivals", "terms"] as const;

/** 设置页和快捷面板使用同一个总开关和日历。只挂载当前展开的预览内容。 */
export function SeasonalAtmosphereCard({
  config,
  onChange,
  liveBridge = null,
  compact = false,
  className,
}: SeasonalAtmosphereCardProps) {
  const [expanded, setExpanded] = useState<"presets" | "tools" | null>(null);
  const [group, setGroup] = useState<(typeof PREVIEW_GROUPS)[number]>("seasons");
  const labels = liveBridge?.labels ?? DEFAULT_LABELS;
  const zh = !liveBridge?.locale || liveBridge.locale.startsWith("zh");
  const seasonal = useMemo(
    () =>
      normalizeSeasonalAtmosphereConfig(
        config.seasonalAtmosphere,
        DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
      ),
    [config.seasonalAtmosphere],
  );
  const { enabled, intensity, festivalScope, previewOverride } = seasonal;
  const snapshot = useMemo(
    () => (enabled ? resolveSeasonalSnapshot({ config: seasonal }) : null),
    [enabled, seasonal],
  );

  function patchSeasonal(patch: Partial<SeasonalAtmosphereConfig>) {
    onChange({
      ...config,
      seasonalAtmosphere: normalizeSeasonalAtmosphereConfig(
        { ...seasonal, ...patch },
        DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
      ),
    });
  }

  function choosePreview(preset: SeasonalPreviewPresetId | null) {
    if (
      preset &&
      (preset === previewOverride ||
        (snapshot?.festival && preset === "festival:" + snapshot.festival.id) ||
        (!snapshot?.festival &&
          snapshot?.isSolarTermDay &&
          preset === "solar-term:" + snapshot.solarTerm.id))
    ) {
      liveBridge?.onRefreshSlogan?.();
    }
    if (preset !== previewOverride) patchSeasonal({ previewOverride: preset });
  }

  function toggle() {
    patchSeasonal({ enabled: !enabled, previewOverride: null });
  }
  const context = Math.max(
    0,
    Math.min(100, Math.round(liveBridge?.previewContextPercent ?? liveBridge?.contextPercent ?? 0)),
  );
  const rootClassName = [
    compact ? "pmx-inline-section" : "pmx-appearance ilook-sec-card",
    "pmx-seasonal-card",
    compact && "is-compact",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  const showTools = liveBridge && intensity !== "badge-only";
  // 总开关和显示方式也可能由另一处面板切换。
  if (expanded && (!enabled || (expanded === "tools" && !showTools))) setExpanded(null);

  function previewButton(id: SeasonalPreviewPresetId, label: string, color: string) {
    const [name, motif] = label.split(/\s*[·•]\s*/, 2);
    return (
      <button
        key={id}
        type="button"
        className="pmx-seasonal-tile"
        data-pmx-seasonal-preview={id}
        data-pmx-seasonal-newyear={id === "festival:new-year" ? "1" : undefined}
        aria-pressed={previewOverride === id}
        aria-label={label}
        style={{ "--pmx-tile-accent": color } as CSSProperties}
        onClick={() => choosePreview(id)}
      >
        <span>{name}</span>
        {motif && <small>{motif}</small>}
      </button>
    );
  }

  return (
    <section
      className={rootClassName}
      data-pmx-seasonal-section="1"
      data-pmx-seasonal-surface={compact ? "sidebar" : "settings"}
    >
      <div className="pmx-seasonal-header">
        <div className="pmx-seasonal-header-copy">
          <span className={compact ? "pmx-inline-section__title" : "ilook-box-title"}>
            {labels.title}
          </span>
          <span className="ilook-box-note">
            {snapshot ? (
              <>
                {previewOverride ? labels.manual : labels.auto}
                <span
                  className="pmx-seasonal-dot"
                  style={{ backgroundColor: snapshot.accentHex }}
                  aria-hidden="true"
                />
                {zh ? snapshot.badgeZh : snapshot.badgeEn}
              </>
            ) : (
              labels.off
            )}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={labels.title}
          className="pmx-switch"
          data-pmx-seasonal-toggle="1"
          data-checked={enabled ? "1" : "0"}
          onClick={toggle}
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>
      {enabled && (
        <>
          <div className="pmx-seasonal-controls-surface">
            <div className="pmx-seasonal-control-row">
              <span>{labels.intensity}</span>
              <div className="pmx-seasonal-seg" role="group" aria-label={labels.intensity}>
                {INTENSITY_OPTIONS.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className="pmx-seasonal-seg-btn"
                    data-pmx-seasonal-intensity={id}
                    aria-pressed={id === intensity}
                    onClick={() => patchSeasonal({ intensity: id })}
                  >
                    {labels[id]}
                  </button>
                ))}
              </div>
            </div>
            <div className="pmx-seasonal-control-row">
              <span>{labels.scope}</span>
              <div
                className="pmx-seasonal-seg pmx-seasonal-scope"
                role="group"
                aria-label={labels.scope}
              >
                {SCOPE_OPTIONS.map((id) => (
                  <button
                    key={id}
                    type="button"
                    className="pmx-seasonal-seg-btn"
                    data-pmx-seasonal-scope={id}
                    aria-pressed={id === festivalScope}
                    onClick={() => patchSeasonal({ festivalScope: id, previewOverride: null })}
                  >
                    {labels[id]}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="pmx-seasonal-actions">
            {(["presets", "tools"] as const).map((id) =>
              id === "tools" && !showTools ? null : (
                <button
                  type="button"
                  key={id}
                  className="pbtn sm"
                  aria-expanded={expanded === id}
                  data-pmx-seasonal-expand={id}
                  onClick={() => setExpanded(expanded === id ? null : id)}
                >
                  {labels[id]}
                </button>
              ),
            )}
            {previewOverride && (
              <button
                type="button"
                className="pbtn sm"
                data-pmx-seasonal-preview="auto"
                onClick={() => choosePreview(null)}
              >
                {labels.reset}
              </button>
            )}
          </div>
          {expanded === "presets" && (
            <div className="pmx-seasonal-preview">
              <div className="pmx-seasonal-control-row">
                <span className="ilook-box-note">{labels.previewHint}</span>
                <div className="pmx-seasonal-seg" role="group" aria-label={labels.presets}>
                  {PREVIEW_GROUPS.map((id) => (
                    <button
                      type="button"
                      key={id}
                      data-pmx-seasonal-tab={id}
                      aria-pressed={group === id}
                      className="pmx-seasonal-seg-btn"
                      onClick={() => setGroup(id)}
                    >
                      {labels[id]}
                    </button>
                  ))}
                </div>
              </div>
              <div className="pmx-seasonal-grid" data-pmx-seasonal-grid={group}>
                {group === "terms"
                  ? SOLAR_TERMS.map((term) =>
                      previewButton(
                        `solar-term:${term.id}`,
                        zh ? term.nameZh : term.nameEn,
                        SEASONS_CATALOG[term.seasonNorth].accentHex,
                      ),
                    )
                  : SEASONAL_PREVIEW_PRESETS.filter(
                      (p) => (p.group === "season") === (group === "seasons"),
                    ).map((p) => previewButton(p.id, zh ? p.labelZh : p.labelEn, p.accentHex))}
              </div>
            </div>
          )}
          {expanded === "tools" && showTools && (
            <div className="pmx-seasonal-preview" data-pmx-seasonal-live-tools="1">
              {intensity === "full" && (
                <>
                  <div className="pmx-seasonal-meter">
                    <span>
                      {labels.context} · {context}%
                    </span>
                    {liveBridge.previewContextPercent != null && (
                      <button
                        type="button"
                        className="pbtn sm"
                        onClick={() => liveBridge.onPreviewContextPercentChange?.(null)}
                      >
                        {labels.live}
                      </button>
                    )}
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={context}
                    aria-label={labels.context}
                    data-pmx-seasonal-context-slider="1"
                    onChange={(event) =>
                      liveBridge.onPreviewContextPercentChange?.(Number(event.target.value))
                    }
                  />
                </>
              )}
              <div className="pmx-seasonal-actions">
                <button
                  type="button"
                  className="pbtn sm"
                  data-pmx-seasonal-refresh-slogan="1"
                  onClick={liveBridge.onRefreshSlogan}
                >
                  {labels.greeting}
                </button>
                {intensity === "full" && (
                  <button
                    type="button"
                    className="pbtn sm"
                    data-pmx-seasonal-simulate-compaction="1"
                    onClick={liveBridge.onSimulateCompaction}
                  >
                    {labels.compact}
                  </button>
                )}
                <button
                  type="button"
                  className="pbtn sm"
                  data-pmx-seasonal-trigger-prop="1"
                  onClick={liveBridge.onTriggerRoofProp}
                >
                  {labels.play}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
