import type { PreviewAutomationSnapshotMetadata } from "@prismux/core-contracts";

import { CONTROL_ROLE, TREE_LINE } from "../../../preview/ServerBrowserViewportSnapshot.ts";

/** 普通快照约束单份正文，紧凑快照额外约束 MCP 两份正文、转义和省略提示。 */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
export const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;
const COMPACT_RESPONSE_BYTES = 9_800;
const MAX_LOG_ENTRIES = 40;
const LOG_KEYS = ["networkEntries", "consoleEntries", "actionTimeline"] as const;
const LOG_LABELS = {
  consoleEntries: "console entries",
  networkEntries: "network entries",
  actionTimeline: "action timeline entries",
};

export type SnapshotMetadata = PreviewAutomationSnapshotMetadata & {
  readonly screenshotPath?: string;
};

export const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** 先按字符设上限，再处理宽字符和 JSON 转义造成的额外字节。 */
const clip = (value: string, chars: number, bytes: number) => {
  let text = cutText(value, chars);
  while (jsonBytes(text) > bytes) {
    chars = Math.floor(Math.min(chars, value.length) / 2);
    text = cutText(value, chars);
  }
  return text;
};

const clipEntry = <A extends object>(entry: A, chars: number, bytes: number) =>
  Object.fromEntries(
    Object.entries(entry).map(([key, value]) => [
      key,
      typeof value === "string" ? clip(value, chars, bytes) : value,
    ]),
  ) as A;

// Playwright 给静态容器和表格单元格也分配 ref。紧凑模式优先列出真正可操作的目标。
const compactTree = (tree: string) => {
  const controls: string[] = [];
  const other: string[] = [];
  for (const line of tree.split("\n")) {
    const match = TREE_LINE.exec(line);
    const attributes = match?.[3];
    if (!match || attributes === undefined) continue;
    const head = match[1]!.trimStart();
    const name = match[2] ?? "";
    // 只截名称，不能截掉状态和可再次用于定位的引用。
    const short = name.length <= 160 ? name : ` ${JSON.stringify(cutText(name.slice(2), 144))}`;
    const state = attributes.replace(/ \[(?:box=-?[\d,-]+|cursor=pointer)\]/g, "");
    const role = head.slice(2).replace(/^'/, "");
    // 收起的下拉框只有选中项带状态，通常没有独立引用。
    const selected = role === "option" && attributes.includes("[selected]");
    if (!selected && !attributes.includes("[ref=")) continue;
    // Playwright 将可编辑区域与 details 摘要也标为 generic，静态表格单元格则是 cell。
    const target =
      CONTROL_ROLE.test(role) ||
      attributes.includes("[cursor=pointer]") ||
      role === "summary" ||
      role === "gridcell" ||
      (role === "generic" &&
        (name || (match[4] && match[4] !== ":") || attributes.includes("[active]")));
    // 表单值可能只出现在树的属性之后。这里仅使用上游已经脱敏的内容。
    const value = /^(?:textbox|searchbox|combobox|spinbutton|slider|generic|gridcell)$/.test(role)
      ? match[4]
      : undefined;
    const row = head + short + state + (value && value !== ":" ? cutText(value, 128) : "");
    (target ? controls : other).push(row);
  }
  if (!controls.length && !other.length) return tree;
  // 空的 contenteditable 与装饰性容器可能有相同的树节点，空间充足时保留这些候选。
  const primary = controls.join("\n");
  const fallback = other.join("\n");
  return !primary
    ? fallback
    : fallback && primary.length + fallback.length < 1_600
      ? primary + "\n" + fallback
      : primary;
};

// 按时间顺序输出，同时为最近一次失败留位，即使它后面出现了许多正常请求。
const recent = <A>(entries: readonly A[], count: number, failed: (entry: A) => boolean) => {
  const start = Math.max(0, entries.length - count);
  const important = count > 1 && start > 0 ? entries.findLastIndex(failed) : -1;
  return important >= 0 && important < start
    ? [entries[important]!, ...entries.slice(start + 1)]
    : entries.slice(start);
};

const cutTree = (tree: string, chars: number) => {
  if (tree.length <= chars) return tree;
  // 长段落可能挤掉所有操作目标，在这种情况下从首个含引用的完整行开始。
  const firstRef = tree.indexOf("[ref=");
  const start = firstRef >= chars ? tree.lastIndexOf("\n", firstRef) + 1 : 0;
  // 无论精简还是详细模式，列表首尾都可能有导航、输入框和提交按钮。
  const lastRef = tree.lastIndexOf("[ref=");
  if (firstRef >= 0 && lastRef >= start + chars && chars >= 160) {
    const tailEnd = tree.indexOf("\n", lastRef);
    const tail = tree.slice(0, tailEnd < 0 ? tree.length : tailEnd);
    const tailStart = tail.indexOf("\n", tail.length - Math.floor(chars * 0.4)) + 1;
    const headEnd = tree.lastIndexOf("\n", start + chars - (tail.length - tailStart));
    if (tailStart > 0 && headEnd > start && headEnd < tailStart) {
      return `${start ? "…\n" : ""}${tree.slice(start, headEnd)}\n…\n${tail.slice(tailStart)}`;
    }
  }
  const end = tree.lastIndexOf("\n", start + chars);
  if (end > start) return `${start ? "…\n" : ""}${tree.slice(start, end)}\n…`;
  const prefix = cutText(tree.slice(start), chars);
  const partialRef = prefix.lastIndexOf("[ref=");
  return partialRef > prefix.lastIndexOf("]") ? `${prefix.slice(0, partialRef)}…` : prefix;
};

function renderSnapshot(metadata: SnapshotMetadata, compact: boolean) {
  const { accessibilityTree, visibleText, url, title, loadError, screenshotPath } = metadata;
  const source = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  const omitted: string[] = [];
  if (accessibilityTree !== undefined && source === undefined) {
    omitted.push("accessibilityTree (use preview_inspect with action=evaluate)");
  }
  const identifierChars = compact ? 320 : MAX_SNAPSHOT_IDENTIFIER_CHARS;
  const identifierBytes = compact ? 360 : 5_000;
  const logChars = compact ? 160 : 500;
  const logBytes = compact ? 200 : 1_500;
  const identity = {
    url: clip(url, identifierChars, identifierBytes),
    title: clip(title, identifierChars, identifierBytes),
    loading: metadata.loading,
    ...(metadata.viewport ? { viewport: metadata.viewport } : {}),
    ...(metadata.devicePixelRatio === undefined
      ? {}
      : { devicePixelRatio: metadata.devicePixelRatio }),
    ...(metadata.screenshotScale === undefined
      ? {}
      : { screenshotScale: metadata.screenshotScale }),
    ...(loadError ? { loadError: clipEntry(loadError, logChars, logBytes) } : {}),
    screenshot: {
      mimeType: "image/png" as const,
      width: metadata.screenshot.width,
      height: metadata.screenshot.height,
    },
    ...(metadata.savedScreenshot === undefined
      ? {}
      : { savedScreenshot: metadata.savedScreenshot }),
    ...(screenshotPath === undefined ? {} : { screenshotPath }),
  };
  if (identity.url !== url || identity.title !== title) {
    omitted.push(`url or title after ${identifierChars} characters`);
  }
  if (loadError && JSON.stringify(loadError) !== JSON.stringify(identity.loadError)) {
    omitted.push("loadError text");
  }
  const tail = <A extends object>(
    entries: ReadonlyArray<A>,
    label: string,
    failed: (entry: A) => boolean,
  ) => {
    const cap = compact ? 4 : MAX_LOG_ENTRIES;
    if (entries.length > cap) omitted.push(`${entries.length - cap} older ${label}`);
    let shortened = false;
    const result = recent(entries, cap, failed).map((entry) => {
      const clipped = clipEntry(entry, logChars, logBytes);
      if (!shortened && JSON.stringify(entry) !== JSON.stringify(clipped)) shortened = true;
      return clipped;
    });
    if (shortened) omitted.push(`${label} text after ${logChars} characters`);
    return { length: result.length, take: (count: number) => recent(result, count, failed) };
  };
  const logs = {
    consoleEntries: tail(
      metadata.consoleEntries,
      LOG_LABELS.consoleEntries,
      (entry) => entry.level === "error",
    ),
    networkEntries: tail(
      metadata.networkEntries,
      LOG_LABELS.networkEntries,
      (entry) => entry.failed || (entry.status ?? 0) >= 400,
    ),
    actionTimeline: tail(
      metadata.actionTimeline,
      LOG_LABELS.actionTimeline,
      (entry) => entry.status === "failed" || entry.status === "interrupted",
    ),
  };
  const keep = {
    consoleEntries: logs.consoleEntries.length,
    networkEntries: logs.networkEntries.length,
    actionTimeline: logs.actionTimeline.length,
  };
  const tree = compact && source ? compactTree(source) : source;
  if (tree !== source) omitted.push("non-interactive text and geometry");
  let textChars = Math.min(visibleText.length, compact ? 1_024 : 8_000);
  let treeChars = Math.min(tree?.length ?? 0, compact ? 3_600 : 20_000);
  const render = () => {
    const skipped = [...omitted];
    const visible = cutText(visibleText, textChars);
    const aria = tree === undefined ? undefined : cutTree(tree, treeChars);
    if (textChars < visibleText.length) {
      skipped.push(
        `visibleText after ${textChars} characters (use preview_inspect with action=evaluate for more)`,
      );
    }
    if (tree && aria !== tree)
      skipped.push(`accessibilityTree trimmed to about ${treeChars} characters`);
    for (const key of LOG_KEYS) {
      const count = logs[key].length - keep[key];
      if (count > 0) skipped.push(`${count} of ${logs[key].length} ${key}`);
    }
    const value = {
      ...identity,
      visibleText: visible,
      ...(aria === undefined ? {} : { accessibilityTree: aria }),
      consoleEntries: logs.consoleEntries.take(keep.consoleEntries),
      networkEntries: logs.networkEntries.take(keep.networkEntries),
      actionTimeline: logs.actionTimeline.take(keep.actionTimeline),
    };
    const text = JSON.stringify(value);
    const structuredContent = skipped.length === 0 ? value : { ...value, omitted: skipped };
    const content = [
      { type: "text" as const, text: JSON.stringify({ url: identity.url }) },
      { type: "text" as const, text },
      ...(skipped.length === 0
        ? []
        : [
            {
              type: "text" as const,
              text: `Snapshot text was bounded. Omitted: ${skipped.join("; ")}.`,
            },
          ]),
    ];
    return { structuredContent, content };
  };

  // 每类保留最新记录。复杂页面优先给可操作节点留空间，避免一段长正文耗尽整个预算。
  const floor = compact ? 256 : 2_000;
  const shrink = (chars: number) =>
    chars > floor ? Math.max(floor, Math.floor(chars / 2)) : Math.floor(chars / 2);
  for (;;) {
    const result = render();
    const fits = compact
      ? jsonBytes(result) <= COMPACT_RESPONSE_BYTES
      : jsonBytes(result.structuredContent) <= MAX_SNAPSHOT_TEXT_BYTES;
    if (fits) return result;
    const log = LOG_KEYS.find((key) => keep[key] > (compact ? 2 : 4));
    if (log) keep[log] = Math.ceil(keep[log] / 2);
    else if (textChars > (compact && treeChars > 1_024 ? 1_024 : floor))
      textChars = shrink(textChars);
    else if (treeChars > floor) treeChars = shrink(treeChars);
    else if (LOG_KEYS.some((key) => keep[key] > 1)) {
      for (const key of LOG_KEYS) keep[key] = Math.min(keep[key], 1);
    } else if (textChars > 0) textChars = shrink(textChars);
    else if (treeChars > 0) treeChars = shrink(treeChars);
    else {
      const key = LOG_KEYS.find((candidate) => keep[candidate] > 0);
      if (!key) return result;
      keep[key] = 0;
    }
  }
}

/** 自动模式按真实 MCP 响应体计费，短树也可能被正文、网络记录和双重转义撑大。 */
export function boundSnapshotMetadata(metadata: SnapshotMetadata, compact?: boolean) {
  if (compact !== undefined) return renderSnapshot(metadata, compact);
  const tree = metadata.accessibilityTree;
  const length = metadata.visibleText.length + (typeof tree === "string" ? tree.length : 0);
  if (length * 2 > COMPACT_RESPONSE_BYTES) return renderSnapshot(metadata, true);
  const complete = renderSnapshot(metadata, false);
  return jsonBytes(complete) <= COMPACT_RESPONSE_BYTES ? complete : renderSnapshot(metadata, true);
}
