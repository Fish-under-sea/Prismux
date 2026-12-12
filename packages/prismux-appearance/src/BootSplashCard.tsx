import { useCallback } from "react";
import type { AppearanceConfig } from "./types.js";

export type BootSplashPreviewMode = "minimal" | "cinematic";

export interface BootSplashCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  /**
   * Host preview trigger for the Prismux boot splash choreography.
   * When omitted, falls back to `window.__prismuxShowBootSplash?.(undefined, mode)`.
   */
  onPreviewBootSplash?: (mode?: BootSplashPreviewMode) => void;
  /** Compact variant tailored for the 320-420px right appearance sidebar. */
  compact?: boolean;
  className?: string;
}

function triggerGlobalBootSplashPreview(mode: BootSplashPreviewMode): void {
  if (typeof window === "undefined") return;
  const hostWindow = window as unknown as {
    __prismuxShowBootSplash?: (durationMs?: number, mode?: BootSplashPreviewMode) => () => void;
  };
  hostWindow.__prismuxShowBootSplash?.(mode === "cinematic" ? 5000 : undefined, mode);
}

/**
 * 开屏动画编排控制卡片：默认（开关关闭）为极简手写签名-烟雾汇聚开屏；
 * 开启开关后切换为 5s AI 娘星河演播。纯宿主视觉层，零 Token 消耗。
 */
export function BootSplashCard({
  config,
  onChange,
  onPreviewBootSplash,
  compact = false,
  className,
}: BootSplashCardProps) {
  const cinematicEnabled = Boolean(config.enableCinematicBootSplash);
  const activePreviewMode: BootSplashPreviewMode = cinematicEnabled ? "cinematic" : "minimal";

  const handleToggleCinematic = useCallback(() => {
    const nextCinematic = !cinematicEnabled;
    onChange({
      ...config,
      enableCinematicBootSplash: nextCinematic,
      skipBootSplash: !nextCinematic,
    });
  }, [cinematicEnabled, config, onChange]);

  const handlePreview = useCallback(() => {
    if (onPreviewBootSplash) {
      onPreviewBootSplash(activePreviewMode);
      return;
    }
    triggerGlobalBootSplashPreview(activePreviewMode);
  }, [activePreviewMode, onPreviewBootSplash]);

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
            {cinematicEnabled ? "AI 娘星河演播" : "极简签名开屏"}
          </span>
        </div>

        <div className="pmx-boot-toggle-row">
          <div className="pmx-boot-toggle-meta">
            <span className="pmx-boot-toggle-lbl">启用 AI 娘星河开屏动画</span>
            <span className="pmx-boot-toggle-note">
              默认使用极简签名烟雾开屏并汇聚至左上角 Logo；开启后切换为 5 秒 AI 娘三棱镜星河演播。
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={cinematicEnabled}
            aria-label="启用 AI 娘星河开屏动画"
            data-pmx-cinematic-boot-splash-toggle="1"
            data-pmx-skip-boot-splash-toggle="1"
            data-checked={cinematicEnabled ? "1" : "0"}
            className="pmx-switch"
            onClick={handleToggleCinematic}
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
          {cinematicEnabled ? "预览 AI 娘星河演播（5s）" : "预览极简签名开屏"}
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
            冷启动默认呈现极简手写签名烟雾开屏并汇聚至左上角 Logo（保留右下角 3D
            立方体）；点击画面或按 Esc 可随时跳过本次动画。
          </span>
        </div>
        <span className="ilook-hero-badge" data-pmx-boot-splash-badge="1">
          {cinematicEnabled ? "AI 娘星河演播" : "极简签名开屏（默认）"}
        </span>
      </div>

      <div className="pmx-boot-toggle-row">
        <div className="pmx-boot-toggle-meta">
          <span className="pmx-boot-toggle-lbl">启用 AI 娘星河开屏动画</span>
          <span className="pmx-boot-toggle-note">
            关闭时默认播放手写签名、烟雾渐退模糊并汇聚至左上角 Logo
            的轻量开屏（适配明暗模式）；开启后切换为 5 秒 AI 娘三棱镜星河演播。
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={cinematicEnabled}
          aria-label="启用 AI 娘星河开屏动画"
          data-pmx-cinematic-boot-splash-toggle="1"
          data-pmx-skip-boot-splash-toggle="1"
          data-checked={cinematicEnabled ? "1" : "0"}
          className="pmx-switch"
          onClick={handleToggleCinematic}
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
          {cinematicEnabled ? "预览 AI 娘星河演播（5s）" : "预览极简签名开屏"}
        </button>
      </div>
    </section>
  );
}
