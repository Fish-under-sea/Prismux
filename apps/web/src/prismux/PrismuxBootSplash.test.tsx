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
  PRISMUX_BOOT_CUBE_FACE_INDICES,
  PRISMUX_BOOT_LETTER_DELAYS_SEC,
  PRISMUX_BOOT_SPLASH_ID,
  PRISMUX_BOOT_SPLASH_LETTERS,
  PRISMUX_BOOT_SPLASH_MANUAL_SKIP_FADE_MS,
  PrismuxBootSplashView,
  PrismuxLogoCubeSpinner,
  PrismuxPrismLoader,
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
  };
  const canvas2dSpy = {
    setTransform: vi.fn(),
    fillText: vi.fn(),
    measureText: () => ({ width: 400, actualBoundingBoxAscent: 70, actualBoundingBoxDescent: 3 }),
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 9) data[i * 4 + 3] = 255;
      return { data, width: w, height: h };
    },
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
      if (selector === '[data-pmx-boot-backdrop="true"]') return [backdropEl];
      if (selector === '[data-pmx-boot-art="true"]') return [artEl];
      return [];
    }
    getContext(kind: string) {
      if (kind === "webgl2") {
        webglSpy.getContextCalls();
        return null;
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
  const backdropEl = new MockElement();
  const artEl = new MockElement();
  const docElement = new MockElement();
  docElement.classList.add("dark");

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
    querySelector: (_selector: string): MockElement | null => null,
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
    __pmxBootSplashStartedAt?: number;
    __pmxBootSplashDispose?: () => void;
    __prismuxShowBootSplash?: (durationMs?: number, mode?: "minimal") => () => void;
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
    backdropEl,
    artEl,
    docListeners,
    webglSpy,
    canvas2dSpy,
    windowListeners,
    activeRafIds,
    MockElement,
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

describe("三款极简开屏、语言与生命周期", () => {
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

  it("旧版星河偏好不能接管启动或预览，保留用户最后选择的样式", () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
    const host = new env.MockElement();
    host.id = PRISMUX_BOOT_SPLASH_ID;
    env.body.appendChild(host);
    env.storageMap.set(
      "prismux.appearance.v1",
      JSON.stringify({
        enableCinematicBootSplash: true,
        skipBootSplash: false,
        bootSplashStyle: "ink",
      }),
    );
    mountColdSplash({
      window: env.win,
      document: env.doc,
      navigator: { language: "zh" },
      Intl,
      performance: { now: () => 0 },
    });
    expect(host.dataset.bootSplashStyle).toBe("ink");
    expect(host.innerHTML).not.toContain("boot-agents/");
    const stop = showPrismuxBootSplashPreview();
    expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)?.dataset.bootSplashStyle).toBe("ink");
    stop();
  });

  it.each(["weave", "ink", "pixel"] as const)(
    "完整展示 %s 后先散开，再汇聚到被外观弹窗遮挡的实际字标",
    async (style) => {
      vi.useFakeTimers();
      const env = createMockDomEnvironment();
      vi.stubGlobal("window", env.win);
      vi.stubGlobal("document", env.doc);
      vi.stubGlobal("getComputedStyle", () => ({
        fontFamily: "Inter",
        fontSize: "14px",
        fontWeight: "600",
        color: "white",
      }));
      stubDrawingPaths();
      const word = new env.MockElement();
      word.textContent = "Prismux";
      word.getBoundingClientRect = () => ({
        left: 1126,
        top: 16,
        width: 66,
        height: 20,
        right: 1192,
        bottom: 36,
      });
      const modal = new env.MockElement();
      modal.dataset.slot = "app-route-modal-viewport";
      const backdrop = new env.MockElement();
      backdrop.dataset.appModalBackdrop = "";
      const portal = new env.MockElement();
      Object.assign(modal, { parentElement: portal });
      Object.assign(backdrop, { parentElement: portal });
      env.doc.querySelector = (selector) =>
        selector.includes("app-route-modal-viewport") ? modal : null;
      env.doc.querySelectorAll = (selector) =>
        selector.includes("data-pmx-brand-wordmark") ? [word] : [];
      env.doc.elementsFromPoint = () => [modal, backdrop, word];
      const stop = showPrismuxBootSplashPreview(undefined, "minimal", style);
      const overlay = env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
      const phases = new Set<string>();
      let holdMs = 0;
      let landing: string | undefined;
      let returning = false;
      for (let i = 0; i < 210 && !overlay.removed; i++) {
        await vi.advanceTimersByTimeAsync(16);
        const phase = overlay.dataset.pmxBootPhase;
        if (phase) phases.add(phase);
        if (phase === "hold") holdMs += 16;
        if (phase === "settle" && portal.dataset.pmxBootPreviewBehind === "return")
          returning = true;
        if (phase === "gather") {
          expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBe("1");
          expect(portal.dataset.pmxBootPreviewBehind).toBe("1");
          const copy = overlay.children.find((child) => child.dataset.pmxBootWord === "true");
          if (copy) landing = String(copy.style.transform);
        }
      }
      expect([...phases]).toEqual(["draw", "hold", "scatter", "gather", "settle"]);
      expect(holdMs).toBeGreaterThanOrEqual(200);
      expect(returning).toBe(true);
      expect(landing).toMatch(/translate3d\(1126px,\s*16px,\s*0\) scale\(1\)/);
      expect(overlay.removed).toBe(true);
      expect(portal.dataset.pmxBootPreviewBehind).toBeUndefined();
      expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
      expect(env.activeRafIds.size).toBe(0);
      stop();
    },
  );

  it("启动容错不在整页注册监听后代变化的样式规则", () => {
    const css = NodeFS.readFileSync(NodePath.join(__dirname, "prismux-boot-splash.css"), "utf8");
    expect(css).not.toContain(":has(#boot-error)");
  });

  it("preserves both dexter-st and AqFox MIT copyright headers across index.html, css, and tsx", () => {
    const files = [
      NodePath.join(WEB_ROOT, "index.html"),
      NodePath.join(__dirname, "prismux-boot-splash.css"),
      NodePath.join(__dirname, "PrismuxBootSplash.tsx"),
      ...["splashModel", "splashOverlay"].map((name) =>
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

  it("按 http 与 file 协议解析原 Logo", () => {
    vi.stubGlobal("window", { location: { protocol: "https:" } });
    expect(resolvePrismuxLogoSrc()).toBe("/prismux-logo.png");

    vi.stubGlobal("window", { location: { protocol: "file:" } });
    expect(resolvePrismuxLogoSrc()).toBe("./prismux-logo.png");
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

  it("组件和冷启动共享样式选择，读屏提示随语言变化", async () => {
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
        <PrismuxBootSplashView bootSplashStyle="ink" />
      </GTProvider>,
    );
    expect(enHtml).toContain('data-pmx-boot-splash="true"');
    expect(enHtml).toContain('data-boot-splash-style="ink"');
    expect(enHtml).not.toContain("boot-agents/");
    expect(enHtml).toContain('aria-label="Prismux loading"');
    expect(enHtml).toContain("Click or press Esc to skip");

    const zhHtml = renderToStaticMarkup(
      <GTProvider locale="zh" translations={zhSnap}>
        <PrismuxBootSplashView bootSplashStyle="ink" />
      </GTProvider>,
    );
    expect(zhHtml).not.toContain('data-pmx-boot-subtitle="true"');
    expect(zhHtml).toContain('aria-label="Prismux 正在加载"');
    expect(zhHtml).toContain("点击或按 Esc 跳过");
    expect(resolveBootSplashSkipHint("zh")).toBe("点击或按 Esc 跳过");
    expect(resolveBootSplashSkipHint("en")).toBe("Click or press Esc to skip");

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
    env4.win.__pmxBootSplashDispose?.();
  });

  it.each(["minimal", "cinematic"])("跳过 %s 后 React 接管期间不重播或重复广播", async (mode) => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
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
    await vi.advanceTimersByTimeAsync(3000);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(env.activeRafIds.size).toBe(0);
    expect(env.windowListeners.get("keydown")?.size ?? 0).toBe(0);
  });

  it("旧字段和无效样式不会覆盖默认值，点击或按 Esc 跳过不改动偏好", async () => {
    vi.useFakeTimers();
    const rtEnv = createMockDomEnvironment();
    vi.stubGlobal("document", rtEnv.doc);
    vi.stubGlobal("window", rtEnv.win);
    vi.stubGlobal("performance", { now: () => 0 });
    vi.stubGlobal("HTMLImageElement", rtEnv.MockElement);
    vi.stubGlobal("Element", rtEnv.MockElement);
    rtEnv.storageMap.set(
      "prismux.appearance.v1",
      JSON.stringify({ skipBootSplash: false, bootSplashStyle: "missing" }),
    );
    const stop = showPrismuxBootSplashPreview();
    expect(rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)?.dataset.bootSplashStyle).toBe("weave");
    stop();
    const persistedBefore = JSON.stringify({
      enableCinematicBootSplash: true,
      skipBootSplash: false,
      themeMode: "dark",
    });
    rtEnv.storageMap.set("prismux.appearance.v1", persistedBefore);
    const previewClick = showPrismuxBootSplashPreview();
    const clickTarget = rtEnv.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
    expect(clickTarget).not.toBeNull();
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

    const previewEsc = showPrismuxBootSplashPreview();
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
      await vi.advanceTimersByTimeAsync(1500);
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
    vi.advanceTimersByTime(2100);
    expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBe("1");
    const copy = first.children.find((child) => child.dataset.pmxBootWord === "true")!;
    expect(copy.style.fontFamily).toBe("Inter");
    left = 71;
    env.win.innerWidth = 960;
    env.win.devicePixelRatio = 3;
    env.doc.documentElement.classList.remove("dark");
    vi.advanceTimersByTime(285);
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

  it("光点散开时侧栏重新展开，沿用当前粒子并交接给刚出现的字标", () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
    vi.stubGlobal("window", env.win);
    vi.stubGlobal("document", env.doc);
    vi.stubGlobal("getComputedStyle", () => ({ fontFamily: "Inter", fontSize: "14px" }));
    stubDrawingPaths();
    env.win.innerWidth = 1080;
    const stop = showPrismuxBootSplashPreview(undefined, "minimal", "pixel");
    const splash = env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)!;
    vi.advanceTimersByTime(1500);
    expect(splash.dataset.pmxBootPhase).toBe("scatter");
    expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
    const particles = splash.children.find((child) => child.dataset.pmxBootParticles);
    expect(particles).toBeDefined();

    env.win.innerWidth = 1360;
    const word = new env.MockElement();
    word.getBoundingClientRect = () => ({
      left: 40,
      top: 17,
      width: 53,
      height: 18,
      right: 93,
      bottom: 35,
    });
    env.doc.querySelectorAll = (selector) =>
      selector.includes("data-pmx-brand-wordmark") ? [word] : [];
    env.doc.elementsFromPoint = () => [word];
    vi.advanceTimersByTime(880);
    expect(splash.dataset.pmxBootPhase).toBe("gather");
    const copy = splash.children.find((child) => child.dataset.pmxBootWord);
    const landing = String(copy?.style.transform).match(
      /translate3d\(40px,\s*17px,\s*0\) scale\(([^)]+)\)/,
    );
    expect(Number(landing?.[1])).toBeCloseTo(1, 6);
    const layers = splash.children.filter((child) => child.dataset.pmxBootParticles);
    expect(layers).toHaveLength(1);
    expect(layers[0]).toBe(particles);
    stop();
    expect(env.doc.documentElement.dataset.pmxBootBrandPending).toBeUndefined();
    expect(env.activeRafIds.size).toBe(0);
  });

  it("可见窗口启动时先发出离屏绘制请求，隐藏窗口等待恢复再绘制", () => {
    vi.useFakeTimers();
    for (const visible of [true, false]) {
      const env = createMockDomEnvironment();
      const splash = new env.MockElement();
      splash.id = PRISMUX_BOOT_SPLASH_ID;
      env.body.appendChild(splash);
      env.doc.visibilityState = visible ? "visible" : "hidden";
      vi.stubGlobal("window", env.win);
      vi.stubGlobal("document", env.doc);
      stubDrawingPaths();
      const postMessage = vi.fn();
      const terminate = vi.fn();
      vi.stubGlobal(
        "Worker",
        class {
          postMessage = postMessage;
          terminate = terminate;
        },
      );
      Object.assign(env.artEl, { transferControlToOffscreen: () => ({}) });
      startBootSplash();
      expect(postMessage).toHaveBeenCalledTimes(visible ? 1 : 0);
      env.win.__pmxBootSplashDispose?.();
      expect(terminate).toHaveBeenCalledTimes(visible ? 1 : 0);
      expect(env.activeRafIds.size).toBe(0);
    }
  });

  it("支持离屏绘制时只交接画布，跳过立即终止工作线程并忽略迟到的回调", async () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
    stubDrawingPaths();
    vi.stubGlobal("window", env.win);
    vi.stubGlobal("document", env.doc);
    const postMessage = vi.fn();
    const terminate = vi.fn();
    let loaded: (() => void) | undefined;
    vi.stubGlobal(
      "Worker",
      class {
        postMessage = postMessage;
        terminate = terminate;
        set onmessage(fn: (event: { data: string }) => void) {
          loaded = () => fn({ data: "complete" });
        }
      },
    );
    const transfer = vi.fn(() => ({}));
    Object.assign(env.artEl, { transferControlToOffscreen: transfer });
    const stop = showPrismuxBootSplashPreview(undefined, "minimal", "ink");
    await vi.advanceTimersByTimeAsync(170);
    expect(transfer).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ style: "ink" }), [
      transfer.mock.results[0]!.value,
    ]);
    expect(env.canvas2dSpy.clearRect).not.toHaveBeenCalled();
    stop();
    expect(terminate).toHaveBeenCalledOnce();
    loaded?.();
    await vi.advanceTimersByTimeAsync(4000);
    expect(env.activeRafIds.size).toBe(0);
    expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
  });

  it("工作线程不可用时沿用主线程画布绘制，保持跳过和正常收尾", async () => {
    vi.useFakeTimers();
    const env = createMockDomEnvironment();
    stubDrawingPaths();
    vi.stubGlobal("window", env.win);
    vi.stubGlobal("document", env.doc);
    const failure = vi.fn(function unavailableWorker() {
      throw new Error("不支持工作线程");
    });
    vi.stubGlobal("Worker", failure);
    Object.assign(env.artEl, { transferControlToOffscreen: vi.fn() });
    showPrismuxBootSplashPreview(undefined, "minimal", "pixel");
    await vi.advanceTimersByTimeAsync(3900);
    expect(failure).toHaveBeenCalledOnce();
    expect(env.canvas2dSpy.clearRect.mock.calls.length).toBeGreaterThan(30);
    expect(env.doc.getElementById(PRISMUX_BOOT_SPLASH_ID)).toBeNull();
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
