import { GTProvider, initializeGT } from "gt-react";
// oxlint-disable-next-line prismux/require-disposable-render -- Headless Node unit test renders into an in-memory MiniDocument instead of Playwright browser runner.
import { act, type ReactNode } from "react";
// oxlint-disable-next-line prismux/require-disposable-render -- Headless Node unit test explicitly unmounts its React root.
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: { children?: unknown; [key: string]: unknown }) => (
    <a {...props}>{children as never}</a>
  ),
  useNavigate: () => () => Promise.resolve(),
  useLocation: (opts?: {
    select?: (loc: { hash: string; pathname: string; state: Record<string, unknown> }) => unknown;
  }) => {
    const loc = { hash: "", pathname: "/settings/memory", state: {} };
    return opts?.select ? opts.select(loc) : loc;
  },
}));

const switchHandlers = new Map<string, (checked: boolean) => void>();
const selectHandlers = new Map<string, (value: string | null) => void>();

vi.mock("../../components/ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [key: string]: unknown;
  }) => {
    if ("data-pmx-memory-mcp-switch" in props && onCheckedChange) {
      switchHandlers.set("mcp", onCheckedChange);
    } else if ("data-pmx-memory-autorecall-switch" in props && onCheckedChange) {
      switchHandlers.set("autoRecall", onCheckedChange);
    }
    return <input type="checkbox" readOnly checked={Boolean(checked)} {...props} />;
  },
}));

vi.mock("../../components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value?: string;
    onValueChange?: (val: string | null) => void;
    children?: ReactNode;
  }) => (
    <div
      data-mock-select=""
      data-mock-select-value={value ?? ""}
      ref={(el) => {
        if (!el || !onValueChange) return;
        const trigger = el.querySelector("[data-pmx-memory-recall-budget]");
        if (trigger?.hasAttribute("data-pmx-memory-recall-budget")) {
          selectHandlers.set("recallBudget", onValueChange);
        }
      }}
    >
      {children}
    </div>
  ),
  SelectTrigger: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  SelectValue: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  SelectPopup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: ({
    value,
    children,
    ...props
  }: {
    value: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <div data-mock-select-item={value} {...props}>
      {children}
    </div>
  ),
}));

import {
  DEFAULT_MEMORY_RUNTIME_CONFIG,
  PrismuxMemoryEngineSection,
  parseMemoryRuntimeConfigResponse,
  parseMemoryStatsResponse,
} from "./PrismuxMemoryEngineSection";

function installMinimalDom() {
  class MiniNode {
    nodeType: number;
    nodeName: string;
    tagName: string;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    attributes = new Map<string, string>();
    style: Record<string, unknown> = {
      setProperty(name: string, val: string) {
        this[name] = val;
      },
      removeProperty(name: string) {
        delete this[name];
      },
      getPropertyValue(name: string) {
        return typeof this[name] === "string" ? (this[name] as string) : "";
      },
    };
    listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    textContentVal = "";
    value = "";
    checked = false;
    ownerDocument: MiniDocument | null = null;
    namespaceURI = "http://www.w3.org/1999/xhtml";

    constructor(nodeType: number, nodeName: string, doc: MiniDocument | null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.tagName = nodeName;
      this.ownerDocument = doc;
    }

    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): MiniNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get textContent(): string {
      if (this.nodeType === 3) return this.textContentVal;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val: string) {
      if (this.nodeType === 3) {
        this.textContentVal = String(val ?? "");
      } else {
        this.childNodes = [];
        if (val) {
          this.appendChild(new MiniNode(3, "#text", this.ownerDocument).withText(String(val)));
        }
      }
    }
    get nodeValue(): string {
      return this.textContentVal;
    }
    set nodeValue(val: string) {
      this.textContentVal = String(val ?? "");
    }
    withText(text: string): this {
      this.textContentVal = text;
      return this;
    }
    appendChild(child: MiniNode): MiniNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    removeChild(child: MiniNode): MiniNode {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx >= 0) {
        this.childNodes.splice(idx, 0, child);
      } else {
        this.childNodes.push(child);
      }
      return child;
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, String(value));
    }
    setAttributeNS(_ns: string | null, name: string, value: string): void {
      this.attributes.set(name, String(value));
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener(type: string, fn: (...args: unknown[]) => void): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (...args: unknown[]) => void): void {
      this.listeners.get(type)?.delete(fn);
    }
    focus() {}
    querySelector(selector: string): MiniNode | null {
      const matchers = selector
        .split(",")
        .map((s) => s.trim())
        .map((s) => /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(s))
        .filter((m): m is RegExpExecArray => Boolean(m))
        .map((m) => ({ attr: m[1]!, val: m[2] }));
      const visit = (node: MiniNode): MiniNode | null => {
        for (const { attr, val } of matchers) {
          if (val === undefined ? node.hasAttribute(attr) : node.getAttribute(attr) === val) {
            return node;
          }
        }
        for (const child of node.childNodes) {
          const hit = visit(child);
          if (hit) return hit;
        }
        return null;
      };
      return visit(this);
    }
  }

  class MiniDocument extends MiniNode {
    documentElement: MiniNode;
    head: MiniNode;
    body: MiniNode;
    activeElement: MiniNode | null = null;
    visibilityState = "visible";

    constructor() {
      super(9, "#document", null);
      this.ownerDocument = this;
      this.documentElement = new MiniNode(1, "HTML", this);
      this.head = new MiniNode(1, "HEAD", this);
      this.body = new MiniNode(1, "BODY", this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string): MiniNode {
      return new MiniNode(1, tag.toUpperCase(), this);
    }
    createElementNS(ns: string, tag: string): MiniNode {
      const el = new MiniNode(1, tag.toUpperCase(), this);
      el.namespaceURI = ns;
      return el;
    }
    createTextNode(text: string): MiniNode {
      return new MiniNode(3, "#text", this).withText(String(text));
    }
    createComment(text: string): MiniNode {
      return new MiniNode(8, "#comment", this).withText(String(text));
    }
  }

  const doc = new MiniDocument();
  const MiniIFrameElement = function MiniIFrameElement() {};
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevIFrame = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  // oxlint-disable-next-line prismux/require-disposable-render -- Headless Node unit test uses an in-memory MiniDocument and restores IS_REACT_ACT_ENVIRONMENT in finally.
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MiniIFrameElement;
  (globalThis as Record<string, unknown>).window = {
    document: doc,
    HTMLIFrameElement: MiniIFrameElement,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };

  return {
    doc,
    restore() {
      // oxlint-disable-next-line prismux/require-disposable-render -- Restores previous IS_REACT_ACT_ENVIRONMENT after MiniDocument unmount.
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
      if (prevIFrame === undefined)
        delete (globalThis as Record<string, unknown>).HTMLIFrameElement;
      else (globalThis as Record<string, unknown>).HTMLIFrameElement = prevIFrame;
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
    },
  };
}

describe("PrismuxMemoryEngineSection runtime observability & switches", () => {
  beforeAll(async () => {
    await initializeGT({
      defaultLocale: "zh",
      locales: ["en", "zh"],
      loadTranslations: async () => ({}),
      cacheExpiryTime: null,
    });
  });

  beforeEach(() => {
    switchHandlers.clear();
    selectHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses runtimeConfig and recallStats cleanly with safe bounds and backward-compatible defaults", () => {
    const parsed = parseMemoryStatsResponse({
      totalEntries: 12,
      retrievalMode: "fts5+sqlite-vec",
      vectorSearchEnabled: true,
      sqliteVecLoaded: true,
      byNamespace: { "private/chief": 8, "workspace/prismux": 4 },
      runtimeConfig: {
        mcpToolsEnabled: false,
        autoRecallEnabled: true,
        maxRecallChars: 9999,
      },
      recallStats: {
        totalRecalls: 5,
        hitCount: 3,
        lastRecallAt: 1_700_000_000_000,
        lastSessionId: "thread-1",
        lastHitEntries: [
          {
            id: "m-1",
            namespace: "workspace/prismux",
            kind: "fact",
            title: "SQLite 混合检索",
          },
        ],
      },
    });

    expect(parsed.runtimeConfig).toEqual({
      mcpToolsEnabled: false,
      autoRecallEnabled: true,
      maxRecallChars: 2000,
    });
    expect(parsed.recallStats).toMatchObject({
      totalRecalls: 5,
      hitCount: 3,
      lastRecallAt: 1_700_000_000_000,
      lastSessionId: "thread-1",
      lastHitEntries: [
        {
          id: "m-1",
          namespace: "workspace/prismux",
          kind: "fact",
          title: "SQLite 混合检索",
        },
      ],
    });

    const legacy = parseMemoryStatsResponse({ totalEntries: 2 });
    expect(legacy.runtimeConfig).toEqual(DEFAULT_MEMORY_RUNTIME_CONFIG);
    expect(legacy.recallStats.totalRecalls).toBe(0);

    expect(
      parseMemoryRuntimeConfigResponse({
        ok: true,
        config: { mcpToolsEnabled: true, autoRecallEnabled: false, maxRecallChars: 100 },
      }),
    ).toEqual({
      mcpToolsEnabled: true,
      autoRecallEnabled: false,
      maxRecallChars: 400,
    });
  });

  it("renders top runtime status strip and persists MCP/auto-recall switches & budget via PUT /v1/memory/config", async () => {
    const dom = installMinimalDom();
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    let persistedConfig = {
      mcpToolsEnabled: true,
      autoRecallEnabled: true,
      maxRecallChars: 1400,
    };
    const putBodies: Array<Record<string, unknown>> = [];
    let shouldFailPut = false;

    const daemon = {
      requestJson: vi.fn(async (endpoint: string, init?: RequestInit) => {
        if (endpoint === "/v1/memory/stats") {
          return {
            ok: true,
            callerScope: "owner_chief",
            totalEntries: 6,
            vectorSearchEnabled: true,
            sqliteVecLoaded: true,
            retrievalMode: "fts5+sqlite-vec",
            byNamespace: { "private/chief": 4, "workspace/prismux": 2 },
            byKind: { fact: 4, preference: 2 },
            dbPath: "~/.prismux/data/memory.db",
            dbSizeBytes: 32768,
            runtimeConfig: { ...persistedConfig },
            recallStats: {
              totalRecalls: 4,
              hitCount: 3,
              lastRecallAt: 1_700_000_000_000,
              lastSessionId: "thread-1",
              lastHitEntries: [
                {
                  id: "mem-1",
                  namespace: "workspace/prismux",
                  kind: "fact",
                  title: "单文件 SQLite 红线",
                },
              ],
            },
          };
        }
        if (endpoint === "/v1/memory/config" && init?.method === "PUT") {
          if (shouldFailPut) {
            throw new Error("daemon offline");
          }
          const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          putBodies.push(body);
          persistedConfig = {
            mcpToolsEnabled: Boolean(body.mcpToolsEnabled),
            autoRecallEnabled: Boolean(body.autoRecallEnabled),
            maxRecallChars: Number(body.maxRecallChars),
          };
          return { ok: true, config: { ...persistedConfig } };
        }
        if (endpoint === "/v1/memory/search") {
          return { ok: true, hits: [], totalCandidates: 0, degradedToFtsOnly: false };
        }
        return { ok: true };
      }),
    };

    const onError = vi.fn();
    const onStatus = vi.fn();

    try {
      await act(async () => {
        root.render(
          <GTProvider locale="zh" translations={{}}>
            <PrismuxMemoryEngineSection
              daemon={daemon as never}
              refreshTick={0}
              secretaryName="小猫秘书"
              activeProvider="codex"
              activeProviderLabel="Codex"
              activeModel="gpt-5.4"
              onError={onError}
              onStatus={onStatus}
            />
          </GTProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const statusBar = container.querySelector("[data-pmx-memory-runtime-status]");
      expect(statusBar).not.toBeNull();
      expect(statusBar?.getAttribute("data-memory-connected")).toBe("true");
      expect(statusBar?.getAttribute("data-memory-mcp-enabled")).toBe("true");
      expect(statusBar?.getAttribute("data-memory-autorecall-enabled")).toBe("true");
      expect(statusBar?.textContent).toContain("memory.db 已连接");
      expect(statusBar?.textContent).toContain("MCP 5 工具就绪");
      expect(statusBar?.textContent).toContain("自动召回 · ≤ 1400 字符");
      expect(statusBar?.textContent).toContain("最近召回命中 3/4");
      expect(statusBar?.textContent).toContain("单文件 SQLite 红线");

      // Regression guard: recall budget Select container must never use narrow w-32 that collides with Switch
      const autoRecallControls = container.querySelector("[data-pmx-memory-autorecall-controls]");
      const recallBudgetWrap = container.querySelector("[data-pmx-memory-recall-budget-wrap]");
      const recallBudgetTrigger = container.querySelector("[data-pmx-memory-recall-budget]");
      const searchLimitWrap = container.querySelector("[data-pmx-memory-limit-wrap]");
      expect(autoRecallControls).not.toBeNull();
      expect(autoRecallControls?.getAttribute("class")).toContain("shrink-0");
      expect(autoRecallControls?.getAttribute("class")).toContain("justify-end");
      expect(autoRecallControls?.getAttribute("class")).toContain("gap-3");
      expect(recallBudgetWrap).not.toBeNull();
      expect(recallBudgetWrap?.getAttribute("class")).toContain("min-w-[160px]");
      expect(recallBudgetWrap?.getAttribute("class")).toContain("shrink-0");
      expect(recallBudgetWrap?.getAttribute("class")).not.toContain("w-32");
      expect(recallBudgetTrigger?.getAttribute("class")).toContain("min-w-[160px]");
      expect(searchLimitWrap).not.toBeNull();
      expect(searchLimitWrap?.getAttribute("class")).toContain("sm:min-w-[116px]");
      expect(searchLimitWrap?.getAttribute("class")).not.toContain("sm:w-28");

      // Toggle MCP switch OFF
      await act(async () => {
        switchHandlers.get("mcp")?.(false);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(putBodies[0]).toEqual({
        mcpToolsEnabled: false,
        autoRecallEnabled: true,
        maxRecallChars: 1400,
      });
      expect(statusBar?.getAttribute("data-memory-mcp-enabled")).toBe("false");
      expect(statusBar?.textContent).toContain("MCP 工具已关闭");

      // Change recall budget to 1000 chars
      await act(async () => {
        selectHandlers.get("recallBudget")?.("1000");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(putBodies[1]).toEqual({
        mcpToolsEnabled: false,
        autoRecallEnabled: true,
        maxRecallChars: 1000,
      });
      expect(statusBar?.textContent).toContain("自动召回 · ≤ 1000 字符");

      // Toggle auto-recall switch OFF with simulated daemon failure -> rolls back cleanly
      shouldFailPut = true;
      await act(async () => {
        switchHandlers.get("autoRecall")?.(false);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onError).toHaveBeenCalledWith("daemon offline");
      expect(statusBar?.getAttribute("data-memory-autorecall-enabled")).toBe("true");
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });
});
