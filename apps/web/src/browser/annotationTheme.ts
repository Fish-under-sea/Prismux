import { normalizeHex, selectHighContrastInk } from "@prismux/appearance";
import type {
  DesktopPreviewAnnotationTheme,
  PreviewReportProfilesInput,
} from "@prismux/core-contracts";

const readVariable = (styles: CSSStyleDeclaration, name: string, fallback: string): string =>
  styles.getPropertyValue(name).trim() || fallback;

/** 外观引擎同步写入根元素。直接读取内联变量，避免触发样式重新计算。 */
export function readRecordingCursorTheme(
  styles: Pick<CSSStyleDeclaration, "getPropertyValue">,
): PreviewReportProfilesInput["recordingCursorTheme"] {
  const primary = normalizeHex(styles.getPropertyValue("--pmx-accent"));
  if (!primary) return undefined;
  const ink = normalizeHex(styles.getPropertyValue("--pmx-accent-ink"));
  return { primary, primaryForeground: ink || selectHighContrastInk(primary) };
}

export function readPreviewAnnotationTheme(): DesktopPreviewAnnotationTheme {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const cursor = readRecordingCursorTheme(root.style);
  return {
    colorScheme: root.classList.contains("dark") ? "dark" : "light",
    radius: readVariable(styles, "--radius", "0.625rem"),
    background: readVariable(styles, "--background", "white"),
    foreground: readVariable(styles, "--contrast-foreground", "oklch(0.269 0 0)"),
    popover: readVariable(styles, "--popover", "white"),
    popoverForeground: readVariable(styles, "--contrast-popover-foreground", "oklch(0.269 0 0)"),
    primary: cursor?.primary ?? readVariable(styles, "--primary", "oklch(0.488 0.217 264)"),
    primaryForeground:
      cursor?.primaryForeground ?? readVariable(styles, "--primary-foreground", "white"),
    muted: readVariable(styles, "--muted", "rgb(0 0 0 / 4%)"),
    mutedForeground: readVariable(styles, "--contrast-muted-foreground", "oklch(0.556 0 0)"),
    accent: readVariable(styles, "--accent", "rgb(0 0 0 / 4%)"),
    accentForeground: readVariable(styles, "--contrast-accent-foreground", "oklch(0.269 0 0)"),
    border: readVariable(styles, "--contrast-border", "rgb(0 0 0 / 8%)"),
    input: readVariable(styles, "--contrast-input", "rgb(0 0 0 / 10%)"),
    ring: readVariable(styles, "--ring", "oklch(0.488 0.217 264)"),
    fontSans: readVariable(styles, "--font-sans", styles.fontFamily || "system-ui, sans-serif"),
    fontMono: readVariable(styles, "--font-mono", "ui-monospace, monospace"),
  };
}
