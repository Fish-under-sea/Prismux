import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import {
  applyAppearanceFontVariables,
  applyListMarkerWidth,
  resolveDefaultFamilyLabel,
} from "./appearanceFonts";

describe("默认字体探测", () => {
  it("同一个字体栈只向文档插入一次测量节点，不为每个候选反复触发布局", () => {
    const observer = new MutationObserver(() => {});
    observer.observe(document.body, { childList: true });
    try {
      resolveDefaultFamilyLabel("-apple-system, BlinkMacSystemFont, system-ui, sans-serif");
      const records = observer.takeRecords();
      expect(records.flatMap((record) => Array.from(record.addedNodes))).toHaveLength(1);
      expect(records.flatMap((record) => Array.from(record.removedNodes))).toHaveLength(1);
    } finally {
      observer.disconnect();
    }
  });

  it("测量中断时清理节点并允许字体回退", () => {
    const before = document.body.childElementCount;
    using _rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => {
        throw new Error("无法布局");
      });
    expect(resolveDefaultFamilyLabel("system-ui")).toBeNull();
    expect(document.body.childElementCount).toBe(before);
  });
});

function renderedFontSize(style: (probe: HTMLElement) => void): string {
  const probe = document.createElement("div");
  style(probe);
  document.body.append(probe);
  try {
    return getComputedStyle(probe).fontSize;
  } finally {
    probe.remove();
  }
}

const composerFontSize = () =>
  renderedFontSize((probe) => {
    // The composer editor's own size class.
    probe.className = "text-(length:--font-size-prompt,var(--text-sm))";
  });

const touchComposerFontSize = () =>
  renderedFontSize((probe) => {
    probe.style.fontSize = "var(--font-size-prompt-touch)";
  });

describe("applyAppearanceFontVariables", () => {
  it("sizes the composer from the interface size until fonts are set separately", () => {
    const root = document.documentElement;
    const style = root.getAttribute("style");
    const preferences = {
      sans: "",
      code: "",
      composer: "",
      sizeInterface: 20,
      sizePrompt: 14,
      sizeCode: 13,
      smoothing: true,
    };
    try {
      applyAppearanceFontVariables(root, { ...preferences, separate: false });
      expect(composerFontSize()).toBe("17.5px");
      expect(touchComposerFontSize()).toBe("17.5px");

      applyAppearanceFontVariables(root, { ...preferences, separate: true });
      expect(composerFontSize()).toBe("14px");
      // iOS zooms into inputs under 16px.
      expect(touchComposerFontSize()).toBe("16px");
    } finally {
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    }
  });

  it("widens the numbered-list gutter only when the interface font's marker would clip", () => {
    const root = document.documentElement;
    const style = root.getAttribute("style");
    const language = root.getAttribute("lang");
    const gutter = (fontSize = 14) => {
      const markdown = document.createElement("div");
      markdown.className = "chat-markdown";
      markdown.style.fontSize = `${fontSize}px`;
      const list = document.createElement("ol");
      markdown.append(list);
      document.body.append(markdown);
      try {
        return Number.parseFloat(getComputedStyle(list).paddingInlineStart);
      } finally {
        markdown.remove();
      }
    };
    // 不同平台的 14px 等宽字形宽度不一，使用浏览器实际排版宽度独立校验。
    const marker = document.createElement("span");
    marker.style.cssText = "white-space: pre; font: 14px monospace";
    marker.textContent = "0. ";
    document.body.append(marker);
    try {
      root.lang = "en";
      applyAppearanceFontVariables(root, {
        sans: "monospace",
        code: "",
        composer: "",
        sizeInterface: 16,
        sizePrompt: 14,
        sizeCode: 13,
        smoothing: true,
        separate: false,
      });
      const measured = () => Math.max(20, marker.getBoundingClientRect().width);
      expect(gutter()).toBeCloseTo(measured(), 1);
      for (const locale of ["zh-CN", "en"]) {
        root.lang = locale;
        applyListMarkerWidth(root, "monospace");
        expect(gutter()).toBeCloseTo(measured(), 1);
      }
      expect(gutter(20)).toBeGreaterThan(24);
      applyListMarkerWidth(root, "sans-serif");
      expect(gutter()).toBe(20);
    } finally {
      marker.remove();
      if (language === null) root.removeAttribute("lang");
      else root.lang = language;
      if (style === null) root.removeAttribute("style");
      else root.setAttribute("style", style);
    }
  });
});
