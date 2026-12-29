/*
 * From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4
 * MIT License, Copyright (c) dexter-st
 * From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29
 * MIT License, Copyright (c) AqFox (Aquilix)
 */

import {
  PRISMUX_BOOT_AGENTS,
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  PRISMUX_BOOT_SPLASH_MIN_DURATION_MS,
  PRISMUX_BOOT_SPLASH_ID,
  computeAgentEnterOffset,
  resolveBootAgentSrc,
  resolvePrismuxLogoSrc,
  type PrismuxBootSplashMode,
} from "./splashModel";

const FALLBACK_SVG_MARKUP =
  '<svg class="pmx-boot-cube-fallback" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" hidden>' +
  '<polygon points="32,7 57,51 7,51" class="pmx-boot-cube-fallback-outer" />' +
  '<polygon points="32,20 45,45 19,45" class="pmx-boot-cube-fallback-inner" />' +
  "</svg>";

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

interface OverlayLabels {
  loading: string;
  cube: string;
  skip: string;
}

function cinematicMarkup(escapedLogoSrc: string, skipHintText: string) {
  const agentsHtml = PRISMUX_BOOT_AGENTS.map((agent) => {
    const { enterX, enterY } = computeAgentEnterOffset(agent);
    const agentSrc = escapeHtmlAttr(resolveBootAgentSrc(agent.id));
    return (
      `<div class="pmx-agent" data-agent-id="${agent.id}" data-depth="${agent.depth}" style="--ax:${agent.x}%;--ay:${agent.y}%;--ascale:${agent.scale};--az:${agent.z};--ac:${agent.color};--ac-light:${agent.lightColor};--ac-rgb:${agent.glowRgba};--delay:${agent.revealDelay}s;--enter-x:${enterX};--enter-y:${enterY};--float-dur:${agent.floatDur}s;--float-delay:-${agent.floatPhase}s;z-index:${agent.z}">` +
      `<div class="pmx-agent-float">` +
      `<div class="pmx-agent-sprite-wrap">` +
      `<img class="pmx-agent-img" src="${agentSrc}" width="${agent.width}" height="${agent.height}" alt="${escapeHtmlAttr(agent.name)}" decoding="async" draggable="false" />` +
      `<div class="pmx-agent-rim" aria-hidden="true"></div>` +
      `</div>` +
      `<div class="pmx-agent-pill" aria-hidden="true"><span class="pmx-agent-pill-dot"></span><span class="pmx-agent-pill-name">${escapeHtmlAttr(agent.name)}</span></div>` +
      `</div>` +
      `</div>`
    );
  }).join("");
  return (
    `<canvas id="pmx-gl-canvas" class="pmx-stage-canvas" aria-hidden="true"></canvas>` +
    `<div class="pmx-agents-stage">${agentsHtml}</div>` +
    `<canvas id="pmx-fg-canvas" class="pmx-stage-canvas" aria-hidden="true"></canvas>` +
    `<header id="pmx-brand-lockup" class="pmx-brand-lockup" data-pmx-brand-lockup="true">` +
    `<div class="pmx-brand-badge"><img class="pmx-brand-logo-img" src="${escapedLogoSrc}" alt="Prismux" decoding="async" draggable="false" /></div>` +
    `<div class="pmx-brand-text">` +
    `<div class="pmx-brand-title-row"><h1 class="pmx-brand-wordmark">Prismux</h1></div>` +
    `<div class="pmx-brand-hairline" aria-hidden="true"></div>` +
    `</div>` +
    `</header>` +
    `<div class="pmx-boot-skip-dock" data-pmx-boot-skip-dock="true">` +
    `<div class="pmx-boot-progress-track" aria-hidden="true"><div class="pmx-boot-progress-fill" data-pmx-boot-progress-fill="true"></div></div>` +
    `<div class="pmx-boot-skip-hint" data-pmx-boot-skip-hint="true">${skipHintText}</div>` +
    `</div>`
  );
}

function signatureMarkup(skipHintText: string) {
  return (
    `<div class="pmx-sig-backdrop" data-pmx-sig-backdrop="true" aria-hidden="true">` +
    `<div class="pmx-sig-grain" data-pmx-sig-grain="true" aria-hidden="true"></div>` +
    `</div>` +
    `<div class="pmx-sig-stage" data-pmx-sig-stage="true">` +
    `<svg class="pmx-sig-svg" data-pmx-sig-svg="true" viewBox="0 0 1520 560" aria-hidden="true"></svg>` +
    `</div>` +
    `<canvas class="pmx-sig-smoke" data-pmx-sig-smoke="true" aria-hidden="true"></canvas>` +
    `<div class="pmx-sig-converge-layer" data-pmx-sig-converge="true" aria-hidden="true"></div>` +
    `<div class="pmx-sig-skip-hint" data-pmx-sig-skip-hint="true">${skipHintText}</div>`
  );
}

/** 预览和冷启动只构建所选舞台，共享相同的资源地址、立方体和无图片回退。 */
export function createSplashOverlay(
  mode: PrismuxBootSplashMode,
  labels: OverlayLabels,
  preview = false,
  durationMs = PRISMUX_BOOT_SPLASH_MIN_DURATION_MS,
  overlay: HTMLElement = document.createElement("div"),
): HTMLElement {
  overlay.id = PRISMUX_BOOT_SPLASH_ID;
  overlay.className = "pmx-boot-splash-overlay";
  overlay.dataset.pmxBootSplash = "true";
  overlay.dataset.pmxBootSplashState = "visible";
  if (preview) overlay.dataset.pmxBootPreview = "true";
  overlay.dataset.splashMode = mode;
  overlay.setAttribute("role", "status");
  overlay.setAttribute("aria-label", labels.loading);
  if (mode === "cinematic" && Number.isFinite(durationMs) && durationMs > 0) {
    overlay.style?.setProperty?.("--pmx-boot-duration-ms", Math.round(durationMs) + "ms");
  }
  const cubeAria = escapeHtmlAttr(labels.cube);
  const skipHintText = escapeHtmlAttr(labels.skip);
  const escapedLogoSrc = escapeHtmlAttr(resolvePrismuxLogoSrc());
  const facesHtml = PRISMUX_BOOT_CUBE_FACE_INDICES.map(
    (faceIndex) =>
      `<div class="pmx-boot-cube-face" data-pmx-cube-face="${faceIndex}" aria-hidden="true">` +
      `<img class="pmx-boot-cube-logo" src="${escapedLogoSrc}" alt="" aria-hidden="true" decoding="async" draggable="false" />` +
      FALLBACK_SVG_MARKUP +
      `</div>`,
  ).join("");

  overlay.innerHTML =
    (mode === "cinematic"
      ? cinematicMarkup(escapedLogoSrc, skipHintText)
      : signatureMarkup(skipHintText)) +
    `<div class="pmx-boot-cube-corner" data-pmx-boot-cube-corner="true">` +
    `<div class="pmx-boot-cube" data-pmx-logo-cube="true" role="img" aria-label="${cubeAria}">` +
    facesHtml +
    `</div>` +
    `</div>`;

  overlay.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLImageElement)) {
        return;
      }
      if (target.classList.contains("pmx-boot-cube-logo")) {
        target.style.display = "none";
        const fallback = target.nextElementSibling;
        if (fallback instanceof Element) {
          fallback.removeAttribute("hidden");
        }
        return;
      }
      if (
        target.classList.contains("pmx-agent-img") ||
        target.classList.contains("pmx-brand-logo-img")
      ) {
        target.style.visibility = "hidden";
      }
    },
    true,
  );

  return overlay;
}
