import { useCallback, useMemo, type CSSProperties } from "react";
import type { AppearanceConfig } from "../types.js";
import { resolveSeasonalSnapshot } from "./calendarEngine.js";
import {
  DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
  SEASONAL_PREVIEW_PRESETS,
  normalizeSeasonalAtmosphereConfig,
  type SeasonalAtmosphereConfig,
  type SeasonalAtmosphereIntensity,
  type SeasonalFestivalScope,
  type SeasonalPreviewPresetId,
} from "./seasonalCatalog.js";

export interface SeasonalAtmosphereCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  /** Compact layout for the narrow right-side appearance studio drawer. */
  compact?: boolean;
  className?: string;
}

const INTENSITY_OPTIONS: ReadonlyArray<{
  readonly id: SeasonalAtmosphereIntensity;
  readonly label: string;
}> = [
  { id: "full", label: "完整氛围与堆积" },
  { id: "props-only", label: "仅屋檐彩蛋" },
  { id: "badge-only", label: "仅节气微标" },
];

const SCOPE_OPTIONS: ReadonlyArray<{
  readonly id: SeasonalFestivalScope;
  readonly label: string;
}> = [
  { id: "all", label: "中西双开" },
  { id: "chinese", label: "仅中国传统" },
  { id: "western", label: "仅西方节日" },
  { id: "solar-only", label: "仅二十四节气" },
];

function splitPresetLabel(raw: string): {
  readonly title: string;
  readonly motif: string | null;
} {
  const parts = raw.split(/\s*[·•]\s*/);
  if (parts.length >= 2) {
    return {
      title: parts[0]!.trim(),
      motif: parts.slice(1).join(" · ").trim() || null,
    };
  }
  return { title: raw.trim(), motif: null };
}

/**
 * 原生季节（按时区二十四节气）与中西节日彩蛋控制卡：
 * 无宠物插件时独立完整运行，有灵檐伴宠插件时自动解锁伴宠场景互动。
 */
export function SeasonalAtmosphereCard({
  config,
  onChange,
  compact = false,
  className,
}: SeasonalAtmosphereCardProps) {
  const seasonal = useMemo(
    () =>
      normalizeSeasonalAtmosphereConfig(
        config.seasonalAtmosphere,
        DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
      ),
    [config.seasonalAtmosphere],
  );

  const snapshot = useMemo(() => resolveSeasonalSnapshot({ config: seasonal }), [seasonal]);

  const patchSeasonal = useCallback(
    (patch: Partial<SeasonalAtmosphereConfig>) => {
      onChange({
        ...config,
        seasonalAtmosphere: normalizeSeasonalAtmosphereConfig(
          { ...seasonal, ...patch },
          DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
        ),
      });
    },
    [config, onChange, seasonal],
  );

  const handleToggleEnabled = useCallback(() => {
    patchSeasonal({ enabled: !seasonal.enabled });
  }, [patchSeasonal, seasonal.enabled]);

  const handlePreviewSelect = useCallback(
    (preset: SeasonalPreviewPresetId | null) => {
      patchSeasonal({
        enabled: true,
        previewOverride: preset,
      });
    },
    [patchSeasonal],
  );

  const seasonPresets = useMemo(
    () => SEASONAL_PREVIEW_PRESETS.filter((p) => p.group === "season"),
    [],
  );
  const chinesePresets = useMemo(
    () => SEASONAL_PREVIEW_PRESETS.filter((p) => p.group === "chinese"),
    [],
  );
  const westernPresets = useMemo(
    () => SEASONAL_PREVIEW_PRESETS.filter((p) => p.group === "western"),
    [],
  );

  if (compact) {
    const isAutoDateCompact = seasonal.previewOverride === null;
    const COMPACT_INTENSITY: ReadonlyArray<{
      readonly id: SeasonalAtmosphereIntensity;
      readonly label: string;
    }> = [
      { id: "full", label: "完整堆积" },
      { id: "props-only", label: "仅彩蛋" },
      { id: "badge-only", label: "仅微标" },
    ];
    return (
      <section
        className={["pmx-inline-section", "pmx-seasonal-card", className ?? ""]
          .filter(Boolean)
          .join(" ")}
        data-pmx-seasonal-section="1"
      >
        <div className="pmx-inline-section__head">
          <span className="pmx-inline-section__title">季节与节日彩蛋</span>
          <span className="pmx-inline-section__hint">
            {seasonal.enabled
              ? `${snapshot.badgeZh}${snapshot.isPreview ? " · 预览" : ""}`
              : "已关闭"}
          </span>
        </div>

        <div className="pmx-boot-toggle-row">
          <div className="pmx-boot-toggle-meta">
            <span className="pmx-boot-toggle-lbl">启用原生节气与节日彩蛋</span>
            <span className="pmx-boot-toggle-note">
              平日随上下文占用率在输入框顶檐自然堆积落樱 / 清露 / 落叶 /
              积雪（压缩自动重置），节日解锁屋檐精致互动彩蛋；有伴宠插件时自动联动。
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={seasonal.enabled}
            aria-label="启用原生节气与节日彩蛋"
            data-pmx-seasonal-toggle="1"
            data-checked={seasonal.enabled ? "1" : "0"}
            className="pmx-switch"
            onClick={handleToggleEnabled}
          >
            <span className="pmx-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        {seasonal.enabled ? (
          <div
            className="pmx-seasonal-compact-controls"
            style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "8px" }}
          >
            <div className="pmx-seasonal-seg" role="radiogroup" aria-label="季节氛围呈现强度">
              {COMPACT_INTENSITY.map((opt) => {
                const active = seasonal.intensity === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-pmx-seasonal-intensity={opt.id}
                    className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                    onClick={() => patchSeasonal({ intensity: opt.id })}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="四季快速预览"
              style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}
            >
              <button
                type="button"
                className={`pbtn sm${isAutoDateCompact ? " al" : ""}`}
                data-pmx-seasonal-preview="auto"
                aria-pressed={isAutoDateCompact}
                onClick={() => handlePreviewSelect(null)}
              >
                自动
              </button>
              {seasonPresets.map((preset) => {
                const active = seasonal.previewOverride === preset.id;
                const parsed = splitPresetLabel(preset.labelZh);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`pbtn sm${active ? " al" : ""}`}
                    data-pmx-seasonal-preview={preset.id}
                    aria-pressed={active}
                    onClick={() => handlePreviewSelect(active ? null : preset.id)}
                  >
                    {parsed.title}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </section>
    );
  }

  const isAutoDate = seasonal.previewOverride === null;

  return (
    <section
      className={["pmx-appearance", "ilook-sec-card", "pmx-seasonal-card", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      data-pmx-seasonal-section="1"
    >
      {/* Top header: title + copy on left, fixed status pill pinned cleanly on top-right */}
      <div className="pmx-seasonal-header">
        <div className="pmx-seasonal-header-copy">
          <span className="ilook-box-title">时区节气、自然堆积与中西节日彩蛋</span>
          <span className="ilook-box-note">
            按所在时区自动感应二十四节气与四季：平日随上下文占用率在输入框顶檐自然堆积落樱 / 清露 /
            落叶 /
            积雪（压缩时同步抖落重置）；中西传统节日解锁精细互动小景，无伴宠插件也可独立畅玩，安装灵檐伴宠后自动联动。
          </span>
        </div>
        <span
          className="pmx-seasonal-status-badge"
          data-pmx-seasonal-badge="1"
          style={
            seasonal.enabled
              ? ({ "--pmx-seasonal-badge-accent": snapshot.accentHex } as CSSProperties)
              : undefined
          }
        >
          <span
            className="pmx-seasonal-status-dot"
            aria-hidden="true"
            style={{
              backgroundColor: seasonal.enabled ? snapshot.accentHex : "var(--g4)",
            }}
          />
          <span>
            {seasonal.enabled
              ? `${snapshot.badgeZh}${snapshot.isPreview ? " · 预览中" : ""}`
              : "已关闭"}
          </span>
        </span>
      </div>

      {/* Master toggle + live timezone / lunar / solar term strip */}
      <div className="pmx-seasonal-master-strip">
        <div className="pmx-seasonal-master-meta">
          <span className="pmx-boot-toggle-lbl">启用原生季节与节日氛围</span>
          <div className="pmx-seasonal-meta-row">
            <span className="pmx-seasonal-meta-pill">
              {snapshot.timeZone} · {snapshot.hemisphere === "south" ? "南半球" : "北半球"}
            </span>
            {snapshot.lunarDate ? (
              <span className="pmx-seasonal-meta-pill">农历 {snapshot.lunarDate.labelZh}</span>
            ) : null}
            <span className="pmx-seasonal-meta-note">
              节气「{snapshot.solarTerm.nameZh}」 · {snapshot.greetingZh}
            </span>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={seasonal.enabled}
          aria-label="启用原生季节与节日氛围"
          data-pmx-seasonal-toggle="1"
          data-checked={seasonal.enabled ? "1" : "0"}
          className="pmx-switch"
          onClick={handleToggleEnabled}
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      {seasonal.enabled ? (
        <>
          {/* Apple-style segmented controls for Intensity & Festival Scope */}
          <div className="pmx-seasonal-controls-surface">
            <div className="pmx-seasonal-control-row">
              <div className="pmx-seasonal-control-label">
                <span className="pmx-seasonal-group-label">呈现强度</span>
                <span className="pmx-seasonal-group-hint">控制输入框堆料粒子与屋檐互动小景</span>
              </div>
              <div className="pmx-seasonal-seg" role="radiogroup" aria-label="季节氛围呈现强度">
                {INTENSITY_OPTIONS.map((opt) => {
                  const active = seasonal.intensity === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-pmx-seasonal-intensity={opt.id}
                      className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                      onClick={() => patchSeasonal({ intensity: opt.id })}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="pmx-seasonal-control-divider" aria-hidden="true" />

            <div className="pmx-seasonal-control-row">
              <div className="pmx-seasonal-control-label">
                <span className="pmx-seasonal-group-label">节日彩蛋范围</span>
                <span className="pmx-seasonal-group-hint">自定义自动触发的中国传统与西方节日</span>
              </div>
              <div className="pmx-seasonal-seg" role="radiogroup" aria-label="节日彩蛋范围">
                {SCOPE_OPTIONS.map((opt) => {
                  const active = seasonal.festivalScope === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-pmx-seasonal-scope={opt.id}
                      className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                      onClick={() => patchSeasonal({ festivalScope: opt.id })}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Structured Real-Time Scene Preview Showcase */}
          <div className="pmx-seasonal-preview-surface">
            <div className="pmx-seasonal-preview-head">
              <div className="pmx-seasonal-preview-title-wrap">
                <span className="pmx-seasonal-group-label">实时场景预览</span>
                <span className="pmx-seasonal-group-hint">
                  随时在输入框顶檐与欢迎页体验四季与中西节日（支持快捷键 Ctrl+Alt+S）
                </span>
              </div>
              <button
                type="button"
                className={`pmx-seasonal-auto-btn${isAutoDate ? " is-active" : ""}`}
                data-pmx-seasonal-preview="auto"
                aria-pressed={isAutoDate}
                onClick={() => handlePreviewSelect(null)}
              >
                <span className="pmx-seasonal-auto-dot" aria-hidden="true" />
                <span>{isAutoDate ? "跟随真实时区日期" : "恢复跟随真实时区日期"}</span>
              </button>
            </div>

            {/* Group 1: Four Seasons (4-column single row) */}
            <div className="pmx-seasonal-section">
              <div className="pmx-seasonal-section-head">
                <span className="pmx-seasonal-section-title">四季常态</span>
                <span className="pmx-seasonal-section-count">{seasonPresets.length}</span>
              </div>
              <div
                className="pmx-seasonal-grid pmx-seasonal-grid-4"
                data-pmx-seasonal-grid="seasons"
              >
                {seasonPresets.map((preset) => {
                  const active = seasonal.previewOverride === preset.id;
                  const parsed = splitPresetLabel(preset.labelZh);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-label={preset.labelZh}
                      aria-pressed={active}
                      data-pmx-seasonal-preview={preset.id}
                      className={`pmx-seasonal-tile${active ? " is-active" : ""}`}
                      style={{ "--pmx-tile-accent": preset.accentHex } as CSSProperties}
                      onClick={() => handlePreviewSelect(active ? null : preset.id)}
                    >
                      <span className="pmx-seasonal-tile-top">
                        <span
                          className="pmx-seasonal-dot"
                          aria-hidden="true"
                          style={{ background: preset.accentHex }}
                        />
                        <span className="pmx-seasonal-tile-title">{parsed.title}</span>
                      </span>
                      {parsed.motif ? (
                        <span className="pmx-seasonal-tile-motif">{parsed.motif}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Group 2: Chinese Traditional Festivals (7 items — balanced 4-column two-line grid) */}
            <div className="pmx-seasonal-section">
              <div className="pmx-seasonal-section-head">
                <span className="pmx-seasonal-section-title">中国传统节日</span>
                <span className="pmx-seasonal-section-count">{chinesePresets.length}</span>
              </div>
              <div
                className="pmx-seasonal-grid pmx-seasonal-grid-cn"
                data-pmx-seasonal-grid="chinese"
              >
                {chinesePresets.map((preset) => {
                  const active = seasonal.previewOverride === preset.id;
                  const parsed = splitPresetLabel(preset.labelZh);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-label={preset.labelZh}
                      aria-pressed={active}
                      data-pmx-seasonal-preview={preset.id}
                      className={`pmx-seasonal-tile${active ? " is-active" : ""}`}
                      style={{ "--pmx-tile-accent": preset.accentHex } as CSSProperties}
                      onClick={() => handlePreviewSelect(active ? null : preset.id)}
                    >
                      <span className="pmx-seasonal-tile-top">
                        <span
                          className="pmx-seasonal-dot"
                          aria-hidden="true"
                          style={{ background: preset.accentHex }}
                        />
                        <span className="pmx-seasonal-tile-title">{parsed.title}</span>
                      </span>
                      {parsed.motif ? (
                        <span className="pmx-seasonal-tile-motif">{parsed.motif}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Group 3: Western Festivals (5 items — balanced 5-column single row on desktop) */}
            <div className="pmx-seasonal-section">
              <div className="pmx-seasonal-section-head">
                <span className="pmx-seasonal-section-title">西方经典节日</span>
                <span className="pmx-seasonal-section-count">{westernPresets.length}</span>
              </div>
              <div
                className="pmx-seasonal-grid pmx-seasonal-grid-west"
                data-pmx-seasonal-grid="western"
              >
                {westernPresets.map((preset) => {
                  const active = seasonal.previewOverride === preset.id;
                  const parsed = splitPresetLabel(preset.labelZh);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-label={preset.labelZh}
                      aria-pressed={active}
                      data-pmx-seasonal-preview={preset.id}
                      className={`pmx-seasonal-tile${active ? " is-active" : ""}`}
                      style={{ "--pmx-tile-accent": preset.accentHex } as CSSProperties}
                      onClick={() => handlePreviewSelect(active ? null : preset.id)}
                    >
                      <span className="pmx-seasonal-tile-top">
                        <span
                          className="pmx-seasonal-dot"
                          aria-hidden="true"
                          style={{ background: preset.accentHex }}
                        />
                        <span className="pmx-seasonal-tile-title">{parsed.title}</span>
                      </span>
                      {parsed.motif ? (
                        <span className="pmx-seasonal-tile-motif">{parsed.motif}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
