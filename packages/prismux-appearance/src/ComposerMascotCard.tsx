import type { CSSProperties } from "react";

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
  readonly installState: MascotCardInstallState;
  readonly config: MascotCardConfig;
  readonly catalog: ReadonlyArray<MascotCardCatalogEntry>;
  readonly defaultPositionRatio?: number;
  readonly onPatchConfig: (patch: Partial<MascotCardConfig>) => void;
  readonly onOpenPluginCenter?: () => void;
  /** Compact variant tailored for the narrow 320–420px right sidebar Extensions tab. */
  readonly compact?: boolean;
  readonly className?: string;
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: MascotCardDisplayMode;
  readonly label: string;
  readonly compactLabel: string;
}> = [
  { id: "peek-first", label: "探头优先", compactLabel: "探头" },
  { id: "full", label: "完整站立", compactLabel: "完整" },
];

const SIZE_OPTIONS: ReadonlyArray<{
  readonly px: MascotCardPixelSize;
  readonly label: string;
  readonly compactLabel: string;
}> = [
  { px: 48, label: "精致 48px", compactLabel: "48px" },
  { px: 64, label: "推荐 64px", compactLabel: "64px" },
  { px: 80, label: "醒目 80px", compactLabel: "80px" },
];

function resolveMascotStatusLabel(
  installState: MascotCardInstallState,
  config: MascotCardConfig,
  catalog: ReadonlyArray<MascotCardCatalogEntry>,
): string {
  if (installState === "not-installed") return "未安装插件";
  if (installState === "disabled") return "插件已停用";
  if (installState === "offline") return "等待本地服务";
  if (installState === "loading") return "同步中…";
  if (!config.enabled) return "已休息";
  if (config.overrideHarnessId) {
    const match = catalog.find((item) => item.harnessId === config.overrideHarnessId);
    return `${match?.displayName ?? config.overrideHarnessId} · ${config.sizePx}px`;
  }
  return `跟随模型 · ${config.sizePx}px`;
}

/**
 * Pure presentational Composer Pixel Pet (灵檐像素伴宠) settings card.
 * Shared by `/settings/appearance` ("拓展" tab, full mode) and right-sidebar ("拓展" tab, compact mode).
 */
export function ComposerMascotCard({
  installState,
  config,
  catalog,
  defaultPositionRatio = 0.14,
  onPatchConfig,
  onOpenPluginCenter,
  compact = false,
  className,
}: ComposerMascotCardProps) {
  const readyMascots = catalog.filter((item) => item.status === "ready" && item.hasAtlas);
  const statusLabel = resolveMascotStatusLabel(installState, config, catalog);
  const isActivePlugin = installState === "active";
  const isAutoFollow = config.overrideHarnessId === null;

  if (compact) {
    return (
      <section
        className={["pmx-inline-section", "pmx-mascot-card", className ?? ""]
          .filter(Boolean)
          .join(" ")}
        data-pmx-mascot-settings-card="1"
        data-pmx-mascot-install-state={installState}
      >
        <div className="pmx-inline-section__head">
          <span className="pmx-inline-section__title">灵檐像素伴宠（Pet）</span>
          <span className="pmx-inline-section__hint">{statusLabel}</span>
        </div>

        {!isActivePlugin ? (
          <div className="pmx-boot-toggle-row">
            <div className="pmx-boot-toggle-meta">
              <span className="pmx-boot-toggle-lbl">
                {installState === "not-installed"
                  ? "尚未安装「灵檐像素伴宠」插件"
                  : installState === "disabled"
                    ? "「灵檐像素伴宠」插件当前已停用"
                    : "正在连接灵檐像素伴宠服务"}
              </span>
              <span className="pmx-boot-toggle-note">
                在插件中心启用后，可在输入框顶檐与当前模型及节气彩蛋实时互动。
              </span>
            </div>
            {onOpenPluginCenter ? (
              <button
                type="button"
                className="pbtn sm"
                data-pmx-mascot-open-plugins="1"
                onClick={onOpenPluginCenter}
              >
                插件中心
              </button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="pmx-boot-toggle-row">
              <div className="pmx-boot-toggle-meta">
                <span className="pmx-boot-toggle-lbl">显示输入框顶檐伴宠</span>
                <span className="pmx-boot-toggle-note">
                  自动感应当前对话模型切换形象，支持点击抚摸与水平拖拽。
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={config.enabled}
                aria-label="显示输入框顶檐伴宠"
                data-pmx-mascot-enabled-toggle="1"
                data-checked={config.enabled ? "1" : "0"}
                className="pmx-switch"
                onClick={() => onPatchConfig({ enabled: !config.enabled })}
              >
                <span className="pmx-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            {config.enabled ? (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                  marginTop: "8px",
                }}
              >
                <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                  <div
                    className="pmx-seasonal-seg"
                    role="radiogroup"
                    aria-label="伴宠展示姿态"
                    style={{ flex: 1 }}
                  >
                    {MODE_OPTIONS.map((opt) => {
                      const active = config.mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-pmx-mascot-mode={opt.id}
                          className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                          onClick={() => onPatchConfig({ mode: opt.id })}
                        >
                          {opt.compactLabel}
                        </button>
                      );
                    })}
                  </div>

                  <div
                    className="pmx-seasonal-seg"
                    role="radiogroup"
                    aria-label="伴宠尺寸"
                    style={{ flex: 1.2 }}
                  >
                    {SIZE_OPTIONS.map((opt) => {
                      const active = config.sizePx === opt.px;
                      return (
                        <button
                          key={opt.px}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-pmx-mascot-size={opt.px}
                          className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                          onClick={() => onPatchConfig({ sizePx: opt.px })}
                        >
                          {opt.compactLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {readyMascots.length > 0 ? (
                  <div
                    role="group"
                    aria-label="伴宠形象选择"
                    style={{ display: "flex", flexWrap: "wrap", gap: "5px" }}
                  >
                    <button
                      type="button"
                      className={`pbtn sm${isAutoFollow ? " al" : ""}`}
                      data-pmx-mascot-harness="auto"
                      aria-pressed={isAutoFollow}
                      onClick={() => onPatchConfig({ overrideHarnessId: null })}
                    >
                      跟随模型
                    </button>
                    {readyMascots.map((entry) => {
                      const active = config.overrideHarnessId === entry.harnessId;
                      return (
                        <button
                          key={entry.harnessId}
                          type="button"
                          className={`pbtn sm${active ? " al" : ""}`}
                          data-pmx-mascot-harness={entry.harnessId}
                          aria-pressed={active}
                          onClick={() =>
                            onPatchConfig({
                              overrideHarnessId: active ? null : entry.harnessId,
                            })
                          }
                        >
                          {entry.displayName}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <div className="pmx-boot-toggle-row">
                  <div className="pmx-boot-toggle-meta">
                    <span className="pmx-boot-toggle-lbl">节气与节日互动</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={config.seasonalInteractionEnabled}
                    aria-label="伴宠节气与节日互动"
                    data-pmx-mascot-seasonal-toggle="1"
                    data-checked={config.seasonalInteractionEnabled ? "1" : "0"}
                    className="pmx-switch"
                    onClick={() =>
                      onPatchConfig({
                        seasonalInteractionEnabled: !config.seasonalInteractionEnabled,
                      })
                    }
                  >
                    <span className="pmx-switch-thumb" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>
    );
  }

  return (
    <section
      className={["pmx-appearance", "ilook-sec-card", "pmx-seasonal-card", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      data-pmx-mascot-settings-card="1"
      data-pmx-mascot-install-state={installState}
    >
      <div className="pmx-seasonal-header">
        <div className="pmx-seasonal-header-copy">
          <span className="ilook-box-title">灵檐像素伴宠（Pet）</span>
          <span className="ilook-box-note">
            在输入框顶檐常驻可爱的模型像素伴宠：默认自动跟随当前对话模型切换角色，支持抚摸互动、水平拖拽、尺寸姿态调节以及与二十四节气
            / 中西节日屋檐彩蛋联动。
          </span>
        </div>
        <span className="pmx-seasonal-status-badge" data-pmx-mascot-badge="1">
          <span
            className="pmx-seasonal-status-dot"
            aria-hidden="true"
            style={{
              backgroundColor:
                isActivePlugin && config.enabled ? "var(--pmx-accent, #38bdf8)" : "var(--g4)",
            }}
          />
          <span>{statusLabel}</span>
        </span>
      </div>

      {!isActivePlugin ? (
        <div className="pmx-seasonal-master-strip">
          <div className="pmx-seasonal-master-meta">
            <span className="pmx-boot-toggle-lbl">
              {installState === "not-installed"
                ? "官方「灵檐像素伴宠」插件尚未安装"
                : installState === "disabled"
                  ? "官方「灵檐像素伴宠」插件已停用"
                  : "正在等待本地服务加载伴宠插件"}
            </span>
            <span className="pmx-seasonal-meta-note">
              在插件中心安装并启用「灵檐像素伴宠」后，即可在此统一管理伴宠外观、尺寸与季节联动。
            </span>
          </div>
          {onOpenPluginCenter ? (
            <button
              type="button"
              className="pbtn sm"
              data-pmx-mascot-open-plugins="1"
              onClick={onOpenPluginCenter}
            >
              前往插件中心
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="pmx-seasonal-master-strip">
            <div className="pmx-seasonal-master-meta">
              <span className="pmx-boot-toggle-lbl">启用输入框顶檐像素伴宠</span>
              <span className="pmx-seasonal-meta-note">
                关闭后伴宠将暂时退居后台休息，不占用任何画布与动画开销；再次开启立即回归。
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.enabled}
              aria-label="启用输入框顶檐像素伴宠"
              data-pmx-mascot-enabled-toggle="1"
              data-checked={config.enabled ? "1" : "0"}
              className="pmx-switch"
              onClick={() => onPatchConfig({ enabled: !config.enabled })}
            >
              <span className="pmx-switch-thumb" aria-hidden="true" />
            </button>
          </div>

          {config.enabled ? (
            <>
              <div className="pmx-seasonal-controls-surface">
                <div className="pmx-seasonal-control-row">
                  <div className="pmx-seasonal-control-label">
                    <span className="pmx-seasonal-group-label">展示姿态</span>
                    <span className="pmx-seasonal-group-hint">
                      选择平时从输入框顶檐探头观察，或完整站立在顶檐之上
                    </span>
                  </div>
                  <div className="pmx-seasonal-seg" role="radiogroup" aria-label="伴宠展示姿态">
                    {MODE_OPTIONS.map((opt) => {
                      const active = config.mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-pmx-mascot-mode={opt.id}
                          className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                          onClick={() => onPatchConfig({ mode: opt.id })}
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
                    <span className="pmx-seasonal-group-label">伴宠尺寸</span>
                    <span className="pmx-seasonal-group-hint">调节像素伴宠在屋檐上的渲染大小</span>
                  </div>
                  <div className="pmx-seasonal-seg" role="radiogroup" aria-label="伴宠尺寸">
                    {SIZE_OPTIONS.map((opt) => {
                      const active = config.sizePx === opt.px;
                      return (
                        <button
                          key={opt.px}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-pmx-mascot-size={opt.px}
                          className={`pmx-seasonal-seg-btn${active ? " is-active" : ""}`}
                          onClick={() => onPatchConfig({ sizePx: opt.px })}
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
                    <span className="pmx-seasonal-group-label">节气与节日互动</span>
                    <span className="pmx-seasonal-group-hint">
                      开启后伴宠会自动走近屋檐节日彩蛋游玩并触发专属节日动作
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={config.seasonalInteractionEnabled}
                    aria-label="伴宠节气与节日互动"
                    data-pmx-mascot-seasonal-toggle="1"
                    data-checked={config.seasonalInteractionEnabled ? "1" : "0"}
                    className="pmx-switch"
                    onClick={() =>
                      onPatchConfig({
                        seasonalInteractionEnabled: !config.seasonalInteractionEnabled,
                      })
                    }
                  >
                    <span className="pmx-switch-thumb" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="pmx-seasonal-preview-surface">
                <div className="pmx-seasonal-preview-head">
                  <div className="pmx-seasonal-preview-title-wrap">
                    <span className="pmx-seasonal-group-label">模型伴宠形象</span>
                    <span className="pmx-seasonal-group-hint">
                      默认随当前对话模型自动切换；点击下方角色可固定为专属陪伴形象
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                    <button
                      type="button"
                      className={`pmx-seasonal-auto-btn${isAutoFollow ? " is-active" : ""}`}
                      data-pmx-mascot-harness="auto"
                      aria-pressed={isAutoFollow}
                      onClick={() => onPatchConfig({ overrideHarnessId: null })}
                    >
                      <span className="pmx-seasonal-auto-dot" aria-hidden="true" />
                      <span>{isAutoFollow ? "跟随当前模型" : "恢复跟随模型"}</span>
                    </button>
                    <button
                      type="button"
                      className="pbtn sm"
                      data-pmx-mascot-reset-position="1"
                      onClick={() => onPatchConfig({ positionXRatio: defaultPositionRatio })}
                    >
                      重置位置
                    </button>
                  </div>
                </div>

                {readyMascots.length > 0 ? (
                  <div className="pmx-seasonal-grid pmx-seasonal-grid-4" data-pmx-mascot-grid="1">
                    {readyMascots.map((entry) => {
                      const active = config.overrideHarnessId === entry.harnessId;
                      return (
                        <button
                          key={entry.harnessId}
                          type="button"
                          aria-pressed={active}
                          data-pmx-mascot-harness={entry.harnessId}
                          className={`pmx-seasonal-tile${active ? " is-active" : ""}`}
                          style={
                            entry.accentColor
                              ? ({ "--pmx-tile-accent": entry.accentColor } as CSSProperties)
                              : undefined
                          }
                          onClick={() =>
                            onPatchConfig({
                              overrideHarnessId: active ? null : entry.harnessId,
                            })
                          }
                        >
                          <span className="pmx-seasonal-tile-top">
                            <span
                              className="pmx-seasonal-dot"
                              aria-hidden="true"
                              style={{
                                background: entry.accentColor ?? "var(--pmx-accent, #38bdf8)",
                              }}
                            />
                            <span className="pmx-seasonal-tile-title">{entry.displayName}</span>
                          </span>
                          <span className="pmx-seasonal-tile-motif">
                            {active ? "当前固定" : "点击固定"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
