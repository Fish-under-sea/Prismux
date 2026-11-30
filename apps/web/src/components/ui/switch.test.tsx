// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { DeclarativeGlassRenderer } from "@prismux/appearance";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { OverviewDisplayPrefsMenuSection } from "../overview/SessionOverviewPanel";
import { Switch } from "./switch";

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const GLASS_BRIDGE_CSS_PATH = NodePath.resolve(
  HERE,
  "../../../../../packages/prismux-appearance/src/styles/prismux-glass-bridge.css",
);

describe("Switch non-flat sculpted design & glass protection", () => {
  it("renders opaque white thumb (never bg-background) and layered ON/OFF track across states", () => {
    const checkedHtml = renderToStaticMarkup(<Switch checked aria-label="开启开关" />);
    const uncheckedHtml = renderToStaticMarkup(<Switch checked={false} aria-label="关闭开关" />);
    const mixedHtml = renderToStaticMarkup(<Switch mixed checked={false} aria-label="混合开关" />);
    const smallDisabledHtml = renderToStaticMarkup(
      <Switch size="sm" disabled checked aria-label="禁用小开关" />,
    );

    // Thumb NEVER uses translucent bg-background in any state
    expect(checkedHtml).not.toContain("bg-background");
    expect(uncheckedHtml).not.toContain("bg-background");
    expect(mixedHtml).not.toContain("bg-background");

    // Thumb ALWAYS carries opaque white + dark-unchecked slate + tactile 3D shadow
    expect(checkedHtml).toContain('data-slot="switch"');
    expect(checkedHtml).toContain('data-slot="switch-thumb"');
    expect(checkedHtml).toContain("bg-[#ffffff]");
    expect(checkedHtml).toContain("dark:data-unchecked:bg-[#f1f5f9]");
    expect(checkedHtml).toContain("0_1px_3px_rgba(0,0,0,0.38)");

    // Track ON uses semantic bg-primary + sculpted depth glaze + inner bevel + centered white ON bar (never --pmx-accent-ink black / double-translate)
    expect(checkedHtml).toContain("data-checked:bg-primary");
    expect(checkedHtml).toContain("data-checked:[background-image:linear-gradient(");
    expect(checkedHtml).toContain("data-checked:shadow-[inset_0_1px_2px_rgba(0,0,0,0.26)");
    expect(checkedHtml).toContain("before:inset-y-0");
    expect(checkedHtml).toContain("before:my-auto");
    expect(checkedHtml).toContain("before:bg-white/85");
    expect(checkedHtml).not.toContain("before:-translate-y-1/2");
    expect(checkedHtml).not.toContain("var(--pmx-accent-ink");

    // Track OFF uses frosted recessed groove for both Light & Dark/Glass modes
    expect(uncheckedHtml).toContain("data-unchecked:bg-[rgba(15,23,42,0.14)]");
    expect(uncheckedHtml).toContain("dark:data-unchecked:bg-[rgba(255,255,255,0.12)]");

    // Mixed state preserves aria-checked="mixed", data-mixed, and centered thumb transform
    expect(mixedHtml).toContain('aria-checked="mixed"');
    expect(mixedHtml).toContain("data-mixed");
    expect(mixedHtml).toContain("translate-x-[calc(var(--thumb-size)/2)]");

    // Small & disabled state preserves size attribute, reduced-motion, and not-allowed cursor
    expect(smallDisabledHtml).toContain('data-size="sm"');
    expect(smallDisabledHtml).toContain("data-disabled:cursor-not-allowed");
    expect(smallDisabledHtml).toContain("motion-reduce:transition-none");
  });

  it("protects [data-slot=switch-thumb] and .pmx-decl-switch in prismux-glass-bridge.css", () => {
    const glassBridgeCss = NodeFS.readFileSync(GLASS_BRIDGE_CSS_PATH, "utf8");
    const cssNoComments = glassBridgeCss.replace(/\/\*[\s\S]*?\*\//g, "");

    // Balanced braces & zero prefers-color-scheme
    expect((cssNoComments.match(/\{/g) ?? []).length).toBe(
      (cssNoComments.match(/\}/g) ?? []).length,
    );
    expect(cssNoComments).not.toContain("prefers-color-scheme");

    // Every .bg-background stripping rule excludes switch & switch-thumb
    expect(glassBridgeCss).toContain(':not([data-slot="switch"]):not([data-slot="switch-thumb"])');

    // Explicit opaque white thumb protection + sculpted ON track + centered white ON bar + declarative switch unification
    expect(glassBridgeCss).toContain(
      'html[data-pmx-glass="1"] [data-slot="switch"] [data-slot="switch-thumb"]',
    );
    expect(glassBridgeCss).toContain('html [data-slot="switch"]::before');
    expect(glassBridgeCss).toContain("background: rgba(255, 255, 255, 0.86);");
    expect(glassBridgeCss).not.toMatch(/\[data-slot="switch"\]::before[\s\S]*?--pmx-accent-ink/);
    expect(glassBridgeCss).toContain("background-color: #ffffff !important;");
    expect(glassBridgeCss).toContain("background-color: #f1f5f9 !important;");
    expect(glassBridgeCss).toContain(
      '.pmx-appearance.pmx-decl-root .pmx-decl-switch[data-checked="1"]',
    );
    expect(glassBridgeCss).toContain("76%");
    expect(glassBridgeCss).toContain("#0b0f17 24%");

    // Reduced motion & forced-colors coverage
    expect(glassBridgeCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*\[data-slot="switch-thumb"\]/,
    );
    expect(glassBridgeCss).toMatch(
      /@media \(forced-colors: active\)[\s\S]*\[data-slot="switch-thumb"\]/,
    );
  });

  it("unifies DeclarativeGlassRenderer and SessionOverviewPanel custom switches", () => {
    const declHtml = renderToStaticMarkup(
      <DeclarativeGlassRenderer
        spec={{
          ui: "components",
          root: {
            type: "Switch",
            id: "demo-toggle",
            label: "示例开关",
            checked: true,
          },
        }}
      />,
    );

    expect(declHtml).toContain('role="switch"');
    expect(declHtml).toContain('class="pmx-decl-switch"');
    expect(declHtml).toContain('data-pmx-switch-track="decl"');
    expect(declHtml).toContain('data-pmx-switch-thumb="decl"');
    expect(declHtml).toContain('data-checked="1"');

    const overviewOnHtml = renderToStaticMarkup(
      <OverviewDisplayPrefsMenuSection
        prefs={{ showCompleted: true, limitMode: "auto" }}
        effectiveLimit={4}
        autoLimit={4}
        onToggleShowCompleted={() => {}}
        onSelectLimitMode={() => {}}
      />,
    );
    const switchSegmentMatch = /<button[^>]*role="switch"[\s\S]*?<\/button>/.exec(overviewOnHtml);
    expect(switchSegmentMatch).not.toBeNull();
    const switchHtml = switchSegmentMatch?.[0] ?? "";
    expect(switchHtml).toContain('data-slot="switch"');
    expect(switchHtml).toContain('data-slot="switch-thumb"');
    expect(switchHtml).toContain('data-overview-switch-track="1"');
    expect(switchHtml).toContain('data-overview-switch-thumb="1"');
    expect(switchHtml).toContain("bg-white");
    expect(switchHtml).not.toContain("bg-background");
  });
});
