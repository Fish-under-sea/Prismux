import type { ReactNode } from "react";
import type { BootSplashStyle } from "@prismux/protocol";
import type { AppearanceConfig } from "./types.js";

export type BootSplashPreviewMode = "minimal";

export interface BootSplashCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  onPreviewBootSplash?: (mode: BootSplashPreviewMode, style: BootSplashStyle) => void;
  /** 样式选择器由宿主提供，复用设置页的单选控件和主题资源。 */
  children?: ReactNode;
  labels?: {
    title: string;
    autoplay: string;
    hint: string;
    preview: string;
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
  const { bootSplashEnabled, bootSplashStyle } = config;
  const handlePreview = () => {
    if (onPreviewBootSplash) {
      onPreviewBootSplash("minimal", bootSplashStyle);
    } else if (typeof window !== "undefined") {
      const host = window as Window & {
        __prismuxShowBootSplash?: (
          durationMs: undefined,
          mode: BootSplashPreviewMode,
          style: BootSplashStyle,
        ) => void;
      };
      host.__prismuxShowBootSplash?.(undefined, "minimal", bootSplashStyle);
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
          className="pbtn sm"
          data-pmx-preview-boot-splash="1"
          onClick={handlePreview}
        >
          {labels?.preview ?? "预览动画"}
        </button>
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

      {children}
    </section>
  );
}
