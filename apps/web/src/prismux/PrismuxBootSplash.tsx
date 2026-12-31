/*
 * From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4
 * MIT License, Copyright (c) dexter-st
 * From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29
 * MIT License, Copyright (c) AqFox (Aquilix)
 */
/* oxlint-disable shadcn/no-unknown-classes -- scoped boot splash styles live in ./prismux-boot-splash.css */

import { DEFAULT_BOOT_SPLASH_SETTINGS, type BootSplashStyle } from "@prismux/protocol";
import { msg, useGT, useLocale } from "gt-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { mountMinimalBootSplash } from "./prismuxSignatureIntro";
import "./prismux-boot-splash.css";
import {
  PRISMUX_BOOT_LETTER_DELAYS_SEC,
  PRISMUX_BOOT_SPLASH_TEXT,
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  resolvePrismuxLogoSrc,
} from "./boot/splashModel";

export {
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_COMPLETE_EVENT,
  PRISMUX_BOOT_SPLASH_TEXT,
  PRISMUX_BOOT_SPLASH_LETTERS,
  PRISMUX_BOOT_LETTER_DELAYS_SEC,
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PRISMUX_BOOT_SPLASH_MAX_DPR,
  PRISMUX_BOOT_SKIP_HINTS,
  resolvePrismuxLogoSrc,
} from "./boot/splashModel";
import { resolveBootSplashSkipHint } from "./boot/splashLifecycle";
export {
  resolveBootSplashSkipHint,
  dismissPrismuxBootSplash,
  showPrismuxBootSplashPreview,
  installPrismuxBootSplashLifecycle,
  type DismissBootSplashOptions,
} from "./boot/splashLifecycle";

function letterDelaySeconds(index: number): string {
  const preset = PRISMUX_BOOT_LETTER_DELAYS_SEC[index];
  if (preset !== undefined) {
    return `${preset}s`;
  }
  return `${Number((0.1 + index * 0.105).toFixed(3))}s`;
}

function buildUniqueLetterEntries(text: string): ReadonlyArray<{
  readonly key: string;
  readonly letter: string;
  readonly delay: string;
}> {
  const counts = new Map<string, number>();
  return Array.from(text).map((letter, idx) => {
    const seen = (counts.get(letter) ?? 0) + 1;
    counts.set(letter, seen);
    return {
      key: `${letter}-${seen}`,
      letter,
      delay: letterDelaySeconds(idx),
    };
  });
}

function PrismuxFallbackLogoSvg({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={className}
    >
      <polygon points="32,7 57,51 7,51" className="pmx-boot-cube-fallback-outer" />
      <polygon points="32,20 45,45 19,45" className="pmx-boot-cube-fallback-inner" />
    </svg>
  );
}

export interface PrismuxPrismLoaderProps {
  readonly text?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
}

/**
 * Center-stage prism grating text scanner adapted from dexter-st/wicked-elephant-4 (MIT).
 * Used for both legacy minimal boot splash mode and standalone loader usage.
 */
export function PrismuxPrismLoader({
  text = PRISMUX_BOOT_SPLASH_TEXT,
  className,
  ariaLabel,
}: PrismuxPrismLoaderProps) {
  const entries = buildUniqueLetterEntries(text);
  const resolvedAriaLabel = ariaLabel ?? m(msg("Prismux loading"));
  return (
    <div
      className={cn("pmx-boot-loader-wrapper", className)}
      data-pmx-prism-loader="true"
      role="status"
      aria-label={resolvedAriaLabel}
    >
      {entries.map((entry) => (
        <span
          key={entry.key}
          className="pmx-boot-loader-letter"
          data-pmx-loader-letter={entry.letter}
          style={{ animationDelay: entry.delay }}
          aria-hidden="true"
        >
          {entry.letter === " " ? "\u00A0" : entry.letter}
        </span>
      ))}
      <div className="pmx-boot-loader-beam" data-pmx-loader-beam="true" aria-hidden="true" />
    </div>
  );
}

export interface PrismuxLogoCubeSpinnerProps {
  readonly size?: number;
  readonly logoSrc?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
}

/**
 * 3D rotating translucent blue cube adapted from AqFox/young-dragon-29 (MIT)
 * with the Prismux emblem mapped onto all 6 faces and an inline prism SVG fallback.
 */
export function PrismuxLogoCubeSpinner({
  size = 44,
  logoSrc,
  className,
  ariaLabel,
}: PrismuxLogoCubeSpinnerProps) {
  const [logoFailed, setLogoFailed] = useState(false);
  const resolvedLogoSrc = logoSrc ?? resolvePrismuxLogoSrc();
  const resolvedAriaLabel = ariaLabel ?? m(msg("Prismux loading cube"));
  const cubeStyle = {
    "--pmx-cube-size": `${size}px`,
  } as CSSProperties;

  return (
    <div
      className={cn("pmx-boot-cube", className)}
      style={cubeStyle}
      data-pmx-logo-cube="true"
      role="img"
      aria-label={resolvedAriaLabel}
    >
      {PRISMUX_BOOT_CUBE_FACE_INDICES.map((faceIndex) => (
        <div
          key={faceIndex}
          className="pmx-boot-cube-face"
          data-pmx-cube-face={String(faceIndex)}
          aria-hidden="true"
        >
          {logoFailed ? (
            <PrismuxFallbackLogoSvg className="pmx-boot-cube-fallback" />
          ) : (
            <img
              className="pmx-boot-cube-logo"
              src={resolvedLogoSrc}
              alt=""
              aria-hidden="true"
              decoding="async"
              draggable={false}
              onError={() => setLogoFailed(true)}
            />
          )}
        </div>
      ))}
    </div>
  );
}

export interface PrismuxBootSplashViewProps {
  readonly bootSplashStyle?: BootSplashStyle;
  readonly leaving?: boolean;
  readonly className?: string;
  readonly ariaLabel?: string;
}

/** 预览与冷启动共用同一套绘制和交接逻辑。 */
export function PrismuxBootSplashView({
  bootSplashStyle = DEFAULT_BOOT_SPLASH_SETTINGS.bootSplashStyle,
  leaving = false,
  className,
  ariaLabel,
}: PrismuxBootSplashViewProps) {
  const gt = useGT();
  const locale = useLocale();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const resolvedAriaLabel = ariaLabel ?? gt("Prismux loading");
  const resolvedSkipHint = resolveBootSplashSkipHint(locale);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 管理开屏画布和动画时钟，卸载时自动释放
  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    const ctrl = mountMinimalBootSplash(el, bootSplashStyle);
    void ctrl.reveal();
    return ctrl.stop;
  }, [bootSplashStyle]);

  return (
    <div
      ref={overlayRef}
      className={cn("pmx-boot-splash-overlay", leaving && "pmx-boot-splash-leaving", className)}
      data-pmx-boot-splash="true"
      data-pmx-boot-splash-state={leaving ? "leaving" : "visible"}
      data-splash-mode="minimal"
      data-boot-splash-style={bootSplashStyle}
      role="status"
      aria-label={resolvedAriaLabel}
      aria-description={resolvedSkipHint}
    >
      <canvas data-pmx-boot-backdrop="true" aria-hidden="true" />
      <canvas data-pmx-boot-art="true" aria-hidden="true" />
      <span data-pmx-boot-fallback="true" aria-hidden="true">
        {PRISMUX_BOOT_SPLASH_TEXT}
      </span>
    </div>
  );
}
