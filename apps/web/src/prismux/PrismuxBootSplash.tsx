/*
 * From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4
 * MIT License, Copyright (c) dexter-st
 * From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29
 * MIT License, Copyright (c) AqFox (Aquilix)
 */
/* oxlint-disable shadcn/no-unknown-classes -- scoped boot splash styles live in ./prismux-boot-splash.css */

import { msg, useGT, useLocale } from "gt-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { mountMinimalSignatureSplash } from "./prismuxSignatureIntro";
import "./prismux-boot-splash.css";
import {
  PRISMUX_BOOT_LETTER_DELAYS_SEC,
  PRISMUX_BOOT_SPLASH_TEXT,
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  PRISMUX_BOOT_AGENTS,
  resolvePrismuxLogoSrc,
  resolveBootAgentSrc,
  computeAgentEnterOffset,
  prefersReducedMotion,
  type PrismuxBootSplashMode,
} from "./boot/splashModel";
import { scheduleCinematicStage } from "./boot/scheduleCinematicStage";

export {
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_COMPLETE_EVENT,
  PRISMUX_BOOT_SPLASH_TEXT,
  PRISMUX_BOOT_SPLASH_SUBTITLE,
  PRISMUX_BOOT_SPLASH_LETTERS,
  PRISMUX_BOOT_LETTER_DELAYS_SEC,
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  PRISMUX_BOOT_SPLASH_MIN_DURATION_MS,
  PRISMUX_BOOT_SPLASH_FADE_MS,
  PRISMUX_BOOT_SPLASH_MINIMAL_FADE_MS,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS,
  PRISMUX_BOOT_SPLASH_WARMUP_MAX_MS,
  PRISMUX_BOOT_SPLASH_MAX_DPR,
  PRISMUX_BOOT_SPLASH_MAX_GL_DPR,
  PRISMUX_BOOT_SPLASH_MAX_DT_MS,
  PRISMUX_BOOT_PRISM_X,
  PRISMUX_BOOT_PRISM_Y,
  PRISMUX_BOOT_SKIP_HINTS,
  PRISMUX_BOOT_AGENTS,
  resolveBootAgentSrc,
  resolvePrismuxLogoSrc,
  type PrismuxBootSplashMode,
  type BootAgentDescriptor,
} from "./boot/splashModel";
export {
  PRISMUX_BOOT_VS_SRC,
  PRISMUX_BOOT_FS_SRC,
  mountPrismuxBootStage,
} from "./boot/cinematicStage";
import { resolveBootSplashSkipHint } from "./boot/splashLifecycle";
export {
  resolveBootSplashSkipHint,
  readCinematicBootSplashPreference,
  readSkipBootSplashPreference,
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
  readonly mode?: PrismuxBootSplashMode;
  readonly subtitle?: string;
  readonly cubeSize?: number;
  readonly logoSrc?: string;
  readonly leaving?: boolean;
  readonly className?: string;
  readonly ariaLabel?: string;
}

/**
 * 全屏 Prismux 开屏视图，支持两种模式：
 * - `"minimal"`（默认）：手写 `Prismux` 签名落墨 → WebGL Mipmap 烟雾模糊 → 左上角 Logo 汇聚 + 右下角 3D 立方体
 * - `"cinematic"`（开启开关时）：V4.2 WebGL2 棱镜星河 + 8 AI 娘演播 + 右下角 3D 立方体
 */
export function PrismuxBootSplashView({
  mode = "minimal",
  cubeSize = 44,
  logoSrc,
  leaving = false,
  className,
  ariaLabel,
}: PrismuxBootSplashViewProps) {
  const gt = useGT();
  const locale = useLocale();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const resolvedLogoSrc = logoSrc ?? resolvePrismuxLogoSrc();
  const resolvedAriaLabel = ariaLabel ?? gt("Prismux loading");
  const resolvedCubeAriaLabel = gt("Prismux loading cube");
  const resolvedSkipHint = resolveBootSplashSkipHint(locale);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 管理开屏动画 WebGL/rAF 舞台生命周期，卸载时自动释放
  useEffect(() => {
    const el = overlayRef.current;
    if (!el) return;
    if (mode === "minimal") {
      const ctrl = mountMinimalSignatureSplash(el, {
        reducedMotion: prefersReducedMotion(),
      });
      return () => {
        ctrl.stop({ restoreBrand: true });
      };
    }
    return scheduleCinematicStage(el);
  }, [mode]);

  if (mode === "minimal") {
    return (
      <div
        ref={overlayRef}
        className={cn("pmx-boot-splash-overlay", leaving && "pmx-boot-splash-leaving", className)}
        data-pmx-boot-splash="true"
        data-pmx-boot-splash-state={leaving ? "leaving" : "visible"}
        data-splash-mode="minimal"
        role="status"
        aria-label={resolvedAriaLabel}
      >
        <div className="pmx-sig-backdrop" data-pmx-sig-backdrop="true" aria-hidden="true">
          <div className="pmx-sig-grain" data-pmx-sig-grain="true" aria-hidden="true" />
        </div>
        <div className="pmx-sig-stage" data-pmx-sig-stage="true">
          <svg
            className="pmx-sig-svg"
            data-pmx-sig-svg="true"
            viewBox="0 0 1520 560"
            aria-hidden="true"
          />
        </div>
        <canvas className="pmx-sig-smoke" data-pmx-sig-smoke="true" aria-hidden="true" />
        <div className="pmx-sig-converge-layer" data-pmx-sig-converge="true" aria-hidden="true" />
        <div className="pmx-sig-skip-hint" data-pmx-sig-skip-hint="true">
          {resolvedSkipHint}
        </div>
        <div className="pmx-boot-cube-corner" data-pmx-boot-cube-corner="true">
          <PrismuxLogoCubeSpinner
            size={cubeSize}
            logoSrc={resolvedLogoSrc}
            ariaLabel={resolvedCubeAriaLabel}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={overlayRef}
      className={cn("pmx-boot-splash-overlay", leaving && "pmx-boot-splash-leaving", className)}
      data-pmx-boot-splash="true"
      data-pmx-boot-splash-state={leaving ? "leaving" : "visible"}
      data-splash-mode="cinematic"
      role="status"
      aria-label={resolvedAriaLabel}
    >
      <canvas id="pmx-gl-canvas" className="pmx-stage-canvas" aria-hidden="true" />

      <div className="pmx-agents-stage">
        {PRISMUX_BOOT_AGENTS.map((agent) => {
          const { enterX, enterY } = computeAgentEnterOffset(agent);
          const agentStyle = {
            "--ax": `${agent.x}%`,
            "--ay": `${agent.y}%`,
            "--ascale": agent.scale,
            "--az": agent.z,
            "--ac": agent.color,
            "--ac-light": agent.lightColor,
            "--ac-rgb": agent.glowRgba,
            "--delay": `${agent.revealDelay}s`,
            "--enter-x": enterX,
            "--enter-y": enterY,
            "--float-dur": `${agent.floatDur}s`,
            "--float-delay": `-${agent.floatPhase}s`,
            zIndex: agent.z,
          } as CSSProperties;
          return (
            <div
              key={agent.id}
              className="pmx-agent"
              data-agent-id={agent.id}
              data-depth={agent.depth}
              style={agentStyle}
            >
              <div className="pmx-agent-float">
                <div className="pmx-agent-sprite-wrap">
                  <img
                    className="pmx-agent-img"
                    src={resolveBootAgentSrc(agent.id)}
                    width={agent.width}
                    height={agent.height}
                    alt={agent.name}
                    decoding="async"
                    draggable={false}
                  />
                  <div className="pmx-agent-rim" aria-hidden="true" />
                </div>
                <div className="pmx-agent-pill" aria-hidden="true">
                  <span className="pmx-agent-pill-dot" />
                  <span className="pmx-agent-pill-name">{agent.name}</span>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <canvas id="pmx-fg-canvas" className="pmx-stage-canvas" aria-hidden="true" />

      <header id="pmx-brand-lockup" className="pmx-brand-lockup" data-pmx-brand-lockup="true">
        <div className="pmx-brand-badge">
          <img
            className="pmx-brand-logo-img"
            src={resolvedLogoSrc}
            alt="Prismux"
            decoding="async"
            draggable={false}
          />
        </div>
        <div className="pmx-brand-text">
          <div className="pmx-brand-title-row">
            <h1 className="pmx-brand-wordmark">Prismux</h1>
          </div>
          <div className="pmx-brand-hairline" aria-hidden="true" />
        </div>
      </header>

      <div className="pmx-boot-skip-dock" data-pmx-boot-skip-dock="true">
        <div className="pmx-boot-progress-track" aria-hidden="true">
          <div className="pmx-boot-progress-fill" data-pmx-boot-progress-fill="true" />
        </div>
        <div className="pmx-boot-skip-hint" data-pmx-boot-skip-hint="true">
          {resolvedSkipHint}
        </div>
      </div>

      <div className="pmx-boot-cube-corner" data-pmx-boot-cube-corner="true">
        <PrismuxLogoCubeSpinner
          size={cubeSize}
          logoSrc={resolvedLogoSrc}
          ariaLabel={resolvedCubeAriaLabel}
        />
      </div>
    </div>
  );
}
