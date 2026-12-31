import type { ReactNode } from "react";
import type { BootSplashStyle } from "@prismux/protocol";
import type { AppearanceConfig } from "./types.js";

export type BootSplashPreviewMode = "minimal" | "cinematic";

export interface BootSplashCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  onPreviewBootSplash?: (mode: BootSplashPreviewMode, style: BootSplashStyle) => void;
  /** 样式选择器由宿主提供，复用设置页的下拉菜单和主题资源。 */
  children?: ReactNode;
  labels?: {
    title: string;
    autoplay: string;
    hint: string;
    preview: string;
    cinematic: string;
    cinematicHint: string;
  };
  compact?: boolean;
  className?: string;
}

/** 仅在完整的外观设置页展示，侧栏不提供开屏入口。 */
export function BootSplashCard({
  config,
  onChange,
  onPreviewBootSplash,
  children,
  labels,
  compact = false,
  className,
}: BootSplashCardProps) {
  if (compact) return null;
  const { bootSplashEnabled, bootSplashStyle, enableCinematicBootSplash: cinematic } = config;
  const handlePreview = () => {
    const mode = cinematic ? "cinematic" : "minimal";
    if (onPreviewBootSplash) {
      onPreviewBootSplash(mode, bootSplashStyle);
    } else if (typeof window !== "undefined") {
      const host = window as Window & {
        __prismuxShowBootSplash?: (
          durationMs: undefined,
          mode: BootSplashPreviewMode,
          style: BootSplashStyle,
        ) => void;
      };
      host.__prismuxShowBootSplash?.(undefined, mode, bootSplashStyle);
    }
  };

  return (
    <section
      className={["pmx-appearance", "ilook-sec-card", "pmx-boot-splash-card", className]
        .filter(Boolean)
        .join(" ")}
      data-pmx-boot-splash-section="1"
    >
      <div className="pmx-boot-toggle-row">
        <div className="pmx-boot-toggle-meta">
          <span className="ilook-box-title">{labels?.title ?? "开屏动画"}</span>
          {labels && <span className="ilook-box-note">{labels.hint}</span>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={bootSplashEnabled}
          aria-label={labels?.autoplay ?? "开屏动画"}
          data-pmx-boot-splash-toggle="1"
          data-checked={bootSplashEnabled ? "1" : "0"}
          className="pmx-switch"
          onClick={() => onChange({ ...config, bootSplashEnabled: !bootSplashEnabled })}
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      <div className="pmx-boot-style-row">
        {children}
        <button
          type="button"
          className="pbtn sm"
          data-pmx-preview-boot-splash="1"
          onClick={handlePreview}
        >
          {labels?.preview ?? (cinematic ? "预览 AI 娘星河演播（5s）" : "预览动画")}
        </button>
      </div>

      <div className="pmx-boot-actions-row">
        <div className="pmx-boot-toggle-meta">
          <span className="pmx-boot-toggle-lbl">
            {labels?.cinematic ?? "启用 AI 娘星河开屏动画"}
          </span>
          {labels && <span className="pmx-boot-toggle-note">{labels.cinematicHint}</span>}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={cinematic}
          aria-label={labels?.cinematic ?? "启用 AI 娘星河开屏动画"}
          data-pmx-cinematic-boot-splash-toggle="1"
          data-pmx-skip-boot-splash-toggle="1"
          data-checked={cinematic ? "1" : "0"}
          className="pmx-switch"
          onClick={() =>
            onChange({
              ...config,
              enableCinematicBootSplash: !cinematic,
              skipBootSplash: cinematic,
            })
          }
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
