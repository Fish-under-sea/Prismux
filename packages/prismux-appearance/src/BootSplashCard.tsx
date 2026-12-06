import { useCallback } from "react";
import type { AppearanceConfig } from "./types.js";

export interface BootSplashCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  /**
   * Host preview trigger for the 5s Prismux boot splash choreography.
   * When omitted, falls back to `window.__prismuxShowBootSplash?.(5000)`.
   */
  onPreviewBootSplash?: () => void;
  /** Compact variant tailored for the 320-420px right appearance sidebar. */
  compact?: boolean;
  className?: string;
}

function triggerGlobalBootSplashPreview(): void {
  if (typeof window === "undefined") return;
  const hostWindow = window as unknown as {
    __prismuxShowBootSplash?: (durationMs?: number) => () => void;
  };
  hostWindow.__prismuxShowBootSplash?.(5000);
}

/**
 * Boot Splash choreography controls ("跳过星河开屏动画（回归极简开屏）" switch + 5s live preview button).
 * Pure host visual control with 0 LLM token overhead; bidirectionally synced across
 * `/settings/appearance` and the right `InlineAppearanceStudio` sidebar.
 */
export function BootSplashCard({
  config,
  onChange,
  onPreviewBootSplash,
  compact = false,
  className,
}: BootSplashCardProps) {
  const skipEnabled = Boolean(config.skipBootSplash);

  const handleToggleSkip = useCallback(() => {
    onChange({
      ...config,
      skipBootSplash: !skipEnabled,
    });
  }, [config, onChange, skipEnabled]);

  const handlePreview = useCallback(() => {
    if (onPreviewBootSplash) {
      onPreviewBootSplash();
      return;
    }
    triggerGlobalBootSplashPreview();
  }, [onPreviewBootSplash]);

  if (compact) {
    return (
      <section
        className={["pmx-inline-section", "pmx-boot-splash-card", className ?? ""]
          .filter(Boolean)
          .join(" ")}
        data-pmx-boot-splash-section="1"
      >
        <div className="pmx-inline-section__head">
          <span className="pmx-inline-section__title">开屏演播</span>
          <span className="pmx-inline-section__hint">
            {skipEnabled ? "极简开屏" : "5s 星河演播"}
          </span>
        </div>

        <div className="pmx-boot-toggle-row">
          <div className="pmx-boot-toggle-meta">
            <span className="pmx-boot-toggle-lbl">跳过星河开屏动画（回归极简开屏）</span>
            <span className="pmx-boot-toggle-note">
              勾选后冷启动回归最初的极简轻量开屏画面并瞬时进入工作台，仍可随时点击下方按钮预览。
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={skipEnabled}
            aria-label="跳过星河开屏动画（回归极简开屏）"
            data-pmx-skip-boot-splash-toggle="1"
            data-checked={skipEnabled ? "1" : "0"}
            className="pmx-switch"
            onClick={handleToggleSkip}
          >
            <span className="pmx-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          className="pbtn sm pmx-boot-preview-btn"
          data-pmx-preview-boot-splash="1"
          onClick={handlePreview}
        >
          预览开屏演播（5s）
        </button>
      </section>
    );
  }

  return (
    <section
      className={["pmx-appearance", "ilook-sec-card", "pmx-boot-splash-card", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      data-pmx-boot-splash-section="1"
    >
      <div className="ilook-hero-head">
        <div className="ilook-box-head">
          <span className="ilook-box-title">开屏演播与启动体验</span>
          <span className="ilook-box-note">
            冷启动默认呈现 5 秒高帧三棱镜星河演播；点击画面或按 Esc 仅跳过本次，不会改写下方开关。
          </span>
        </div>
        <span className="ilook-hero-badge" data-pmx-boot-splash-badge="1">
          {skipEnabled ? "已回归极简开屏" : "5s 星河演播"}
        </span>
      </div>

      <div className="pmx-boot-toggle-row">
        <div className="pmx-boot-toggle-meta">
          <span className="pmx-boot-toggle-lbl">跳过星河开屏动画（回归极简开屏）</span>
          <span className="pmx-boot-toggle-note">
            勾选后冷启动将回归最初的极简轻量开屏画面并瞬时进入工作台；关闭时呈现 5
            秒高帧三棱镜星河演播（仍可随时点击下方按钮预览）。
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={skipEnabled}
          aria-label="跳过星河开屏动画（回归极简开屏）"
          data-pmx-skip-boot-splash-toggle="1"
          data-checked={skipEnabled ? "1" : "0"}
          className="pmx-switch"
          onClick={handleToggleSkip}
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      <div className="pmx-boot-actions-row">
        <span className="pmx-boot-toggle-note">
          纯宿主视觉层，对任何大模型或代理保持 0 Token 开销。
        </span>
        <button
          type="button"
          className="pbtn sm"
          data-pmx-preview-boot-splash="1"
          onClick={handlePreview}
        >
          预览开屏演播（5s）
        </button>
      </div>
    </section>
  );
}
