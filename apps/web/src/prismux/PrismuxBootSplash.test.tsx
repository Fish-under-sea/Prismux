// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { startBootSplash } from "./boot/startBootSplash";
import { GTProvider, getTranslationsSnapshot, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { SUPPORTED_LOCALES } from "../i18n/locales";
import { setActiveLocale } from "../i18n/messages";
import {
  dismissPrismuxBootSplash,
  installPrismuxBootSplashLifecycle,
  mountPrismuxBootStage,
  PRISMUX_BOOT_AGENTS,
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  PRISMUX_BOOT_FS_SRC,
  PRISMUX_BOOT_LETTER_DELAYS_SEC,
  PRISMUX_BOOT_PRISM_X,
  PRISMUX_BOOT_PRISM_Y,
  PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS,
  PRISMUX_BOOT_SPLASH_FADE_MS,
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_LETTERS,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PRISMUX_BOOT_SPLASH_MAX_DPR,
  PRISMUX_BOOT_SPLASH_MAX_DT_MS,
  PRISMUX_BOOT_SPLASH_MIN_DURATION_MS,
  PRISMUX_BOOT_SPLASH_SUBTITLE,
  PRISMUX_BOOT_SPLASH_WARMUP_MAX_MS,
  PrismuxBootSplashView,
  PrismuxLogoCubeSpinner,
  PrismuxPrismLoader,
  readCinematicBootSplashPreference,
  readSkipBootSplashPreference,
  resolveBootAgentSrc,
  resolveBootSplashSkipHint,
  resolvePrismuxLogoSrc,
  showPrismuxBootSplashPreview,
} from "./PrismuxBootSplash";
import { getPrismuxSignatureGeometry } from "./boot/signatureGeometry";

function stubDrawingPaths() {
  vi.stubGlobal(
    "Path2D",
    class {
      addPath() {}
      moveTo() {}
      lineTo() {}
      quadraticCurveTo() {}
      closePath() {}
    },
  );
  vi.stubGlobal(
    "DOMMatrix",
    class {
      translate() {
        return this;
      }
      scale() {
        return this;
      }
    },
  );
}

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const WEB_ROOT = NodePath.resolve(__dirname, "../..");

function createMockDomEnvironment(options?: {
  readonly protocol?: string;
  readonly webgl2Supported?: boolean;
  readonly reducedMotion?: boolean;
}) {
  const nodesById = new Map<string, MockElement>();
  const windowListeners = new Map<string, Set<unknown>>();
  let rafCounter = 0;
  const activeRafIds = new Set<number>();

  class MockClassList {
    private readonly classes = new Set<string>();
    add(...names: string[]) {
      for (const name of names) this.classes.add(name);
    }
    remove(name: string) {
      this.classes.delete(name);
    }
    toggle(name: string, force?: boolean) {
      if (force === undefined) {
        if (this.classes.has(name)) this.classes.delete(name);
        else this.classes.add(name);
      } else if (force) {
        this.classes.add(name);
      } else {
        this.classes.delete(name);
      }
    }
    contains(name: string) {
      return this.classes.has(name);
    }
  }

  const webglSpy = {
    getContextCalls: vi.fn(),
    loseContext: vi.fn(),
    deleteProgram: vi.fn(),
    deleteShader: vi.fn(),
    deleteVertexArray: vi.fn(),
    drawArrays: vi.fn(),
    uniform1f: vi.fn(),
    uniform3fv: vi.fn(),
  };
  const canvas2dSpy = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    scale: () => {},
    clip: () => {},
    rect: () => {},
    roundRect: () => {},
    createImageData: () => ({ data: new Uint8ClampedArray(4) }),
    putImageData: () => {},
    createPattern: () => null,
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: vi.fn() }),
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
  };

  class MockElement {
    id = "";
    className = "";
    innerHTML = "";
    textContent = "";
    width = 0;
    height = 0;
    style: Record<string, unknown> & { setProperty: (k: string, v: string) => void } =
      Object.assign({} as Record<string, unknown>, { setProperty: vi.fn() });
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    classList = new MockClassList();
    children: MockElement[] = [];
    removed = false;
    listeners = new Map<string, Set<unknown>>();

    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
      if (name === "src") {
        this.attributes.set("src", value);
      }
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    cloneNode() {
      return new MockElement();
    }
    contains(node: MockElement) {
      return node === this || this.children.includes(node);
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null;
    }
    addEventListener(type: string, fn: unknown) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: unknown) {
      this.listeners.get(type)?.delete(fn);
    }
    appendChild(child: MockElement) {
      this.children.push(child);
      if (child.id) nodesById.set(child.id, child);
      return child;
    }
    prepend(child: MockElement) {
      this.children.unshift(child);
      if (child.id) nodesById.set(child.id, child);
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
    }
    remove() {
      this.removed = true;
      if (this.id && nodesById.get(this.id) === this) {
        nodesById.delete(this.id);
      }
      const idx = body.children.indexOf(this);
      if (idx >= 0) body.children.splice(idx, 1);
    }
    querySelector(selector: string): MockElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    querySelectorAll(selector: string): MockElement[] {
      if (selector === "#pmx-gl-canvas") return [glCanvas];
      if (selector === "#pmx-fg-canvas") return [fgCanvas];
      if (selector.includes("pmx-brand-lockup")) return [brandLockup];
      if (selector === ".pmx-agents-stage") return [agentsStageEl];
      if (selector === ".pmx-boot-skip-dock") return [skipDockEl];
      if (selector === '[data-pmx-prism-loader="true"]') return [prismLoaderEl];
      if (selector === '[data-pmx-boot-backdrop="true"]') return [backdropEl];
      if (selector === '[data-pmx-boot-art="true"]') return [artEl];
      if (selector === '[data-pmx-boot-cube-corner="true"]') return [cubeCornerEl];
      if (selector === '[data-pmx-boot-subtitle="true"]') return [subtitleEl];
      if (selector === '[data-pmx-boot-skip-hint="true"]') return [skipHintEl];
      if (selector === '[data-pmx-logo-cube="true"]') return [cubeEl];
      if (selector === ".pmx-agent") return agentEls;
      if (selector === "img") return imgEls;
      return [];
    }
    getContext(kind: string) {
      if (kind === "webgl2") {
        webglSpy.getContextCalls();
        if (options?.webgl2Supported === false) return null;
        return {
          VERTEX_SHADER: 1,
          FRAGMENT_SHADER: 2,
          COMPILE_STATUS: 3,
          LINK_STATUS: 4,
          TRIANGLE_STRIP: 5,
          createShader: () => ({}),
          shaderSource: vi.fn(),
          compileShader: vi.fn(),
          getShaderParameter: () => true,
          deleteShader: webglSpy.deleteShader,
          createProgram: () => ({}),
          attachShader: vi.fn(),
          linkProgram: vi.fn(),
          getProgramParameter: () => true,
          deleteProgram: webglSpy.deleteProgram,
          createVertexArray: () => ({}),
          bindVertexArray: vi.fn(),
          deleteVertexArray: webglSpy.deleteVertexArray,
          getUniformLocation: (_prog: unknown, name: string) => name,
          viewport: vi.fn(),
          useProgram: vi.fn(),
          uniform2f: vi.fn(),
          uniform1f: webglSpy.uniform1f,
          uniform4fv: vi.fn(),
          uniform3fv: webglSpy.uniform3fv,
          drawArrays: webglSpy.drawArrays,
          getExtension: (name: string) =>
            name === "WEBGL_lose_context" ? { loseContext: webglSpy.loseContext } : null,
        };
      }
      if (kind === "2d")
        return {
          ...canvas2dSpy,
          canvas: {
            width: this.width,
            height: this.height,
            ownerDocument: { createElement: () => new MockElement() },
          },
        };
      return null;
    }
  }

  const body = new MockElement();
  const glCanvas = new MockElement();
  glCanvas.id = "pmx-gl-canvas";
  const fgCanvas = new MockElement();
  fgCanvas.id = "pmx-fg-canvas";
  const brandLockup = new MockElement();
  brandLockup.id = "pmx-brand-lockup";
  const agentsStageEl = new MockElement();
  const skipDockEl = new MockElement();
  const prismLoaderEl = new MockElement();
  const backdropEl = new MockElement();
  const artEl = new MockElement();
  const cubeCornerEl = new MockElement();
  const subtitleEl = new MockElement();
  subtitleEl.textContent = PRISMUX_BOOT_SPLASH_SUBTITLE;
  const skipHintEl = new MockElement();
  skipHintEl.textContent = "Click or press Esc to skip";
  const cubeEl = new MockElement();
  const agentEls = PRISMUX_BOOT_AGENTS.map((ag) => {
    const el = new MockElement();
    el.dataset.agentId = ag.id;
    el.dataset.depth = String(ag.depth);
    return el;
  });
  const logoImg = new MockElement();
  logoImg.setAttribute("src", "/prismux-logo.png");
  const agentImgs = PRISMUX_BOOT_AGENTS.map((ag) => {
    const img = new MockElement();
    img.setAttribute("src", `/boot-agents/${ag.id}.webp`);
    return img;
  });
  const imgEls = [logoImg, ...agentImgs];

  const docElement = new MockElement();
  docElement.classList.add("dark");

  const registerElementIds = (el: MockElement) => {
    if (el.id) nodesById.set(el.id, el);
  };

  nodesById.set("pmx-gl-canvas", glCanvas);
  nodesById.set("pmx-fg-canvas", fgCanvas);
  nodesById.set("pmx-brand-lockup", brandLockup);

  const docListeners = new Map<string, Set<unknown>>();
  const doc = {
    visibilityState: "visible",
    addEventListener: (type: string, fn: unknown) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: unknown) => docListeners.get(type)?.delete(fn),
    elementsFromPoint: (): MockElement[] => [],
    body,
    documentElement: docElement,
    createElement: () => new MockElement(),
    createElementNS: () => new MockElement(),
    getElementById: (id: string) => nodesById.get(id) ?? null,
    querySelector: (selector: string) => {
      if (selector.includes("data-pmx-boot-subtitle")) {
        return nodesById.has(PRISMUX_BOOT_SPLASH_ID) ? subtitleEl : null;
      }
      return null;
    },
    querySelectorAll: (_selector: string): MockElement[] => [],
  };

  const storageMap = new Map<string, string>();
  const localStorageMock = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, val: string) => {
      storageMap.set(key, String(val));
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
  };

  const activeRafTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const win: {
    innerWidth: number;
    innerHeight: number;
    devicePixelRatio: number;
    location: { protocol: string };
    localStorage: typeof localStorageMock;
    desktopBridge?: { getSystemLocale: () => string };
    __pmxCinematicBootSplash?: boolean;
    __pmxSkipBootSplash?: boolean;
    __pmxBootSplashStartedAt?: number;
    __pmxBootSplashDispose?: () => void;
    __prismuxShowBootSplash?: (durationMs?: number, mode?: "cinematic" | "minimal") => () => void;
    matchMedia: (query?: string) => {
      matches: boolean;
      addEventListener: ReturnType<typeof vi.fn>;
      removeEventListener: ReturnType<typeof vi.fn>;
    };
    requestAnimationFrame: (cb: (t: number) => void) => number;
    cancelAnimationFrame: (id: number) => void;
    addEventListener: (type: string, fn: unknown) => void;
    removeEventListener: (type: string, fn: unknown) => void;
  } = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    location: { protocol: options?.protocol ?? "http:" },
    localStorage: localStorageMock,
    matchMedia: (query?: string) => ({
      matches:
        Boolean(options?.reducedMotion) && (!query || query.includes("prefers-reduced-motion")),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
    requestAnimationFrame: (cb: (t: number) => void) => {
      rafCounter += 1;
      const id = rafCounter;
      activeRafIds.add(id);
      const timer = setTimeout(() => {
        activeRafTimers.delete(id);
        activeRafIds.delete(id);
        cb(id * 16);
      }, 16);
      activeRafTimers.set(id, timer);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      activeRafIds.delete(id);
      const timer = activeRafTimers.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
        activeRafTimers.delete(id);
      }
    },
    addEventListener: (type: string, fn: unknown) => {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: unknown) => {
      windowListeners.get(type)?.delete(fn);
    },
  };

  return {
    doc,
    body,
    nodesById,
    win,
    localStorageMock,
    storageMap,
    glCanvas,
    fgCanvas,
    brandLockup,
    agentsStageEl,
    skipDockEl,
    prismLoaderEl,
    backdropEl,
    artEl,
    docListeners,
    cubeCornerEl,
    subtitleEl,
    skipHintEl,
    cubeEl,
    imgEls,
    agentImgs,
    webglSpy,
    canvas2dSpy,
    windowListeners,
    activeRafIds,
    MockElement,
    registerElementIds,
  };
}

function mountColdSplash(globals: Record<string, unknown>) {
  vi.unstubAllGlobals();
  for (const name of [
    "window",
    "document",
    "navigator",
    "Intl",
    "performance",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "HTMLImageElement",
    "Element",
    "MutationObserver",
  ]) {
    vi.stubGlobal(name, globals[name]);
  }
  startBootSplash();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setActiveLocale("en");
});

describe("PrismuxBootSplash V4.2 composition, i18n, MIT attribution & lifecycle", () => {
  it.each(["weave", "ink", "pixel"])(
    "冷启动与预览使用同一极简样式 %s，关闭后不挂载也可单次预览",
    async (style) => {
      vi.useFakeTimers();
      const env = createMockDomEnvironment();
      const mount = (bootSplashEnabled: boolean) => {
        const host = new env.MockElement();
        host.id = PRISMUX_BOOT_SPLASH_ID;
        env.body.appendChild(host);
        env.storageMap.set(
          "prismux.appearance.v1",
          JSON.stringify({ bootSplashStyle: style, bootSplashEnabled }),
        );
        mountColdSplash({
          window: env.win,
          document: env.doc,
          navigator: { languages: ["zh-CN"], language: "zh-CN" },
          Intl,
          performance: { now: () => 50 },
          requestAnimationFrame: env.win.requestAnimationFrame,
          cancelAnimationFrame: env.win.cancelAnimationFrame,
        });
        return host;
      };
      const splash = mount(true);
      expect(splash.dataset.bootSplashStyle).toBe(style);
      expect(splash.innerHTML).toContain('data-pmx-boot-art="true"');
      expect(splash.innerHTML).not.toContain("boot-agents/");
      expect(splash.innerHTML).not.toContain("pmx-boot-cube");
      await dismissPrismuxBootSplash({ immediate: true });
      const disabled = mount(false);
      expect(disabled.removed).toBe(true);
      expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
      expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
      expect(env.windowListeners.get("keydown")?.size ?? 0).toBe(0);
      expect(env.activeRafIds.size).toBe(0);
      const stop = showPrismuxBootSplashPreview();
      expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)?.dataset.bootSplashStyle).toBe(style);
      stop();
      expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
      expect(JSON.parse(env.storageMap.get("prismux.appearance.v1")!)).toEqual({
        bootSplashStyle: style,
        bootSplashEnabled: false,
      });
    },
  );

  it("preserves both dexter-st and AqFox MIT copyright headers across index.html, css, and tsx", () => {
    const files = [
      NodePath.join(WEB_ROOT, "index.html"),
      NodePath.join(__dirname, "prismux-boot-splash.css"),
      NodePath.join(__dirname, "PrismuxBootSplash.tsx"),
      ...["splashModel", "splashOverlay", "cinematicStage"].map((name) =>
        NodePath.join(__dirname, "boot", name + ".ts"),
      ),
    ];
    for (const filePath of files) {
      const content = NodeFS.readFileSync(filePath, "utf8");
      expect(content, `${NodePath.basename(filePath)} missing dexter-st attribution`).toContain(
        "From Uiverse.io by dexter-st - https://uiverse.io/dexter-st/wicked-elephant-4",
      );
      expect(content, `${NodePath.basename(filePath)} missing dexter-st MIT line`).toContain(
        "MIT License, Copyright (c) dexter-st",
      );
      expect(content, `${NodePath.basename(filePath)} missing AqFox attribution`).toContain(
        "From Uiverse.io by AqFox - https://uiverse.io/AqFox/young-dragon-29",
      );
      expect(content, `${NodePath.basename(filePath)} missing AqFox MIT line`).toContain(
        "MIT License, Copyright (c) AqFox (Aquilix)",
      );
    }
  });

  it("removes .pmx-brand-chip, enlarges .pmx-agent, and keeps bottom-right 44px #004dff 3D cube unchanged", () => {
    const css = NodeFS.readFileSync(NodePath.join(__dirname, "prismux-boot-splash.css"), "utf8");
    const html = NodeFS.readFileSync(NodePath.join(WEB_ROOT, "index.html"), "utf8");
    const tsx = NodeFS.readFileSync(NodePath.join(__dirname, "PrismuxBootSplash.tsx"), "utf8");

    expect(css).not.toContain("pmx-brand-chip");
    expect(html).not.toContain("pmx-brand-chip");
    expect(tsx).not.toContain("pmx-brand-chip");
    expect(html).not.toContain("8·Agent");
    expect(tsx).not.toContain("8·Agent");

    expect(html).not.toContain("pmx-boot-splash-style");
    {
      const stylesheet = css;
      expect(stylesheet).toContain("height: clamp(238px, 35.5vh, 415px);");
      expect(stylesheet).toContain("width: clamp(220px, 33vh, 385px);");
      expect(stylesheet).toContain("right: 40px;");
      expect(stylesheet).toContain("bottom: 36px;");
      expect(stylesheet).toContain("--pmx-cube-size: 44px;");
      expect(stylesheet).toContain("border: 2px solid #004dff;");
      expect(stylesheet).toContain("background-color: rgba(0, 77, 255, 0.2);");
      expect(stylesheet).toContain("rotate(45deg) rotateX(-385deg) rotateY(385deg)");
      expect(stylesheet).toContain("@media (prefers-reduced-motion: reduce)");
    }

    expect(css).toContain("-webkit-mask: repeating-linear-gradient");
    expect(css).toContain("mask: repeating-linear-gradient");
  });

  it("keeps V4.2 volumetric prism WebGL2 shader guards and zero-overlap Celestial Crescent coordinates on 1280x800 and 1920x1080", () => {
    expect(PRISMUX_BOOT_FS_SRC).toContain("sdEqTri2D");
    expect(PRISMUX_BOOT_FS_SRC).toContain("if (fwd <= -0.004) continue;");
    expect(PRISMUX_BOOT_AGENTS).toHaveLength(8);
    expect(PRISMUX_BOOT_AGENTS.map((a) => a.id)).toEqual([
      "glm",
      "claude",
      "grok",
      "gpt",
      "deepseek",
      "qwen",
      "gemini",
      "kimi",
    ]);

    for (const [vw, vh] of [
      [1280, 800],
      [1920, 1080],
    ] as const) {
      const asp = vw / vh;
      const baseH = Math.min(415, Math.max(238, 0.355 * vh));
      const baseW = Math.min(385, Math.max(220, 0.33 * vh));
      const dispX = PRISMUX_BOOT_PRISM_X + 0.068 / asp;
      const dispY = PRISMUX_BOOT_PRISM_Y - 0.004;

      const rects = PRISMUX_BOOT_AGENTS.map((agent, i) => {
        const h = baseH * agent.scale;
        const w = Math.min(baseW * agent.scale, h * (agent.width / agent.height));
        const cx = (agent.x / 100) * vw;
        const cy = (agent.y / 100) * vh;
        const facetY = dispY + (i / 7 - 0.5) * 0.072;
        const angle = Math.atan2(agent.y / 100 - facetY, (agent.x / 100 - dispX) * asp);
        return {
          id: agent.id,
          left: cx - w / 2,
          right: cx + w / 2,
          top: cy - h / 2,
          bottom: cy + h / 2,
          angle,
        };
      });

      for (let i = 0; i < rects.length - 1; i++) {
        expect(rects[i + 1]!.angle).toBeGreaterThan(rects[i]!.angle);
      }

      const cubeZoneLeft = vw - 120;
      const cubeZoneTop = vh - 116;
      for (const rect of rects) {
        expect(rect.top).toBeGreaterThanOrEqual(0);
        expect(rect.bottom).toBeLessThanOrEqual(vh);
        expect(rect.right).toBeLessThanOrEqual(vw);
        // Clear of upper-left Prismux brand lockup and bottom-right 44px cube
        expect(rect.left > vw * 0.35 || rect.top > vh * 0.16).toBe(true);
        expect(rect.right < cubeZoneLeft || rect.bottom < cubeZoneTop).toBe(true);
      }

      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!;
          const b = rects[j]!;
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          expect(overlapX > 0 && overlapY > 0, `${a.id} overlaps ${b.id} at ${vw}x${vh}`).toBe(
            false,
          );
        }
      }
    }
  });

  it("resolves logo and boot-agent sprite paths for http: and file: protocols", () => {
    vi.stubGlobal("window", { location: { protocol: "https:" } });
    expect(resolvePrismuxLogoSrc()).toBe("/prismux-logo.png");
    expect(resolveBootAgentSrc("deepseek")).toBe("/boot-agents/deepseek.webp");

    vi.stubGlobal("window", { location: { protocol: "file:" } });
    expect(resolvePrismuxLogoSrc()).toBe("./prismux-logo.png");
    expect(resolveBootAgentSrc("deepseek")).toBe("./boot-agents/deepseek.webp");
  });

  it("keeps PrismuxPrismLoader and PrismuxLogoCubeSpinner backward-compatible exports", () => {
    const loaderHtml = renderToStaticMarkup(<PrismuxPrismLoader />);
    expect(loaderHtml).toContain('data-pmx-prism-loader="true"');
    expect(loaderHtml).toContain('data-pmx-loader-beam="true"');
    expect(loaderHtml).not.toContain("<img");
    const letterMatches = [...loaderHtml.matchAll(/data-pmx-loader-letter="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(letterMatches).toEqual([...PRISMUX_BOOT_SPLASH_LETTERS]);
    for (const delay of PRISMUX_BOOT_LETTER_DELAYS_SEC) {
      expect(loaderHtml).toContain(`animation-delay:${delay}s`);
    }

    const cubeHtml = renderToStaticMarkup(<PrismuxLogoCubeSpinner logoSrc="/prismux-logo.png" />);
    expect(cubeHtml).toContain('data-pmx-logo-cube="true"');
    expect(cubeHtml).toContain("--pmx-cube-size:44px");
    const faceMatches = [...cubeHtml.matchAll(/data-pmx-cube-face="(\d+)"/g)].map((m) =>
      Number(m[1]),
    );
    expect(faceMatches).toEqual([...PRISMUX_BOOT_CUBE_FACE_INDICES]);
  });

  it("renders V4.2 PrismuxBootSplashView with useGT() subtitle and untranslated Prismux wordmark", async () => {
    await initializeGT({
      defaultLocale: "en",
      locales: ["en", "zh"],
      loadTranslations: async (locale) =>
        locale === "zh"
          ? {
              "79ccb2115aa3b4b4": "Prismux 正在加载",
              aea4cb3b64c17881: "Prismux 加载立方体",
            }
          : {},
      cacheExpiryTime: null,
    });
    const zhSnap = await getTranslationsSnapshot("zh");

    const enHtml = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <PrismuxBootSplashView mode="cinematic" />
      </GTProvider>,
    );
    expect(enHtml).toContain('data-pmx-boot-splash="true"');
    expect(enHtml).toContain('id="pmx-gl-canvas"');
    expect(enHtml).toContain('id="pmx-fg-canvas"');
    expect(enHtml).toContain('<h1 class="pmx-brand-wordmark">Prismux</h1>');
    expect(enHtml).not.toContain('data-pmx-boot-subtitle="true"');
    expect(enHtml).not.toContain("pmx-brand-sub");
    expect(enHtml).toContain('aria-label="Prismux loading"');
    expect(enHtml).toContain('data-pmx-boot-skip-dock="true"');
    expect(enHtml).toContain('data-pmx-boot-progress-fill="true"');
    expect(enHtml).toContain("Click or press Esc to skip");
    expect(enHtml).toContain('data-pmx-boot-cube-corner="true"');
    expect(enHtml).toContain('data-pmx-logo-cube="true"');
    expect(enHtml).not.toContain("pmx-brand-chip");
    for (const agent of PRISMUX_BOOT_AGENTS) {
      expect(enHtml).toContain(`data-agent-id="${agent.id}"`);
      expect(enHtml).toContain(`/boot-agents/${agent.id}.webp`);
    }

    const zhHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={zhSnap}>
        <PrismuxBootSplashView mode="cinematic" />
      </GTProvider>,
    );
    expect(zhHtml).toContain('<h1 class="pmx-brand-wordmark">Prismux</h1>');
    expect(zhHtml).not.toContain('data-pmx-boot-subtitle="true"');
    expect(zhHtml).toContain('aria-label="Prismux 正在加载"');
    expect(zhHtml).toContain("点击或按 Esc 跳过");
    expect(resolveBootSplashSkipHint("zh")).toBe("点击或按 Esc 跳过");
    expect(resolveBootSplashSkipHint("en")).toBe("Click or press Esc to skip");

    // 极简模式按需绘制，不引入电影模式的角色和立方体。
    const defaultMinimalHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={zhSnap}>
        <PrismuxBootSplashView />
      </GTProvider>,
    );
    expect(defaultMinimalHtml).toContain('data-splash-mode="minimal"');
    expect(defaultMinimalHtml).toContain('data-boot-splash-style="weave"');
    expect(defaultMinimalHtml).toContain('data-pmx-boot-art="true"');
    expect(defaultMinimalHtml).toContain('data-pmx-boot-backdrop="true"');
    expect(defaultMinimalHtml).not.toContain('data-pmx-logo-cube="true"');
    expect(defaultMinimalHtml).not.toContain('id="pmx-gl-canvas"');
    expect(defaultMinimalHtml).not.toContain("/boot-agents/");
  });

  it("按所选模式构造开屏，保留全部语言和 file 协议下的相对资源地址", () => {
    const html = NodeFS.readFileSync(NodePath.join(WEB_ROOT, "index.html"), "utf8");
    expect(html).toContain('id="pmx-boot-splash"');
    expect(html).not.toContain("pmx-gl-canvas");
    expect(html).not.toContain("boot-agents/");
    expect(html).not.toContain("data:image/webp;base64");
    expect(html).not.toContain("pmx-boot-cube-face");
    expect(Buffer.byteLength(html)).toBeLessThan(24 * 1024);
    const bootScript = NodeFS.readFileSync(
      NodePath.join(__dirname, "boot/startBootSplash.ts"),
      "utf8",
    );
    for (const locale of SUPPORTED_LOCALES) {
      expect(bootScript).toMatch(new RegExp(`["']?${locale}["']?\\s*:`));
    }
    expect(bootScript).toContain("prismux:boot-locale");
    expect(bootScript).toContain("prismux:client-settings:v1");
    expect(bootScript).toContain("Prismux 正在加载");

    const runBootScript = (opts: {
      bootLocale?: string;
      clientSettings?: Record<string, unknown>;
      desktopLocale?: string;
      navigatorLanguages?: string[];
      timeZone?: string;
      protocol?: string;
    }) => {
      const env = createMockDomEnvironment({
        protocol: opts.protocol ?? "http:",
        webgl2Supported: false,
      });
      const splash = new env.MockElement();
      splash.id = PRISMUX_BOOT_SPLASH_ID;
      env.body.appendChild(splash);
      if (opts.bootLocale) {
        env.storageMap.set("prismux:boot-locale", opts.bootLocale);
      }
      if (opts.clientSettings) {
        env.storageMap.set("prismux:client-settings:v1", JSON.stringify(opts.clientSettings));
      }
      if (opts.desktopLocale !== undefined) {
        const desktopLocale = opts.desktopLocale;
        env.win.desktopBridge = { getSystemLocale: () => desktopLocale };
      }
      const origDateTimeFormat = Intl.DateTimeFormat;
      const sandbox = {
        window: env.win,
        document: env.doc,
        navigator: {
          languages: opts.navigatorLanguages ?? ["en-US"],
          language: opts.navigatorLanguages?.[0] ?? "en-US",
        },
        Intl: {
          DateTimeFormat: () => ({
            resolvedOptions: () => ({ timeZone: opts.timeZone ?? "UTC" }),
          }),
        },
        performance: { now: () => 50 },
        requestAnimationFrame: env.win.requestAnimationFrame,
        cancelAnimationFrame: env.win.cancelAnimationFrame,
        HTMLImageElement: env.MockElement,
        Element: env.MockElement,
        MutationObserver: undefined,
        Float32Array,
        Math,
      };
      void origDateTimeFormat;
      mountColdSplash(sandbox);
      return env;
    };

    // 1. Persisted prismux:boot-locale takes priority
    const env1 = runBootScript({ bootLocale: "zh", navigatorLanguages: ["en-US"] });
    expect(env1.nodesById.get(PRISMUX_BOOT_SPLASH_ID)?.getAttribute("aria-label")).toBe(
      "Prismux 正在加载",
    );
    env1.win.__pmxBootSplashDispose?.();

    // 2. Fallback to prismux:client-settings:v1.language
    const env2 = runBootScript({
      clientSettings: { language: "zh" },
      navigatorLanguages: ["en-US"],
    });
    expect(env2.nodesById.get(PRISMUX_BOOT_SPLASH_ID)?.getAttribute("aria-label")).toBe(
      "Prismux 正在加载",
    );
    env2.win.__pmxBootSplashDispose?.();

    // 3. Fallback when "system" -> timezone / desktopBridge / navigator.languages
    const env3 = runBootScript({
      clientSettings: { language: "system" },
      navigatorLanguages: ["en-US"],
      timeZone: "Asia/Shanghai",
    });
    expect(env3.nodesById.get(PRISMUX_BOOT_SPLASH_ID)?.getAttribute("aria-label")).toBe(
      "Prismux 正在加载",
    );
    env3.win.__pmxBootSplashDispose?.();

    const env4 = runBootScript({
      navigatorLanguages: ["en-US"],
      desktopLocale: "ja-JP",
      timeZone: "America/New_York",
      protocol: "file:",
    });
    expect(env4.nodesById.get(PRISMUX_BOOT_SPLASH_ID)?.getAttribute("aria-label")).toBe(
      "Prismux を読み込み中",
    );
    expect(env4.nodesById.get(PRISMUX_BOOT_SPLASH_ID)?.innerHTML).not.toContain(
      'src="./prismux-logo.png"',
    );
    // 仅星河模式加载角色和立方体图片。
    env4.win.__pmxBootSplashDispose?.();

    const env4Cinematic = createMockDomEnvironment({
      protocol: "file:",
      webgl2Supported: false,
    });
    const cinSplash = new env4Cinematic.MockElement();
    cinSplash.id = PRISMUX_BOOT_SPLASH_ID;
    env4Cinematic.body.appendChild(cinSplash);
    env4Cinematic.storageMap.set(
      "prismux.appearance.v1",
      JSON.stringify({ enableCinematicBootSplash: true }),
    );
    mountColdSplash({
      window: env4Cinematic.win,
      document: env4Cinematic.doc,
      navigator: { languages: ["en-US"], language: "en-US" },
      Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: "UTC" }) }) },
      performance: { now: () => 50 },
      requestAnimationFrame: env4Cinematic.win.requestAnimationFrame,
      cancelAnimationFrame: env4Cinematic.win.cancelAnimationFrame,
      HTMLImageElement: env4Cinematic.MockElement,
      Element: env4Cinematic.MockElement,
      MutationObserver: undefined,
      Float32Array,
      Uint8Array,
      Math,
    });
    expect(cinSplash.innerHTML).toContain('src="./prismux-logo.png"');
    expect(cinSplash.innerHTML).toContain('id="pmx-gl-canvas"');
    expect(cinSplash.innerHTML).toContain('id="pmx-fg-canvas"');
    expect(cinSplash.innerHTML).toContain('<h1 class="pmx-brand-wordmark">Prismux</h1>');
    expect(cinSplash.innerHTML).not.toContain('data-pmx-boot-subtitle="true"');
    expect(cinSplash.innerHTML).toContain("pmx-boot-cube-corner");
    expect((cinSplash.innerHTML.match(/data-pmx-cube-face="/g) ?? []).length).toBe(6);
    for (const agent of PRISMUX_BOOT_AGENTS) {
      expect(cinSplash.innerHTML).toContain(`src="./boot-agents/${agent.id}.webp"`);
    }
    env4Cinematic.win.__pmxBootSplashDispose?.();
  });

  it.each(["minimal", "cinematic"])("跳过 %s 后 React 接管期间不重播或重复广播", async (mode) => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment({ webgl2Supported: false });
    const splash = new env.MockElement();
    splash.id = PRISMUX_BOOT_SPLASH_ID;
    env.body.appendChild(splash);
    env.storageMap.set(
      "prismux.appearance.v1",
      JSON.stringify({ enableCinematicBootSplash: mode === "cinematic" }),
    );
    const complete = vi.fn();
    mountColdSplash({
      window: Object.assign(env.win, {
        dispatchEvent: (event: Event) => {
          if (event.type === "prismux:boot-splash-complete") complete();
          return true;
        },
      }),
      document: env.doc,
      navigator: { languages: ["zh-CN"], language: "zh-CN" },
      Intl,
      performance: { now: () => 50 },
      requestAnimationFrame: env.win.requestAnimationFrame,
      cancelAnimationFrame: env.win.cancelAnimationFrame,
      HTMLImageElement: env.MockElement,
      Element: env.MockElement,
    });
    const press = (keyCode: number) => {
      for (const handler of env.windowListeners.get("keydown") ?? []) {
        (handler as (e: Partial<KeyboardEvent>) => void)({ key: "Escape", keyCode });
      }
    };
    press(229);
    expect(splash.classList.contains("pmx-boot-splash-skipping")).toBe(false);
    if (mode === "minimal") press(27);
    else for (const handler of splash.listeners.get("click") ?? []) (handler as () => void)();
    expect(splash.classList.contains("pmx-boot-splash-skipping")).toBe(true);
    installPrismuxBootSplashLifecycle();
    await vi.advanceTimersByTimeAsync(35);
    expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
    await vi.advanceTimersByTimeAsync(PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS);
    expect(splash.removed).toBe(true);
    await vi.advanceTimersByTimeAsync(PRISMUX_BOOT_SPLASH_MIN_DURATION_MS);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(env.activeRafIds.size).toBe(0);
    expect(env.windowListeners.get("keydown")?.size ?? 0).toBe(0);
  });

  it("enforces 5000ms 4-act choreography, 600ms soft fade-out (4.4s->5.0s), Canvas 2D fallback, and zero-leak cleanup on dismissal", async () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment({ webgl2Supported: false });
    let now = 100;
    vi.stubGlobal("document", env.doc);
    vi.stubGlobal("window", env.win);
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("HTMLImageElement", env.MockElement);
    vi.stubGlobal("Element", env.MockElement);

    expect(PRISMUX_BOOT_SPLASH_MIN_DURATION_MS).toBe(5000);
    expect(PRISMUX_BOOT_SPLASH_DEFAULT_PREVIEW_MS).toBe(5000);
    expect(PRISMUX_BOOT_SPLASH_FADE_MS).toBe(600);
    expect(PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS).toBe(180);

    // Seed cold-start cinematic splash and test dispose hook cleanup
    const coldDisposeSpy = vi.fn();
    env.win.__pmxBootSplashDispose = coldDisposeSpy;
    env.win.__pmxBootSplashStartedAt = 0;
    env.win.__pmxCinematicBootSplash = true;
    const initialSplash = new env.MockElement();
    initialSplash.id = PRISMUX_BOOT_SPLASH_ID;
    initialSplash.dataset.splashMode = "cinematic";
    env.body.appendChild(initialSplash);

    installPrismuxBootSplashLifecycle();
    expect(typeof env.win.__prismuxShowBootSplash).toBe("function");
    // Flush the lifecycle's initial rAF callback so dismissPrismuxBootSplash schedules its timer.
    vi.advanceTimersByTime(16);

    // Total 5000ms with 600ms fade -> fade begins at 4400ms (started at 0, scheduled at 100 -> 4300ms remaining)
    const fadeStartMs = PRISMUX_BOOT_SPLASH_MIN_DURATION_MS - PRISMUX_BOOT_SPLASH_FADE_MS;
    vi.advanceTimersByTime(fadeStartMs - 150);
    expect(initialSplash.classList.contains("pmx-boot-splash-leaving")).toBe(false);
    expect(env.nodesById.has(PRISMUX_BOOT_SPLASH_ID)).toBe(true);

    // Leaving starts at 4400ms
    vi.advanceTimersByTime(150);
    expect(initialSplash.classList.contains("pmx-boot-splash-leaving")).toBe(true);
    expect(initialSplash.dataset.pmxBootSplashState).toBe("leaving");

    // Removed after 600ms fade (5000ms total) and cold-start disposer called
    vi.advanceTimersByTime(PRISMUX_BOOT_SPLASH_FADE_MS);
    expect(env.nodesById.has(PRISMUX_BOOT_SPLASH_ID)).toBe(false);
    expect(initialSplash.removed).toBe(true);
    expect(coldDisposeSpy).toHaveBeenCalledTimes(1);
    expect(env.windowListeners.get("keydown")?.size ?? 0).toBe(0);

    // Now test preview mount with Canvas 2D fallback (webgl2Supported=false)
    now = 6000;
    const dispose = showPrismuxBootSplashPreview(1200, "cinematic");
    const previewNode = env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID);
    expect(previewNode).not.toBeNull();
    expect(previewNode?.dataset.pmxBootPreview).toBe("true");
    expect(previewNode?.innerHTML).not.toContain('data-pmx-boot-subtitle="true"');
    expect(previewNode?.innerHTML).toContain('data-pmx-boot-skip-dock="true"');
    expect(previewNode?.innerHTML).toContain('data-pmx-cube-face="6"');
    expect(previewNode?.innerHTML).not.toContain("pmx-brand-chip");
    await vi.dynamicImportSettled();
    // Advance two rAF ticks so the stage paints Canvas 2D fallback frames
    vi.advanceTimersByTime(32);
    expect(env.canvas2dSpy.fillRect).toHaveBeenCalled();
    expect(env.windowListeners.get("resize")?.size).toBe(1);
    expect(env.windowListeners.get("pointermove")?.size).toBe(1);
    expect(env.windowListeners.get("keydown")?.size).toBe(1);

    // 1200ms total - 600ms fade = 600ms hold -> 568ms left after 32ms
    vi.advanceTimersByTime(568);
    expect(previewNode?.classList.contains("pmx-boot-splash-leaving")).toBe(true);
    vi.advanceTimersByTime(PRISMUX_BOOT_SPLASH_FADE_MS);
    expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
    expect(env.windowListeners.get("resize")?.size ?? 0).toBe(0);
    expect(env.windowListeners.get("pointermove")?.size ?? 0).toBe(0);
    expect(env.windowListeners.get("keydown")?.size ?? 0).toBe(0);
    expect(env.activeRafIds.size).toBe(0);

    // Also verify WebGL2 context/program/VAO cleanup on immediate dismiss
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    const glEnv = createMockDomEnvironment({ webgl2Supported: true });
    vi.stubGlobal("document", glEnv.doc);
    vi.stubGlobal("window", glEnv.win);
    vi.stubGlobal("performance", { now: () => 8000 });
    vi.stubGlobal("HTMLImageElement", glEnv.MockElement);
    vi.stubGlobal("Element", glEnv.MockElement);

    const holdDispose = showPrismuxBootSplashPreview(0, "cinematic");
    await vi.dynamicImportSettled();
    expect(glEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).not.toBeNull();
    vi.advanceTimersByTime(32);
    expect(glEnv.webglSpy.drawArrays).toHaveBeenCalled();
    holdDispose();
    await dismissPrismuxBootSplash({ immediate: true });
    expect(glEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
    expect(glEnv.webglSpy.deleteProgram).toHaveBeenCalled();
    expect(glEnv.webglSpy.deleteVertexArray).toHaveBeenCalled();
    expect(glEnv.webglSpy.loseContext).toHaveBeenCalled();
    expect(glEnv.windowListeners.get("resize")?.size ?? 0).toBe(0);
    expect(glEnv.windowListeners.get("pointermove")?.size ?? 0).toBe(0);
    expect(glEnv.windowListeners.get("keydown")?.size ?? 0).toBe(0);
    expect(glEnv.activeRafIds.size).toBe(0);
    void dispose;
  });

  it("兼容旧星河开关，点击或 Esc 跳过预览不改变已存偏好", async () => {
    vi.useFakeTimers();
    const rtEnv = createMockDomEnvironment({ webgl2Supported: false });
    vi.stubGlobal("document", rtEnv.doc);
    vi.stubGlobal("window", rtEnv.win);
    vi.stubGlobal("performance", { now: () => 0 });
    vi.stubGlobal("HTMLImageElement", rtEnv.MockElement);
    vi.stubGlobal("Element", rtEnv.MockElement);
    rtEnv.storageMap.set(
      "prismux.appearance.v1",
      JSON.stringify({ skipBootSplash: false, bootSplashStyle: "missing" }),
    );
    expect(readCinematicBootSplashPreference()).toBe(false);
    expect(readSkipBootSplashPreference()).toBe(true);
    const stop = showPrismuxBootSplashPreview();
    expect(rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)?.dataset.bootSplashStyle).toBe("weave");
    stop();
    const stopCinPreview = showPrismuxBootSplashPreview(5000, "cinematic");
    const cinPreviewEl = rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID);
    expect(cinPreviewEl).not.toBeNull();
    expect(cinPreviewEl?.dataset.pmxBootPreview).toBe("true");
    expect(cinPreviewEl?.dataset.splashMode).toBe("cinematic");
    expect(cinPreviewEl?.innerHTML).toContain('id="pmx-gl-canvas"');
    expect(cinPreviewEl?.innerHTML).toContain("/boot-agents/deepseek.webp");
    expect(rtEnv.doc.documentElement.dataset.pmxBootSplashActive).toBe("1");
    stopCinPreview();
    await dismissPrismuxBootSplash({ immediate: true });
    await vi.dynamicImportSettled();
    expect(rtEnv.windowListeners.get("pointermove")?.size ?? 0).toBe(0);
    expect(rtEnv.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();

    // 6. Temporary click and Escape skip fast-dismiss without mutating localStorage and unfreeze #root before fade
    const persistedBefore = JSON.stringify({
      enableCinematicBootSplash: true,
      skipBootSplash: false,
      themeMode: "dark",
    });
    rtEnv.storageMap.set("prismux.appearance.v1", persistedBefore);
    rtEnv.doc.documentElement.dataset.pmxCinematicBootSplash = "1";
    rtEnv.win.__pmxCinematicBootSplash = true;
    expect(readCinematicBootSplashPreference()).toBe(true);

    const previewClick = showPrismuxBootSplashPreview(5000, "cinematic");
    const clickTarget = rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
    expect(clickTarget).not.toBeNull();
    expect(rtEnv.doc.documentElement.dataset.pmxBootSplashActive).toBe("1");
    for (const handler of clickTarget.listeners.get("click") ?? []) {
      (handler as () => void)();
    }
    expect(rtEnv.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
    expect(clickTarget.classList.contains("pmx-boot-splash-skipping")).toBe(true);
    expect(clickTarget.classList.contains("pmx-boot-splash-leaving")).toBe(true);
    vi.advanceTimersByTime(PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS);
    expect(rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
    expect(rtEnv.storageMap.get("prismux.appearance.v1")).toBe(persistedBefore);
    void previewClick;

    const previewEsc = showPrismuxBootSplashPreview(5000, "cinematic");
    const escTarget = rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
    for (const handler of rtEnv.windowListeners.get("keydown") ?? []) {
      (handler as (ev: { key: string }) => void)({ key: "Escape" });
    }
    expect(rtEnv.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
    expect(escTarget.classList.contains("pmx-boot-splash-skipping")).toBe(true);
    vi.advanceTimersByTime(PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS);
    expect(rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
    expect(rtEnv.storageMap.get("prismux.appearance.v1")).toBe(persistedBefore);
    expect(rtEnv.windowListeners.get("keydown")?.size ?? 0).toBe(0);
    void previewEsc;
  });

  it("pre-decodes sprites, warms up 1 WebGL2 frame, starts .pmx-splash-playing via double rAF (with 350ms ceiling), caps DPR <= 1.5, clamps dt <= 32ms, and enforces compositor-only CSS", async () => {
    // 1. Static CSS & HTML GPU compositor purity guards
    const css = NodeFS.readFileSync(NodePath.join(__dirname, "prismux-boot-splash.css"), "utf8");
    const html = NodeFS.readFileSync(NodePath.join(WEB_ROOT, "index.html"), "utf8");
    expect(html).not.toContain('id="pmx-boot-splash-style"');
    const entry = NodeFS.readFileSync(NodePath.join(__dirname, "boot/startBootSplash.ts"), "utf8");
    expect(entry).toContain('import "../prismux-boot-splash.css"');
    {
      const label = "prismux-boot-splash.css";
      const rawSheet = css;
      const sheet = rawSheet.replace(/\/\*[\s\S]*?\*\//g, "");
      expect(sheet, `${label} must freeze #root while boot splash active`).toContain(
        'html[data-pmx-boot-splash-active="1"]',
      );
      expect(sheet, `${label} must trigger animations on .pmx-splash-playing`).toContain(
        ".pmx-splash-playing",
      );
      expect(sheet, `${label} must contain layout/style/paint`).toContain(
        "contain: layout style paint;",
      );
      expect(sheet, `${label} must remove filter: blur from boot animations`).not.toContain(
        "filter: blur(",
      );
      expect(sheet, `${label} must remove filter: drop-shadow from boot stage`).not.toContain(
        "filter: drop-shadow(",
      );
      expect(sheet, `${label} must remove brightness() blur() animations`).not.toContain(
        "brightness(",
      );
      expect(sheet, `${label} must remove CPU background-position keyframe repaint`).not.toContain(
        "background-position:",
      );
      expect(sheet, `${label} must not blur WebGL2 behind brand badge or pills`).not.toMatch(
        /\.pmx-(?:brand-badge|agent-pill)\s*\{[^}]*backdrop-filter:/,
      );
    }

    // 2. Async img.decode() warm-up barrier + 1-frame WebGL2 warm-up + double rAF + DPR cap + dt clamp
    vi.useFakeTimers();
    const env = createMockDomEnvironment({ webgl2Supported: true });
    env.win.devicePixelRatio = 2; // 4K 200% display -> must clamp <= 1.5
    let now = 500;
    const queuedRafs: Array<{ id: number; cb: (t: number) => void }> = [];
    let nextRafId = 1;
    env.win.requestAnimationFrame = (cb: (t: number) => void) => {
      const id = nextRafId++;
      queuedRafs.push({ id, cb });
      return id;
    };
    env.win.cancelAnimationFrame = (id: number) => {
      const idx = queuedRafs.findIndex((item) => item.id === id);
      if (idx >= 0) queuedRafs.splice(idx, 1);
    };

    const resolvers: Array<() => void> = [];
    for (const img of env.imgEls) {
      (img as unknown as { decoding?: string; decode?: () => Promise<void> }).decoding = "auto";
      (img as unknown as { decode?: () => Promise<void> }).decode = () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
    }

    const root = new env.MockElement();
    root.id = PRISMUX_BOOT_SPLASH_ID;
    env.body.appendChild(root);
    vi.stubGlobal("document", env.doc);
    vi.stubGlobal("window", env.win);
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("HTMLImageElement", env.MockElement);
    vi.stubGlobal("Element", env.MockElement);

    const dispose = mountPrismuxBootStage(root as unknown as HTMLElement);

    // Warm-up: 1 WebGL2 drawArrays executed immediately, static palette uploaded once, DPR <= 1.5, #root frozen
    expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBe("1");
    expect(env.webglSpy.drawArrays).toHaveBeenCalledTimes(1);
    expect(env.webglSpy.uniform3fv).toHaveBeenCalledTimes(2); // u_colors & u_lcolors once at init
    expect(env.glCanvas.width).toBeLessThanOrEqual(
      Math.round(env.win.innerWidth * PRISMUX_BOOT_SPLASH_MAX_DPR),
    );
    expect(env.fgCanvas.width).toBeLessThanOrEqual(
      Math.round(env.win.innerWidth * PRISMUX_BOOT_SPLASH_MAX_DPR),
    );
    // Playback has NOT started while img.decode() is still pending
    expect(root.classList.contains("pmx-splash-playing")).toBe(false);
    expect(queuedRafs.length).toBe(0);

    // Resolve all image decode promises -> triggers double rAF barrier
    now = 620;
    for (const resolve of resolvers) resolve();
    await vi.advanceTimersByTimeAsync(0);

    // First rAF: commits textures/layers, still not playing until second rAF
    expect(queuedRafs.length).toBe(1);
    expect(root.classList.contains("pmx-splash-playing")).toBe(false);
    const raf1 = queuedRafs.shift()!;
    now = 636;
    raf1.cb(now);
    expect(root.classList.contains("pmx-splash-playing")).toBe(false);

    // Second rAF: anchors __pmxBootSplashStartedAt and starts .pmx-splash-playing at t=0
    expect(queuedRafs.length).toBe(1);
    const raf2 = queuedRafs.shift()!;
    now = 652;
    raf2.cb(now);
    expect(root.classList.contains("pmx-splash-playing")).toBe(true);
    expect(root.dataset.pmxSplashPlaying).toBe("1");
    expect(env.win.__pmxBootSplashStartedAt).toBe(652);

    // Simulate a 250ms OS thread stall -> dt MUST be clamped to <= 32ms (0.032s)
    env.webglSpy.uniform1f.mockClear();
    const tickFrame = queuedRafs.shift()!;
    now = 652 + 250;
    tickFrame.cb(now);
    const elapsedCall = env.webglSpy.uniform1f.mock.calls.find((call) => call[0] === "u_elapsed");
    expect(elapsedCall).toBeDefined();
    expect(elapsedCall![1] as number).toBeCloseTo(PRISMUX_BOOT_SPLASH_MAX_DT_MS / 1000, 5);
    // Stationary pointer: zero redundant DOM style mutations during tick
    expect(env.brandLockup.style.setProperty).not.toHaveBeenCalled();
    // Static u_colors / u_lcolors NOT re-uploaded per frame
    expect(env.webglSpy.uniform3fv).toHaveBeenCalledTimes(2);

    dispose();
    expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
    expect(env.webglSpy.loseContext).toHaveBeenCalledTimes(1);

    // 3. Stalled decode() MUST hit the 350ms fallback cap and still start playback
    const stallEnv = createMockDomEnvironment({ webgl2Supported: false });
    for (const img of stallEnv.imgEls) {
      (img as unknown as { decode?: () => Promise<void> }).decode = () =>
        new Promise<void>(() => {});
    }
    const stallRoot = new stallEnv.MockElement();
    stallRoot.id = PRISMUX_BOOT_SPLASH_ID;
    stallEnv.body.appendChild(stallRoot);
    vi.stubGlobal("document", stallEnv.doc);
    vi.stubGlobal("window", stallEnv.win);
    vi.stubGlobal("performance", { now: () => 1000 });

    const stallDispose = mountPrismuxBootStage(stallRoot as unknown as HTMLElement);
    vi.advanceTimersByTime(PRISMUX_BOOT_SPLASH_WARMUP_MAX_MS - 20);
    expect(stallRoot.classList.contains("pmx-splash-playing")).toBe(false);
    // Crossing 350ms + 2 rAF frames (32ms) activates .pmx-splash-playing cleanly
    vi.advanceTimersByTime(20 + 32);
    expect(stallRoot.classList.contains("pmx-splash-playing")).toBe(true);
    stallDispose();
  });

  it("persists prismux:boot-locale and updates active #pmx-boot-splash aria-label when runtime activates a locale", async () => {
    const env = createMockDomEnvironment();
    env.win.localStorage = env.localStorageMock;
    env.storageMap.set("prismux:client-settings:v1", JSON.stringify({ language: "zh" }));
    const splash = new env.MockElement();
    splash.id = PRISMUX_BOOT_SPLASH_ID;
    env.body.appendChild(splash);
    vi.stubGlobal("document", env.doc);
    vi.stubGlobal("window", env.win);

    vi.resetModules();
    vi.doMock("../i18n/initializeI18n", () => ({
      initializeI18n: () => {},
    }));
    vi.doMock("gt-react", async (importOriginal) => {
      const actual = await importOriginal<typeof import("gt-react")>();
      return {
        ...actual,
        getTranslationsSnapshot: async (locale: string) =>
          locale === "zh"
            ? {
                zh: {
                  "Prismux loading": "Prismux 正在加载",
                },
              }
            : {},
      };
    });
    vi.doMock("../hooks/useSettings", () => ({
      getClientSettings: () => ({ language: "zh" }),
      subscribeClientSettings: () => () => {},
      updateClientSettings: async () => {},
    }));

    const { startI18n, whenLocaleReady } = await import("../i18n/runtime");
    const { getReactI18nCache } = await import("gt-react");
    await initializeGT({
      defaultLocale: "en",
      locales: [...SUPPORTED_LOCALES],
      loadTranslations: async (locale) =>
        locale === "zh"
          ? {
              "Prismux loading": "Prismux 正在加载",
            }
          : {},
      cacheExpiryTime: null,
    });
    const cache = getReactI18nCache();
    const origLookup = cache.lookupTranslation.bind(cache);
    vi.spyOn(cache, "lookupTranslation").mockImplementation((locale, source, opts) =>
      locale === "zh" && source === "Prismux loading"
        ? ("Prismux 正在加载" as typeof source)
        : origLookup(locale, source, opts),
    );

    startI18n();
    await whenLocaleReady();

    expect(env.storageMap.get("prismux:boot-locale")).toBe("zh");
    expect(splash.getAttribute("aria-label")).toBe("Prismux 正在加载");
  });

  it.each(["weave", "ink", "pixel"])(
    "极简样式 %s 使用轻量画布，等待工作区期间停帧，接管不重新播放",
    async (style) => {
      vi.useFakeTimers();
      const env = createMockDomEnvironment();
      const splash = new env.MockElement();
      splash.id = PRISMUX_BOOT_SPLASH_ID;
      env.body.appendChild(splash);
      const events: string[] = [];
      env.storageMap.set("prismux.appearance.v1", JSON.stringify({ bootSplashStyle: style }));
      env.doc.visibilityState = "hidden";
      mountColdSplash({
        window: Object.assign(env.win, {
          dispatchEvent: (event: Event) => events.push(event.type),
        }),
        document: env.doc,
        navigator: { languages: ["zh-CN"], language: "zh-CN" },
        Intl,
        performance: { now: () => 436 },
      });
      stubDrawingPaths();
      vi.advanceTimersByTime(2600);
      expect(env.win.__pmxBootSplashStartedAt).toBeUndefined();
      env.doc.visibilityState = "visible";
      for (const fn of env.docListeners.get("visibilitychange") ?? []) (fn as () => void)();
      vi.advanceTimersByTime(16);
      expect(env.win.__pmxBootSplashStartedAt).toBeUndefined();
      vi.advanceTimersByTime(16);
      expect(env.win.__pmxBootSplashStartedAt).toBe(436);
      vi.advanceTimersByTime(2800);
      expect(splash.dataset.pmxBootStatic).toBeUndefined();
      expect(splash.dataset.pmxBootPainted).toBe("1");
      expect(env.activeRafIds.size).toBe(0);
      expect(env.webglSpy.getContextCalls).not.toHaveBeenCalled();
      expect(env.canvas2dSpy.clearRect.mock.calls.length).toBeGreaterThan(50);
      expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBe("1");
      expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
      expect(splash.removed).toBe(false);
      const done = dismissPrismuxBootSplash();
      expect(dismissPrismuxBootSplash()).toBe(done);
      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual(["prismux:boot-splash-revealed"]);
      expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
      expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
      await vi.advanceTimersByTimeAsync(720);
      await done;
      expect(splash.removed).toBe(true);
      expect(events).toEqual(["prismux:boot-splash-revealed", "prismux:boot-splash-complete"]);
      expect(env.activeRafIds.size).toBe(0);
      expect(env.docListeners.get("visibilitychange")?.size).toBe(0);
      expect(env.windowListeners.get("resize")?.size).toBe(0);
      expect(env.windowListeners.get("keydown")?.size).toBe(0);
    },
  );

  it("只交接到可见字标，窗口缩放后用新坐标，提前跳过恢复字标并保留设置", async () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
    vi.stubGlobal("window", env.win);
    vi.stubGlobal("document", env.doc);
    vi.stubGlobal("getComputedStyle", () => ({
      fontFamily: "Inter",
      fontSize: "14px",
      fontWeight: "600",
    }));
    stubDrawingPaths();
    const word = new env.MockElement();
    let left = 42;
    word.getBoundingClientRect = () => ({
      left,
      top: 10,
      width: 54,
      height: 16,
      right: left + 54,
      bottom: 26,
    });
    env.doc.querySelectorAll = (selector) =>
      selector.includes("data-pmx-brand-wordmark") ? [word] : [];
    env.doc.elementsFromPoint = () => [word];
    const stopFirst = showPrismuxBootSplashPreview(undefined, "minimal", "pixel");
    const first = env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
    vi.advanceTimersByTime(1620);
    expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBe("1");
    const copy = first.children.find((child) => child.dataset.pmxBootWord === "true")!;
    expect(copy.style.fontFamily).toBe("Inter");
    left = 71;
    env.win.innerWidth = 960;
    env.win.devicePixelRatio = 3;
    env.doc.documentElement.classList.remove("dark");
    vi.advanceTimersByTime(204);
    expect(env.backdropEl.width).toBe(1440);
    const transform = String(copy.style.transform).match(
      /translate3d\(([^,]+)px,([^,]+)px,0\) scale\(([^)]+)\)/,
    );
    expect(Number(transform?.[1])).toBeCloseTo(71, 3);
    expect(Number(transform?.[2])).toBeCloseTo(10, 3);
    expect(Number(transform?.[3])).toBeCloseTo(1, 3);
    expect(word.removed).toBe(false);
    const done = dismissPrismuxBootSplash();
    const escape = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() };
    for (const fn of env.windowListeners.get("keydown") ?? []) (fn as (e: unknown) => void)(escape);
    expect(escape.stopPropagation).toHaveBeenCalledOnce();
    expect(copy.removed).toBe(true);
    expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(first.removed).toBe(true);
    expect(env.storageMap.size).toBe(0);
    const stopNext = showPrismuxBootSplashPreview(undefined, "minimal", "ink");
    stopFirst();
    expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)?.dataset.bootSplashStyle).toBe("ink");
    stopNext();
    expect(env.activeRafIds.size).toBe(0);
  });

  it("窗口可见但每秒只刷新一次时，按真实时间撤下开屏", async () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
    vi.stubGlobal("document", env.doc);
    vi.stubGlobal("window", env.win);
    stubDrawingPaths();
    const request = env.win.requestAnimationFrame;
    env.win.requestAnimationFrame = (frame) => request((time) => frame((time * 1000) / 16));
    showPrismuxBootSplashPreview(undefined, "minimal", "weave");
    await vi.advanceTimersByTimeAsync(5 * 16);
    expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
    expect(env.activeRafIds.size).toBe(0);
  });

  it("减少动态效果只绘制完整一帧，绘图失败时也会解除遮罩", async () => {
    vi.useFakeTimers();
    for (const reducedMotion of [true, false]) {
      const env = createMockDomEnvironment({ reducedMotion });
      vi.stubGlobal("document", env.doc);
      vi.stubGlobal("window", env.win);
      stubDrawingPaths();
      if (!reducedMotion)
        env.canvas2dSpy.clearRect.mockImplementationOnce(() => {
          throw new Error("画布不可用");
        });
      showPrismuxBootSplashPreview(undefined, "minimal", "pixel");
      const overlay = env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
      vi.advanceTimersByTime(100);
      expect(overlay.dataset.pmxBootStatic).toBe(reducedMotion ? undefined : "1");
      expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
      expect(env.canvas2dSpy.clearRect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(650);
      expect(overlay.removed).toBe(true);
      expect(env.activeRafIds.size).toBe(0);
      expect(env.doc.documentElement.dataset.pmxBootSplashActive).toBeUndefined();
    }
  });

  it("不编译极简模式的 WebGL 着色器，保留壁纸延迟挂载和真实 Logo", () => {
    const intro = NodeFS.readFileSync(NodePath.join(__dirname, "prismuxSignatureIntro.ts"), "utf8");
    const css = NodeFS.readFileSync(NodePath.join(__dirname, "prismux-boot-splash.css"), "utf8");
    const runtime = NodeFS.readFileSync(
      NodePath.join(__dirname, "PrismuxRuntimeProvider.tsx"),
      "utf8",
    );
    expect(getPrismuxSignatureGeometry()).toBe(getPrismuxSignatureGeometry());
    expect(getPrismuxSignatureGeometry()).toHaveLength(4);
    expect(intro).not.toContain('getContext("webgl');
    expect(css).toContain('[data-pmx-shell-backdrop="1"]');
    expect(css).not.toContain("feTurbulence");
    expect(css).not.toContain("data-pmx-brand-logo-icon");
    expect(runtime).toContain("prismux:boot-splash-complete");
    expect(runtime).not.toContain("prismux:boot-splash-revealed");
  });
});
