import { resolveLocale } from "@prismux/client-runtime/locales";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../i18n/locales";
import {
  readDesktopSystemLocale,
  readHostTimezone,
  resolveEffectiveSystemLocales,
} from "../../i18n/systemLocale";
import { getBrowserLocalStorage } from "../../lib/storageFacade";
import { scheduleCinematicStage } from "./scheduleCinematicStage";
import {
  getPrismuxSignatureGeometry,
  prepareSignaturePaths,
  PRISMUX_SIGNATURE_WRITE_DURATION_SEC,
} from "./signatureGeometry";
import {
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_COMPLETE_EVENT,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  bootSkipHint,
  coldSkipListeners,
  prefersReducedMotion,
  nowMs,
  readCinematicBootSplashPreference,
  setBootSplashActiveFlag,
} from "./splashModel";
import { createSplashOverlay } from "./splashOverlay";
import "../prismux-boot-splash.css";

// 语言目录加载前的读屏提示。优先沿用上次已解析的语言，再与运行期共享系统语言选择规则。
const LOADING_LABELS: Readonly<Record<string, string>> = {
  en: "Prismux loading",
  zh: "Prismux 正在加载",
  ja: "Prismux を読み込み中",
  ko: "Prismux 불러오는 중",
  de: "Prismux wird geladen",
  es: "Cargando Prismux",
  fr: "Chargement de Prismux",
  "pt-BR": "Carregando o Prismux",
  ru: "Загрузка Prismux",
  sv: "Läser in Prismux",
};
const CUBE_LABELS: Readonly<Record<string, string>> = {
  en: "Prismux loading cube",
  zh: "Prismux 加载立方体",
  ja: "Prismux ローディングキューブ",
  ko: "Prismux 로딩 큐브",
  de: "Prismux-Ladewürfel",
  es: "Cubo de carga de Prismux",
  fr: "Cube de chargement Prismux",
  "pt-BR": "Cubo de carregamento do Prismux",
  ru: "Куб загрузки Prismux",
  sv: "Prismux-laddningskub",
};

function bootLocale() {
  const storage = getBrowserLocalStorage();
  try {
    const cached = storage?.getItem("prismux:boot-locale");
    if (cached && SUPPORTED_LOCALES.includes(cached)) return cached;
    const raw = storage?.getItem("prismux:client-settings:v1");
    const saved = raw ? JSON.parse(raw)?.language : null;
    if (typeof saved === "string" && saved !== "system") {
      const locale = resolveLocale(saved, [saved], SUPPORTED_LOCALES, "");
      if (locale) return locale;
    }
  } catch {
    // 存储不可用时仍然允许离线启动。
  }
  const system = resolveEffectiveSystemLocales({
    navigatorLanguages: navigator.languages?.length ? navigator.languages : [navigator.language],
    timeZone: readHostTimezone(),
    desktopSystemLocale: readDesktopSystemLocale(),
  });
  return resolveLocale("system", system, SUPPORTED_LOCALES, DEFAULT_LOCALE);
}

function startInk(splash: HTMLElement, reduced: boolean) {
  const svg = splash.querySelector<SVGSVGElement>('[data-pmx-sig-svg="true"]');
  if (!svg) return () => {};
  const { frames, end } = getPrismuxSignatureGeometry();
  const paths = prepareSignaturePaths(svg, reduced);
  const begin = () => {
    svg.dataset.pmxSigInkState = "playing";
    window.__pmxBootSplashStartedAt = window.__pmxSigBootStartedAt = nowMs();
  };
  if (reduced) {
    begin();
    return () => {};
  }
  svg.dataset.pmxSigInkState = "paused";
  const scale = PRISMUX_SIGNATURE_WRITE_DURATION_SEC / end;
  for (const [i, path] of paths.entries()) {
    const delay = Number((frames[i]!.at * scale).toFixed(4));
    path.style.animation = `pmx-sig-ink 85ms linear ${delay}s both`;
    path.dataset.pmxSigCssInk = "1";
  }
  // 只有两个可见的绘制机会后才起笔，隐藏窗口不消耗签名的播放时间。
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    if (document.visibilityState === "hidden") return;
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (document.visibilityState === "hidden") return;
        document.removeEventListener?.("visibilitychange", schedule);
        begin();
      });
    });
  };
  document.addEventListener?.("visibilitychange", schedule);
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    document.removeEventListener?.("visibilitychange", schedule);
  };
}

export function startBootSplash(): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  const host = document.getElementById(PRISMUX_BOOT_SPLASH_ID);
  if (!host) return;
  const locale = bootLocale();
  const cinematic = readCinematicBootSplashPreference();
  const mode = cinematic ? "cinematic" : "minimal";
  const splash = createSplashOverlay(
    mode,
    {
      loading: LOADING_LABELS[locale] ?? LOADING_LABELS.en!,
      cube: CUBE_LABELS[locale] ?? CUBE_LABELS.en!,
      skip: bootSkipHint(locale),
    },
    false,
    undefined,
    host,
  );
  const root = document.documentElement;
  root.dataset.pmxSplashMode = window.__pmxBootSplashMode = mode;
  window.__pmxSkipBootSplash = !cinematic;
  window.__pmxCinematicBootSplash = cinematic;
  setBootSplashActiveFlag(true);
  if (cinematic) window.__pmxBootSplashStartedAt = nowMs();
  else root.dataset.pmxBootBrandPending = "1";
  const reduced = prefersReducedMotion();
  const release = cinematic ? scheduleCinematicStage(splash) : startInk(splash, reduced);
  let stopped = false;
  let skipTimer: ReturnType<typeof setTimeout> | undefined;
  const unbindSkip = () => {
    coldSkipListeners.delete(splash);
    splash.removeEventListener("click", skip);
    window.removeEventListener("keydown", onKey);
  };
  const detach = () => {
    if (stopped) return;
    stopped = true;
    if (skipTimer !== undefined) clearTimeout(skipTimer);
    unbindSkip();
    release();
  };
  const dispose = () => {
    detach();
    setBootSplashActiveFlag(false);
    delete root.dataset.pmxBootBrandPending;
    window.__pmxBootSplashDispose = undefined;
    window.__pmxSigBootStopColdWriter = undefined;
  };
  const skip = () => {
    if (stopped || skipTimer !== undefined) return;
    splash.classList.add("pmx-boot-splash-skipping", "pmx-boot-splash-leaving");
    setBootSplashActiveFlag(false);
    delete root.dataset.pmxBootBrandPending;
    skipTimer = setTimeout(
      () => {
        dispose();
        splash.remove();
        window.dispatchEvent(new CustomEvent(PRISMUX_BOOT_SPLASH_COMPLETE_EVENT));
      },
      reduced ? 40 : PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
    );
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) skip();
  };
  coldSkipListeners.set(splash, unbindSkip);
  splash.addEventListener("click", skip);
  window.addEventListener("keydown", onKey);
  if (!cinematic) window.__pmxSigBootStopColdWriter = detach;
  window.__pmxBootSplashDispose = dispose;
}
