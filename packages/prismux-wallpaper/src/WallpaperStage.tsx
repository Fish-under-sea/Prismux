import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CSSProperties } from "react";
import type { WallpaperStore } from "./store.js";
import {
  findWallpaperById,
  isAdvancedWallpaperType,
  isWallpaperGatedByEngine,
  normalizeWallpaperFadeOpacity,
  normalizeWallpaperScrim,
  useWallpaperStore,
} from "./store.js";
import type {
  BuiltinScenePresetId,
  ObjectFitMode,
  ThemeMode,
  UserPropDef,
  WallpaperItem,
  WallpaperSettingsState,
} from "./types.js";
import { applyUserPropOverrides, weColorToHex } from "./userProps.js";
import { consumePrewarmedVideo } from "./videoPrewarm.js";

export interface WallpaperStageProps {
  store: WallpaperStore;
  /** External occlusion signal (window minimized / occluded / screen locked). Forces 0 FPS and pauses video. */
  occluded?: boolean;
  /**
   * When true alongside `occluded: true`, marks a hard occlusion event (e.g. OS minimize,
   * screen lock, or system suspend) that bypasses the 250ms transient hysteresis window.
   */
  occludedImmediate?: boolean;
  /** Optional real-time audio energy scalar (0..1) or frequency bands array (0..1[]). */
  audioEnergy?: number | number[];
  /** Optional explicit web/scene runtime iframe URL resolver for Steam workshop items. */
  resolveLiveRuntimeUrl?: (
    wallpaper: WallpaperItem,
    settings: WallpaperSettingsState,
  ) => string | null;
  /** Optional recovery hook invoked when video/image media stalls or errors (e.g. daemon restart or token rotation). */
  onRequestMediaRefresh?: (
    wallpaper: WallpaperItem,
    reason: string,
  ) => Promise<string | null | void> | string | null | void;
  /** Optional host occlusion sync hook invoked when a visible/focused window still sees a stale external occluded=true flag. */
  onRequestOcclusionSync?: () => Promise<boolean | void> | boolean | void;
  className?: string;
}

/** Transient query parameters stripped when deriving canonical media identity. */
const TRANSIENT_MEDIA_QUERY_PARAMS = new Set([
  "_r",
  "token",
  "t",
  "ts",
  "_ts",
  "nonce",
  "cachebust",
  "_cb",
]);

/**
 * Derives a stable canonical identity for a wallpaper media/runtime URL by stripping
 * transient cache-busting & auth-token query params (`_r`, `token`, `t`, `ts`, etc.)
 * and normalizing path-tokenized Daemon routes (`/v1/wallpapers/(web|scene)-t/<token>/...`).
 * Preserves `data:` and `blob:` URLs verbatim.
 */
export function canonicalizeWallpaperMediaUrl(url: string | null | undefined): string {
  if (!url) return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
    return trimmed;
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed);
  try {
    const parsed = new URL(trimmed, "http://prismux.local");
    const canonicalPath = parsed.pathname.replace(
      /^(\/v1\/wallpapers\/(?:web|scene))-t\/[^/]+\//i,
      "$1/",
    );
    const keptEntries: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!TRANSIENT_MEDIA_QUERY_PARAMS.has(k.toLowerCase())) {
        keptEntries.push([k, v]);
      }
    }
    keptEntries.sort(([a], [b]) => a.localeCompare(b));
    const searchStr =
      keptEntries.length > 0 ? `?${new URLSearchParams(keptEntries).toString()}` : "";
    const hashStr = parsed.hash || "";
    if (!hasScheme) {
      return `${canonicalPath}${searchStr}${hashStr}`;
    }
    if (parsed.origin && parsed.origin !== "null") {
      return `${parsed.origin}${canonicalPath}${searchStr}${hashStr}`;
    }
    return `${parsed.protocol}${canonicalPath}${searchStr}${hashStr}`;
  } catch {
    return trimmed
      .replace(/^((?:https?:\/\/[^/]+)?\/v1\/wallpapers\/(?:web|scene))-t\/[^/]+\//i, "$1/")
      .replace(/([?&])(?:_r|token|t|ts|_ts|nonce|cachebust|_cb)=[^&#]*(&?)/gi, (_m, sep, trail) =>
        trail ? String(sep) : "",
      )
      .replace(/[?&]$/, "");
  }
}

/** Hysteresis delay (ms) before transient non-hard `occluded: false -> true` pauses wallpaper playback. */
export const OCCLUSION_HYSTERESIS_MS = 250;

// ── 4 Built-in High-Aesthetic WebWallGL Shaders (WebGL2 + Canvas 2D Fallback) ──

const VERTEX_SHADER_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform vec2 u_resolution;
uniform float u_time;
uniform vec2 u_mouse;
uniform vec3 u_audio;
uniform float u_theme;
uniform float u_scene;
uniform float u_speed;
uniform float u_intensity;
uniform vec3 u_tint;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float value = 0.0;
  float amp = 0.5;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    value += amp * noise(p);
    p = rot * p * 2.04 + vec2(1.7, 9.2);
    amp *= 0.5;
  }
  return value;
}

void main() {
  vec2 aspect = vec2(u_resolution.x / max(u_resolution.y, 1.0), 1.0);
  vec2 uv = (v_uv - 0.5) * aspect;
  vec2 parallax = (u_mouse - 0.5) * 0.14;
  vec2 p = uv + parallax;

  float t = u_time * (0.14 * max(0.1, u_speed) + u_audio.x * 0.08);
  float q = fbm(p * 1.85 + vec2(t * 0.34, -t * 0.21));
  float r = fbm(p * 2.55 + vec2(q * 1.4 - t * 0.19, q * 0.92 + t * 0.29));
  float ribbon = smoothstep(0.24, 0.84, fbm(p * 1.45 + vec2(r, q) + u_scene * 0.77));

  float waveBand = exp(-abs(p.y + 0.13 * sin(p.x * 3.1 + t + u_scene * 1.3) + (r - 0.5) * 0.38) * (4.6 - u_audio.y * 1.4));
  float caustic = pow(max(0.0, 1.0 - abs(sin((p.x + r * 0.65) * 5.2 - t * 1.15))), 4.0);

  vec3 col;

  if (u_scene < 0.5) {
    // Scene 0: Aurora Prism (极光棱镜)
    vec3 base = u_theme < 0.5 ? vec3(0.91, 0.95, 0.99) : vec3(0.052, 0.095, 0.195);
    vec3 mid = u_theme < 0.5 ? vec3(0.75, 0.86, 0.99) : vec3(0.115, 0.265, 0.495);
    vec3 glow = mix(vec3(0.36, 0.78, 1.0), u_tint, 0.35);
    col = mix(base, mid, ribbon * 0.88);
    col += glow * waveBand * (0.62 + u_audio.x * 0.32) * u_intensity;
    col += vec3(0.72, 0.90, 1.0) * caustic * (0.22 + u_audio.z * 0.20) * u_intensity;
  } else if (u_scene < 1.5) {
    // Scene 1: Midnight Abyss (午夜深海)
    vec3 base = u_theme < 0.5 ? vec3(0.88, 0.96, 0.97) : vec3(0.025, 0.098, 0.155);
    vec3 mid = u_theme < 0.5 ? vec3(0.64, 0.87, 0.90) : vec3(0.065, 0.265, 0.385);
    vec3 bio = mix(vec3(0.18, 0.92, 0.82), u_tint, 0.30);
    float rays = exp(-abs(p.x * 0.7 + p.y * 0.45 + (q - 0.5) * 0.6) * 3.2);
    col = mix(base, mid, ribbon * 0.90);
    col += bio * (waveBand * 0.52 + rays * 0.34 + u_audio.y * 0.18) * u_intensity;
    col += vec3(0.48, 0.96, 0.90) * caustic * (0.24 + u_audio.z * 0.22) * u_intensity;
  } else if (u_scene < 2.5) {
    // Scene 2: Liquid Silk (液态绸光)
    vec3 base = u_theme < 0.5 ? vec3(0.93, 0.93, 0.99) : vec3(0.092, 0.098, 0.225);
    vec3 mid = u_theme < 0.5 ? vec3(0.81, 0.82, 0.98) : vec3(0.225, 0.245, 0.525);
    vec3 pearl = mix(vec3(0.78, 0.75, 1.0), u_tint, 0.32);
    float fold = pow(max(0.0, sin((p.x * 2.4 + p.y * 1.9 + r * 1.8) * 2.2 - t * 0.9)), 3.0);
    col = mix(base, mid, ribbon * 0.85);
    col += pearl * (fold * 0.52 + waveBand * 0.36) * u_intensity;
    col += vec3(0.60, 0.85, 1.0) * caustic * 0.20 * u_intensity;
  } else {
    // Scene 3: Cyber Twilight (赛博暮光)
    vec3 base = u_theme < 0.5 ? vec3(0.97, 0.92, 0.96) : vec3(0.115, 0.062, 0.205);
    vec3 mid = u_theme < 0.5 ? vec3(0.93, 0.78, 0.88) : vec3(0.325, 0.135, 0.445);
    vec3 horizon = mix(vec3(1.0, 0.56, 0.40), u_tint, 0.28);
    vec3 magenta = vec3(0.96, 0.36, 0.70);
    float dusk = exp(-abs(p.y + 0.18 - (q - 0.5) * 0.25) * 3.8);
    col = mix(base, mid, ribbon * 0.88);
    col += horizon * dusk * (0.64 + u_audio.x * 0.28) * u_intensity;
    col += magenta * waveBand * (0.42 + u_audio.y * 0.24) * u_intensity;
    col += vec3(1.0, 0.84, 0.68) * caustic * 0.16 * u_intensity;
  }

  // Subtle star shimmer on dark/glass themes
  if (u_theme >= 0.5) {
    vec2 starGrid = floor((v_uv + parallax * 0.42) * vec2(128.0, 76.0));
    float seed = hash21(starGrid);
    if (seed > 0.989) {
      float twinkle = 0.5 + 0.5 * sin(u_time * 1.8 + seed * 42.0);
      col += vec3(0.75, 0.88, 1.0) * twinkle * 0.45 * u_intensity;
    }
  }

  float dither = (hash21(gl_FragCoord.xy + fract(u_time)) - 0.5) / 255.0;
  outColor = vec4(clamp(col + dither, 0.0, 1.0), 1.0);
}
`;

function presetToSceneIndex(preset: BuiltinScenePresetId | undefined, seedId: string): number {
  const key = (preset ?? seedId).toLowerCase();
  if (key.includes("aurora")) return 0;
  if (key.includes("midnight") || key.includes("abyss") || key.includes("tide")) return 1;
  if (key.includes("silk") || key.includes("liquid")) return 2;
  if (key.includes("twilight") || key.includes("dusk") || key.includes("cyber")) return 3;
  let hash = 0;
  for (let i = 0; i < seedId.length; i++) {
    hash = (hash * 31 + seedId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 4;
}

const CANVAS2D_PALETTES_DARK: ReadonlyArray<readonly [string, string, string]> = [
  ["#071124", "#13356b", "#38bdf8"],
  ["#04131e", "#0b2f44", "#2dd4bf"],
  ["#12142b", "#2a2e68", "#a5b4fc"],
  ["#150c26", "#3d1854", "#fb923c"],
];

const CANVAS2D_PALETTES_LIGHT: ReadonlyArray<readonly [string, string, string]> = [
  ["#ebf4ff", "#d4e7fe", "#60a5fa"],
  ["#e7f7f7", "#c7ebee", "#2dd4bf"],
  ["#f1effe", "#dde1ff", "#818cf8"],
  ["#fdf2f7", "#f6d9e8", "#f472b6"],
];

/**
 * Builds an opaque theme-matched CSS gradient backdrop matching the active WebWallGL scene palette.
 * Prevents solid-black flashes during `webglcontextlost` -> `webglcontextrestored` GPU resets.
 */
export function buildWebWallGLFallbackGradient(sceneIndex: number, themeMode: ThemeMode): string {
  const palettes = themeMode === "light" ? CANVAS2D_PALETTES_LIGHT : CANVAS2D_PALETTES_DARK;
  const normalizedIdx =
    ((Math.trunc(sceneIndex) % palettes.length) + palettes.length) % palettes.length;
  const pal = palettes[normalizedIdx]!;
  return `linear-gradient(135deg, ${pal[0]} 0%, ${pal[1]} 55%, ${pal[0]} 100%)`;
}

/**
 * Adaptive WebWallGL backing-store scale factor.
 * Liquid-glass backdrops sit behind blur/scrim layers, so rendering at 0.75x CSS
 * resolution (capped below 1.0x DPR) cuts GPU fragment fill-rate by 4x–7x on
 * HiDPI displays while hardware bilinear upscaling keeps gradients lossless.
 */
export function computeWebWallGLRenderScale(dpr: number): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return Math.min(safeDpr, 1.0) * 0.75;
}

function writeHexToRgbFloat(hex: string, out: Float32Array): void {
  const clean = weColorToHex(hex, "#38bdf8").slice(1);
  out[0] = parseInt(clean.slice(0, 2), 16) / 255;
  out[1] = parseInt(clean.slice(2, 4), 16) / 255;
  out[2] = parseInt(clean.slice(4, 6), 16) / 255;
}

function writeAudioTripleInto(
  audioReactive: boolean,
  energy: number | number[],
  out: Float32Array,
): void {
  if (!audioReactive) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return;
  }
  if (typeof energy === "number") {
    const v = Math.max(0, Math.min(1, Number.isFinite(energy) ? energy : 0));
    out[0] = v;
    out[1] = v * 0.85;
    out[2] = v * 0.7;
    return;
  }
  if (!Array.isArray(energy) || energy.length === 0) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return;
  }
  const low = Math.max(0, Math.min(1, energy[0] ?? 0));
  const mid = Math.max(0, Math.min(1, energy[Math.floor(energy.length / 2)] ?? low));
  const high = Math.max(0, Math.min(1, energy[energy.length - 1] ?? mid));
  out[0] = low;
  out[1] = mid;
  out[2] = high;
}

function normalizeAudioTriple(
  audioReactive: boolean,
  energy: number | number[],
): [number, number, number] {
  if (!audioReactive) return [0, 0, 0];
  if (typeof energy === "number") {
    const v = Math.max(0, Math.min(1, Number.isFinite(energy) ? energy : 0));
    return [v, v * 0.85, v * 0.7];
  }
  if (!Array.isArray(energy) || energy.length === 0) return [0, 0, 0];
  const low = Math.max(0, Math.min(1, energy[0] ?? 0));
  const mid = Math.max(0, Math.min(1, energy[Math.floor(energy.length / 2)] ?? low));
  const high = Math.max(0, Math.min(1, energy[energy.length - 1] ?? mid));
  return [low, mid, high];
}

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export interface WebWallGLStageProps {
  sceneIndex: number;
  themeMode: ThemeMode;
  paused: boolean;
  fpsLimit: number;
  audioReactive: boolean;
  audioEnergy?: number | number[];
  audioEnergyRef?: { readonly current: number | number[] };
  speed: number;
  intensity: number;
  tintHex: string;
  parallaxEnabled: boolean;
}

export const WebWallGLStageCanvas = memo(function WebWallGLStageCanvas({
  sceneIndex,
  themeMode,
  paused,
  fpsLimit,
  audioReactive,
  audioEnergy = 0,
  audioEnergyRef,
  speed,
  intensity,
  tintHex,
  parallaxEnabled,
}: WebWallGLStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef({
    sceneIndex,
    themeMode,
    paused,
    fpsLimit,
    audioReactive,
    audioEnergy,
    audioEnergyRef,
    speed,
    intensity,
    tintHex,
    parallaxEnabled,
    mouseX: 0.5,
    mouseY: 0.5,
    targetMouseX: 0.5,
    targetMouseY: 0.5,
  });

  const controllerRef = useRef<{
    start: () => void;
    stop: () => void;
    paintCurrent: () => void;
  } | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to window pointermove for WebGL2/Canvas2D shader parallax
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      if (liveRef.current.paused || !liveRef.current.parallaxEnabled) return;
      if (
        typeof document !== "undefined" &&
        (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus()))
      ) {
        return;
      }
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      liveRef.current.targetMouseX = Math.max(0, Math.min(1, e.clientX / w));
      liveRef.current.targetMouseY = Math.max(0, Math.min(1, 1 - e.clientY / h));
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    return () => window.removeEventListener("pointermove", onPointerMove);
  }, []);

  // Mount-only WebGL2 / Canvas2D initialization: shader program & u_time survive pause/occlusion cycles cleanly.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- owns imperative WebGL2/Canvas2D context, ResizeObserver, and rAF loop until unmount
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let rafId: number | null = null;
    let disposed = false;
    let contextLost = false;
    let lastFrameTs = 0;
    let elapsedSec = 0;

    let gl: WebGL2RenderingContext | null = null;
    let program: WebGLProgram | null = null;
    let posBuffer: WebGLBuffer | null = null;
    let uResolution: WebGLUniformLocation | null = null;
    let uTime: WebGLUniformLocation | null = null;
    let uMouse: WebGLUniformLocation | null = null;
    let uAudio: WebGLUniformLocation | null = null;
    let uTheme: WebGLUniformLocation | null = null;
    let uScene: WebGLUniformLocation | null = null;
    let uSpeed: WebGLUniformLocation | null = null;
    let uIntensity: WebGLUniformLocation | null = null;
    let uTint: WebGLUniformLocation | null = null;

    const initWebGLResources = (): boolean => {
      if (!gl) {
        try {
          gl = canvas.getContext("webgl2", {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
            powerPreference: "low-power",
          });
        } catch {
          gl = null;
        }
      }
      program = null;
      posBuffer = null;
      if (!gl || (typeof gl.isContextLost === "function" && gl.isContextLost())) {
        return false;
      }
      const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (vs && fs) {
        const prog = gl.createProgram();
        if (prog) {
          gl.attachShader(prog, vs);
          gl.attachShader(prog, fs);
          gl.linkProgram(prog);
          if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            program = prog;
            posBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
            gl.bufferData(
              gl.ARRAY_BUFFER,
              new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
              gl.STATIC_DRAW,
            );
            const aPos = gl.getAttribLocation(prog, "a_pos");
            gl.enableVertexAttribArray(aPos);
            gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

            uResolution = gl.getUniformLocation(prog, "u_resolution");
            uTime = gl.getUniformLocation(prog, "u_time");
            uMouse = gl.getUniformLocation(prog, "u_mouse");
            uAudio = gl.getUniformLocation(prog, "u_audio");
            uTheme = gl.getUniformLocation(prog, "u_theme");
            uScene = gl.getUniformLocation(prog, "u_scene");
            uSpeed = gl.getUniformLocation(prog, "u_speed");
            uIntensity = gl.getUniformLocation(prog, "u_intensity");
            uTint = gl.getUniformLocation(prog, "u_tint");
            Reflect.apply(gl.useProgram, gl, [prog]);
            gl.viewport(0, 0, canvas.width, canvas.height);
            canvas.dataset.pmxWebwallglBackend = "webgl2";
          } else {
            gl.deleteProgram(prog);
          }
        }
      }
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return program !== null;
    };

    initWebGLResources();

    let ctx2d: CanvasRenderingContext2D | null = !program ? canvas.getContext("2d") : null;
    if (!program) {
      canvas.dataset.pmxWebwallglBackend = "canvas2d";
    }

    // Pre-allocated frame scratch buffers so the rAF paint loop performs 0 heap allocations/frame.
    const audioTripleBuf = new Float32Array(3);
    const tintRgbBuf = new Float32Array(3);
    let cachedTintHex = "";

    const syncSize = (measuredW?: number, measuredH?: number) => {
      const renderScale = computeWebWallGLRenderScale(window.devicePixelRatio || 1);
      let cssW = measuredW ?? 0;
      let cssH = measuredH ?? 0;
      if (cssW <= 0 || cssH <= 0) {
        const rect = canvas.getBoundingClientRect();
        cssW = rect.width || window.innerWidth || 1280;
        cssH = rect.height || window.innerHeight || 720;
      }
      const targetW = Math.max(1, Math.floor(cssW * renderScale));
      const targetH = Math.max(1, Math.floor(cssH * renderScale));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        if (!contextLost && gl && (typeof gl.isContextLost !== "function" || !gl.isContextLost())) {
          gl.viewport(0, 0, targetW, targetH);
        }
      }
    };

    const draw2d = (t: number) => {
      if (!ctx2d) return;
      const snap = liveRef.current;
      const w = canvas.width;
      const h = canvas.height;
      writeAudioTripleInto(
        snap.audioReactive,
        snap.audioEnergyRef ? snap.audioEnergyRef.current : snap.audioEnergy,
        audioTripleBuf,
      );
      const bass = audioTripleBuf[0]!;
      const mid = audioTripleBuf[1]!;

      const set = snap.themeMode === "light" ? CANVAS2D_PALETTES_LIGHT : CANVAS2D_PALETTES_DARK;
      const pal = set[snap.sceneIndex % set.length]!;

      const grad = ctx2d.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, pal[0]);
      grad.addColorStop(0.55, pal[1]);
      grad.addColorStop(1, pal[0]);
      ctx2d.fillStyle = grad;
      ctx2d.fillRect(0, 0, w, h);

      const cx = w * (0.48 + (snap.mouseX - 0.5) * 0.14 + Math.sin(t * 0.28 * snap.speed) * 0.08);
      const cy = h * (0.44 + (0.5 - snap.mouseY) * 0.12 + Math.cos(t * 0.24 * snap.speed) * 0.06);
      const radius = Math.max(w, h) * (0.42 + bass * 0.08 + mid * 0.04);
      const glow = ctx2d.createRadialGradient(cx, cy, 0, cx, cy, radius);
      glow.addColorStop(0, pal[2]);
      glow.addColorStop(1, "rgba(0,0,0,0)");
      ctx2d.globalAlpha = Math.min(0.85, 0.34 * snap.intensity);
      ctx2d.fillStyle = glow;
      ctx2d.fillRect(0, 0, w, h);
      ctx2d.globalAlpha = 1;
    };

    const paintOnce = (t: number) => {
      const snap = liveRef.current;
      if (
        !contextLost &&
        gl &&
        program &&
        (typeof gl.isContextLost !== "function" || !gl.isContextLost())
      ) {
        gl.uniform2f(uResolution, canvas.width, canvas.height);
        gl.uniform1f(uTime, t);
        gl.uniform2f(uMouse, snap.mouseX, snap.mouseY);
        writeAudioTripleInto(
          snap.audioReactive,
          snap.audioEnergyRef ? snap.audioEnergyRef.current : snap.audioEnergy,
          audioTripleBuf,
        );
        gl.uniform3f(uAudio, audioTripleBuf[0]!, audioTripleBuf[1]!, audioTripleBuf[2]!);
        gl.uniform1f(uTheme, snap.themeMode === "light" ? 0 : snap.themeMode === "dark" ? 1 : 2);
        gl.uniform1f(uScene, snap.sceneIndex);
        gl.uniform1f(uSpeed, snap.speed);
        gl.uniform1f(uIntensity, snap.intensity);
        if (snap.tintHex !== cachedTintHex) {
          cachedTintHex = snap.tintHex;
          writeHexToRgbFloat(snap.tintHex, tintRgbBuf);
        }
        gl.uniform3f(uTint, tintRgbBuf[0]!, tintRgbBuf[1]!, tintRgbBuf[2]!);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (!contextLost) {
        draw2d(t);
      }
    };

    const tick = (ts: number) => {
      if (disposed || contextLost || liveRef.current.paused) {
        rafId = null;
        return;
      }
      const snap = liveRef.current;
      const minInterval = 1000 / Math.max(1, snap.fpsLimit || 30);
      if (lastFrameTs === 0 || ts - lastFrameTs >= minInterval) {
        const dt = lastFrameTs === 0 ? 0.016 : Math.min(0.1, (ts - lastFrameTs) / 1000);
        lastFrameTs = ts;
        elapsedSec += dt;
        snap.mouseX += (snap.targetMouseX - snap.mouseX) * 0.08;
        snap.mouseY += (snap.targetMouseY - snap.mouseY) * 0.08;
        paintOnce(elapsedSec);
      }
      rafId = requestAnimationFrame(tick);
    };

    const stop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      // Reset timestamp reference so resuming after pause has zero dt jump while preserving elapsedSec
      lastFrameTs = 0;
    };

    const start = () => {
      if (disposed || contextLost || liveRef.current.paused || rafId !== null) return;
      lastFrameTs = 0;
      rafId = requestAnimationFrame(tick);
    };

    const paintCurrent = () => {
      if (!disposed) paintOnce(elapsedSec);
    };

    controllerRef.current = { start, stop, paintCurrent };

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
      canvas.dataset.pmxWebwallglContextLost = "1";
      // Hide cleared alpha:false WebGL buffer so the opaque theme gradient backdrop shows without black flash
      canvas.style.opacity = "0";
      stop();
    };
    const handleContextRestored = () => {
      if (disposed) return;
      contextLost = false;
      const restoredWebGL = initWebGLResources();
      if (!restoredWebGL && !ctx2d) {
        try {
          ctx2d = canvas.getContext("2d");
          if (ctx2d) {
            canvas.dataset.pmxWebwallglBackend = "canvas2d";
          }
        } catch {
          ctx2d = null;
        }
      }
      syncSize();
      paintOnce(elapsedSec);
      canvas.dataset.pmxWebwallglContextLost = "0";
      canvas.style.opacity = "1";
      if (!liveRef.current.paused) {
        start();
      }
    };
    const handleWakeRepaint = () => {
      if (disposed || contextLost || (typeof document !== "undefined" && document.hidden)) return;
      syncSize();
      paintOnce(elapsedSec);
      if (!liveRef.current.paused) {
        start();
      }
    };

    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);
    document.addEventListener("visibilitychange", handleWakeRepaint);
    window.addEventListener("focus", handleWakeRepaint);
    window.addEventListener("pageshow", handleWakeRepaint);

    // Always size once at mount and paint initial frame even if starting paused so stage is never blank
    syncSize();
    paintOnce(elapsedSec);
    if (!liveRef.current.paused) {
      start();
    }

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            syncSize(rect?.width, rect?.height);
            paintOnce(elapsedSec);
          })
        : null;
    ro?.observe(canvas);
    const onFallbackResize = () => {
      syncSize();
      paintOnce(elapsedSec);
    };
    if (!ro) {
      window.addEventListener("resize", onFallbackResize, { passive: true });
    }

    return () => {
      disposed = true;
      stop();
      controllerRef.current = null;
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      document.removeEventListener("visibilitychange", handleWakeRepaint);
      window.removeEventListener("focus", handleWakeRepaint);
      window.removeEventListener("pageshow", handleWakeRepaint);
      ro?.disconnect();
      if (!ro) {
        window.removeEventListener("resize", onFallbackResize);
      }
      disposeWebWallGLCanvas(canvas, gl, posBuffer, program);
    };
  }, []);

  // Sync live uniform inputs into the mounted WebGL2/Canvas2D loop and handle pause/resume cleanly.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- pushes live uniform params and pause state into mounted WebGL2/Canvas2D rAF controller
  useEffect(() => {
    liveRef.current.sceneIndex = sceneIndex;
    liveRef.current.themeMode = themeMode;
    liveRef.current.paused = paused;
    liveRef.current.fpsLimit = fpsLimit;
    liveRef.current.audioReactive = audioReactive;
    liveRef.current.audioEnergy = audioEnergy;
    liveRef.current.audioEnergyRef = audioEnergyRef;
    liveRef.current.speed = speed;
    liveRef.current.intensity = intensity;
    liveRef.current.tintHex = tintHex;
    liveRef.current.parallaxEnabled = parallaxEnabled;

    const ctrl = controllerRef.current;
    if (!ctrl) return;
    if (paused) {
      ctrl.stop();
      ctrl.paintCurrent();
    } else {
      ctrl.start();
    }
  }, [
    sceneIndex,
    themeMode,
    paused,
    fpsLimit,
    audioReactive,
    audioEnergy,
    audioEnergyRef,
    speed,
    intensity,
    tintHex,
    parallaxEnabled,
  ]);

  const fallbackGradient = buildWebWallGLFallbackGradient(sceneIndex, themeMode);

  return (
    <div
      className="pmx-wp-stage__slot"
      data-pmx-webwallgl-stage="1"
      style={{ background: fallbackGradient }}
    >
      <canvas
        ref={canvasRef}
        data-pmx-webwallgl-backend="webgl2"
        data-pmx-webwallgl-paused={paused ? "1" : "0"}
        data-pmx-webwallgl-context-lost="0"
        className="pmx-wp-stage__media"
        style={{ opacity: 1, transition: "opacity 160ms ease" }}
      />
    </div>
  );
});

export interface WebWallGLDisposableContextLike {
  deleteBuffer(buffer: WebGLBuffer | null): void;
  deleteProgram(program: WebGLProgram | null): void;
  getExtension(name: "WEBGL_lose_context"): { loseContext(): void } | null;
}

export function disposeWebWallGLCanvas(
  canvas: Pick<HTMLCanvasElement, "width" | "height"> | null | undefined,
  gl: WebWallGLDisposableContextLike | null | undefined,
  posBuffer: WebGLBuffer | null,
  program: WebGLProgram | null,
): void {
  if (gl) {
    try {
      if (posBuffer) gl.deleteBuffer(posBuffer);
      if (program) gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // Ignore context-loss cleanup errors on torn-down canvases
    }
  }
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function AmbientBackdrop({ src }: { src: string }) {
  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      decoding="async"
      className="pmx-wp-stage__ambient"
      style={{ filter: "blur(28px) saturate(1.18) brightness(0.72)" }}
    />
  );
}

export interface ImageCrossfadeStageProps {
  src: string;
  slides?: string[];
  slideIntervalMs?: number | null;
  paused: boolean;
  showAmbient: boolean;
  mediaStyle: CSSProperties;
  transitionMs: number;
  recoveryNonce?: number;
  onRequestMediaRefresh?: (reason: string) => Promise<string | null | void> | string | null | void;
}

function preloadAndDecodeImage(url: string): { promise: Promise<boolean>; cancel: () => void } {
  if (typeof Image === "undefined") {
    return { promise: Promise.resolve(true), cancel: () => {} };
  }
  let settled = false;
  let probe: HTMLImageElement | null = new Image();
  probe.decoding = "async";
  let resolveFn: ((ok: boolean) => void) | null = null;
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    if (probe) {
      probe.onload = null;
      probe.onerror = null;
      probe = null;
    }
    resolveFn?.(ok);
  };
  const promise = new Promise<boolean>((resolve) => {
    resolveFn = resolve;
    if (!probe) {
      resolve(false);
      return;
    }
    probe.onload = () => {
      const target = probe;
      if (!target) {
        finish(false);
        return;
      }
      if (typeof target.decode === "function") {
        void target.decode().then(
          () => finish(true),
          () => finish(target.naturalWidth > 0),
        );
      } else {
        finish(true);
      }
    };
    probe.onerror = () => finish(false);
    probe.src = url;
  });
  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      if (probe) {
        probe.onload = null;
        probe.onerror = null;
        try {
          probe.src = "";
        } catch {
          // Ignore cancel cleanup errors
        }
        probe = null;
      }
      resolveFn?.(false);
    },
  };
}

export function ImageCrossfadeStage({
  src,
  slides,
  slideIntervalMs,
  paused,
  showAmbient,
  mediaStyle,
  transitionMs,
  recoveryNonce = 0,
  onRequestMediaRefresh,
}: ImageCrossfadeStageProps) {
  const [slideIdx, setSlideIdx] = useState(0);
  const effectiveSrc =
    slides && slides.length > 1 ? (slides[slideIdx % slides.length] ?? src) : src;
  const effectiveCanonical = canonicalizeWallpaperMediaUrl(effectiveSrc);
  const currentImgRef = useRef<HTMLImageElement | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preloadCancelRef = useRef<(() => void) | null>(null);
  const refreshCbRef = useRef(onRequestMediaRefresh);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- keeps media refresh callback current for retry timers
  useEffect(() => {
    refreshCbRef.current = onRequestMediaRefresh;
  }, [onRequestMediaRefresh]);

  const [slots, setSlots] = useState<{
    current: string;
    currentCanonical: string;
    previous: string | null;
    previousCanonical: string | null;
    ready: boolean;
  }>(() => ({
    current: effectiveSrc,
    currentCanonical: effectiveCanonical,
    previous: null,
    previousCanonical: null,
    ready: false,
  }));
  const slotsReadyRef = useRef(slots.ready);
  const [retryState, setRetryState] = useState<{
    baseCanonical: string;
    attempt: number;
    overrideSrc: string | null;
    errored: boolean;
  }>(() => ({
    baseCanonical: effectiveCanonical,
    attempt: 0,
    overrideSrc: null,
    errored: false,
  }));

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- tracks whether the current logical image already has a decoded frame on screen
  useEffect(() => {
    slotsReadyRef.current = slots.ready;
  }, [slots.ready]);

  const activeRetry =
    retryState.baseCanonical === slots.currentCanonical
      ? retryState
      : { baseCanonical: slots.currentCanonical, attempt: 0, overrideSrc: null, errored: false };
  const resolvedCurrentSrc = activeRetry.overrideSrc ?? slots.current;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- manages slideshow interval timer for multi-slide image wallpapers
  useEffect(() => {
    if (!slides || slides.length <= 1 || paused) return;
    const ms = Math.max(5_000, slideIntervalMs ?? 60_000);
    const id = setInterval(() => {
      setSlideIdx((i) => (i + 1) % slides.length);
    }, ms);
    return () => clearInterval(id);
  }, [slides, slideIntervalMs, paused]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- advances crossfade on logical image switch or performs offscreen decode atomic swap on transient URL refresh
  useEffect(() => {
    let cancelled = false;
    if (effectiveCanonical === slots.currentCanonical) {
      if (effectiveSrc === slots.current) {
        return;
      }
      // Same logical image with refreshed query/token: decode offscreen before swapping src so rendered frame never flashes.
      if (slotsReadyRef.current) {
        const preloader = preloadAndDecodeImage(effectiveSrc);
        preloadCancelRef.current?.();
        preloadCancelRef.current = preloader.cancel;
        void preloader.promise.then((ok) => {
          if (cancelled || !ok) return;
          setSlots((prev) =>
            prev.currentCanonical === effectiveCanonical
              ? { ...prev, current: effectiveSrc, ready: true }
              : prev,
          );
          setRetryState((prev) =>
            prev.baseCanonical === effectiveCanonical
              ? { ...prev, overrideSrc: null, errored: false }
              : prev,
          );
        });
        return () => {
          cancelled = true;
          preloader.cancel();
        };
      }
      queueMicrotask(() => {
        if (cancelled) return;
        setSlots((prev) =>
          prev.currentCanonical === effectiveCanonical ? { ...prev, current: effectiveSrc } : prev,
        );
      });
      return () => {
        cancelled = true;
      };
    }

    queueMicrotask(() => {
      if (cancelled) return;
      setSlots((prev) => {
        if (prev.currentCanonical === effectiveCanonical) return prev;
        return {
          current: effectiveSrc,
          currentCanonical: effectiveCanonical,
          previous: prev.current,
          previousCanonical: prev.currentCanonical,
          ready: false,
        };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [effectiveSrc, effectiveCanonical, slots.current, slots.currentCanonical]);

  // Immediately reveal cached images whose `complete` flag is already true without waiting for a new `load` event.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- inspects mounted HTMLImageElement.complete to prevent cached images from stalling at opacity 0
  useEffect(() => {
    const img = currentImgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && !slots.ready) {
      queueMicrotask(() => {
        setSlots((prev) =>
          prev.currentCanonical === slots.currentCanonical && !prev.ready
            ? { ...prev, ready: true }
            : prev,
        );
      });
    }
  }, [slots.currentCanonical, slots.ready]);

  const applyCandidateImageUrl = useCallback(
    (targetCanonical: string, candidateUrl: string | null, bumpAttempt: boolean) => {
      const nextUrl = candidateUrl && candidateUrl.trim().length > 0 ? candidateUrl.trim() : null;
      if (slotsReadyRef.current && nextUrl) {
        const preloader = preloadAndDecodeImage(nextUrl);
        preloadCancelRef.current?.();
        preloadCancelRef.current = preloader.cancel;
        void preloader.promise.then((ok) => {
          if (!ok) return;
          setRetryState((prev) => {
            if (prev.baseCanonical !== targetCanonical) return prev;
            return {
              baseCanonical: targetCanonical,
              attempt: bumpAttempt ? prev.attempt + 1 : prev.attempt,
              overrideSrc: nextUrl,
              errored: false,
            };
          });
        });
        return;
      }
      setRetryState((prev) => {
        if (prev.baseCanonical !== targetCanonical) return prev;
        return {
          baseCanonical: targetCanonical,
          attempt: bumpAttempt ? prev.attempt + 1 : prev.attempt,
          overrideSrc: nextUrl ?? prev.overrideSrc,
          errored: false,
        };
      });
    },
    [],
  );

  // Clean up pending error-retry timer on src switch or unmount.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- cleans up bounded image error-retry timer and allows wake/manual recovery
  useEffect(() => {
    const triggerManualRetry = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!retryState.errored || retryState.baseCanonical !== slots.currentCanonical) return;
      void Promise.resolve(refreshCbRef.current?.("image-wake"))
        .then((freshUrl) => {
          applyCandidateImageUrl(
            slots.currentCanonical,
            typeof freshUrl === "string" ? freshUrl : null,
            true,
          );
        })
        .catch(() => {
          applyCandidateImageUrl(slots.currentCanonical, null, true);
        });
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        triggerManualRetry();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", triggerManualRetry);
      window.addEventListener("online", triggerManualRetry);
    }
    return () => {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      preloadCancelRef.current?.();
      preloadCancelRef.current = null;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", triggerManualRetry);
        window.removeEventListener("online", triggerManualRetry);
      }
    };
  }, [
    slots.currentCanonical,
    retryState.errored,
    retryState.baseCanonical,
    applyCandidateImageUrl,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- retries errored image wallpaper when user explicitly re-selects it
  useEffect(() => {
    if (recoveryNonce <= 0) return;
    queueMicrotask(() => {
      setRetryState((prev) =>
        prev.baseCanonical === slots.currentCanonical && prev.errored
          ? {
              baseCanonical: slots.currentCanonical,
              attempt: prev.attempt + 1,
              overrideSrc: null,
              errored: false,
            }
          : prev,
      );
    });
  }, [recoveryNonce, slots.currentCanonical]);

  // Release the faded-out previous 4K/8K bitmap once crossfade completes (fallback when transitionend does not fire).
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- schedules a timer to drop the faded-out previous wallpaper bitmap if transitionend never fires
  useEffect(() => {
    const previousCanonical = slots.previousCanonical;
    if (!slots.previous || !previousCanonical || !slots.ready) return;
    const delayMs = transitionMs > 0 ? transitionMs + 50 : 0;
    const timer = setTimeout(() => {
      setSlots((prev) =>
        prev.previousCanonical === previousCanonical && prev.ready
          ? { ...prev, previous: null, previousCanonical: null }
          : prev,
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [slots.previous, slots.previousCanonical, slots.ready, transitionMs]);

  const handleCurrentImageError = () => {
    const currentCanonical = slots.currentCanonical;
    const currentAttempt = activeRetry.attempt;
    setRetryState({
      baseCanonical: currentCanonical,
      attempt: currentAttempt,
      overrideSrc: activeRetry.overrideSrc,
      errored: true,
    });
    if (currentAttempt >= WATCHDOG_BACKOFF_MS.length || retryTimerRef.current !== null) {
      return;
    }
    const delayMs = WATCHDOG_BACKOFF_MS[currentAttempt]!;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void Promise.resolve(refreshCbRef.current?.("image-error"))
        .then((freshUrl) => {
          applyCandidateImageUrl(
            currentCanonical,
            typeof freshUrl === "string" ? freshUrl : null,
            true,
          );
        })
        .catch(() => {
          applyCandidateImageUrl(currentCanonical, null, true);
        });
    }, delayMs);
  };

  return (
    <>
      {showAmbient ? <AmbientBackdrop src={resolvedCurrentSrc} /> : null}
      {slots.previous && (
        <img
          key={`prev:${slots.previousCanonical ?? slots.previous}`}
          src={slots.previous}
          alt=""
          data-pmx-wp-slot="previous"
          className="pmx-wp-stage__media"
          onTransitionEnd={(event) => {
            if (event.propertyName === "opacity" && slots.ready && slots.previous) {
              const finishedCanonical = slots.previousCanonical;
              setSlots((prev) =>
                prev.previousCanonical === finishedCanonical && prev.ready
                  ? { ...prev, previous: null, previousCanonical: null }
                  : prev,
              );
            }
          }}
          style={{
            ...mediaStyle,
            opacity: slots.ready ? 0 : 1,
            transition: transitionMs > 0 ? `opacity ${transitionMs}ms ease` : "none",
          }}
        />
      )}
      <img
        ref={currentImgRef}
        key={`curr:${slots.currentCanonical}`}
        src={resolvedCurrentSrc}
        alt=""
        data-pmx-wp-slot="current"
        className="pmx-wp-stage__media"
        onLoad={() => {
          if (retryTimerRef.current !== null) {
            clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
          }
          setRetryState((prev) =>
            prev.baseCanonical === slots.currentCanonical && prev.errored
              ? { ...prev, errored: false }
              : prev,
          );
          setSlots((prev) => (prev.ready ? prev : { ...prev, ready: true }));
        }}
        onError={handleCurrentImageError}
        style={{
          ...mediaStyle,
          opacity: slots.ready || !slots.previous ? 1 : 0,
          transition: transitionMs > 0 ? `opacity ${transitionMs}ms ease` : "none",
        }}
      />
    </>
  );
}

export interface VideoStageProps {
  src: string;
  poster?: string | null;
  paused: boolean;
  muted: boolean;
  volume: number;
  playbackRate: number;
  loop: boolean;
  showAmbient: boolean;
  mediaStyle: CSSProperties;
  recoveryNonce?: number;
  onRequestMediaRefresh?: (reason: string) => Promise<string | null | void> | string | null | void;
  onEnded: () => void;
  onError: (msg: string | null) => void;
}

export interface VideoPlaybackHealthLike {
  readonly readyState: number;
  readonly networkState: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly error: MediaError | null;
}

export type VideoRecoveryAction = "none" | "play" | "restart-loop" | "reload-and-play";

/**
 * Pure decision helper classifying how an unpaused `<video>` element should recover
 * after occlusion, visibility change, system sleep/wake, decoder reclamation, or transient error.
 */
export function resolveVideoRecoveryAction(
  video: VideoPlaybackHealthLike,
  options: { readonly paused: boolean; readonly loop: boolean; readonly failed?: boolean },
): VideoRecoveryAction {
  if (options.paused) return "none";
  if (
    options.failed ||
    video.error !== null ||
    video.readyState === 0 ||
    video.networkState === 0 ||
    video.networkState === 3
  ) {
    return "reload-and-play";
  }
  if (video.ended && options.loop) {
    return "restart-loop";
  }
  if (video.paused) {
    return "play";
  }
  return "none";
}

export function applyVideoAudio(
  video: Pick<
    HTMLVideoElement,
    "defaultMuted" | "muted" | "volume" | "setAttribute" | "removeAttribute"
  >,
  muted: boolean,
  volume: number,
): void {
  const clampedVol = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
  const effectiveMuted = muted || clampedVol <= 0;
  video.defaultMuted = effectiveMuted;
  video.muted = effectiveMuted;
  video.volume = effectiveMuted ? 0 : clampedVol;
  if (effectiveMuted) {
    video.setAttribute("muted", "");
  } else {
    video.removeAttribute("muted");
  }
}

export function disposeVideoElement(
  video: Pick<
    HTMLVideoElement,
    "defaultMuted" | "muted" | "volume" | "setAttribute" | "removeAttribute" | "pause" | "load"
  >,
  container?: Pick<HTMLElement, "replaceChildren"> | null,
): void {
  try {
    applyVideoAudio(video, true, 0);
    video.pause();
    video.removeAttribute("src");
    video.load();
  } catch {
    // Ignore cleanup errors
  }
  if (container) {
    try {
      container.replaceChildren();
    } catch {
      // Ignore DOM cleanup errors
    }
  }
}

function tryPlayVideoElement(
  video: HTMLVideoElement,
  isDisposed?: () => boolean,
  onAutoplayMutedFallback?: () => void,
  onPlayRejected?: (reason: "abort" | "failed") => void,
): void {
  if (isDisposed?.()) return;
  let playPromise: Promise<void> | undefined;
  try {
    playPromise = video.play();
  } catch {
    onPlayRejected?.("failed");
    return;
  }
  if (playPromise && typeof playPromise.then === "function") {
    playPromise.then(
      () => {
        if (isDisposed?.()) {
          try {
            applyVideoAudio(video, true, 0);
            video.pause();
          } catch {
            // Ignore post-dispose pause errors
          }
        }
      },
      (err: unknown) => {
        if (isDisposed?.()) return;
        const errName =
          typeof err === "object" && err !== null && "name" in err
            ? String((err as { name?: unknown }).name ?? "")
            : "";
        if (errName === "AbortError") {
          onPlayRejected?.("abort");
          return;
        }
        // Unconditionally fall back to muted autoplay when Chromium autoplay policy blocks unmuted start
        onAutoplayMutedFallback?.();
        applyVideoAudio(video, true, 0);
        try {
          const retry = video.play();
          if (retry && typeof retry.catch === "function") {
            retry.catch(() => {
              if (!isDisposed?.()) {
                onPlayRejected?.("failed");
              }
            });
          }
        } catch {
          onPlayRejected?.("failed");
        }
      },
    );
  }
}

function formatVideoMediaError(err: MediaError | null): string {
  if (!err) return "视频壁纸解码失败，已自动回退静态预览";
  const detail = err.message ? `（${err.message}）` : "";
  switch (err.code) {
    case 1:
      return `视频加载被中断${detail}`;
    case 2:
      return `视频媒体流读取失败（网络或鉴权异常）${detail}`;
    case 3:
      return `视频解码失败，已回退静态预览${detail}`;
    case 4:
      return `当前媒体格式或编码不受支持，已回退静态预览${detail}`;
    default:
      return `视频壁纸播放失败（code=${err.code}）${detail}`;
  }
}

function applyVideoMediaStyle(video: HTMLVideoElement, style: CSSProperties): void {
  video.style.width = typeof style.width === "string" ? style.width : "100%";
  video.style.height = typeof style.height === "string" ? style.height : "100%";
  video.style.objectFit = typeof style.objectFit === "string" ? style.objectFit : "";
  video.style.objectPosition = typeof style.objectPosition === "string" ? style.objectPosition : "";
  video.style.transform = typeof style.transform === "string" ? style.transform : "none";
  video.style.filter = "";
}

/** Exponential backoff delays (ms) for VideoStage stall recovery when local daemon or network is momentarily busy. */
export const WATCHDOG_BACKOFF_MS: readonly number[] = [1800, 3500, 7000];
/** Interval (ms) for each confirmation cycle of the dual-cycle video freeze probe. */
export const VIDEO_FREEZE_PROBE_INTERVAL_MS = 1500;
/** Number of consecutive stalled cycles required before treating a playing video as decoder-frozen. */
export const VIDEO_FREEZE_PROBE_REQUIRED_STALL_CYCLES = 2;
const VIDEO_HOT_SWAP_TIMEOUT_MS = 6000;
const VIDEO_EXTERNAL_PAUSE_RECOVERY_DELAY_MS = 250;
const MAX_VIDEO_FREEZE_RECOVERIES_PER_WAKE = 2;
const MAX_VIDEO_EXTERNAL_PAUSE_RECOVERIES = 3;

export function VideoStage({
  src,
  poster,
  paused,
  muted,
  volume,
  playbackRate,
  loop,
  showAmbient,
  mediaStyle,
  recoveryNonce = 0,
  onRequestMediaRefresh,
  onEnded,
  onError,
}: VideoStageProps) {
  const canonicalSrc = canonicalizeWallpaperMediaUrl(src);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const freezeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const latestSrcRef = useRef(src);
  const autoplayMutedFallbackRef = useRef(false);
  const lastSyncedParamsRef = useRef<{
    canonicalSrc: string;
    paused: boolean;
    muted: boolean;
    volume: number;
    playbackRate: number;
    loop: boolean;
  } | null>(null);
  const playbackControllerRef = useRef<{
    ensurePlayback: (reason: "mount" | "unpause" | "wake" | "retry") => void;
    syncParams: (pausedChanged: boolean) => void;
    updateActiveUrl: (nextUrl: string) => void;
  } | null>(null);
  const [readyCanonical, setReadyCanonical] = useState<string | null>(null);
  const [failedCanonical, setFailedCanonical] = useState<string | null>(null);
  const videoReady = readyCanonical === canonicalSrc;
  const videoFailed = failedCanonical === canonicalSrc;
  const failedCanonicalRef = useRef<string | null>(null);
  const stateRef = useRef({
    paused,
    muted,
    volume,
    playbackRate,
    loop,
    poster,
    mediaStyle,
    onRequestMediaRefresh,
    onEnded,
    onError,
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- keeps imperative HTMLVideoElement event handlers in step with latest props
  useEffect(() => {
    latestSrcRef.current = src;
    failedCanonicalRef.current = failedCanonical;
    stateRef.current = {
      paused,
      muted,
      volume,
      playbackRate,
      loop,
      poster,
      mediaStyle,
      onRequestMediaRefresh,
      onEnded,
      onError,
    };
  }, [
    src,
    failedCanonical,
    paused,
    muted,
    volume,
    playbackRate,
    loop,
    poster,
    mediaStyle,
    onRequestMediaRefresh,
    onEnded,
    onError,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- mounts imperative HTMLVideoElement keyed by canonical media identity (survives token/_r refresh without black flash)
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const initialUrl = latestSrcRef.current;
    let disposed = false;
    let reloadingInternally = false;
    let activeUrl = initialUrl;
    let hasValidFrame = false;
    let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let errorRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let freezeProbeTimer: ReturnType<typeof setTimeout> | null = null;
    let freezeFrameCbHandle: number | null = null;
    let freezeFrameCbVideo: HTMLVideoElement | null = null;
    let externalPauseTimer: ReturnType<typeof setTimeout> | null = null;
    let standbyCleanup: (() => void) | null = null;
    let watchdogAttempt = 0;
    let errorRetryAttempt = 0;
    let freezeRecoveryCount = 0;
    let externalPauseRecoveries = 0;
    let pendingSeekTime: number | null = null;
    autoplayMutedFallbackRef.current = false;

    const isDisposed = () => disposed;
    const onAutoplayMutedFallback = () => {
      autoplayMutedFallbackRef.current = true;
    };

    const MAX_FREEZE_CANVAS_EDGE = 1920;

    const showFreezeFrame = (sourceVideo: HTMLVideoElement): boolean => {
      const canvas = freezeCanvasRef.current;
      if (!canvas || sourceVideo.videoWidth <= 0 || sourceVideo.videoHeight <= 0) {
        return false;
      }
      try {
        const scale = Math.min(
          1,
          MAX_FREEZE_CANVAS_EDGE / Math.max(sourceVideo.videoWidth, sourceVideo.videoHeight),
        );
        canvas.width = Math.max(1, Math.round(sourceVideo.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(sourceVideo.videoHeight * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) return false;
        ctx.drawImage(sourceVideo, 0, 0, canvas.width, canvas.height);
        canvas.style.opacity = "1";
        canvas.dataset.pmxFreezeActive = "1";
        return true;
      } catch {
        return false;
      }
    };

    const clearFreezeFrame = () => {
      const canvas = freezeCanvasRef.current;
      if (!canvas) return;
      releaseFreezeCanvas(canvas);
    };

    const clearWatchdog = () => {
      if (watchdogTimer !== null) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };
    const clearErrorRetry = () => {
      if (errorRetryTimer !== null) {
        clearTimeout(errorRetryTimer);
        errorRetryTimer = null;
      }
    };
    const clearFreezeProbe = () => {
      if (freezeProbeTimer !== null) {
        clearTimeout(freezeProbeTimer);
        freezeProbeTimer = null;
      }
      if (
        freezeFrameCbHandle !== null &&
        freezeFrameCbVideo &&
        typeof freezeFrameCbVideo.cancelVideoFrameCallback === "function"
      ) {
        try {
          freezeFrameCbVideo.cancelVideoFrameCallback(freezeFrameCbHandle);
        } catch {
          // Ignore cancel errors
        }
      }
      freezeFrameCbHandle = null;
      freezeFrameCbVideo = null;
    };
    const clearExternalPauseTimer = () => {
      if (externalPauseTimer !== null) {
        clearTimeout(externalPauseTimer);
        externalPauseTimer = null;
      }
    };
    const clearStandby = () => {
      if (standbyCleanup) {
        const cleanup = standbyCleanup;
        standbyCleanup = null;
        cleanup();
      }
    };
    const clearAllTimers = () => {
      clearWatchdog();
      clearErrorRetry();
      clearFreezeProbe();
      clearExternalPauseTimer();
      clearStandby();
    };

    const latest = stateRef.current;
    // Adopt prewarmed metadata element only if healthy and detached (discard any errored/dead/live element)
    const rawAdopted = consumePrewarmedVideo(initialUrl);
    const adopted =
      rawAdopted &&
      !rawAdopted.isConnected &&
      rawAdopted.error === null &&
      !(rawAdopted.readyState === 0 && rawAdopted.networkState === 3)
        ? rawAdopted
        : null;
    if (rawAdopted && !adopted && !rawAdopted.isConnected) {
      try {
        applyVideoAudio(rawAdopted, true, 0);
        rawAdopted.pause();
        rawAdopted.removeAttribute("src");
      } catch {
        // Ignore cleanup errors
      }
    }

    let video: HTMLVideoElement = adopted ?? document.createElement("video");
    videoRef.current = video;

    const enforceVideoAudio = (target: HTMLVideoElement = video) => {
      const clampedVol = Math.max(
        0,
        Math.min(1, Number.isFinite(stateRef.current.volume) ? stateRef.current.volume : 0),
      );
      const desiredMuted = stateRef.current.muted || clampedVol <= 0;
      if (desiredMuted) {
        applyVideoAudio(target, true, 0);
      } else if (!autoplayMutedFallbackRef.current) {
        applyVideoAudio(target, false, clampedVol);
      }
    };

    const syncPlaybackRate = (target: HTMLVideoElement = video) => {
      try {
        target.defaultPlaybackRate = stateRef.current.playbackRate;
        target.playbackRate = stateRef.current.playbackRate;
      } catch {
        // Ignore unsupported rate
      }
    };

    const configureVideoElement = (
      target: HTMLVideoElement,
      url: string,
      adoptedMatch: boolean,
    ) => {
      const cur = stateRef.current;
      target.className = "pmx-wp-stage__media";
      target.removeAttribute("width");
      target.removeAttribute("height");
      target.playsInline = true;
      target.setAttribute("playsinline", "");
      target.autoplay = !cur.paused;
      target.preload = cur.paused ? "metadata" : "auto";
      target.loop = cur.loop;
      applyVideoAudio(target, cur.muted, cur.volume);
      syncPlaybackRate(target);
      if (cur.poster) {
        target.poster = cur.poster;
      } else {
        target.removeAttribute("poster");
      }
      applyVideoMediaStyle(target, cur.mediaStyle);
      if (!adoptedMatch) {
        target.src = url;
      }
    };

    const adoptedMatchesSrc =
      adopted !== null &&
      (adopted.getAttribute("src") === initialUrl || adopted.src === initialUrl);
    configureVideoElement(video, initialUrl, adoptedMatchesSrc);

    const onPlayRejected = () => {
      if (disposed || stateRef.current.paused) return;
      scheduleWatchdog();
    };

    const reloadVideoWithUrl = (targetUrl: string, preserveTime: boolean) => {
      if (disposed || stateRef.current.paused) return;
      if (preserveTime && Number.isFinite(video.currentTime) && video.currentTime > 0.1) {
        pendingSeekTime = video.currentTime;
      }
      if (hasValidFrame) {
        showFreezeFrame(video);
      }
      reloadingInternally = true;
      try {
        activeUrl = targetUrl;
        video.preload = "auto";
        video.loop = stateRef.current.loop;
        // Re-assert audio policy across watchdog/error reload
        enforceVideoAudio(video);
        const currentAttr = video.getAttribute("src");
        if (currentAttr !== targetUrl && video.src !== targetUrl) {
          video.src = targetUrl;
        }
        video.load();
        enforceVideoAudio(video);
        syncPlaybackRate(video);
      } catch {
        // Ignore reload failure
      } finally {
        reloadingInternally = false;
      }
      tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
      scheduleWatchdog();
    };

    const hotSwapVideoWithUrl = (targetUrl: string, preserveTime: boolean) => {
      if (disposed || stateRef.current.paused) return;
      // When no decoded frame is currently on screen (or element already errored), reuse in-place reload.
      if (!hasValidFrame || video.readyState < 2 || video.error !== null) {
        reloadVideoWithUrl(targetUrl, preserveTime);
        return;
      }

      clearStandby();
      showFreezeFrame(video);
      const desiredTime =
        preserveTime && Number.isFinite(video.currentTime) && video.currentTime > 0.1
          ? video.currentTime
          : null;
      activeUrl = targetUrl;

      const standby = document.createElement("video");
      configureVideoElement(standby, targetUrl, false);
      standby.style.position = "absolute";
      standby.style.inset = "0";
      standby.style.opacity = "0";
      standby.style.pointerEvents = "none";

      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      let seekFallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const teardownStandby = (disposeStandbyNode: boolean) => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (seekFallbackTimer !== null) {
          clearTimeout(seekFallbackTimer);
          seekFallbackTimer = null;
        }
        standby.removeEventListener("loadeddata", onStandbyReady);
        standby.removeEventListener("canplay", onStandbyReady);
        standby.removeEventListener("seeked", commitStandbySwap);
        standby.removeEventListener("error", onStandbyFail);
        if (disposeStandbyNode) {
          if (standby.parentNode === container) {
            container.removeChild(standby);
          }
          disposeVideoElement(standby);
        }
      };

      const onStandbyFail = () => {
        if (settled) return;
        settled = true;
        standbyCleanup = null;
        teardownStandby(true);
        if (!disposed && video.readyState >= 2 && video.error === null) {
          clearFreezeFrame();
        }
      };

      let swapCommitted = false;
      const commitStandbySwap = () => {
        if (swapCommitted || disposed) return;
        swapCommitted = true;
        settled = true;
        standbyCleanup = null;
        teardownStandby(false);

        const outgoing = video;
        unbindVideoListeners(outgoing);
        video = standby;
        videoRef.current = standby;
        bindVideoListeners(standby);

        standby.style.position = "";
        standby.style.inset = "";
        standby.style.opacity = "";
        standby.style.pointerEvents = "";
        applyVideoMediaStyle(standby, stateRef.current.mediaStyle);
        enforceVideoAudio(standby);
        syncPlaybackRate(standby);
        container.replaceChildren(standby);
        disposeVideoElement(outgoing);

        hasValidFrame = true;
        clearFreezeFrame();
        setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
        setReadyCanonical(canonicalSrc);
        stateRef.current.onError(null);
        if (!stateRef.current.paused) {
          tryPlayVideoElement(standby, isDisposed, onAutoplayMutedFallback, onPlayRejected);
        }
      };

      let readyTriggered = false;
      const onStandbyReady = () => {
        if (readyTriggered || settled || disposed) return;
        readyTriggered = true;
        standby.removeEventListener("loadeddata", onStandbyReady);
        standby.removeEventListener("canplay", onStandbyReady);

        let waitingForSeek = false;
        if (desiredTime !== null && Number.isFinite(standby.duration) && standby.duration > 0.2) {
          const targetTime = Math.min(desiredTime, Math.max(0, standby.duration - 0.1));
          if (Math.abs(standby.currentTime - targetTime) > 0.08) {
            try {
              standby.addEventListener("seeked", commitStandbySwap);
              standby.currentTime = targetTime;
              waitingForSeek = true;
              seekFallbackTimer = setTimeout(commitStandbySwap, 800);
            } catch {
              standby.removeEventListener("seeked", commitStandbySwap);
              waitingForSeek = false;
            }
          }
        }
        if (!waitingForSeek) {
          commitStandbySwap();
        }
      };

      standby.addEventListener("loadeddata", onStandbyReady);
      standby.addEventListener("canplay", onStandbyReady);
      standby.addEventListener("error", onStandbyFail);
      standbyCleanup = () => {
        if (settled) return;
        settled = true;
        teardownStandby(true);
      };
      timeoutId = setTimeout(onStandbyFail, VIDEO_HOT_SWAP_TIMEOUT_MS);
      container.appendChild(standby);
      try {
        standby.load();
      } catch {
        onStandbyFail();
      }
    };

    const requestFreshReload = (reason: string, preserveTime: boolean, preferHotSwap = false) => {
      if (disposed || stateRef.current.paused) return;
      const runReload = (nextUrl: string) => {
        if (preferHotSwap && hasValidFrame && video.readyState >= 2 && video.error === null) {
          hotSwapVideoWithUrl(nextUrl, preserveTime);
        } else {
          reloadVideoWithUrl(nextUrl, preserveTime);
        }
      };
      const refreshCb = stateRef.current.onRequestMediaRefresh;
      if (!refreshCb) {
        runReload(activeUrl);
        return;
      }
      void Promise.resolve(refreshCb(reason))
        .then((freshUrl) => {
          if (disposed || stateRef.current.paused) return;
          const nextUrl =
            typeof freshUrl === "string" && freshUrl.trim().length > 0
              ? freshUrl.trim()
              : activeUrl;
          runReload(nextUrl);
        })
        .catch(() => {
          if (disposed || stateRef.current.paused) return;
          runReload(activeUrl);
        });
    };

    const scheduleWatchdog = () => {
      if (
        disposed ||
        watchdogTimer !== null ||
        watchdogAttempt >= WATCHDOG_BACKOFF_MS.length ||
        video.readyState >= 3 ||
        video.error !== null ||
        stateRef.current.paused
      ) {
        return;
      }
      const scheduledAtTime = video.currentTime;
      const delayMs = WATCHDOG_BACKOFF_MS[watchdogAttempt]!;
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        if (disposed || video.readyState >= 3 || video.error !== null || stateRef.current.paused) {
          return;
        }
        // Do not tear down or hot-swap a healthy actively advancing 4K/high-FPS video during transient readyState=2 loop buffering.
        if (
          hasValidFrame &&
          video.readyState >= 2 &&
          !video.paused &&
          !video.ended &&
          Math.abs(video.currentTime - scheduledAtTime) >= 0.05
        ) {
          watchdogAttempt = 0;
          return;
        }
        watchdogAttempt += 1;
        requestFreshReload("video-watchdog", video.readyState >= 2, hasValidFrame);
      }, delayMs);
    };

    const scheduleFreezeProbe = () => {
      clearFreezeProbe();
      if (
        disposed ||
        stateRef.current.paused ||
        freezeRecoveryCount >= MAX_VIDEO_FREEZE_RECOVERIES_PER_WAKE ||
        video.readyState < 2 ||
        video.paused ||
        video.error !== null
      ) {
        return;
      }
      const probeVideo = video;
      let presentedFrames = 0;
      const trackFrame = () => {
        if (disposed || probeVideo !== video) return;
        presentedFrames += 1;
        if (typeof probeVideo.requestVideoFrameCallback === "function") {
          freezeFrameCbVideo = probeVideo;
          freezeFrameCbHandle = probeVideo.requestVideoFrameCallback(trackFrame);
        }
      };
      if (typeof probeVideo.requestVideoFrameCallback === "function") {
        freezeFrameCbVideo = probeVideo;
        freezeFrameCbHandle = probeVideo.requestVideoFrameCallback(trackFrame);
      }

      let stalledCycles = 0;
      let lastTime = video.currentTime;
      let lastFrames = presentedFrames;

      const runCycle = () => {
        freezeProbeTimer = null;
        if (
          disposed ||
          probeVideo !== video ||
          stateRef.current.paused ||
          (typeof document !== "undefined" && document.hidden) ||
          video.paused ||
          video.ended ||
          video.error !== null
        ) {
          clearFreezeProbe();
          return;
        }
        // If buffering dropped readyState below HAVE_CURRENT_DATA, defer to watchdog rather than blind reload
        if (video.readyState < 2) {
          clearFreezeProbe();
          scheduleWatchdog();
          return;
        }
        const duration = video.duration;
        const timeAdvanced = Math.abs(video.currentTime - lastTime) >= 0.001;
        const framesAdvanced = presentedFrames > lastFrames;
        if (!Number.isFinite(duration) || duration <= 0.25 || timeAdvanced || framesAdvanced) {
          clearFreezeProbe();
          return;
        }
        stalledCycles += 1;
        lastTime = video.currentTime;
        lastFrames = presentedFrames;
        if (stalledCycles >= VIDEO_FREEZE_PROBE_REQUIRED_STALL_CYCLES) {
          clearFreezeProbe();
          freezeRecoveryCount += 1;
          hotSwapVideoWithUrl(activeUrl, true);
          return;
        }
        freezeProbeTimer = setTimeout(runCycle, VIDEO_FREEZE_PROBE_INTERVAL_MS);
      };

      freezeProbeTimer = setTimeout(runCycle, VIDEO_FREEZE_PROBE_INTERVAL_MS);
    };

    const ensurePlayback = (reason: "mount" | "unpause" | "wake" | "retry") => {
      if (disposed) return;
      video.loop = stateRef.current.loop;
      enforceVideoAudio(video);
      syncPlaybackRate(video);

      if (stateRef.current.paused) {
        clearAllTimers();
        video.pause();
        if (video.readyState >= 2 && video.error === null) {
          hasValidFrame = true;
          clearFreezeFrame();
          setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
          setReadyCanonical((prev) => (prev === canonicalSrc ? prev : canonicalSrc));
        }
        return;
      }

      if (reason === "wake" || reason === "retry" || reason === "unpause") {
        externalPauseRecoveries = 0;
        if (video.preload !== "auto") {
          video.preload = "auto";
        }
      }
      if (reason === "wake" || reason === "retry") {
        watchdogAttempt = 0;
        errorRetryAttempt = 0;
        freezeRecoveryCount = 0;
        clearErrorRetry();
      }

      if (video.readyState >= 2 && video.error === null) {
        hasValidFrame = true;
        clearFreezeFrame();
        setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
        setReadyCanonical((prev) => (prev === canonicalSrc ? prev : canonicalSrc));
        stateRef.current.onError(null);
      }

      const action = resolveVideoRecoveryAction(video, {
        paused: false,
        loop: stateRef.current.loop,
        failed: failedCanonicalRef.current === canonicalSrc,
      });

      if (action === "reload-and-play") {
        clearWatchdog();
        setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
        if (reason === "mount") {
          tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
          scheduleWatchdog();
        } else {
          requestFreshReload(`video-${reason}`, false);
        }
        return;
      }

      if (action === "restart-loop") {
        try {
          video.currentTime = 0;
        } catch {
          // Ignore seek errors on unseekable streams
        }
        tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
        scheduleWatchdog();
        return;
      }

      if (action === "play") {
        tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
        if (video.readyState < 3) {
          scheduleWatchdog();
        } else if (reason === "wake" || reason === "unpause") {
          scheduleFreezeProbe();
        }
        return;
      }

      if (video.readyState < 3) {
        scheduleWatchdog();
      } else if (reason === "wake") {
        scheduleFreezeProbe();
      }
    };

    const handleContextMenu = (e: Event) => e.preventDefault();
    const handleEnded = () => {
      if (disposed) return;
      if (stateRef.current.loop && !stateRef.current.paused) {
        try {
          video.currentTime = 0;
        } catch {
          // Ignore seek errors
        }
        tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
        return;
      }
      stateRef.current.onEnded();
    };
    const handleError = () => {
      if (disposed || reloadingInternally) return;
      clearWatchdog();
      clearFreezeProbe();
      clearExternalPauseTimer();
      clearFreezeFrame();
      hasValidFrame = false;
      setFailedCanonical(canonicalSrc);
      setReadyCanonical((prev) => (prev === canonicalSrc ? null : prev));
      stateRef.current.onError(formatVideoMediaError(video.error));
      if (
        !stateRef.current.paused &&
        errorRetryTimer === null &&
        errorRetryAttempt < WATCHDOG_BACKOFF_MS.length
      ) {
        const delayMs = WATCHDOG_BACKOFF_MS[errorRetryAttempt]!;
        errorRetryTimer = setTimeout(() => {
          errorRetryTimer = null;
          if (disposed || stateRef.current.paused) return;
          errorRetryAttempt += 1;
          requestFreshReload("video-error", false);
        }, delayMs);
      }
    };
    const handleLoadedMetadata = () => {
      if (disposed) return;
      // Re-assert audio policy after metadata load
      enforceVideoAudio(video);
      if (pendingSeekTime !== null && Number.isFinite(video.duration) && video.duration > 0.2) {
        const targetTime = Math.min(pendingSeekTime, Math.max(0, video.duration - 0.1));
        pendingSeekTime = null;
        try {
          video.currentTime = targetTime;
        } catch {
          // Ignore seek errors
        }
      }
    };
    const handleReadyToPlay = () => {
      if (disposed) return;
      watchdogAttempt = 0;
      errorRetryAttempt = 0;
      hasValidFrame = true;
      clearWatchdog();
      clearErrorRetry();
      clearFreezeFrame();
      // Re-assert audio policy on loadeddata / canplay / canplaythrough
      enforceVideoAudio(video);
      setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
      setReadyCanonical(canonicalSrc);
      stateRef.current.onError(null);
      syncPlaybackRate(video);
      if (!stateRef.current.paused && video.paused) {
        tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
      }
    };
    const handlePlaying = () => {
      if (disposed) return;
      watchdogAttempt = 0;
      errorRetryAttempt = 0;
      hasValidFrame = true;
      clearWatchdog();
      clearErrorRetry();
      clearExternalPauseTimer();
      clearFreezeFrame();
      // Re-assert audio policy once playback actually begins
      enforceVideoAudio(video);
      setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
      setReadyCanonical(canonicalSrc);
      stateRef.current.onError(null);
      syncPlaybackRate(video);
    };
    const handleTimeUpdate = () => {
      if (disposed || video.error !== null || video.readyState < 2) return;
      const freezeActive = freezeCanvasRef.current?.dataset.pmxFreezeActive === "1";
      if (hasValidFrame && !freezeActive && failedCanonicalRef.current !== canonicalSrc) {
        return;
      }
      hasValidFrame = true;
      if (freezeActive) {
        clearFreezeFrame();
      }
      setFailedCanonical((prev) => (prev === canonicalSrc ? null : prev));
      setReadyCanonical((prev) => (prev === canonicalSrc ? prev : canonicalSrc));
    };
    const handleStalled = () => {
      if (disposed || stateRef.current.paused || video.readyState >= 3 || video.error !== null) {
        return;
      }
      scheduleWatchdog();
    };
    const handleEmptiedOrAbort = () => {
      if (disposed || reloadingInternally || stateRef.current.paused) return;
      // Preserve last valid frame & keep video layer opaque during transient emptied/abort jitter
      if (hasValidFrame) {
        showFreezeFrame(video);
      }
      scheduleWatchdog();
    };
    const handleUnexpectedPause = () => {
      if (
        disposed ||
        reloadingInternally ||
        stateRef.current.paused ||
        video.ended ||
        video.error !== null ||
        externalPauseRecoveries >= MAX_VIDEO_EXTERNAL_PAUSE_RECOVERIES ||
        (typeof document !== "undefined" && document.hidden)
      ) {
        return;
      }
      clearExternalPauseTimer();
      externalPauseTimer = setTimeout(() => {
        externalPauseTimer = null;
        if (
          disposed ||
          reloadingInternally ||
          stateRef.current.paused ||
          !video.paused ||
          video.ended ||
          video.error !== null ||
          (typeof document !== "undefined" && document.hidden)
        ) {
          return;
        }
        externalPauseRecoveries += 1;
        ensurePlayback("wake");
      }, VIDEO_EXTERNAL_PAUSE_RECOVERY_DELAY_MS);
    };
    const handleVolumeChange = () => {
      if (disposed) return;
      // Guard against Chromium media pipeline resetting muted/volume; correct only on drift
      const clampedVol = Math.max(
        0,
        Math.min(1, Number.isFinite(stateRef.current.volume) ? stateRef.current.volume : 0),
      );
      const expectedMuted = stateRef.current.muted || clampedVol <= 0;
      if (!expectedMuted && autoplayMutedFallbackRef.current) {
        return;
      }
      const expectedVol = expectedMuted ? 0 : clampedVol;
      const mutedAttrDrifted =
        typeof video.hasAttribute === "function"
          ? video.hasAttribute("muted") !== expectedMuted
          : false;
      const drifted =
        video.muted !== expectedMuted ||
        video.defaultMuted !== expectedMuted ||
        mutedAttrDrifted ||
        Math.abs(video.volume - expectedVol) > 0.001;
      if (drifted) {
        applyVideoAudio(video, stateRef.current.muted, stateRef.current.volume);
      }
    };
    const handleVisibilityWake = () => {
      if (disposed || typeof document === "undefined" || document.hidden) return;
      if (!stateRef.current.paused) {
        ensurePlayback("wake");
      }
    };
    const handleWindowWake = () => {
      if (disposed || (typeof document !== "undefined" && document.hidden)) return;
      if (!stateRef.current.paused) {
        ensurePlayback("wake");
      }
    };

    const bindVideoListeners = (target: HTMLVideoElement) => {
      target.addEventListener("contextmenu", handleContextMenu);
      target.addEventListener("ended", handleEnded);
      target.addEventListener("error", handleError);
      target.addEventListener("loadedmetadata", handleLoadedMetadata);
      target.addEventListener("loadeddata", handleReadyToPlay);
      target.addEventListener("canplay", handleReadyToPlay);
      target.addEventListener("canplaythrough", handleReadyToPlay);
      target.addEventListener("playing", handlePlaying);
      target.addEventListener("timeupdate", handleTimeUpdate);
      target.addEventListener("stalled", handleStalled);
      target.addEventListener("waiting", handleStalled);
      target.addEventListener("emptied", handleEmptiedOrAbort);
      target.addEventListener("abort", handleEmptiedOrAbort);
      target.addEventListener("pause", handleUnexpectedPause);
      target.addEventListener("volumechange", handleVolumeChange);
    };

    const unbindVideoListeners = (target: HTMLVideoElement) => {
      target.removeEventListener("contextmenu", handleContextMenu);
      target.removeEventListener("ended", handleEnded);
      target.removeEventListener("error", handleError);
      target.removeEventListener("loadedmetadata", handleLoadedMetadata);
      target.removeEventListener("loadeddata", handleReadyToPlay);
      target.removeEventListener("canplay", handleReadyToPlay);
      target.removeEventListener("canplaythrough", handleReadyToPlay);
      target.removeEventListener("playing", handlePlaying);
      target.removeEventListener("timeupdate", handleTimeUpdate);
      target.removeEventListener("stalled", handleStalled);
      target.removeEventListener("waiting", handleStalled);
      target.removeEventListener("emptied", handleEmptiedOrAbort);
      target.removeEventListener("abort", handleEmptiedOrAbort);
      target.removeEventListener("pause", handleUnexpectedPause);
      target.removeEventListener("volumechange", handleVolumeChange);
    };

    bindVideoListeners(video);

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityWake);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleWindowWake);
      window.addEventListener("pageshow", handleWindowWake);
      window.addEventListener("online", handleWindowWake);
    }

    playbackControllerRef.current = {
      ensurePlayback,
      syncParams: (pausedChanged: boolean) => {
        if (disposed) return;
        autoplayMutedFallbackRef.current = false;
        video.loop = stateRef.current.loop;
        // Reactive prop sync
        applyVideoAudio(video, stateRef.current.muted, stateRef.current.volume);
        syncPlaybackRate(video);
        if (pausedChanged || stateRef.current.paused) {
          ensurePlayback("unpause");
        } else if (video.readyState >= 2 && video.paused && video.error === null) {
          tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
        }
      },
      updateActiveUrl: (nextUrl: string) => {
        if (disposed || !nextUrl || nextUrl === activeUrl) return;
        activeUrl = nextUrl;
        // Keep healthy playing video completely untouched on transient token/_r refresh;
        // only reload if the current video has errored or failed to buffer any frame.
        if (video.error !== null || (video.readyState === 0 && !hasValidFrame)) {
          if (!stateRef.current.paused) {
            reloadVideoWithUrl(nextUrl, false);
          } else {
            video.src = nextUrl;
          }
        }
      },
    };
    lastSyncedParamsRef.current = {
      canonicalSrc,
      paused: latest.paused,
      muted: latest.muted,
      volume: latest.volume,
      playbackRate: latest.playbackRate,
      loop: latest.loop,
    };

    container.replaceChildren(video);

    if (video.readyState >= 2 && video.error === null) {
      hasValidFrame = true;
      queueMicrotask(() => {
        if (!disposed) {
          setReadyCanonical(canonicalSrc);
        }
      });
      stateRef.current.onError(null);
      if (!latest.paused) {
        tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
      } else {
        video.pause();
      }
    } else if (!latest.paused) {
      tryPlayVideoElement(video, isDisposed, onAutoplayMutedFallback, onPlayRejected);
      // Watchdog: when preload transitions metadata -> auto on an adopted element (or huge EOF-moov MP4)
      // or when the local network is briefly busy, retry with exponential backoff if readyState stalls at < 3.
      scheduleWatchdog();
    } else {
      video.pause();
    }

    return () => {
      disposed = true;
      clearAllTimers();
      clearFreezeFrame();
      if (playbackControllerRef.current) {
        playbackControllerRef.current = null;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityWake);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleWindowWake);
        window.removeEventListener("pageshow", handleWindowWake);
        window.removeEventListener("online", handleWindowWake);
      }
      unbindVideoListeners(video);
      disposeVideoElement(video, container);
      if (videoRef.current === video) videoRef.current = null;
    };
  }, [canonicalSrc]);

  // Update active URL on transient token/_r refresh without tearing down the mounted <video>.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- propagates refreshed auth URL to imperative video controller without rebuilding DOM
  useEffect(() => {
    playbackControllerRef.current?.updateActiveUrl(src);
  }, [src]);

  // Sync live playback parameters & immediate occlusion pause/recovery without rebuilding <video>
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- applies live muted, volume, playbackRate, loop, and pause state to imperative HTMLVideoElement
  useEffect(() => {
    const controller = playbackControllerRef.current;
    if (!controller) return;
    const prev = lastSyncedParamsRef.current;
    if (
      prev &&
      prev.canonicalSrc === canonicalSrc &&
      prev.paused === paused &&
      prev.muted === muted &&
      prev.volume === volume &&
      prev.playbackRate === playbackRate &&
      prev.loop === loop
    ) {
      return;
    }
    const pausedChanged = !prev || prev.canonicalSrc !== canonicalSrc || prev.paused !== paused;
    lastSyncedParamsRef.current = { canonicalSrc, paused, muted, volume, playbackRate, loop };
    controller.syncParams(pausedChanged);
  }, [canonicalSrc, paused, muted, volume, playbackRate, loop]);

  // Allow manual recovery when user re-selects the active wallpaper or hits play after an error
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- triggers imperative video recovery on explicit user retry signal
  useEffect(() => {
    if (recoveryNonce <= 0) return;
    playbackControllerRef.current?.ensurePlayback("retry");
  }, [recoveryNonce]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- updates imperative HTMLVideoElement CSS framing styles in place
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    applyVideoMediaStyle(video, mediaStyle);
  }, [mediaStyle]);

  return (
    <div className="pmx-wp-stage__slot">
      {/* Underlying poster + ambient backdrop prevents solid black flashes during load or decode error */}
      {poster ? (
        <>
          {showAmbient || videoFailed ? <AmbientBackdrop src={poster} /> : null}
          <img
            src={poster}
            alt=""
            aria-hidden="true"
            decoding="async"
            className="pmx-wp-stage__media pmx-wp-stage__poster"
            style={{
              ...mediaStyle,
              objectFit:
                videoFailed && mediaStyle.objectFit === "cover" ? "contain" : mediaStyle.objectFit,
              opacity: videoReady && !videoFailed ? 0 : 1,
              visibility: videoReady && !videoFailed ? "hidden" : "visible",
              transition:
                videoReady && !videoFailed
                  ? "opacity 240ms ease, visibility 0ms linear 240ms"
                  : "opacity 240ms ease, visibility 0ms linear 0ms",
            }}
          />
        </>
      ) : null}
      <div
        ref={hostRef}
        className="pmx-wp-stage__slot pmx-wp-stage__video-layer"
        style={{
          opacity: videoReady && !videoFailed ? 1 : 0,
          transition: "opacity 240ms ease",
        }}
      />
      <canvas
        ref={freezeCanvasRef}
        aria-hidden="true"
        data-pmx-freeze-active="0"
        className="pmx-wp-stage__media pmx-wp-stage__freeze"
        style={{
          ...mediaStyle,
          opacity: 0,
          pointerEvents: "none",
        }}
      />
    </div>
  );
}

export interface WebWallpaperStageProps {
  src: string;
  poster?: string | null;
  userProps: UserPropDef[];
  paused: boolean;
  fpsLimit: number;
  muted: boolean;
  volume: number;
  objectFit?: ObjectFitMode;
  mediaStyle: CSSProperties;
}

export function buildWebWallpaperAudioPayload(
  muted: boolean,
  volume: number,
): { type: "prismuxWallpaperAudio"; muted: boolean; volume: number } {
  const clampedVol = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
  const effectiveMuted = muted || clampedVol <= 0;
  return {
    type: "prismuxWallpaperAudio",
    muted: effectiveMuted,
    volume: effectiveMuted ? 0 : clampedVol,
  };
}

export function buildWebWallpaperListenerPayload(input: {
  userProps: UserPropDef[];
  fpsLimit: number;
  paused: boolean;
  muted: boolean;
  volume: number;
  objectFit: ObjectFitMode;
}): {
  type: "wallpaperPropertyListener";
  applyUserProperties: Record<string, { value: unknown }>;
  applyGeneralProperties: { fps: number; paused: boolean };
  audio: { muted: boolean; volume: number };
  objectFit: ObjectFitMode;
} {
  const properties: Record<string, { value: unknown }> = {};
  for (const p of input.userProps) {
    properties[p.name] = { value: p.value };
  }
  const audioPayload = buildWebWallpaperAudioPayload(input.muted, input.volume);
  return {
    type: "wallpaperPropertyListener",
    applyUserProperties: properties,
    applyGeneralProperties: { fps: input.fpsLimit, paused: input.paused },
    audio: { muted: audioPayload.muted, volume: audioPayload.volume },
    objectFit: input.objectFit,
  };
}

export interface PostMessageTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

export function dispatchWebWallpaperRuntimeState(
  win: PostMessageTarget | null | undefined,
  input: {
    userProps: UserPropDef[];
    fpsLimit: number;
    paused: boolean;
    muted: boolean;
    volume: number;
    objectFit: ObjectFitMode;
  },
): void {
  if (!win) return;
  const audioMsg = buildWebWallpaperAudioPayload(input.muted, input.volume);
  const listenerMsg = buildWebWallpaperListenerPayload(input);
  try {
    win.postMessage(audioMsg, "*");
    win.postMessage(listenerMsg, "*");
  } catch {
    // Sandboxed iframe origin
  }
}

export function silenceAndBlankIframe(
  iframe:
    | {
        contentWindow?: PostMessageTarget | null;
        src: string;
      }
    | null
    | undefined,
): void {
  if (!iframe) return;
  try {
    iframe.contentWindow?.postMessage(
      { type: "prismuxWallpaperAudio", muted: true, volume: 0 },
      "*",
    );
  } catch {
    // Ignore sandboxed / detached iframe postMessage errors
  }
  try {
    iframe.src = "about:blank";
  } catch {
    // Ignore detached iframe cleanup errors
  }
}

export function WebWallpaperStage({
  src,
  poster,
  userProps,
  paused,
  fpsLimit,
  muted,
  volume,
  objectFit = "cover",
  mediaStyle,
}: WebWallpaperStageProps) {
  const canonicalSrc = canonicalizeWallpaperMediaUrl(src);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [mountedEntry, setMountedEntry] = useState(() => ({
    canonical: canonicalSrc,
    src,
  }));
  if (mountedEntry.canonical !== canonicalSrc) {
    setMountedEntry({ canonical: canonicalSrc, src });
  }
  const activeIframeSrc = mountedEntry.canonical === canonicalSrc ? mountedEntry.src : src;

  const [loadedCanonical, setLoadedCanonical] = useState<string | null>(null);
  const [renderReadyCanonical, setRenderReadyCanonical] = useState<string | null>(null);
  const iframeLoaded = loadedCanonical === canonicalSrc;
  const iframeRenderReady = renderReadyCanonical === canonicalSrc;
  const iframeVisible = !poster || iframeRenderReady;

  const postRuntimeState = useCallback(() => {
    dispatchWebWallpaperRuntimeState(iframeRef.current?.contentWindow, {
      userProps,
      fpsLimit,
      paused,
      muted,
      volume,
      objectFit,
    });
  }, [userProps, paused, fpsLimit, muted, volume, objectFit]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- forwards audio, user properties, objectFit, and playback state to sandboxed iframe via postMessage
  useEffect(() => {
    postRuntimeState();
  }, [postRuntimeState]);

  // Notify an already-mounted iframe of token/query rotation via postMessage without reloading or blanking it.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- pushes refreshed token URL via postMessage when canonical iframe entry is unchanged
  useEffect(() => {
    if (src === activeIframeSrc) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: "prismuxWallpaperTokenRefresh", src, canonicalSrc },
        "*",
      );
    } catch {
      // Sandboxed iframe origin
    }
  }, [src, activeIframeSrc, canonicalSrc]);

  // Re-dispatch runtime state when window wakes from sleep/occlusion/background throttling so live Web/Scene iframes resume immediately.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to visibilitychange, focus, and pageshow to re-sync sandboxed iframe runtime state
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onWake = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      postRuntimeState();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    window.addEventListener("pageshow", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("pageshow", onWake);
    };
  }, [postRuntimeState]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to iframe bridge ready and first-frame ready messages
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleMessage = (e: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || e.source !== frameWin) return;
      const data = e.data as { type?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "prismuxWeBridgeReady") {
        postRuntimeState();
      } else if (data.type === "prismuxWebReady") {
        setRenderReadyCanonical(canonicalSrc);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [canonicalSrc, postRuntimeState]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- bounds poster hold to 2500ms after iframe load when prismuxWebReady is absent
  useEffect(() => {
    if (!poster || !iframeLoaded || iframeRenderReady) return;
    const timer = setTimeout(() => {
      setRenderReadyCanonical(canonicalSrc);
    }, 2500);
    return () => clearTimeout(timer);
  }, [canonicalSrc, poster, iframeLoaded, iframeRenderReady]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- mutes and blanks the outgoing iframe synchronously only when logical wallpaper entry changes or unmounts
  useLayoutEffect(() => {
    if (!canonicalSrc) return;
    const iframe = iframeRef.current;
    return () => {
      silenceAndBlankIframe(iframe);
    };
  }, [canonicalSrc]);

  const isLoopbackHttp = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(activeIframeSrc);

  return (
    <div className="pmx-wp-stage__slot">
      {poster ? (
        <img
          src={poster}
          alt=""
          aria-hidden="true"
          decoding="async"
          className="pmx-wp-stage__media pmx-wp-stage__poster"
          style={{
            ...mediaStyle,
            objectFit: objectFit === "center" ? "none" : objectFit,
            opacity: iframeVisible ? 0 : 1,
            transition: "opacity 260ms ease",
            pointerEvents: "none",
          }}
        />
      ) : null}
      <iframe
        key={canonicalSrc}
        ref={iframeRef}
        src={activeIframeSrc}
        title="Prismux Web Wallpaper"
        sandbox={isLoopbackHttp ? "allow-scripts allow-same-origin" : "allow-scripts"}
        className="pmx-wp-stage__media pmx-wp-stage__iframe"
        style={{
          ...mediaStyle,
          opacity: iframeVisible ? 1 : 0,
          transition: "opacity 260ms ease",
        }}
        onLoad={() => {
          setLoadedCanonical(canonicalSrc);
          postRuntimeState();
        }}
      />
    </div>
  );
}

function subscribeViewportResize(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("resize", cb, { passive: true });
  return () => window.removeEventListener("resize", cb);
}

function getViewportRatioSnapshot(): number {
  return typeof window !== "undefined" && window.innerHeight > 0
    ? window.innerWidth / window.innerHeight
    : 16 / 9;
}

function getServerViewportRatio(): number {
  return 16 / 9;
}

interface SteamSceneFallbackProps {
  wallpaper: WallpaperItem;
  themeMode: ThemeMode;
  paused: boolean;
  fpsLimit: number;
  audioReactive: boolean;
  audioEnergy: number | number[];
  objectFit: ObjectFitMode;
  layerPositionX: number;
  layerPositionY: number;
  showAmbient: boolean;
  mediaStyle: CSSProperties;
  recoveryNonce?: number;
  onRequestMediaRefresh?: (reason: string) => Promise<string | null | void> | string | null | void;
}

function formatSceneTransform(
  cfg: { baseTransform: string; extraScale: number; needsAmbient: boolean },
  x: number,
  y: number,
): string {
  if (cfg.needsAmbient) {
    return (
      cfg.baseTransform ||
      (cfg.extraScale > 1.0001 ? `scale(${cfg.extraScale.toFixed(3)})` : "none")
    );
  }
  return `${cfg.baseTransform} translate3d(${(-x).toFixed(2)}px, ${(-y).toFixed(2)}px, 0) scale(${cfg.extraScale.toFixed(3)})`.trim();
}

/**
 * Steam Scene fallback: renders preview image / animated preview.gif with ambient backdrop
 * when aspect ratio mismatches (>1.35x) or contain/center fit, else falls back to WebWallGL.
 */
function SteamSceneFallback({
  wallpaper,
  themeMode,
  paused,
  fpsLimit,
  audioReactive,
  audioEnergy,
  objectFit,
  layerPositionX,
  layerPositionY,
  showAmbient,
  mediaStyle,
  recoveryNonce = 0,
  onRequestMediaRefresh,
}: SteamSceneFallbackProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [loadedDims, setLoadedDims] = useState<{ url: string; w: number; h: number } | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const refreshCbRef = useRef(onRequestMediaRefresh);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- keeps preview refresh callback current for wake recovery listeners
  useEffect(() => {
    refreshCbRef.current = onRequestMediaRefresh;
  }, [onRequestMediaRefresh]);
  const viewportRatio = useSyncExternalStore(
    subscribeViewportResize,
    getViewportRatioSnapshot,
    getServerViewportRatio,
  );

  const previewUrl = wallpaper.previewUrl ?? null;
  const previewFailed = previewUrl !== null && failedUrl === previewUrl;

  // Recover transiently failed Steam Scene preview images on visibility/focus/online wake or explicit reselect
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to wake events to retry transiently failed scene preview images
  useEffect(() => {
    if (!previewFailed || !previewUrl || typeof window === "undefined") return;
    const retryPreview = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void Promise.resolve(refreshCbRef.current?.("scene-preview-error")).finally(() => {
        setFailedUrl(null);
      });
    };
    document.addEventListener("visibilitychange", retryPreview);
    window.addEventListener("focus", retryPreview);
    window.addEventListener("online", retryPreview);
    return () => {
      document.removeEventListener("visibilitychange", retryPreview);
      window.removeEventListener("focus", retryPreview);
      window.removeEventListener("online", retryPreview);
    };
  }, [previewFailed, previewUrl]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- resets transient preview error when user explicitly re-selects the wallpaper
  useEffect(() => {
    if (recoveryNonce <= 0 || !previewFailed) return;
    queueMicrotask(() => {
      setFailedUrl(null);
    });
  }, [recoveryNonce, previewFailed]);
  const naturalDims =
    previewUrl !== null && loadedDims !== null && loadedDims.url === previewUrl
      ? { w: loadedDims.w, h: loadedDims.h }
      : wallpaper.width && wallpaper.height
        ? { w: wallpaper.width, h: wallpaper.height }
        : null;

  const imgRatio = naturalDims && naturalDims.h > 0 ? naturalDims.w / naturalDims.h : 0;
  const ratioMismatch =
    imgRatio > 0 &&
    viewportRatio > 0 &&
    Math.max(viewportRatio / imgRatio, imgRatio / viewportRatio) > 1.35;

  const needsAmbient =
    showAmbient ||
    objectFit === "contain" ||
    objectFit === "center" ||
    (objectFit === "cover" && ratioMismatch);
  const parallaxEnabled = !paused && !previewFailed && Boolean(previewUrl) && !needsAmbient;

  const [bass] = normalizeAudioTriple(audioReactive, audioEnergy);
  const baseTransform =
    typeof mediaStyle.transform === "string" && mediaStyle.transform !== "none"
      ? mediaStyle.transform
      : "";
  const extraScale = needsAmbient ? 1 + bass * 0.015 : 1.04 + bass * 0.02;
  const staticTransform = needsAmbient
    ? baseTransform || (bass > 0.01 ? `scale(${extraScale.toFixed(3)})` : "none")
    : `${baseTransform} translate3d(0.00px, 0.00px, 0) scale(${extraScale.toFixed(3)})`.trim();

  const parallaxPosRef = useRef({ x: 0, y: 0 });
  const parallaxConfigRef = useRef({
    baseTransform,
    extraScale,
    needsAmbient,
    fpsLimit,
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- keeps imperative DOM transform synced with audioEnergy/mediaStyle while preserving current parallax offset
  useEffect(() => {
    parallaxConfigRef.current = { baseTransform, extraScale, needsAmbient, fpsLimit };
    const img = imgRef.current;
    if (img) {
      const pos = parallaxEnabled ? parallaxPosRef.current : { x: 0, y: 0 };
      img.style.transform = formatSceneTransform(parallaxConfigRef.current, pos.x, pos.y);
    }
  }, [baseTransform, extraScale, needsAmbient, fpsLimit, parallaxEnabled]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- drives imperative DOM transform parallax directly via ref without React state re-renders
  useEffect(() => {
    if (!parallaxEnabled) {
      parallaxPosRef.current = { x: 0, y: 0 };
      if (imgRef.current) {
        imgRef.current.style.transform = formatSceneTransform(parallaxConfigRef.current, 0, 0);
      }
      return;
    }
    let rafId: number | null = null;
    let targetX = parallaxPosRef.current.x;
    let targetY = parallaxPosRef.current.y;
    let lastFrameTs = 0;

    const onMove = (e: PointerEvent) => {
      if (
        typeof document !== "undefined" &&
        (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus()))
      ) {
        return;
      }
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      targetX = (e.clientX / w - 0.5) * 14;
      targetY = (e.clientY / h - 0.5) * 10;
      if (rafId === null) {
        rafId = requestAnimationFrame(step);
      }
    };

    const step = (ts: number) => {
      const cfg = parallaxConfigRef.current;
      const pos = parallaxPosRef.current;
      const minInterval = 1000 / Math.max(1, cfg.fpsLimit || 30);
      if (lastFrameTs === 0 || ts - lastFrameTs >= minInterval - 0.5) {
        lastFrameTs = ts;
        pos.x += (targetX - pos.x) * 0.12;
        pos.y += (targetY - pos.y) * 0.12;
        const img = imgRef.current;
        if (img) {
          img.style.transform = formatSceneTransform(cfg, pos.x, pos.y);
        }
      }
      if (Math.abs(targetX - pos.x) > 0.08 || Math.abs(targetY - pos.y) > 0.08) {
        rafId = requestAnimationFrame(step);
      } else {
        rafId = null;
        lastFrameTs = 0;
      }
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [parallaxEnabled]);

  if (previewUrl && !previewFailed) {
    const smartPosY =
      objectFit === "cover" &&
      !ratioMismatch &&
      layerPositionY === 50 &&
      imgRatio > 0 &&
      imgRatio < viewportRatio
        ? 25
        : layerPositionY;

    const effectiveObjectFit: CSSProperties["objectFit"] =
      objectFit === "cover" && ratioMismatch ? "contain" : mediaStyle.objectFit;
    const { transform: _baseTransform, ...mediaStyleWithoutTransform } = mediaStyle;

    return (
      <div className="pmx-wp-stage__slot">
        {needsAmbient ? <AmbientBackdrop src={previewUrl} /> : null}
        <img
          key={canonicalizeWallpaperMediaUrl(previewUrl)}
          ref={imgRef}
          src={previewUrl}
          alt=""
          decoding="async"
          className="pmx-wp-stage__media"
          onLoad={(e) => {
            const nw = e.currentTarget.naturalWidth;
            const nh = e.currentTarget.naturalHeight;
            if (nw > 0 && nh > 0) {
              setLoadedDims({ url: previewUrl, w: nw, h: nh });
            }
          }}
          onError={() => setFailedUrl(previewUrl)}
          style={{
            ...mediaStyleWithoutTransform,
            objectFit: effectiveObjectFit,
            objectPosition: `${layerPositionX}% ${smartPosY}%`,
            ...(parallaxEnabled ? {} : { transform: staticTransform }),
          }}
        />
      </div>
    );
  }

  return (
    <WebWallGLStageCanvas
      sceneIndex={presetToSceneIndex(wallpaper.builtinSceneId, wallpaper.id)}
      themeMode={themeMode}
      paused={paused}
      fpsLimit={fpsLimit}
      audioReactive={audioReactive}
      audioEnergy={audioEnergy}
      speed={1}
      intensity={1}
      tintHex={wallpaper.schemeColor || "#38bdf8"}
      parallaxEnabled={true}
    />
  );
}

export interface WallpaperStageStyleInput {
  objectFit: ObjectFitMode;
  layerScale: number;
  flipX: boolean;
  flipY: boolean;
  layerPositionX: number;
  layerPositionY: number;
  wallpaperBlur: number;
  backgroundBrightness: number;
  backgroundContrast: number;
  backgroundSaturate: number;
}

function readDocumentIsLight(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  return !root.classList.contains("dark") && root.getAttribute("data-pmx-theme") !== "dark";
}

function subscribeDocumentIsLight(cb: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(cb);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "data-pmx-theme"],
  });
  return () => observer.disconnect();
}

function getServerFalse(): boolean {
  return false;
}

function readDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

function subscribeDocumentVisibility(cb: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", cb);
  return () => document.removeEventListener("visibilitychange", cb);
}

let trackedWindowBlurred = false;

function readWindowBlurred(): boolean {
  return trackedWindowBlurred;
}

function subscribeWindowBlur(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  // Sync initial focus state on mount so an unmount while blurred never leaves trackedWindowBlurred stuck true.
  trackedWindowBlurred =
    typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? !document.hasFocus()
      : false;
  const onBlur = () => {
    trackedWindowBlurred = true;
    cb();
  };
  const onFocus = () => {
    if (!trackedWindowBlurred) return;
    trackedWindowBlurred = false;
    cb();
  };
  const onVisibleOrInteract = () => {
    if (!trackedWindowBlurred) return;
    if (
      typeof document !== "undefined" &&
      !document.hidden &&
      (typeof document.hasFocus !== "function" || document.hasFocus())
    ) {
      trackedWindowBlurred = false;
      cb();
    }
  };
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  window.addEventListener("pointerdown", onFocus, { passive: true });
  window.addEventListener("keydown", onFocus, { passive: true });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibleOrInteract);
  }
  return () => {
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("pointerdown", onFocus);
    window.removeEventListener("keydown", onFocus);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibleOrInteract);
    }
  };
}

/**
 * Releases the GPU backing-store texture of a video freeze-frame canvas immediately
 * so a 1920x1080 (~8 MB RGBA) surface never lingers in VRAM once hidden.
 */
export function releaseFreezeCanvas(canvas: {
  width: number;
  height: number;
  style: { opacity: string };
  dataset: Record<string, string | undefined>;
}): void {
  canvas.style.opacity = "0";
  canvas.dataset.pmxFreezeActive = "0";
  if (canvas.width !== 0) canvas.width = 0;
  if (canvas.height !== 0) canvas.height = 0;
}

/** Frame-rate ceiling applied to live Web/Scene/WebWallGL wallpapers while unfocused (when pauseOnBlur is off). */
export const UNFOCUSED_LIVE_FPS_CAP = 15;

/** Computes the effective live frame cap by intersecting `sceneLiveFps` with global `fpsCap` (0 = uncapped). */
export function resolveEffectiveLiveFps(sceneLiveFps: number, fpsCap: number): number {
  const base = Number.isFinite(sceneLiveFps) && sceneLiveFps > 0 ? sceneLiveFps : 30;
  if (Number.isFinite(fpsCap) && fpsCap > 0) {
    return Math.max(1, Math.min(base, fpsCap));
  }
  return Math.max(1, base);
}

/**
 * Steps down live Web/Scene/WebWallGL rendering FPS when the window is unfocused
 * (without abruptly freezing visible dual-monitor wallpapers), cutting background GPU load by 50–75%.
 */
export function resolveAdaptiveLiveFps(
  baseLiveFps: number,
  options: { readonly windowBlurred: boolean; readonly pauseOnBlur: boolean },
): number {
  const safeBase = Number.isFinite(baseLiveFps) && baseLiveFps > 0 ? Math.max(1, baseLiveFps) : 30;
  if (options.windowBlurred && !options.pauseOnBlur) {
    return Math.min(safeBase, UNFOCUSED_LIVE_FPS_CAP);
  }
  return safeBase;
}

interface BatteryManagerLike extends EventTarget {
  charging: boolean;
}

type NavigatorWithBattery = Navigator & {
  getBattery?: () => Promise<BatteryManagerLike>;
};

function useBatteryDischarging(enabled: boolean): boolean {
  const [discharging, setDischarging] = useState(false);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to Battery Status API chargingchange events when pauseOnBattery is enabled
  useEffect(() => {
    if (!enabled || typeof navigator === "undefined") {
      return;
    }
    const nav = navigator as NavigatorWithBattery;
    if (typeof nav.getBattery !== "function") {
      return;
    }
    let disposed = false;
    let batteryRef: BatteryManagerLike | null = null;
    const onChargingChange = () => {
      if (!disposed && batteryRef) {
        setDischarging(!batteryRef.charging);
      }
    };
    nav
      .getBattery()
      .then((battery) => {
        if (disposed) return;
        batteryRef = battery;
        setDischarging(!battery.charging);
        battery.addEventListener("chargingchange", onChargingChange);
      })
      .catch(() => {
        if (!disposed) setDischarging(false);
      });
    return () => {
      disposed = true;
      batteryRef?.removeEventListener("chargingchange", onChargingChange);
    };
  }, [enabled]);

  return enabled ? discharging : false;
}

let cachedWebglSoftwareRenderer: boolean | null = null;

function probeWebglSoftwareRenderer(): boolean {
  if (cachedWebglSoftwareRenderer !== null) return cachedWebglSoftwareRenderer;
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) {
      cachedWebglSoftwareRenderer = true;
      return true;
    }
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = debugInfo
      ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "")
      : String(gl.getParameter(gl.RENDERER) ?? "");
    const loseExt = gl.getExtension("WEBGL_lose_context");
    loseExt?.loseContext();
    cachedWebglSoftwareRenderer =
      /swiftshader|llvmpipe|softpipe|microsoft basic render driver|software rasterizer|mesa offscreen/i.test(
        renderer,
      );
  } catch {
    cachedWebglSoftwareRenderer = false;
  }
  return cachedWebglSoftwareRenderer;
}

function readSoftwareRenderer(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  const gpuAttr = root.getAttribute("data-pmx-gpu") ?? root.getAttribute("data-prismux-gpu");
  if (gpuAttr === "0") return true;
  if (gpuAttr === "1") return false;
  return probeWebglSoftwareRenderer();
}

function subscribeGpuFlag(cb: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(cb);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-pmx-gpu", "data-prismux-gpu"],
  });
  return () => observer.disconnect();
}

function useDeferredLiveBoot(active: boolean, delaySeconds: number, resetKey: string): boolean {
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const immediate =
    typeof window === "undefined" || !active || !Number.isFinite(delaySeconds) || delaySeconds <= 0;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- schedules deferred boot delay timer for heavy Web/Scene live runtimes
  useEffect(() => {
    if (immediate) return;
    const ms = Math.max(0, Math.round(delaySeconds * 1000));
    const timer = setTimeout(() => {
      setReadyKey(resetKey);
    }, ms);
    return () => clearTimeout(timer);
  }, [immediate, delaySeconds, resetKey]);

  return immediate || readyKey === resetKey;
}

function computePanPercent(position: number, scaleFactor: number): number {
  if (position === 50) return 0;
  const basePan = (position - 50) * 0.45;
  if (scaleFactor <= 1) return basePan;
  const zoomShiftBound = ((scaleFactor - 1) / (2 * scaleFactor)) * 100;
  const zoomPan = ((position - 50) / 50) * zoomShiftBound;
  const blend = Math.min(1, Math.max(0, (scaleFactor - 1) / 0.15));
  return basePan + (zoomPan - basePan) * blend;
}

export function computeWallpaperStageStyles(settings: WallpaperStageStyleInput): {
  viewportStyle: CSSProperties;
  mediaStyle: CSSProperties;
  frameMediaStyle: CSSProperties;
  showAmbientBackdrop: boolean;
} {
  const objectFit: CSSProperties["objectFit"] =
    settings.objectFit === "center" ? "none" : settings.objectFit;
  const scaleFactor = settings.layerScale / 100;
  const sx = (settings.flipX ? -1 : 1) * scaleFactor;
  const sy = (settings.flipY ? -1 : 1) * scaleFactor;

  const mediaTx = computePanPercent(settings.layerPositionX, scaleFactor);
  const mediaTy = computePanPercent(settings.layerPositionY, scaleFactor);

  const transformParts: string[] = [];
  if (Math.abs(mediaTx) > 0.001 || Math.abs(mediaTy) > 0.001) {
    transformParts.push(`translate3d(${mediaTx.toFixed(2)}%, ${mediaTy.toFixed(2)}%, 0)`);
  }
  if (sx !== 1 || sy !== 1) {
    transformParts.push(`scale(${sx}, ${sy})`);
  }
  const transformStr = transformParts.length > 0 ? transformParts.join(" ") : "none";

  const filterParts: string[] = [];
  if (settings.wallpaperBlur > 0) filterParts.push(`blur(${settings.wallpaperBlur}px)`);
  if (settings.backgroundBrightness !== 100) {
    filterParts.push(`brightness(${settings.backgroundBrightness}%)`);
  }
  if (settings.backgroundContrast !== 100) {
    filterParts.push(`contrast(${settings.backgroundContrast}%)`);
  }
  if (settings.backgroundSaturate !== 100) {
    filterParts.push(`saturate(${settings.backgroundSaturate}%)`);
  }

  const blurBleedScale =
    settings.wallpaperBlur > 0 ? (1 + settings.wallpaperBlur * 0.004).toFixed(3) : null;

  const viewportStyle: CSSProperties = {
    filter: filterParts.length > 0 ? filterParts.join(" ") : "none",
    ...(blurBleedScale ? { transform: `scale(${blurBleedScale})` } : {}),
  };

  const showAmbientBackdrop =
    settings.objectFit === "contain" ||
    settings.objectFit === "center" ||
    settings.layerScale < 100 ||
    settings.layerPositionX !== 50 ||
    settings.layerPositionY !== 50;

  return {
    viewportStyle,
    mediaStyle: {
      width: "100%",
      height: "100%",
      objectFit,
      objectPosition: `${settings.layerPositionX}% ${settings.layerPositionY}%`,
      transform: transformStr,
    },
    frameMediaStyle: {
      width: "100%",
      height: "100%",
      transform: transformStr,
    },
    showAmbientBackdrop,
  };
}

/**
 * Z-0 Fullscreen Wallpaper Stage (strictly zero-token visual host layer).
 */
export function WallpaperStage({
  store,
  occluded: occludedProp,
  occludedImmediate = false,
  audioEnergy: audioEnergyProp,
  resolveLiveRuntimeUrl,
  onRequestMediaRefresh,
  onRequestOcclusionSync,
  className,
}: WallpaperStageProps) {
  const snap = useWallpaperStore(store);
  const { settings, wallpapers } = snap;
  const docHidden = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentHidden,
    getServerFalse,
  );
  const winBlurred = useSyncExternalStore(subscribeWindowBlur, readWindowBlurred, getServerFalse);
  const docIsLight = useSyncExternalStore(
    subscribeDocumentIsLight,
    readDocumentIsLight,
    getServerFalse,
  );
  const isSoftwareRenderer = useSyncExternalStore(
    subscribeGpuFlag,
    readSoftwareRenderer,
    getServerFalse,
  );
  const batteryDischarging = useBatteryDischarging(settings.pauseOnBattery);

  // Fall back to the store's retained active wallpaper so transient inventory refreshes / daemon
  // reconnects never unmount the live VideoStage/ImageStage into a black void.
  const directWallpaper = useMemo(
    () => findWallpaperById(wallpapers, settings.selectedId),
    [wallpapers, settings.selectedId],
  );
  const currentWallpaper = directWallpaper ?? snap.retainedWallpaper ?? null;

  const engineGated = isWallpaperGatedByEngine(currentWallpaper, settings);
  const needsLiveBootDelay =
    Boolean(currentWallpaper) &&
    !engineGated &&
    settings.advancedEngineEnabled &&
    isAdvancedWallpaperType(currentWallpaper?.type);
  const liveBootReady = useDeferredLiveBoot(
    needsLiveBootDelay,
    settings.liveBootDelay,
    currentWallpaper?.id ?? "",
  );

  // Single authoritative occlusion state machine with 250ms hysteresis on transient false->true
  // transitions (menus, maximize/restore, focus jitter) and 0ms instant recovery on true->false.
  const rawExternalOccluded = occludedProp === true || snap.occluded === true;
  const [healedExternalOcclusion, setHealedExternalOcclusion] = useState(false);
  const [prevRawExternalOccluded, setPrevRawExternalOccluded] = useState(rawExternalOccluded);
  if (prevRawExternalOccluded !== rawExternalOccluded) {
    setPrevRawExternalOccluded(rawExternalOccluded);
    if (!rawExternalOccluded && healedExternalOcclusion) {
      setHealedExternalOcclusion(false);
    }
  }
  const occlusionSyncRef = useRef(onRequestOcclusionSync);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- keeps occlusion sync callback current for wake recovery listeners
  useEffect(() => {
    occlusionSyncRef.current = onRequestOcclusionSync;
  }, [onRequestOcclusionSync]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- self-heals stale external occlusion signals on subsequent visible focus/input wake events
  useEffect(() => {
    if (!rawExternalOccluded) {
      return;
    }
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }
    let disposed = false;
    const handleLiveWake = () => {
      if (disposed || document.hidden || document.visibilityState !== "visible") {
        return;
      }
      const syncHook = occlusionSyncRef.current;
      if (syncHook) {
        void Promise.resolve(syncHook())
          .then((stillOccluded) => {
            if (disposed) return;
            if (stillOccluded === false) {
              setHealedExternalOcclusion(true);
              if (store.getSnapshot().occluded) {
                store.setOccluded(false);
              }
            }
          })
          .catch(() => {});
        return;
      }
      setHealedExternalOcclusion(true);
      if (store.getSnapshot().occluded) {
        store.setOccluded(false);
      }
    };

    document.addEventListener("visibilitychange", handleLiveWake);
    window.addEventListener("focus", handleLiveWake);
    window.addEventListener("pageshow", handleLiveWake);
    window.addEventListener("pointerdown", handleLiveWake, { passive: true });
    window.addEventListener("keydown", handleLiveWake, { passive: true });
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleLiveWake);
      window.removeEventListener("focus", handleLiveWake);
      window.removeEventListener("pageshow", handleLiveWake);
      window.removeEventListener("pointerdown", handleLiveWake);
      window.removeEventListener("keydown", handleLiveWake);
    };
  }, [rawExternalOccluded, store]);

  const effectiveExternalOccluded = rawExternalOccluded && !healedExternalOcclusion;
  const rawOccluded =
    effectiveExternalOccluded ||
    (settings.pauseOnHidden && docHidden) ||
    (settings.pauseOnBlur && winBlurred);
  const immediateOcclusion =
    (settings.pauseOnHidden && docHidden) ||
    (effectiveExternalOccluded && occludedImmediate === true);

  // Initialize from `rawOccluded` so initial mounted `occluded=true` takes effect at 0ms;
  // subsequent non-hard `false -> true` transitions wait `OCCLUSION_HYSTERESIS_MS` (250ms),
  // while `true -> false` resumes at 0ms.
  const [debouncedOccluded, setDebouncedOccluded] = useState(rawOccluded);
  const [prevRawOccluded, setPrevRawOccluded] = useState(rawOccluded);
  if (prevRawOccluded !== rawOccluded) {
    setPrevRawOccluded(rawOccluded);
    if (!rawOccluded && debouncedOccluded) {
      setDebouncedOccluded(false);
    } else if (rawOccluded && immediateOcclusion && !debouncedOccluded) {
      setDebouncedOccluded(true);
    }
  }

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- commits transient occlusion after 250ms hysteresis window
  useEffect(() => {
    if (!rawOccluded || immediateOcclusion || debouncedOccluded) return;
    const timer = setTimeout(() => {
      setDebouncedOccluded(true);
    }, OCCLUSION_HYSTERESIS_MS);
    return () => clearTimeout(timer);
  }, [rawOccluded, immediateOcclusion, debouncedOccluded]);

  const occluded = rawOccluded ? immediateOcclusion || debouncedOccluded : false;

  const batteryPaused = settings.pauseOnBattery && batteryDischarging;
  const softRenderPaused = settings.sceneSoftRenderPause && isSoftwareRenderer;
  const effectivePaused = occluded || !settings.playing || batteryPaused;
  const effectiveLiveFps = resolveEffectiveLiveFps(settings.sceneLiveFps, settings.fpsCap);
  const adaptiveLiveFps = resolveAdaptiveLiveFps(effectiveLiveFps, {
    windowBlurred: winBlurred,
    pauseOnBlur: settings.pauseOnBlur,
  });
  const effectiveAudioEnergy = audioEnergyProp ?? snap.audioEnergy;
  const audioEnergyRef = useRef<number | number[]>(effectiveAudioEnergy);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes WebWallGL's ref channel to 60Hz audio energy updates without triggering React re-renders
  useEffect(() => {
    if (audioEnergyProp !== undefined) {
      audioEnergyRef.current = audioEnergyProp;
      return;
    }
    audioEnergyRef.current = store.getAudioEnergy();
    return store.subscribeAudioEnergy((nextEnergy) => {
      audioEnergyRef.current = nextEnergy;
    });
  }, [audioEnergyProp, store]);

  const resolvedProps = useMemo(() => {
    if (!currentWallpaper) return [];
    const base = snap.propsMap[currentWallpaper.id] ?? currentWallpaper.userProperties ?? [];
    const overrides = settings.userPropOverrides[currentWallpaper.id];
    return applyUserPropOverrides(base, overrides);
  }, [currentWallpaper, settings.userPropOverrides, snap.propsMap]);

  const { viewportStyle, mediaStyle, frameMediaStyle, showAmbientBackdrop } = useMemo(
    () =>
      computeWallpaperStageStyles({
        objectFit: settings.objectFit,
        layerScale: settings.layerScale,
        flipX: settings.flipX,
        flipY: settings.flipY,
        layerPositionX: settings.layerPositionX,
        layerPositionY: settings.layerPositionY,
        wallpaperBlur: settings.wallpaperBlur,
        backgroundBrightness: settings.backgroundBrightness,
        backgroundContrast: settings.backgroundContrast,
        backgroundSaturate: settings.backgroundSaturate,
      }),
    [
      settings.objectFit,
      settings.layerScale,
      settings.flipX,
      settings.flipY,
      settings.layerPositionX,
      settings.layerPositionY,
      settings.wallpaperBlur,
      settings.backgroundBrightness,
      settings.backgroundContrast,
      settings.backgroundSaturate,
    ],
  );

  // Hard gate: never mount any Web or Steam Scene live runtime (or WebWallGL canvas) when advancedEngineEnabled is false.
  if (!currentWallpaper || engineGated) {
    return null;
  }

  const activeGroup = settings.rotationGroups.find((g) => g.id === settings.rotationGroupId);
  const videoLoop = !(settings.rotationEnabled && activeGroup?.trigger === "videoEnd");
  const transitionMs = settings.switchTransition === "cut" ? 0 : 420;
  const nativeFadeOpacity = normalizeWallpaperFadeOpacity(settings.wallpaperOpacity, 0) / 100;
  const scrimOpacity = normalizeWallpaperScrim(settings.scrim, 0.15);
  const isLightSurface =
    settings.themeMode === "light" || (settings.themeMode === "glass" && docIsLight);
  const nativeFadeColor = isLightSurface ? "#ffffff" : "#000000";

  // Extract shader user properties if present
  const propMap = new Map(resolvedProps.map((p) => [p.name, p.value]));
  const shaderSpeed = Number(propMap.get("speed") ?? 1) || 1;
  const shaderIntensity = Number(propMap.get("intensity") ?? 1) || 1;
  const shaderTint =
    typeof propMap.get("tint") === "string"
      ? weColorToHex(propMap.get("tint"), currentWallpaper.schemeColor || "#38bdf8")
      : currentWallpaper.schemeColor || "#38bdf8";
  const shaderParallax = propMap.get("parallax") !== false;

  const resolvedLiveUrl =
    settings.advancedEngineEnabled && resolveLiveRuntimeUrl
      ? resolveLiveRuntimeUrl(currentWallpaper, settings)
      : null;
  const liveRuntimeUrl =
    settings.advancedEngineEnabled && settings.sceneLive ? resolvedLiveUrl : null;
  const webRuntimeUrl = settings.advancedEngineEnabled
    ? resolvedLiveUrl || currentWallpaper.mediaUrl
    : null;
  const liveRuntimePaused = effectivePaused || softRenderPaused;

  const requestCurrentMediaRefresh = onRequestMediaRefresh
    ? (reason: string) => onRequestMediaRefresh(currentWallpaper, reason)
    : undefined;

  return (
    <div
      aria-hidden="true"
      data-pmx-wallpaper-stage="1"
      data-pmx-wallpaper-id={currentWallpaper.id}
      data-pmx-wallpaper-type={currentWallpaper.type}
      data-pmx-wallpaper-paused={effectivePaused ? "1" : "0"}
      data-pmx-wallpaper-occluded={occluded ? "1" : "0"}
      data-pmx-fps-cap={String(effectiveLiveFps)}
      data-pmx-live-fps={String(adaptiveLiveFps)}
      data-pmx-battery-paused={batteryPaused ? "1" : "0"}
      data-pmx-soft-render-paused={softRenderPaused ? "1" : "0"}
      className={className ? `pmx-wp-stage ${className}` : "pmx-wp-stage"}
    >
      <div className="pmx-wp-stage__viewport" style={viewportStyle}>
        {currentWallpaper.type === "image" && currentWallpaper.mediaUrl && (
          <ImageCrossfadeStage
            src={currentWallpaper.mediaUrl}
            slides={currentWallpaper.slides}
            slideIntervalMs={currentWallpaper.slideIntervalMs}
            paused={effectivePaused}
            showAmbient={showAmbientBackdrop}
            mediaStyle={mediaStyle}
            transitionMs={transitionMs}
            recoveryNonce={snap.mediaRecoveryNonce}
            {...(requestCurrentMediaRefresh
              ? { onRequestMediaRefresh: requestCurrentMediaRefresh }
              : {})}
          />
        )}

        {currentWallpaper.type === "video" && currentWallpaper.mediaUrl && (
          <VideoStage
            src={currentWallpaper.mediaUrl}
            poster={currentWallpaper.previewUrl}
            paused={effectivePaused}
            muted={!settings.videoAudioEnabled}
            volume={settings.videoVolume}
            playbackRate={settings.playbackRate}
            loop={videoLoop}
            showAmbient={showAmbientBackdrop}
            mediaStyle={mediaStyle}
            recoveryNonce={snap.mediaRecoveryNonce}
            {...(requestCurrentMediaRefresh
              ? { onRequestMediaRefresh: requestCurrentMediaRefresh }
              : {})}
            onEnded={() => store.handleVideoEnded()}
            onError={(msg) => store.setVideoError(msg)}
          />
        )}

        {currentWallpaper.type === "web" &&
          settings.advancedEngineEnabled &&
          webRuntimeUrl &&
          (liveBootReady ? (
            <WebWallpaperStage
              src={webRuntimeUrl}
              poster={currentWallpaper.previewUrl}
              userProps={resolvedProps}
              paused={liveRuntimePaused || !settings.sceneLive}
              fpsLimit={adaptiveLiveFps}
              muted={!settings.videoAudioEnabled}
              volume={settings.videoVolume}
              objectFit={settings.objectFit}
              mediaStyle={frameMediaStyle}
            />
          ) : currentWallpaper.previewUrl ? (
            <div className="pmx-wp-stage__slot" data-pmx-live-boot-deferred="1">
              <img
                src={currentWallpaper.previewUrl}
                alt=""
                aria-hidden="true"
                decoding="async"
                className="pmx-wp-stage__media pmx-wp-stage__poster"
                style={mediaStyle}
              />
            </div>
          ) : null)}

        {currentWallpaper.type === "scene" &&
          settings.advancedEngineEnabled &&
          (!liveBootReady ? (
            currentWallpaper.previewUrl ? (
              <div className="pmx-wp-stage__slot" data-pmx-live-boot-deferred="1">
                <img
                  src={currentWallpaper.previewUrl}
                  alt=""
                  aria-hidden="true"
                  decoding="async"
                  className="pmx-wp-stage__media pmx-wp-stage__poster"
                  style={mediaStyle}
                />
              </div>
            ) : null
          ) : currentWallpaper.source === "builtin" ? (
            <div className="pmx-wp-stage__slot" style={frameMediaStyle}>
              <WebWallGLStageCanvas
                sceneIndex={presetToSceneIndex(
                  currentWallpaper.builtinSceneId,
                  currentWallpaper.id,
                )}
                themeMode={settings.themeMode}
                paused={liveRuntimePaused || !settings.sceneLive}
                fpsLimit={adaptiveLiveFps}
                audioReactive={settings.audioReactive}
                audioEnergyRef={audioEnergyRef}
                speed={shaderSpeed}
                intensity={shaderIntensity}
                tintHex={shaderTint}
                parallaxEnabled={shaderParallax}
              />
            </div>
          ) : liveRuntimeUrl ? (
            <WebWallpaperStage
              src={liveRuntimeUrl}
              poster={currentWallpaper.previewUrl}
              userProps={resolvedProps}
              paused={liveRuntimePaused}
              fpsLimit={adaptiveLiveFps}
              muted={!settings.videoAudioEnabled}
              volume={settings.videoVolume}
              objectFit={settings.objectFit}
              mediaStyle={frameMediaStyle}
            />
          ) : (
            <SteamSceneFallback
              wallpaper={currentWallpaper}
              themeMode={settings.themeMode}
              paused={liveRuntimePaused || !settings.sceneLive}
              fpsLimit={adaptiveLiveFps}
              audioReactive={settings.audioReactive}
              audioEnergy={effectiveAudioEnergy}
              objectFit={settings.objectFit}
              layerPositionX={settings.layerPositionX}
              layerPositionY={settings.layerPositionY}
              showAmbient={showAmbientBackdrop}
              mediaStyle={mediaStyle}
              recoveryNonce={snap.mediaRecoveryNonce}
              {...(requestCurrentMediaRefresh
                ? { onRequestMediaRefresh: requestCurrentMediaRefresh }
                : {})}
            />
          ))}
      </div>

      {nativeFadeOpacity > 0 && (
        <div
          className="pmx-wp-stage__fade"
          style={{ backgroundColor: nativeFadeColor, opacity: nativeFadeOpacity }}
        />
      )}

      {scrimOpacity > 0 && (
        <div className="pmx-wp-stage__scrim" style={{ opacity: scrimOpacity }} />
      )}
    </div>
  );
}
