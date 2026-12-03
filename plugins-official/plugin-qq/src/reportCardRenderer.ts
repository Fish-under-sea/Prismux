import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

export interface ReportCardRenderOptions {
  /** Card header title (e.g. "主秘书「区区」· 全局状态汇报"). */
  readonly title?: string;
  /** Subtitle / badge text on top right (defaults to local HH:mm). */
  readonly badge?: string;
  /** Footer label (defaults to "Prismux · 富文本状态汇报"). */
  readonly footer?: string;
  /** Logical card width in DIP (rendered at 2x / 192 DPI). Defaults to 720. */
  readonly widthDip?: number;
  /** Timeout in ms for renderer subprocess. Defaults to 15000. */
  readonly timeoutMs?: number;
}

export interface ReportCardRenderResult {
  readonly ok: boolean;
  readonly pngBase64?: string;
  readonly widthPx?: number;
  readonly heightPx?: number;
  readonly engine?: "chromium-cdp" | "chromium" | "wpf";
  readonly error?: string;
}

export type ReportInlineSpan =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bold"; readonly text: string }
  | { readonly kind: "italic"; readonly text: string }
  | { readonly kind: "code"; readonly text: string };

export type ReportBlock =
  | {
      readonly kind: "section";
      readonly numberLabel?: string;
      readonly text: string;
    }
  | {
      readonly kind: "bullet";
      readonly spans: ReadonlyArray<ReportInlineSpan>;
      readonly accent?: "emerald" | "cyan" | "amber" | "muted";
      readonly rawText?: string;
      readonly indent?: number;
    }
  | {
      readonly kind: "paragraph";
      readonly spans: ReadonlyArray<ReportInlineSpan>;
      readonly tone?: "normal" | "closing";
    }
  | {
      readonly kind: "code";
      readonly language?: string;
      readonly code: string;
    }
  | {
      readonly kind: "table";
      readonly headers: ReadonlyArray<string>;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
    }
  | {
      readonly kind: "divider";
    };

export interface ParsedReportDocument {
  readonly title: string;
  readonly badge: string;
  readonly footer: string;
  readonly blocks: ReadonlyArray<ReportBlock>;
}

/**
 * Strips internal Prismux protocol URIs (such as `prismux-thread://v2/...` or `file:///...`)
 * from Markdown/prose while preserving the human-readable title or basename.
 */
export function sanitizeInternalPrismuxLinks(raw: string): string {
  let out = raw;
  // `[Label](prismux-thread://...)` -> `Label`
  out = out.replace(/\[([^\]]+)\]\(prismux-thread:\/\/[^)]+\)/gi, "$1");
  // `[Label](file:///...)` -> `Label`
  out = out.replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/gi, "$1");
  // Parenthesized raw ` (prismux-thread://...)` or `（prismux-thread://...）`
  out = out.replace(/\s*[（(]\s*prismux-thread:\s*\/\/[^）)]+[）)]/gi, "");
  // Bare `prismux-thread://...`
  out = out.replace(/prismux-thread:\s*\/\/[^\s）)]+/gi, "");
  return out;
}

/**
 * Tokenizes inline Markdown (`**bold**`, `` `code` ``, `*italic*`) into typed spans.
 */
export function parseInlineMarkdownSpans(rawLine: string): ReportInlineSpan[] {
  const clean = sanitizeInternalPrismuxLinks(rawLine)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)")
    .replace(/~~([^~]+)~~/g, "$1");

  const spans: ReportInlineSpan[] = [];
  const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(clean)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ kind: "text", text: clean.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      spans.push({ kind: "bold", text: token.slice(2, -2) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      spans.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      spans.push({ kind: "italic", text: token.slice(1, -1) });
    } else {
      spans.push({ kind: "text", text: token });
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < clean.length) {
    spans.push({ kind: "text", text: clean.slice(lastIndex) });
  }
  return spans.length > 0 ? spans : [{ kind: "text", text: clean }];
}

function inferBulletAccent(line: string): "emerald" | "cyan" | "amber" | "muted" {
  if (/失败|错误|阻塞|告警|警告|未获|暂停|异常|blocked|failed/i.test(line)) {
    return "amber";
  }
  if (/运行中|在线|直连|已完成|正常|通过|running|completed|active/i.test(line)) {
    return "emerald";
  }
  if (/邮箱|定时|QQ|通道|同步|模型|引擎/i.test(line)) {
    return "cyan";
  }
  return "emerald";
}

/**
 * Parses structured Markdown report text into a clean block AST for high-DPI card rendering.
 */
export function parseReportMarkdown(
  markdown: string,
  options?: ReportCardRenderOptions
): ParsedReportDocument {
  const normalized = sanitizeInternalPrismuxLinks(markdown).replace(/\r\n/g, "\n").trim();
  const lines = normalized.split("\n");
  const blocks: ReportBlock[] = [];
  let inferredTitle = options?.title?.trim() || "";

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim() || undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeBody = codeLines.join("\n").trimEnd();
      if (codeBody.length > 0) {
        blocks.push({ kind: "code", ...(lang ? { language: lang } : {}), code: codeBody });
      }
      continue;
    }

    // Horizontal divider
    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push({ kind: "divider" });
      i += 1;
      continue;
    }

    // Markdown pipe table
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test((lines[i + 1] ?? "").trim())
    ) {
      const splitRow = (row: string): string[] =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const candidate = (lines[i] ?? "").trim();
        if (!candidate.includes("|") || candidate.length === 0) break;
        rows.push(splitRow(candidate));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    // Markdown heading (`#`, `##`, `###`)
    const mdHeading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (mdHeading) {
      const level = mdHeading[1]!.length;
      const headingRaw = mdHeading[2]!.replace(/\*\*/g, "").trim();
      const numberedInside = /^(\d{1,2})\s*[.、]\s*(.+)$/.exec(headingRaw);
      if (level === 1 && !inferredTitle && !numberedInside) {
        inferredTitle = headingRaw;
      } else if (numberedInside) {
        blocks.push({
          kind: "section",
          numberLabel: numberedInside[1]!.padStart(2, "0"),
          text: numberedInside[2]!.trim()
        });
      } else {
        blocks.push({ kind: "section", text: headingRaw });
      }
      i += 1;
      continue;
    }

    // Numbered section heading (`1. 工作区与项目（共 3 个）` or `**1. 工作区与项目**`)
    const numberedSection = /^(?:\*\*)?(\d{1,2})\s*[.、]\s*([^*\n]+?)(?:\*\*)?$/.exec(trimmed);
    if (numberedSection && numberedSection[2]!.trim().length <= 60) {
      blocks.push({
        kind: "section",
        numberLabel: numberedSection[1]!.padStart(2, "0"),
        text: numberedSection[2]!.trim()
      });
      i += 1;
      continue;
    }

    // Bullet item (`- `, `* `, `• `, `· `, preserving indent depth for nested sub-items like drives)
    const leadingSpaces = /^([ \t]*)/.exec(rawLine)?.[1]?.replaceAll("\t", "  ").length ?? 0;
    const bulletMatch = /^[-*•·]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const bulletBody = bulletMatch[1]!.trim();
      blocks.push({
        kind: "bullet",
        spans: parseInlineMarkdownSpans(bulletBody),
        accent: inferBulletAccent(bulletBody),
        rawText: sanitizeInternalPrismuxLinks(bulletBody),
        indent: leadingSpaces >= 2 ? 1 : 0
      });
      i += 1;
      continue;
    }

    // Standalone Key：Value spec line without leading bullet (e.g. `操作系统：Windows 11`)
    const bareKvMatch =
      /^(?:\*\*)?([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\s/+-]{0,18})(?:\*\*)?\s*([：:])\s*(\S.+)$/.exec(
        trimmed
      );
    if (bareKvMatch && !trimmed.startsWith("http")) {
      const cleanRaw = sanitizeInternalPrismuxLinks(trimmed);
      blocks.push({
        kind: "bullet",
        spans: parseInlineMarkdownSpans(trimmed),
        accent: inferBulletAccent(trimmed),
        rawText: cleanRaw,
        indent: leadingSpaces >= 2 ? 1 : 0
      });
      i += 1;
      continue;
    }

    // Blockquote
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      blocks.push({
        kind: "paragraph",
        spans: parseInlineMarkdownSpans(quoteMatch[1]!.trim()),
        tone: "closing"
      });
      i += 1;
      continue;
    }

    // Plain paragraph
    blocks.push({
      kind: "paragraph",
      spans: parseInlineMarkdownSpans(trimmed),
      tone: "normal"
    });
    i += 1;
  }

  // Highlight a final short conversational closing paragraph nicely when following sections/bullets.
  if (blocks.length >= 3) {
    const last = blocks[blocks.length - 1];
    const hasSections = blocks.some((b) => b.kind === "section" || b.kind === "bullet");
    if (last && last.kind === "paragraph" && hasSections) {
      blocks[blocks.length - 1] = { ...last, tone: "closing" };
    }
  }

  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");

  return {
    title: inferredTitle || "主秘书 · 工作台状态汇报",
    badge: options?.badge?.trim() || `${hh}:${mm}`,
    footer: options?.footer?.trim() || "Prismux · 本地富文本状态卡",
    blocks
  };
}

/**
 * Windows PowerShell 5.1 + WPF 2x Retina (192 DPI) dark liquid-glass report card script.
 * Reads UTF-8 JSON AST from `$args[0]` and writes crisp PNG bytes to `$args[1]`.
 */
const WPF_CARD_RENDER_SCRIPT = String.raw`
param([string]$InputJsonPath, [string]$OutputPngPath, [int]$WidthDip = 680)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, PresentationFramework, WindowsBase

$jsonText = [System.IO.File]::ReadAllText($InputJsonPath, [System.Text.Encoding]::UTF8)
$doc = ConvertFrom-Json -InputObject $jsonText

$bc = New-Object System.Windows.Media.BrushConverter
function Brush([string]$hex) { return $bc.ConvertFromString($hex) }

$fontSans = New-Object System.Windows.Media.FontFamily('Microsoft YaHei UI, Segoe UI, Segoe UI Emoji')
$fontMono = New-Object System.Windows.Media.FontFamily('Cascadia Mono, Consolas, Microsoft YaHei UI')

# Outer canvas with subtle breathing margin & rounded dark liquid-glass shell
$outer = New-Object System.Windows.Controls.Border
$outer.Width = $WidthDip
$outer.Padding = New-Object System.Windows.Thickness(14)
$outer.Background = Brush('#090D10')

$card = New-Object System.Windows.Controls.Border
$card.CornerRadius = New-Object System.Windows.CornerRadius(16)
$card.BorderThickness = New-Object System.Windows.Thickness(1.2)
$card.BorderBrush = Brush('#233834')
$cardBg = New-Object System.Windows.Media.LinearGradientBrush
$cardBg.StartPoint = New-Object System.Windows.Point(0, 0)
$cardBg.EndPoint = New-Object System.Windows.Point(1, 1)
$cardBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.ColorConverter]::ConvertFromString('#131C20'), 0.0)))
$cardBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.ColorConverter]::ConvertFromString('#0E1418'), 0.55)))
$cardBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.ColorConverter]::ConvertFromString('#10191C'), 1.0)))
$card.Background = $cardBg

$rootStack = New-Object System.Windows.Controls.StackPanel
$rootStack.Orientation = 'Vertical'

# Top Prism Accent Shimmer Strip
$accentStrip = New-Object System.Windows.Controls.Border
$accentStrip.Height = 3.5
$accentStrip.CornerRadius = New-Object System.Windows.CornerRadius(16, 16, 0, 0)
$accentGrad = New-Object System.Windows.Media.LinearGradientBrush
$accentGrad.StartPoint = New-Object System.Windows.Point(0, 0)
$accentGrad.EndPoint = New-Object System.Windows.Point(1, 0)
$accentGrad.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.ColorConverter]::ConvertFromString('#22C55E'), 0.0)))
$accentGrad.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.ColorConverter]::ConvertFromString('#10B981'), 0.45)))
$accentGrad.GradientStops.Add((New-Object System.Windows.Media.GradientStop([System.Windows.Media.ColorConverter]::ConvertFromString('#38BDF8'), 1.0)))
$accentStrip.Background = $accentGrad
[void]$rootStack.Children.Add($accentStrip)

# Header Bar
$headerBorder = New-Object System.Windows.Controls.Border
$headerBorder.Padding = New-Object System.Windows.Thickness(22, 16, 22, 14)
$headerBorder.BorderThickness = New-Object System.Windows.Thickness(0, 0, 0, 1)
$headerBorder.BorderBrush = Brush('#1E2C31')
$headerGrid = New-Object System.Windows.Controls.Grid
$c0 = New-Object System.Windows.Controls.ColumnDefinition; $c0.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
$c1 = New-Object System.Windows.Controls.ColumnDefinition; $c1.Width = [System.Windows.GridLength]::Auto
[void]$headerGrid.ColumnDefinitions.Add($c0)
[void]$headerGrid.ColumnDefinitions.Add($c1)

$titleRow = New-Object System.Windows.Controls.StackPanel
$titleRow.Orientation = 'Horizontal'
$titleRow.VerticalAlignment = 'Center'

$statusDot = New-Object System.Windows.Shapes.Ellipse
$statusDot.Width = 9; $statusDot.Height = 9
$statusDot.Fill = Brush('#22C55E')
$statusDot.Margin = New-Object System.Windows.Thickness(0, 0, 10, 0)
$statusDot.VerticalAlignment = 'Center'
[void]$titleRow.Children.Add($statusDot)

$titleTb = New-Object System.Windows.Controls.TextBlock
$titleTb.Text = [string]$doc.title
$titleTb.FontFamily = $fontSans
$titleTb.FontSize = 16.5
$titleTb.FontWeight = 'SemiBold'
$titleTb.Foreground = Brush('#F4F8FA')
$titleTb.VerticalAlignment = 'Center'
[void]$titleRow.Children.Add($titleTb)
[System.Windows.Controls.Grid]::SetColumn($titleRow, 0)
[void]$headerGrid.Children.Add($titleRow)

$badgeBox = New-Object System.Windows.Controls.Border
$badgeBox.CornerRadius = New-Object System.Windows.CornerRadius(999)
$badgeBox.Background = Brush('#162B24')
$badgeBox.BorderBrush = Brush('#265543')
$badgeBox.BorderThickness = New-Object System.Windows.Thickness(1)
$badgeBox.Padding = New-Object System.Windows.Thickness(10, 3, 10, 3)
$badgeBox.VerticalAlignment = 'Center'
$badgeTb = New-Object System.Windows.Controls.TextBlock
$badgeTb.Text = [string]$doc.badge
$badgeTb.FontFamily = $fontMono
$badgeTb.FontSize = 11.5
$badgeTb.FontWeight = 'SemiBold'
$badgeTb.Foreground = Brush('#6EE7B7')
$badgeBox.Child = $badgeTb
[System.Windows.Controls.Grid]::SetColumn($badgeBox, 1)
[void]$headerGrid.Children.Add($badgeBox)

$headerBorder.Child = $headerGrid
[void]$rootStack.Children.Add($headerBorder)

# Helper: populate inline spans into a TextBlock
function Add-Spans([System.Windows.Controls.TextBlock]$tb, $spans, [string]$defaultColor = '#D1DCE2') {
  foreach ($sp in $spans) {
    $k = [string]$sp.kind
    $t = [string]$sp.text
    if ($k -eq 'code') {
      $codeBorder = New-Object System.Windows.Controls.Border
      $codeBorder.CornerRadius = New-Object System.Windows.CornerRadius(5)
      $codeBorder.Background = Brush('#192830')
      $codeBorder.BorderBrush = Brush('#263B46')
      $codeBorder.BorderThickness = New-Object System.Windows.Thickness(0.8)
      $codeBorder.Padding = New-Object System.Windows.Thickness(5, 1, 5, 1)
      $codeBorder.Margin = New-Object System.Windows.Thickness(2, 0, 2, -2)
      $codeTb = New-Object System.Windows.Controls.TextBlock
      $codeTb.Text = $t
      $codeTb.FontFamily = $fontMono
      $codeTb.FontSize = 12
      $codeTb.Foreground = Brush('#6EE7B7')
      $codeBorder.Child = $codeTb
      $uic = New-Object System.Windows.Documents.InlineUIContainer($codeBorder)
      $uic.BaselineAlignment = 'Center'
      [void]$tb.Inlines.Add($uic)
    } else {
      $run = New-Object System.Windows.Documents.Run($t)
      $run.FontFamily = $fontSans
      if ($k -eq 'bold') {
        $run.FontWeight = 'SemiBold'
        $run.Foreground = Brush('#F3F8FA')
      } elseif ($k -eq 'italic') {
        $run.FontStyle = 'Italic'
        $run.Foreground = Brush('#9FB3BE')
      } else {
        $run.Foreground = Brush($defaultColor)
      }
      [void]$tb.Inlines.Add($run)
    }
  }
}

# Body Content Area
$bodyStack = New-Object System.Windows.Controls.StackPanel
$bodyStack.Orientation = 'Vertical'
$bodyStack.Margin = New-Object System.Windows.Thickness(22, 16, 22, 14)

$blockIndex = 0
foreach ($blk in $doc.blocks) {
  $kind = [string]$blk.kind
  if ($kind -eq 'section') {
    $secRow = New-Object System.Windows.Controls.StackPanel
    $secRow.Orientation = 'Horizontal'
    $secRow.Margin = New-Object System.Windows.Thickness(0, $(if ($blockIndex -eq 0) { 0 } else { 14 }), 0, 7)

    if ($blk.numberLabel) {
      $numPill = New-Object System.Windows.Controls.Border
      $numPill.CornerRadius = New-Object System.Windows.CornerRadius(6)
      $numPill.Background = Brush('#152E25')
      $numPill.BorderBrush = Brush('#255945')
      $numPill.BorderThickness = New-Object System.Windows.Thickness(1)
      $numPill.Padding = New-Object System.Windows.Thickness(6, 1.5, 6, 1.5)
      $numPill.Margin = New-Object System.Windows.Thickness(0, 0, 9, 0)
      $numPill.VerticalAlignment = 'Center'
      $numTb = New-Object System.Windows.Controls.TextBlock
      $numTb.Text = [string]$blk.numberLabel
      $numTb.FontFamily = $fontMono
      $numTb.FontSize = 11.5
      $numTb.FontWeight = 'Bold'
      $numTb.Foreground = Brush('#4ADE80')
      $numPill.Child = $numTb
      [void]$secRow.Children.Add($numPill)
    }

    $secTb = New-Object System.Windows.Controls.TextBlock
    $secTb.Text = [string]$blk.text
    $secTb.FontFamily = $fontSans
    $secTb.FontSize = 15
    $secTb.FontWeight = 'Bold'
    $secTb.Foreground = Brush('#F1F6F9')
    $secTb.VerticalAlignment = 'Center'
    $secTb.TextWrapping = 'Wrap'
    [void]$secRow.Children.Add($secTb)
    [void]$bodyStack.Children.Add($secRow)
  } elseif ($kind -eq 'bullet') {
    $bGrid = New-Object System.Windows.Controls.Grid
    $bGrid.Margin = New-Object System.Windows.Thickness(4, 3.5, 0, 3.5)
    $bc0 = New-Object System.Windows.Controls.ColumnDefinition; $bc0.Width = [System.Windows.GridLength]::new(16)
    $bc1 = New-Object System.Windows.Controls.ColumnDefinition; $bc1.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
    [void]$bGrid.ColumnDefinitions.Add($bc0)
    [void]$bGrid.ColumnDefinitions.Add($bc1)

    $dotColor = '#34D399'
    if ([string]$blk.accent -eq 'amber') { $dotColor = '#FBBF24' }
    elseif ([string]$blk.accent -eq 'cyan') { $dotColor = '#38BDF8' }

    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = 5.5; $dot.Height = 5.5
    $dot.Fill = Brush($dotColor)
    $dot.Margin = New-Object System.Windows.Thickness(0, 7, 0, 0)
    $dot.VerticalAlignment = 'Top'
    $dot.HorizontalAlignment = 'Left'
    [System.Windows.Controls.Grid]::SetColumn($dot, 0)
    [void]$bGrid.Children.Add($dot)

    $btb = New-Object System.Windows.Controls.TextBlock
    $btb.FontFamily = $fontSans
    $btb.FontSize = 13.5
    $btb.LineHeight = 22
    $btb.LineStackingStrategy = 'BlockLineHeight'
    $btb.TextWrapping = 'Wrap'
    Add-Spans $btb $blk.spans '#D0DBE2'
    [System.Windows.Controls.Grid]::SetColumn($btb, 1)
    [void]$bGrid.Children.Add($btb)
    [void]$bodyStack.Children.Add($bGrid)
  } elseif ($kind -eq 'code') {
    $cb = New-Object System.Windows.Controls.Border
    $cb.CornerRadius = New-Object System.Windows.CornerRadius(10)
    $cb.Background = Brush('#0B1115')
    $cb.BorderBrush = Brush('#1F2E36')
    $cb.BorderThickness = New-Object System.Windows.Thickness(1)
    $cb.Padding = New-Object System.Windows.Thickness(12, 9, 12, 9)
    $cb.Margin = New-Object System.Windows.Thickness(0, 7, 0, 7)
    $ctb = New-Object System.Windows.Controls.TextBlock
    $ctb.Text = [string]$blk.code
    $ctb.FontFamily = $fontMono
    $ctb.FontSize = 12
    $ctb.Foreground = Brush('#A7F3D0')
    $ctb.TextWrapping = 'Wrap'
    $cb.Child = $ctb
    [void]$bodyStack.Children.Add($cb)
  } elseif ($kind -eq 'table') {
    $tBorder = New-Object System.Windows.Controls.Border
    $tBorder.CornerRadius = New-Object System.Windows.CornerRadius(10)
    $tBorder.BorderBrush = Brush('#22333B')
    $tBorder.BorderThickness = New-Object System.Windows.Thickness(1)
    $tBorder.Background = Brush('#0C1317')
    $tBorder.Margin = New-Object System.Windows.Thickness(0, 8, 0, 8)
    $tStack = New-Object System.Windows.Controls.StackPanel
    $tStack.Orientation = 'Vertical'

    $colCount = [Math]::Max(1, $blk.headers.Count)
    # Header row
    $hRow = New-Object System.Windows.Controls.Border
    $hRow.Background = Brush('#132128')
    $hRow.Padding = New-Object System.Windows.Thickness(10, 7, 10, 7)
    $hGrid = New-Object System.Windows.Controls.Grid
    for ($ci = 0; $ci -lt $colCount; $ci++) {
      $cd = New-Object System.Windows.Controls.ColumnDefinition
      $cd.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
      [void]$hGrid.ColumnDefinitions.Add($cd)
      $htb = New-Object System.Windows.Controls.TextBlock
      $htb.Text = [string]$blk.headers[$ci]
      $htb.FontFamily = $fontSans; $htb.FontSize = 12; $htb.FontWeight = 'SemiBold'
      $htb.Foreground = Brush('#9AE6B4'); $htb.TextWrapping = 'Wrap'
      $htb.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
      [System.Windows.Controls.Grid]::SetColumn($htb, $ci)
      [void]$hGrid.Children.Add($htb)
    }
    $hRow.Child = $hGrid
    [void]$tStack.Children.Add($hRow)

    $ri = 0
    foreach ($r in $blk.rows) {
      $rBorder = New-Object System.Windows.Controls.Border
      $rBorder.BorderBrush = Brush('#1A272E')
      $rBorder.BorderThickness = New-Object System.Windows.Thickness(0, 1, 0, 0)
      $rBorder.Background = $(if ($ri % 2 -eq 1) { Brush('#10191E') } else { Brush('#0C1317') })
      $rBorder.Padding = New-Object System.Windows.Thickness(10, 6, 10, 6)
      $rGrid = New-Object System.Windows.Controls.Grid
      for ($ci = 0; $ci -lt $colCount; $ci++) {
        $cd = New-Object System.Windows.Controls.ColumnDefinition
        $cd.Width = [System.Windows.GridLength]::new(1, [System.Windows.GridUnitType]::Star)
        [void]$rGrid.ColumnDefinitions.Add($cd)
        $rtb = New-Object System.Windows.Controls.TextBlock
        $rtb.Text = $(if ($ci -lt $r.Count) { [string]$r[$ci] } else { '' })
        $rtb.FontFamily = $fontSans; $rtb.FontSize = 12
        $rtb.Foreground = Brush('#D2DEE4'); $rtb.TextWrapping = 'Wrap'
        $rtb.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
        [System.Windows.Controls.Grid]::SetColumn($rtb, $ci)
        [void]$rGrid.Children.Add($rtb)
      }
      $rBorder.Child = $rGrid
      [void]$tStack.Children.Add($rBorder)
      $ri++
    }
    $tBorder.Child = $tStack
    [void]$bodyStack.Children.Add($tBorder)
  } elseif ($kind -eq 'divider') {
    $div = New-Object System.Windows.Controls.Border
    $div.Height = 1
    $div.Background = Brush('#1E2D33')
    $div.Margin = New-Object System.Windows.Thickness(0, 10, 0, 10)
    [void]$bodyStack.Children.Add($div)
  } else {
    if ([string]$blk.tone -eq 'closing') {
      $noteBox = New-Object System.Windows.Controls.Border
      $noteBox.CornerRadius = New-Object System.Windows.CornerRadius(10)
      $noteBox.Background = Brush('#13221E')
      $noteBox.BorderBrush = Brush('#22463A')
      $noteBox.BorderThickness = New-Object System.Windows.Thickness(1)
      $noteBox.Padding = New-Object System.Windows.Thickness(13, 9, 13, 9)
      $noteBox.Margin = New-Object System.Windows.Thickness(0, 12, 0, 2)
      $ntb = New-Object System.Windows.Controls.TextBlock
      $ntb.FontFamily = $fontSans; $ntb.FontSize = 13; $ntb.LineHeight = 20
      $ntb.TextWrapping = 'Wrap'
      Add-Spans $ntb $blk.spans '#B8E8D3'
      $noteBox.Child = $ntb
      [void]$bodyStack.Children.Add($noteBox)
    } else {
      $ptb = New-Object System.Windows.Controls.TextBlock
      $ptb.FontFamily = $fontSans; $ptb.FontSize = 13.5; $ptb.LineHeight = 22
      $ptb.TextWrapping = 'Wrap'
      $ptb.Margin = New-Object System.Windows.Thickness(0, 4, 0, 4)
      Add-Spans $ptb $blk.spans '#D0DBE2'
      [void]$bodyStack.Children.Add($ptb)
    }
  }
  $blockIndex++
}
[void]$rootStack.Children.Add($bodyStack)

# Subtle Footer
$footerBorder = New-Object System.Windows.Controls.Border
$footerBorder.Padding = New-Object System.Windows.Thickness(22, 9, 22, 12)
$footerBorder.BorderThickness = New-Object System.Windows.Thickness(0, 1, 0, 0)
$footerBorder.BorderBrush = Brush('#1A262B')
$footerTb = New-Object System.Windows.Controls.TextBlock
$footerTb.Text = [string]$doc.footer
$footerTb.FontFamily = $fontSans
$footerTb.FontSize = 11
$footerTb.Foreground = Brush('#6E8490')
$footerBorder.Child = $footerTb
[void]$rootStack.Children.Add($footerBorder)

$card.Child = $rootStack
$outer.Child = $card

$outer.Measure((New-Object System.Windows.Size($WidthDip, [double]::PositiveInfinity)))
$heightDip = [Math]::Max(96, [Math]::Ceiling($outer.DesiredSize.Height))
$outer.Arrange((New-Object System.Windows.Rect(0, 0, $WidthDip, $heightDip)))
$outer.UpdateLayout()

$scale = 2
$pxW = [int]($WidthDip * $scale)
$pxH = [int]($heightDip * $scale)
$rtb = New-Object System.Windows.Media.Imaging.RenderTargetBitmap($pxW, $pxH, (96 * $scale), (96 * $scale), [System.Windows.Media.PixelFormats]::Pbgra32)
$rtb.Render($outer)

$enc = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
$enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($rtb))
$fs = [System.IO.File]::Open($OutputPngPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
try { $enc.Save($fs) } finally { $fs.Dispose() }
Write-Output "$pxW,$pxH"
`;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderSpansHtml(spans: ReadonlyArray<ReportInlineSpan>): string {
  return spans
    .map((sp) => {
      const safe = escapeHtml(sp.text);
      if (sp.kind === "bold") return `<strong class="b">${safe}</strong>`;
      if (sp.kind === "italic") return `<em class="i">${safe}</em>`;
      if (sp.kind === "code") return `<code class="ic">${safe}</code>`;
      return safe;
    })
    .join("");
}

type SpecIconKind =
  | "os"
  | "cpu"
  | "ram"
  | "gpu"
  | "disk"
  | "workspace"
  | "session"
  | "mail"
  | "clock"
  | "network"
  | "spark";

function renderInlineSvgIcon(kind: SpecIconKind, size = 18): string {
  const attrs = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"`;
  switch (kind) {
    case "os":
      return `<svg ${attrs}><rect x="2" y="3" width="20" height="14" rx="2.5"/><path d="M8 21h8M12 17v4"/><path d="M9 8.5h6M9 11.5h4" opacity="0.75"/></svg>`;
    case "cpu":
      return `<svg ${attrs}><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="0.8" fill="currentColor" fill-opacity="0.22"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg>`;
    case "ram":
      return `<svg ${attrs}><rect x="2" y="7" width="20" height="10" rx="2"/><path d="M6 17v2.5M10 17v2.5M14 17v2.5M18 17v2.5"/><rect x="5.5" y="10" width="3" height="4" rx="0.5" fill="currentColor" fill-opacity="0.25"/><rect x="10.5" y="10" width="3" height="4" rx="0.5" fill="currentColor" fill-opacity="0.25"/><rect x="15.5" y="10" width="3" height="4" rx="0.5" fill="currentColor" fill-opacity="0.25"/></svg>`;
    case "gpu":
      return `<svg ${attrs}><rect x="2" y="5" width="20" height="14" rx="2.5"/><circle cx="9" cy="12" r="3.4"/><circle cx="9" cy="12" r="1" fill="currentColor"/><path d="M15.5 9.5h3.5M15.5 12h3.5M15.5 14.5h2.5"/></svg>`;
    case "disk":
      return `<svg ${attrs}><ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v6.5c0 1.66 3.58 3 8 3s8-1.34 8-3V5.5"/><path d="M4 12v6.5c0 1.66 3.58 3 8 3s8-1.34 8-3V12"/></svg>`;
    case "workspace":
      return `<svg ${attrs}><path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>`;
    case "session":
      return `<svg ${attrs}><path d="M3 12h4l2.5-6 4 12 2.5-6H21"/></svg>`;
    case "mail":
      return `<svg ${attrs}><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m4 7 8 6 8-6"/></svg>`;
    case "clock":
      return `<svg ${attrs}><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>`;
    case "network":
      return `<svg ${attrs}><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/></svg>`;
    default:
      return `<svg ${attrs}><path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3Z"/></svg>`;
  }
}

function inferSpecIconKind(label: string): SpecIconKind {
  if (/操作系统|系统版本|OS\b|Windows|macOS|Linux/i.test(label)) return "os";
  if (/处理器|CPU\b|芯片|Core|Ryzen/i.test(label)) return "cpu";
  if (/内存|RAM\b|Memory/i.test(label)) return "ram";
  if (/显卡|GPU\b|图形|显示适配器/i.test(label)) return "gpu";
  if (/磁盘|硬盘|存储|空间|Disk|Storage|SSD|NVMe/i.test(label)) return "disk";
  if (/工作区|项目|目录|Workspace|Project/i.test(label)) return "workspace";
  if (/会话|任务|状态|进程|运行|Session|Task/i.test(label)) return "session";
  if (/邮箱|邮件|Mail|Email/i.test(label)) return "mail";
  if (/定时|时间|计划|日程|Cron|Schedule/i.test(label)) return "clock";
  if (/网络|代理|通道|接口|IP|Network|Proxy/i.test(label)) return "network";
  return "spark";
}

function accentToneForIcon(kind: SpecIconKind): "emerald" | "cyan" | "violet" | "amber" | "sky" {
  switch (kind) {
    case "cpu":
      return "cyan";
    case "ram":
      return "violet";
    case "gpu":
      return "emerald";
    case "disk":
      return "sky";
    case "mail":
    case "clock":
      return "amber";
    default:
      return "emerald";
  }
}

interface ParsedDriveCapacity {
  readonly driveLabel: string;
  readonly usedGb: number;
  readonly freeGb: number;
  readonly totalGb: number;
  readonly usedPercent: number;
  readonly unit: string;
  readonly rawNote: string;
}

function parseDriveCapacity(line: string): ParsedDriveCapacity | null {
  const clean = line.replace(/\*\*/g, "").trim();
  // Match patterns like `C: 剩余 574.8 GB / 总计 1028 GB` or `D 盘：已用 281.4 GB / 总计 852.1 GB`
  const freeTotalMatch =
    /^([A-Za-z]:|\/[^\s：:]{0,16}|[A-Za-z]\s*盘|[\u4e00-\u9fffA-Za-z0-9_-]{1,12})\s*[：:\s]\s*(?:剩余|可用|free)\s*([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB)\s*\/\s*(?:总计|总共|共|total)?\s*([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB)/i.exec(
      clean
    );
  if (freeTotalMatch) {
    const unit = freeTotalMatch[5]!.toUpperCase();
    const freeVal = Number.parseFloat(freeTotalMatch[2]!);
    const totalVal = Number.parseFloat(freeTotalMatch[4]!);
    if (Number.isFinite(freeVal) && Number.isFinite(totalVal) && totalVal > 0) {
      const normalizedFree =
        freeTotalMatch[3]!.toUpperCase() === "TB" && unit === "GB" ? freeVal * 1024 : freeVal;
      const usedVal = Math.max(0, totalVal - normalizedFree);
      const pct = Math.max(0, Math.min(100, (usedVal / totalVal) * 100));
      return {
        driveLabel: freeTotalMatch[1]!.trim(),
        usedGb: usedVal,
        freeGb: normalizedFree,
        totalGb: totalVal,
        usedPercent: pct,
        unit,
        rawNote: clean
      };
    }
  }

  const usedTotalMatch =
    /^([A-Za-z]:|\/[^\s：:]{0,16}|[A-Za-z]\s*盘|[\u4e00-\u9fffA-Za-z0-9_-]{1,12})\s*[：:\s]\s*(?:已用|使用|used)?\s*([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB)\s*\/\s*(?:总计|总共|共|total)?\s*([0-9]+(?:\.[0-9]+)?)\s*(TB|GB|MB)/i.exec(
      clean
    );
  if (usedTotalMatch) {
    const unit = usedTotalMatch[5]!.toUpperCase();
    const usedVal = Number.parseFloat(usedTotalMatch[2]!);
    const totalVal = Number.parseFloat(usedTotalMatch[4]!);
    if (Number.isFinite(usedVal) && Number.isFinite(totalVal) && totalVal > 0) {
      const pct = Math.max(0, Math.min(100, (usedVal / totalVal) * 100));
      return {
        driveLabel: usedTotalMatch[1]!.trim(),
        usedGb: usedVal,
        freeGb: Math.max(0, totalVal - usedVal),
        totalGb: totalVal,
        usedPercent: pct,
        unit,
        rawNote: clean
      };
    }
  }
  return null;
}

interface ParsedSpecTile {
  readonly label: string;
  readonly value: string;
  readonly valueSpans: ReadonlyArray<ReportInlineSpan>;
  readonly icon: SpecIconKind;
  readonly subItems: ReadonlyArray<string>;
}

function tryExtractSpecTile(
  blk: Extract<ReportBlock, { kind: "bullet" }>
): { readonly label: string; readonly value: string; readonly isGroupHeader: boolean } | null {
  const raw = (blk.rawText ?? blk.spans.map((s) => s.text).join("")).trim();
  const match =
    /^(?:\*\*)?([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\s/+-]{0,18})(?:\*\*)?\s*[：:]\s*(.*)$/.exec(
      raw
    );
  if (!match) return null;
  const label = match[1]!.trim();
  const value = match[2]!.trim();
  if (label.length === 0 || label.length > 20) return null;
  return { label, value, isGroupHeader: value.length === 0 };
}

function renderSpecTileHtml(tile: ParsedSpecTile, isFullWidth: boolean): string {
  const tone = accentToneForIcon(tile.icon);
  const iconSvg = renderInlineSvgIcon(tile.icon, 18);

  // Storage card with visual SVG/CSS capacity bars when drives are detected
  const parsedDrives = tile.subItems
    .map((item) => parseDriveCapacity(item))
    .filter((d): d is ParsedDriveCapacity => d !== null);

  if (parsedDrives.length > 0) {
    const drivesHtml = parsedDrives
      .map((d) => {
        const pctStr = d.usedPercent.toFixed(1);
        const barClass =
          d.usedPercent >= 88 ? "bar-rose" : d.usedPercent >= 72 ? "bar-amber" : "bar-emerald";
        const freeStr = Number.isInteger(d.freeGb) ? String(d.freeGb) : d.freeGb.toFixed(1);
        const totalStr = Number.isInteger(d.totalGb) ? String(d.totalGb) : d.totalGb.toFixed(1);
        return `<div class="drive-row">
          <div class="drive-top">
            <span class="drive-pill">${escapeHtml(d.driveLabel)}</span>
            <span class="drive-stats">剩余 <strong>${escapeHtml(freeStr)} ${escapeHtml(d.unit)}</strong> <span class="muted">/ 总计 ${escapeHtml(totalStr)} ${escapeHtml(d.unit)}</span></span>
            <span class="drive-pct ${barClass}-text">已用 ${pctStr}%</span>
          </div>
          <div class="bar-track"><div class="bar-fill ${barClass}" style="width:${Math.max(4, Math.round(d.usedPercent))}%"></div></div>
        </div>`;
      })
      .join("");
    return `<div class="spec-tile spec-full tone-${tone}">
      <div class="spec-head">
        <span class="spec-ico tone-ico-${tone}">${iconSvg}</span>
        <span class="spec-lbl">${escapeHtml(tile.label)}</span>
        <span class="spec-tag">${parsedDrives.length} 个分区</span>
      </div>
      ${tile.value ? `<div class="spec-sub">${renderSpansHtml(tile.valueSpans)}</div>` : ""}
      <div class="drive-list">${drivesHtml}</div>
    </div>`;
  }

  // Highlight parenthesized secondary spec (e.g. `(24 核 32 线程)` or `(系统识别可用 63.6 GB)`) as subtle pill/subtext
  const parenMatch = /^([^（(]+?)\s*[（(]([^）)]+)[）)]\s*$/.exec(tile.value);
  let valueHtml: string;
  if (parenMatch && tile.subItems.length === 0) {
    const mainVal = parenMatch[1]!.trim();
    const metaVal = parenMatch[2]!.trim();
    const isHeroNumber = /^\d+(?:\.\d+)?\s*(?:GB|TB|MB|核|GHz)$/i.test(mainVal);
    valueHtml = `<div class="${isHeroNumber ? "spec-val spec-hero" : "spec-val"}">${renderSpansHtml(parseInlineMarkdownSpans(mainVal))}</div>
      <div class="spec-meta">${escapeHtml(metaVal)}</div>`;
  } else {
    valueHtml = `<div class="spec-val">${renderSpansHtml(tile.valueSpans)}</div>`;
  }

  const subItemsHtml =
    tile.subItems.length > 0
      ? `<div class="spec-sublist">${tile.subItems
          .map((s) => `<div class="spec-subitem"><span class="subdot"></span><span>${renderSpansHtml(parseInlineMarkdownSpans(s))}</span></div>`)
          .join("")}</div>`
      : "";

  return `<div class="spec-tile ${isFullWidth ? "spec-full" : ""} tone-${tone}">
    <div class="spec-head">
      <span class="spec-ico tone-ico-${tone}">${iconSvg}</span>
      <span class="spec-lbl">${escapeHtml(tile.label)}</span>
    </div>
    ${tile.value ? valueHtml : ""}
    ${subItemsHtml}
  </div>`;
}

function renderReportBlocksHtml(blocks: ReadonlyArray<ReportBlock>): string {
  const out: string[] = [];
  let idx = 0;

  while (idx < blocks.length) {
    const blk = blocks[idx]!;

    // Detect a contiguous run of Key:Value spec bullets (e.g. Hardware Spec Sheet) -> Infographic Grid!
    if (blk.kind === "bullet" && (blk.indent ?? 0) === 0 && tryExtractSpecTile(blk) !== null) {
      const tiles: ParsedSpecTile[] = [];
      let cursor = idx;
      while (cursor < blocks.length) {
        const current = blocks[cursor]!;
        if (current.kind !== "bullet") break;
        if ((current.indent ?? 0) > 0) {
          if (tiles.length > 0) {
            const subText = (current.rawText ?? current.spans.map((s) => s.text).join("")).trim();
            const prev = tiles[tiles.length - 1]!;
            tiles[tiles.length - 1] = { ...prev, subItems: [...prev.subItems, subText] };
            cursor += 1;
            continue;
          }
          break;
        }
        const parsed = tryExtractSpecTile(current);
        if (!parsed) break;
        const subItems: string[] = [];
        let lookahead = cursor + 1;
        while (lookahead < blocks.length) {
          const nextBlk = blocks[lookahead]!;
          if (nextBlk.kind !== "bullet") break;
          const nextRaw = (nextBlk.rawText ?? nextBlk.spans.map((s) => s.text).join("")).trim();
          const isDriveChild =
            parsed.isGroupHeader &&
            (/^[A-Za-z]:\s*/.test(nextRaw) || parseDriveCapacity(nextRaw) !== null);
          if ((nextBlk.indent ?? 0) > 0 || isDriveChild) {
            subItems.push(nextRaw);
            lookahead += 1;
          } else {
            break;
          }
        }
        tiles.push({
          label: parsed.label,
          value: parsed.value,
          valueSpans: parseInlineMarkdownSpans(parsed.value),
          icon: inferSpecIconKind(parsed.label),
          subItems
        });
        cursor = lookahead;
      }

      // Render as modern HTML+SVG liquid-glass infographic tiles when >= 3 structured specs appear
      if (tiles.length >= 3) {
        const tilesHtml = tiles
          .map((tile, tIdx) => {
            const isFull =
              tile.subItems.length > 0 ||
              tile.value.length > 36 ||
              tile.icon === "os" ||
              tile.icon === "gpu" ||
              tile.icon === "disk" ||
              (tiles.length % 2 === 1 && tIdx === tiles.length - 1);
            return renderSpecTileHtml(tile, isFull);
          })
          .join("\n");
        out.push(`<div class="spec-grid">${tilesHtml}</div>`);
        idx = cursor;
        continue;
      }
    }

    switch (blk.kind) {
      case "section": {
        const secIcon = inferSpecIconKind(blk.text);
        out.push(
          `<div class="sec">${
            blk.numberLabel
              ? `<span class="num">${escapeHtml(blk.numberLabel)}</span>`
              : `<span class="sec-ico">${renderInlineSvgIcon(secIcon, 15)}</span>`
          }<span>${escapeHtml(blk.text)}</span></div>`
        );
        break;
      }
      case "bullet":
        out.push(
          `<div class="bul${(blk.indent ?? 0) > 0 ? " bul-sub" : ""}"><span class="dot dot-${blk.accent ?? "emerald"}"></span><div class="bt">${renderSpansHtml(blk.spans)}</div></div>`
        );
        break;
      case "code":
        out.push(`<pre class="code">${escapeHtml(blk.code)}</pre>`);
        break;
      case "divider":
        out.push(`<hr class="div"/>`);
        break;
      case "table": {
        const head = blk.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
        const body = blk.rows
          .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`)
          .join("");
        out.push(
          `<div class="tbl-wrap"><table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`
        );
        break;
      }
      case "paragraph":
        out.push(
          blk.tone === "closing"
            ? `<div class="note"><span class="note-ico">${renderInlineSvgIcon("spark", 15)}</span><div>${renderSpansHtml(blk.spans)}</div></div>`
            : `<p class="p">${renderSpansHtml(blk.spans)}</p>`
        );
        break;
    }
    idx += 1;
  }

  return out.join("\n");
}

const REPORT_CARD_BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#070b0f;color:#d6e2ea;font-family:"Microsoft YaHei UI","PingFang SC","Noto Sans CJK SC","Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
#pmx-card-root{padding:18px;background:radial-gradient(circle at 12% 0%,rgba(16,185,129,0.16),transparent 42%),radial-gradient(circle at 88% 100%,rgba(56,189,248,0.14),transparent 46%),#070b0f}
.card{position:relative;border-radius:20px;border:1px solid rgba(148,196,188,0.22);background:linear-gradient(155deg,rgba(19,30,36,0.96),rgba(11,18,23,0.98) 54%,rgba(14,24,29,0.96));box-shadow:inset 0 1px 0 rgba(255,255,255,0.12),0 20px 44px rgba(0,0,0,0.52);overflow:hidden}
.card::before{content:"";position:absolute;inset:0;pointer-events:none;background-image:radial-gradient(rgba(148,196,188,0.08) 1px,transparent 1px);background-size:18px 18px;opacity:0.45}
.accent{height:4px;background:linear-gradient(90deg,#22c55e 0%,#10b981 36%,#38bdf8 72%,#818cf8 100%)}
.hd{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 24px 16px;border-bottom:1px solid rgba(148,196,188,0.14);background:linear-gradient(180deg,rgba(255,255,255,0.035),transparent)}
.ht{display:flex;align-items:center;gap:11px;font-size:17px;font-weight:700;letter-spacing:0.2px;color:#f5fafc}
.emblem{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:10px;background:linear-gradient(135deg,rgba(34,197,94,0.26),rgba(56,189,248,0.22));border:1px solid rgba(110,231,183,0.34);color:#6ee7b7;flex-shrink:0}
.badge{border-radius:999px;background:rgba(16,185,129,0.14);border:1px solid rgba(52,211,153,0.32);padding:4px 11px;font:600 11.5px ui-monospace,"Cascadia Code",monospace;color:#6ee7b7;white-space:nowrap}
.bd{position:relative;padding:18px 24px 18px}
.spec-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:4px 0 8px}
.spec-tile{position:relative;border-radius:14px;padding:13px 15px;border:1px solid rgba(148,196,188,0.16);background:linear-gradient(160deg,rgba(24,38,45,0.78),rgba(13,22,28,0.88));box-shadow:inset 0 1px 0 rgba(255,255,255,0.08)}
.spec-full{grid-column:1 / -1}
.spec-head{display:flex;align-items:center;gap:8px;margin-bottom:7px}
.spec-ico{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:9px;flex-shrink:0}
.tone-ico-emerald{background:rgba(16,185,129,0.16);border:1px solid rgba(52,211,153,0.32);color:#6ee7b7}
.tone-ico-cyan{background:rgba(6,182,212,0.16);border:1px solid rgba(34,211,238,0.32);color:#67e8f9}
.tone-ico-violet{background:rgba(139,92,246,0.16);border:1px solid rgba(167,139,250,0.32);color:#c4b5fd}
.tone-ico-sky{background:rgba(56,189,248,0.16);border:1px solid rgba(125,211,252,0.32);color:#7dd3fc}
.tone-ico-amber{background:rgba(245,158,11,0.16);border:1px solid rgba(251,191,36,0.32);color:#fcd34d}
.spec-lbl{font-size:12px;font-weight:600;color:#92abb8;letter-spacing:0.3px}
.spec-tag{margin-left:auto;border-radius:999px;background:rgba(56,189,248,0.12);border:1px solid rgba(125,211,252,0.24);padding:2px 8px;font-size:11px;font-weight:600;color:#7dd3fc}
.spec-val{font-size:14px;font-weight:600;line-height:1.5;color:#f2f8fb;word-break:break-word}
.spec-hero{font-size:21px;font-weight:700;letter-spacing:-0.3px;color:#ffffff;line-height:1.25}
.spec-meta{margin-top:4px;font-size:12px;color:#8fa8b6;line-height:1.45}
.spec-sub{margin-bottom:8px;font-size:12.5px;color:#b2c7d3}
.spec-sublist{display:flex;flex-direction:column;gap:5px;margin-top:6px}
.spec-subitem{display:flex;align-items:flex-start;gap:7px;font-size:12.5px;line-height:1.5;color:#c7d8e2}
.subdot{width:5px;height:5px;border-radius:999px;background:#38bdf8;margin-top:7px;flex-shrink:0}
.drive-list{display:flex;flex-direction:column;gap:10px;margin-top:4px}
.drive-row{display:flex;flex-direction:column;gap:5px}
.drive-top{display:flex;align-items:center;gap:8px;font-size:12.5px}
.drive-pill{border-radius:6px;background:rgba(56,189,248,0.16);border:1px solid rgba(125,211,252,0.3);padding:1.5px 7px;font:700 12px ui-monospace,monospace;color:#bae6fd}
.drive-stats{color:#d8e6ee;font-size:12.5px}
.drive-stats strong{color:#f8fcfe;font-weight:600}
.drive-stats .muted{color:#86a0ae}
.drive-pct{margin-left:auto;font:700 12px ui-monospace,monospace}
.bar-emerald-text{color:#6ee7b7}.bar-amber-text{color:#fcd34d}.bar-rose-text{color:#fda4af}
.bar-track{height:8px;border-radius:999px;background:rgba(15,23,30,0.92);border:1px solid rgba(148,196,188,0.14);overflow:hidden}
.bar-fill{height:100%;border-radius:999px}
.bar-emerald{background:linear-gradient(90deg,#10b981,#38bdf8)}
.bar-amber{background:linear-gradient(90deg,#f59e0b,#fbbf24)}
.bar-rose{background:linear-gradient(90deg,#f43f5e,#fb7185)}
.sec{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:700;color:#f3f9fc;margin:16px 0 8px}
.sec:first-child{margin-top:0}
.sec-ico{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;background:rgba(16,185,129,0.16);border:1px solid rgba(52,211,153,0.3);color:#6ee7b7}
.num{border-radius:7px;background:rgba(16,185,129,0.16);border:1px solid rgba(52,211,153,0.32);padding:2px 7px;font:700 11.5px ui-monospace,monospace;color:#4ade80}
.bul{display:flex;align-items:flex-start;gap:10px;margin:6px 0 6px 4px;font-size:13.5px;line-height:1.65}
.bul-sub{margin-left:20px;font-size:13px;color:#b8cbd6}
.dot{width:6px;height:6px;border-radius:999px;margin-top:8px;flex-shrink:0}
.dot-emerald{background:#34d399}.dot-amber{background:#fbbf24}.dot-cyan{background:#38bdf8}.dot-muted{background:#64748b}
.b{color:#f6fbfe;font-weight:600}.i{color:#9fb6c2;font-style:italic}
.ic{border-radius:6px;background:rgba(25,43,53,0.92);border:1px solid rgba(94,154,173,0.28);padding:1.5px 6px;font:12px ui-monospace,"Cascadia Code",monospace;color:#6ee7b7}
.code{border-radius:12px;background:#0a1116;border:1px solid rgba(148,196,188,0.18);padding:11px 14px;margin:10px 0;font:12px/1.55 ui-monospace,"Cascadia Code",monospace;color:#a7f3d0;white-space:pre-wrap;word-break:break-word}
.tbl-wrap{border-radius:12px;border:1px solid rgba(148,196,188,0.18);overflow:hidden;margin:10px 0}
.tbl{width:100%;border-collapse:collapse;font-size:12.5px}
.tbl th{background:rgba(19,37,46,0.94);color:#86efac;text-align:left;padding:8px 12px;font-weight:600}
.tbl td{border-top:1px solid rgba(148,196,188,0.12);padding:7px 12px;color:#d6e3ea}
.tbl tbody tr:nth-child(even){background:rgba(255,255,255,0.02)}
.p{font-size:13.5px;line-height:1.65;margin:6px 0}
.note{display:flex;align-items:flex-start;gap:9px;border-radius:12px;background:linear-gradient(135deg,rgba(16,185,129,0.14),rgba(56,189,248,0.08));border:1px solid rgba(52,211,153,0.28);padding:11px 14px;margin-top:14px;font-size:13px;line-height:1.6;color:#c9f2e1}
.note-ico{color:#4ade80;margin-top:2px;flex-shrink:0}
.div{border:0;border-top:1px solid rgba(148,196,188,0.14);margin:12px 0}
.ft{position:relative;display:flex;align-items:center;justify-content:space-between;padding:10px 24px 13px;border-top:1px solid rgba(148,196,188,0.12);font-size:11px;color:#738c99}
.ft-brand{display:inline-flex;align-items:center;gap:6px;color:#8ba7b5}
.ft-dot{width:6px;height:6px;border-radius:999px;background:#22c55e}
`;

/**
 * Generates a self-contained dark liquid-glass HTML+SVG infographic card for Chromium rendering.
 */
export function buildReportCardHtml(doc: ParsedReportDocument, widthDip = 720): string {
  const blocksHtml = renderReportBlocksHtml(doc.blocks);
  const headerIcon: SpecIconKind = /系统配置|硬件|主机/.test(doc.title) ? "cpu" : "spark";

  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self' data:;"><style>
body{width:${widthDip}px}
${REPORT_CARD_BASE_CSS}
</style></head><body><div id="pmx-card-root"><div class="card"><div class="accent"></div><div class="hd"><div class="ht"><span class="emblem">${renderInlineSvgIcon(headerIcon, 17)}</span><span>${escapeHtml(doc.title)}</span></div><span class="badge">${escapeHtml(doc.badge)}</span></div><div class="bd">${blocksHtml}</div><div class="ft"><span class="ft-brand"><span class="ft-dot"></span><span>${escapeHtml(doc.footer)}</span></span><span>Prismux Liquid Glass</span></div></div></div></body></html>`;
}

/**
 * Sanitizes Agent-authored custom HTML+SVG card markup for safe offline headless rendering:
 * strips scripts, iframes, external URLs, and inline event handlers while keeping rich HTML+CSS+SVG.
 */
export function sanitizeCustomCardHtml(rawHtml: string): string {
  let clean = rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<(?:iframe|object|embed|applet|base|link|meta|form)[^>]*>[\s\S]*?<\/(?:iframe|object|embed|applet|form)>/gi, "")
    .replace(/<(?:iframe|object|embed|applet|base|link|meta|form)[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:href|src|xlink:href)\s*=\s*["']\s*(?:javascript:|vbscript:|https?:|file:|\/\/)[^"']*["']/gi, 'href="#"')
    .replace(/url\(\s*["']?\s*(?:https?:|file:|\/\/)[^)]*\)/gi, "none");
  clean = clean.trim();
  return clean;
}

/**
 * Wraps sanitized custom HTML+SVG markup in Prismux's dark liquid-glass stage shell.
 */
export function buildCustomHtmlCardDocument(
  rawHtml: string,
  options?: ReportCardRenderOptions
): string {
  const widthDip = Math.max(480, Math.min(960, Math.floor(options?.widthDip ?? 720)));
  const sanitized = sanitizeCustomCardHtml(rawHtml);
  const now = new Date();
  const badge =
    options?.badge?.trim() ||
    `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const title = options?.title?.trim() || "主秘书 · 可视化信息卡片";
  const footer = options?.footer?.trim() || "Prismux · HTML/SVG 视觉卡";

  // If the Agent supplied a full HTML document, extract its styles & body cleanly.
  const styleBlocks: string[] = [];
  const withoutStyle = sanitized.replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_m, css: string) => {
    styleBlocks.push(css);
    return "";
  });
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(withoutStyle);
  const innerContent = (bodyMatch ? bodyMatch[1]! : withoutStyle)
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<\/?(?:html|head|body)[^>]*>/gi, "")
    .trim();

  const customCss = styleBlocks.join("\n");
  const wrapsOwnHeader = /class\s*=\s*["'][^"']*\b(?:card|pmx-card|dashboard|panel)\b/i.test(
    innerContent
  );

  const stageBody = wrapsOwnHeader
    ? `<div class="custom-stage">${innerContent}</div>`
    : `<div class="card"><div class="accent"></div><div class="hd"><div class="ht"><span class="emblem">${renderInlineSvgIcon("spark", 17)}</span><span>${escapeHtml(title)}</span></div><span class="badge">${escapeHtml(badge)}</span></div><div class="bd custom-stage">${innerContent}</div><div class="ft"><span class="ft-brand"><span class="ft-dot"></span><span>${escapeHtml(footer)}</span></span><span>Prismux HTML · SVG</span></div></div>`;

  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'self' data:;"><style>
body{width:${widthDip}px}
${REPORT_CARD_BASE_CSS}
.custom-stage{position:relative;width:100%}
.custom-stage svg{max-width:100%;height:auto}
${customCss}
</style></head><body><div id="pmx-card-root">${stageBody}</div></body></html>`;
}

function execFilePromise(
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${err.message}${stderr ? ` (${stderr.trim()})` : ""}`));
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      }
    );
  });
}

function findHeadlessBrowserExecutable(): string | null {
  const envOverride = process.env["PRISMUX_HEADLESS_BROWSER"]?.trim();
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium"
          ]
        : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge"];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function readPngDimensions(buf: Buffer): { readonly widthPx?: number; readonly heightPx?: number } {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      widthPx: buf.readUInt32BE(16),
      heightPx: buf.readUInt32BE(20)
    };
  }
  return {};
}

interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

/**
 * Captures an HTML+SVG document at exact pixel-perfect DOM height (2x Retina) via Chromium/Edge CDP
 * using Node 24's built-in WebSocket (zero external npm dependencies).
 */
async function renderHtmlWithChromiumCdp(
  browserPath: string,
  htmlPath: string,
  profileDir: string,
  widthDip: number,
  timeoutMs: number
): Promise<ReportCardRenderResult | null> {
  const WebSocketCtor = (globalThis as unknown as { WebSocket?: typeof WebSocket }).WebSocket;
  if (typeof WebSocketCtor !== "function") {
    return null;
  }

  const fileUrl = `file:///${htmlPath.replaceAll("\\", "/").replace(/^\/+/, "")}`;
  const child = spawn(
    browserPath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-default-apps",
      "--no-first-run",
      "--hide-scrollbars",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  let ws: WebSocket | null = null;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(500, deadline - Date.now());

  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(new Error("Chromium CDP startup timeout"));
      }, Math.min(8_000, remainingMs()));
      const onData = (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (match) {
          clearTimeout(timer);
          child.stderr.off("data", onData);
          resolve(match[1]!);
        }
      };
      child.stderr.on("data", onData);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited before CDP ready (code=${code ?? "null"})`));
      });
    });

    ws = new WebSocketCtor(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket open timeout")), remainingMs());
      ws!.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws!.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket connection error"));
      });
    });

    let nextId = 1;
    const pending = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }>();
    const eventWaiters: Array<{ predicate: (msg: CdpMessage) => boolean; resolve: () => void }> = [];

    ws.addEventListener("message", (event) => {
      try {
        const raw = typeof event.data === "string" ? event.data : String(event.data);
        const msg = JSON.parse(raw) as CdpMessage;
        if (typeof msg.id === "number") {
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP command failed"));
            } else {
              entry.resolve(msg.result ?? {});
            }
          }
          return;
        }
        for (let i = eventWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = eventWaiters[i]!;
          if (waiter.predicate(msg)) {
            eventWaiters.splice(i, 1);
            waiter.resolve();
          }
        }
      } catch {
        // Ignore non-JSON frames.
      }
    });

    const sendCdp = (
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout on ${method}`));
        }, remainingMs());
        pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          }
        });
        const payload: Record<string, unknown> = { id, method };
        if (params) payload["params"] = params;
        if (sessionId) payload["sessionId"] = sessionId;
        ws!.send(JSON.stringify(payload));
      });

    const waitForEvent = (predicate: (msg: CdpMessage) => boolean, ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          const idx = eventWaiters.findIndex((w) => w.resolve === wrappedResolve);
          if (idx >= 0) eventWaiters.splice(idx, 1);
          resolve();
        }, ms);
        const wrappedResolve = () => {
          clearTimeout(timer);
          resolve();
        };
        eventWaiters.push({ predicate, resolve: wrappedResolve });
      });

    const targetRes = await sendCdp("Target.createTarget", { url: "about:blank" });
    const targetId = String(targetRes["targetId"] ?? "");
    if (!targetId) return null;

    const attachRes = await sendCdp("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attachRes["sessionId"] ?? "");
    if (!sessionId) return null;

    await sendCdp("Page.enable", {}, sessionId);
    await sendCdp(
      "Emulation.setDeviceMetricsOverride",
      { width: widthDip, height: 900, deviceScaleFactor: 2, mobile: false },
      sessionId
    );

    const loadDone = waitForEvent(
      (msg) => msg.sessionId === sessionId && msg.method === "Page.loadEventFired",
      Math.min(5_000, remainingMs())
    );
    await sendCdp("Page.navigate", { url: fileUrl }, sessionId);
    await loadDone;

    // Wait for fonts & layout settle, then measure exact `#pmx-card-root` height!
    const evalRes = await sendCdp(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          if (document.fonts && document.fonts.ready) { await document.fonts.ready; }
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const el = document.getElementById('pmx-card-root') || document.body;
          const rect = el.getBoundingClientRect();
          return Math.ceil(Math.max(rect.height, el.scrollHeight, 120));
        })()`,
        awaitPromise: true,
        returnByValue: true
      },
      sessionId
    );

    const rawHeight = (evalRes["result"] as { value?: unknown } | undefined)?.value;
    const measuredHeight =
      typeof rawHeight === "number" && Number.isFinite(rawHeight)
        ? Math.max(120, Math.min(3_200, Math.ceil(rawHeight)))
        : 640;

    await sendCdp(
      "Emulation.setDeviceMetricsOverride",
      { width: widthDip, height: measuredHeight, deviceScaleFactor: 2, mobile: false },
      sessionId
    );

    await sendCdp(
      "Runtime.evaluate",
      {
        expression: `new Promise(r => requestAnimationFrame(() => r(true)))`,
        awaitPromise: true,
        returnByValue: true
      },
      sessionId
    );

    const shotRes = await sendCdp(
      "Page.captureScreenshot",
      {
        format: "png",
        fromSurface: true,
        clip: { x: 0, y: 0, width: widthDip, height: measuredHeight, scale: 1 }
      },
      sessionId
    );

    const pngBase64 = typeof shotRes["data"] === "string" ? shotRes["data"] : "";
    if (pngBase64.length > 64) {
      const dims = readPngDimensions(Buffer.from(pngBase64, "base64"));
      return {
        ok: true,
        pngBase64,
        ...(dims.widthPx ? { widthPx: dims.widthPx } : {}),
        ...(dims.heightPx ? { heightPx: dims.heightPx } : {}),
        engine: "chromium-cdp"
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

async function renderHtmlDocumentToPng(
  htmlDocument: string,
  workDir: string,
  widthDip: number,
  estimatedHeight: number,
  timeoutMs: number
): Promise<ReportCardRenderResult | null> {
  const browser = findHeadlessBrowserExecutable();
  if (!browser) return null;

  const htmlPath = join(workDir, "card.html");
  const profileDir = join(workDir, "browser-profile");
  writeFileSync(htmlPath, htmlDocument, "utf8");

  // 1. Primary: Exact DOM-measured height via Chromium/Edge CDP (2x Retina, zero clipping, zero empty void)
  const cdpResult = await renderHtmlWithChromiumCdp(
    browser,
    htmlPath,
    profileDir,
    widthDip,
    timeoutMs
  );
  if (cdpResult?.ok) {
    return cdpResult;
  }

  // 2. Fallback: Single-shot `--headless=new --screenshot`
  const pngPath = join(workDir, "card.png");
  try {
    await execFilePromise(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        `--window-size=${widthDip},${estimatedHeight}`,
        `--screenshot=${pngPath}`,
        `file:///${htmlPath.replaceAll("\\", "/").replace(/^\/+/, "")}`
      ],
      timeoutMs
    );
    if (existsSync(pngPath)) {
      const buf = readFileSync(pngPath);
      if (buf.length > 64) {
        const dims = readPngDimensions(buf);
        return {
          ok: true,
          pngBase64: buf.toString("base64"),
          ...(dims.widthPx ? { widthPx: dims.widthPx } : {}),
          ...(dims.heightPx ? { heightPx: dims.heightPx } : {}),
          engine: "chromium"
        };
      }
    }
  } catch {
    // Fall through to WPF fallback on Windows if available.
  }
  return null;
}

/**
 * Renders Agent-authored custom HTML+SVG markup (`<<<HTML_CARD>>>...<<<END_HTML_CARD>>>`)
 * into a crisp 2x Retina PNG card (`base64`) after strict offline sanitization.
 */
export async function renderCustomHtmlCardPng(
  rawHtml: string,
  options?: ReportCardRenderOptions
): Promise<ReportCardRenderResult> {
  const widthDip = Math.max(480, Math.min(960, Math.floor(options?.widthDip ?? 720)));
  const timeoutMs = Math.max(3_000, Math.min(25_000, Math.floor(options?.timeoutMs ?? 15_000)));
  const workDir = mkdtempSync(join(tmpdir(), "prismux-qq-htmlcard-"));

  try {
    const htmlDocument = buildCustomHtmlCardDocument(rawHtml, { ...options, widthDip });
    const htmlRes = await renderHtmlDocumentToPng(htmlDocument, workDir, widthDip, 720, timeoutMs);
    if (htmlRes?.ok) {
      return htmlRes;
    }
    return { ok: false, error: "当前环境无可用本地 Chromium/Edge HTML 卡片渲染器。" };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  }
}

/**
 * Renders structured Markdown or hardware/system spec sheets into a crisp 2x Retina
 * dark liquid-glass HTML+SVG PNG card (`base64`) suitable for OneBot v11 image delivery.
 *
 * Engine order:
 * 1. Cross-platform Headless Chromium / Edge via CDP exact DOM-measured height (full HTML5 + CSS3 + inline SVG icons & capacity bars)
 * 2. Headless Chromium / Edge `--screenshot` fallback
 * 3. Windows PowerShell 5.1 + WPF `RenderTargetBitmap` (192 DPI) fallback if no Chromium/Edge is installed
 */
export async function renderMarkdownReportCardPng(
  markdown: string,
  options?: ReportCardRenderOptions
): Promise<ReportCardRenderResult> {
  const doc = parseReportMarkdown(markdown, options);
  const widthDip = Math.max(480, Math.min(960, Math.floor(options?.widthDip ?? 720)));
  const timeoutMs = Math.max(3_000, Math.min(25_000, Math.floor(options?.timeoutMs ?? 15_000)));
  const workDir = mkdtempSync(join(tmpdir(), "prismux-qq-card-"));

  try {
    const estHeight = Math.min(2400, Math.max(440, 200 + doc.blocks.length * 54));
    const htmlRes = await renderHtmlDocumentToPng(
      buildReportCardHtml(doc, widthDip),
      workDir,
      widthDip,
      estHeight,
      timeoutMs
    );
    if (htmlRes?.ok) {
      return htmlRes;
    }

    if (process.platform === "win32") {
      const psPath = join(
        process.env["SystemRoot"] || "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe"
      );
      if (existsSync(psPath)) {
        const scriptPath = join(workDir, "render.ps1");
        const jsonPath = join(workDir, "doc.json");
        const pngPath = join(workDir, "card.png");
        writeFileSync(scriptPath, `\uFEFF${WPF_CARD_RENDER_SCRIPT}`, "utf8");
        writeFileSync(jsonPath, JSON.stringify(doc), "utf8");

        const { stdout } = await execFilePromise(
          psPath,
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-STA",
            "-File",
            scriptPath,
            jsonPath,
            pngPath,
            String(widthDip)
          ],
          timeoutMs
        );
        if (existsSync(pngPath)) {
          const buf = readFileSync(pngPath);
          if (buf.length > 64) {
            const dims = stdout.trim().split(",");
            const widthPx = Number.parseInt(dims[0] ?? "", 10);
            const heightPx = Number.parseInt(dims[1] ?? "", 10);
            return {
              ok: true,
              pngBase64: buf.toString("base64"),
              ...(Number.isFinite(widthPx) ? { widthPx } : {}),
              ...(Number.isFinite(heightPx) ? { heightPx } : {}),
              engine: "wpf"
            };
          }
        }
      }
    }

    return { ok: false, error: "当前环境无可用本地富文本卡片渲染器。" };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  }
}
