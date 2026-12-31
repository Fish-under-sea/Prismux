/*
 * From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4
 * MIT License, Copyright (c) dexter-st
 * From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29
 * MIT License, Copyright (c) AqFox (Aquilix)
 */

import { PRISMUX_BOOT_SPLASH_ID, PRISMUX_BOOT_SPLASH_TEXT } from "./splashModel";

export function createSplashOverlay(
  labels: { loading: string; skip: string },
  preview = false,
  overlay: HTMLElement = document.createElement("div"),
): HTMLElement {
  overlay.id = PRISMUX_BOOT_SPLASH_ID;
  overlay.className = "pmx-boot-splash-overlay";
  overlay.dataset.pmxBootSplash = "true";
  overlay.dataset.pmxBootSplashState = "visible";
  if (preview) overlay.dataset.pmxBootPreview = "true";
  overlay.dataset.splashMode = "minimal";
  overlay.setAttribute("role", "status");
  overlay.setAttribute("aria-label", labels.loading);
  overlay.setAttribute("aria-description", labels.skip);
  overlay.innerHTML =
    '<canvas data-pmx-boot-backdrop="true" aria-hidden="true"></canvas>' +
    '<canvas data-pmx-boot-art="true" aria-hidden="true"></canvas>' +
    `<span data-pmx-boot-fallback="true" aria-hidden="true">${PRISMUX_BOOT_SPLASH_TEXT}</span>`;
  return overlay;
}
