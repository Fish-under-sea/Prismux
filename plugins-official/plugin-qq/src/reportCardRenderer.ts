import { execFile } from "node:child_process";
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
  /** Logical card width in DIP (rendered at 2x / 192 DPI). Defaults to 680. */
  readonly widthDip?: number;
  /** Timeout in ms for renderer subprocess. Defaults to 12000. */
  readonly timeoutMs?: number;
}

export interface ReportCardRenderResult {
  readonly ok: boolean;
  readonly pngBase64?: string;
  readonly widthPx?: number;
  readonly heightPx?: number;
  readonly engine?: "wpf" | "chromium";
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

    // Bullet item (`- `, `* `, `• `, `· `)
    const bulletMatch = /^[-*•·]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const bulletBody = bulletMatch[1]!.trim();
      blocks.push({
        kind: "bullet",
        spans: parseInlineMarkdownSpans(bulletBody),
        accent: inferBulletAccent(bulletBody)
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

/**
 * Generates a self-contained dark liquid-glass HTML card for Chromium headless fallback on macOS/Linux.
 */
export function buildReportCardHtml(doc: ParsedReportDocument, widthDip = 680): string {
  const blocksHtml = doc.blocks
    .map((blk) => {
      switch (blk.kind) {
        case "section":
          return `<div class="sec">${blk.numberLabel ? `<span class="num">${escapeHtml(blk.numberLabel)}</span>` : ""}<span>${escapeHtml(blk.text)}</span></div>`;
        case "bullet":
          return `<div class="bul"><span class="dot dot-${blk.accent ?? "emerald"}"></span><div class="bt">${renderSpansHtml(blk.spans)}</div></div>`;
        case "code":
          return `<pre class="code">${escapeHtml(blk.code)}</pre>`;
        case "divider":
          return `<hr class="div"/>`;
        case "table": {
          const head = blk.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
          const body = blk.rows
            .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`)
            .join("");
          return `<table class="tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
        }
        case "paragraph":
          return blk.tone === "closing"
            ? `<div class="note">${renderSpansHtml(blk.spans)}</div>`
            : `<p class="p">${renderSpansHtml(blk.spans)}</p>`;
      }
    })
    .join("\n");

  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:${widthDip}px;background:#090d10;padding:14px;font-family:"Microsoft YaHei UI","PingFang SC","Noto Sans CJK SC",system-ui,sans-serif;color:#d0dbe2}
.card{border-radius:16px;border:1.2px solid #233834;background:linear-gradient(135deg,#131c20,#0e1418 55%,#10191c);overflow:hidden}
.accent{height:4px;background:linear-gradient(90deg,#22c55e,#10b981 45%,#38bdf8)}
.hd{display:flex;align-items:center;justify-content:space-between;padding:16px 22px 14px;border-bottom:1px solid #1e2c31}
.ht{display:flex;align-items:center;gap:10px;font-size:16.5px;font-weight:600;color:#f4f8fa}
.sdot{width:9px;height:9px;border-radius:999px;background:#22c55e;flex-shrink:0}
.badge{border-radius:999px;background:#162b24;border:1px solid #265543;padding:3px 10px;font:600 11.5px ui-monospace,monospace;color:#6ee7b7}
.bd{padding:16px 22px 14px}
.sec{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:700;color:#f1f6f9;margin:14px 0 7px}
.sec:first-child{margin-top:0}
.num{border-radius:6px;background:#152e25;border:1px solid #255945;padding:1.5px 6px;font:700 11.5px ui-monospace,monospace;color:#4ade80}
.bul{display:flex;align-items:flex-start;gap:10px;margin:5px 0 5px 4px;font-size:13.5px;line-height:1.6}
.dot{width:5.5px;height:5.5px;border-radius:999px;margin-top:8px;flex-shrink:0}
.dot-emerald{background:#34d399}.dot-amber{background:#fbbf24}.dot-cyan{background:#38bdf8}.dot-muted{background:#64748b}
.b{color:#f3f8fa;font-weight:600}.i{color:#9fb3be;font-style:italic}
.ic{border-radius:5px;background:#192830;border:1px solid #263b46;padding:1px 5px;font:12px ui-monospace,monospace;color:#6ee7b7}
.code{border-radius:10px;background:#0b1115;border:1px solid #1f2e36;padding:10px 12px;margin:8px 0;font:12px/1.5 ui-monospace,monospace;color:#a7f3d0;white-space:pre-wrap;word-break:break-word}
.tbl{width:100%;border-collapse:collapse;margin:8px 0;font-size:12px;border:1px solid #22333b;border-radius:10px;overflow:hidden}
.tbl th{background:#132128;color:#9ae6b4;text-align:left;padding:7px 10px}
.tbl td{border-top:1px solid #1a272e;padding:6px 10px;color:#d2dee4}
.p{font-size:13.5px;line-height:1.6;margin:5px 0}
.note{border-radius:10px;background:#13221e;border:1px solid #22463a;padding:9px 13px;margin-top:12px;font-size:13px;line-height:1.55;color:#b8e8d3}
.div{border:0;border-top:1px solid #1e2d33;margin:10px 0}
.ft{padding:9px 22px 12px;border-top:1px solid #1a262b;font-size:11px;color:#6e8490}
</style></head><body><div class="card"><div class="accent"></div><div class="hd"><div class="ht"><span class="sdot"></span><span>${escapeHtml(doc.title)}</span></div><span class="badge">${escapeHtml(doc.badge)}</span></div><div class="bd">${blocksHtml}</div><div class="ft">${escapeHtml(doc.footer)}</div></div></body></html>`;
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
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium"
          ]
        : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Renders structured Markdown into a crisp 2x Retina dark liquid-glass PNG card (`base64`)
 * suitable for OneBot v11 `{ type: "image", data: { file: "base64://..." } }` delivery.
 *
 * Engine order:
 * 1. Windows: native PowerShell 5.1 + WPF `RenderTargetBitmap` (192 DPI, pixel-exact auto height, zero external deps)
 * 2. Cross-platform fallback: system headless Chromium / Edge / Chrome
 */
export async function renderMarkdownReportCardPng(
  markdown: string,
  options?: ReportCardRenderOptions
): Promise<ReportCardRenderResult> {
  const doc = parseReportMarkdown(markdown, options);
  const widthDip = Math.max(480, Math.min(920, Math.floor(options?.widthDip ?? 680)));
  const timeoutMs = Math.max(3_000, Math.min(25_000, Math.floor(options?.timeoutMs ?? 12_000)));
  const workDir = mkdtempSync(join(tmpdir(), "prismux-qq-card-"));

  try {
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

    const browser = findHeadlessBrowserExecutable();
    if (browser) {
      const htmlPath = join(workDir, "card.html");
      const pngPath = join(workDir, "card.png");
      writeFileSync(htmlPath, buildReportCardHtml(doc, widthDip), "utf8");
      // Estimate generous vertical viewport height for headless fallback.
      const estHeight = Math.min(2400, Math.max(420, 180 + doc.blocks.length * 46));
      await execFilePromise(
        browser,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          "--force-device-scale-factor=2",
          `--window-size=${widthDip},${estHeight}`,
          `--screenshot=${pngPath}`,
          `file://${htmlPath.replaceAll("\\", "/")}`
        ],
        timeoutMs
      );
      if (existsSync(pngPath)) {
        const buf = readFileSync(pngPath);
        if (buf.length > 64) {
          return {
            ok: true,
            pngBase64: buf.toString("base64"),
            engine: "chromium"
          };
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
