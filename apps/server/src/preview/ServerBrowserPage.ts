// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Playwright callbacks run outside the Effect runtime.

import {
  type BrowserRecordingFrameRate,
  type PreviewReportProfilesInput,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type PreviewAutomationClickInput,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationDragInput,
  type PreviewAutomationEvaluateInput,
  type PreviewAutomationHoverInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationPressInput,
  type PreviewAutomationScrollInput,
  type PreviewAutomationSelectInput,
  type PreviewAutomationSelectResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationSnapshotStage,
  type PreviewAutomationTypeInput,
  type PreviewAutomationUploadInput,
  type PreviewAutomationWaitForInput,
} from "@prismux/core-contracts";
import { constVoid } from "effect/Function";
import * as Schema from "effect/Schema";
import type { CDPSession, ConsoleMessage, Frame, Locator, Page } from "playwright-core";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { TREE_LINE, viewportSnapshot } from "./ServerBrowserViewportSnapshot.ts";
import { BrowserControlInterrupted } from "./SessionControl.ts";

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const MAX_EVALUATION_BYTES = 64_000;
const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
// Two attempts must fit in a snapshot's 10-second deadline.
const SCREENSHOT_TIMEOUT_MS = 3_000;
// 首个 100 毫秒内尽快捕捉交互后的变化，长等待仍按原频率检查。
const WAIT_EARLY_POLLS_MS = [10, 15, 25, 50] as const;
const WAIT_POLL_MS = 100;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;

export class ServerBrowserOperationError extends Schema.TaggedError<ServerBrowserOperationError>()(
  "ServerBrowserOperationError",
  {
    tag: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isServerBrowserOperationError = Schema.is(ServerBrowserOperationError);

export const toOperationError = (
  cause: unknown,
  timeoutMs?: number,
): ServerBrowserOperationError => {
  if (isBrowserControlInterrupted(cause))
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationControlInterruptedError",
      message: cause.message,
      detail: cause.reason,
    });
  if (isServerBrowserOperationError(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: withActionabilityReason(firstLine, cause),
      detail: timeoutMs === undefined ? undefined : { timeoutMs },
    });
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationInvalidSelectorError",
      message: firstLine,
    });
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: firstLine,
    });
  }
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: firstLine,
  });
};

/** Playwright puts why an element was not actionable in its call log, below the first line. */
const withActionabilityReason = (message: string, cause: Error) => {
  // Playwright dims call-log lines with ANSI escapes when colour is on.
  const reason = NodeUtil.stripVTControlCharacters(cause.message)
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("- element is "))
    ?.slice(2);
  return reason === undefined ? message : `${message} Playwright last saw: ${reason}.`;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const TARGET_COUNT_MS = 250;
const MAX_TARGET_CHARS = 200;

const pageRefs = new WeakMap<
  Page,
  { generation: string; refs: Map<string, string>; typing?: AbortController }
>();
// A compact runtime namespace prevents old refs from aliasing after a server restart.
const refNamespace = NodeCrypto.randomUUID().slice(0, 8);
let snapshotSequence = 0;
const nextRefGeneration = () => `${refNamespace}-${(++snapshotSequence).toString(36)}`;

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
    state.typing?.abort();
    delete state.typing;
  }
};

const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = { generation: nextRefGeneration(), refs: new Map<string, string>() };
    pageRefs.set(page, state);
    page.on("framenavigated", () => invalidateRefs(page));
    page.on("framedetached", () => invalidateRefs(page));
  }
  return state;
};

const directRef = (selector: string) => /^\s*aria-ref\s*=\s*(\S+)\s*$/.exec(selector)?.[1];

const staleRefError = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationInvalidSelectorError",
    message:
      "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
    detail: { staleRef: true },
  });

const targetLocator = (
  page: Page,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
): Locator | null => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = directRef(selector);
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    if (nativeRef === undefined) throw staleRefError();
    return page.locator(`aria-ref=${nativeRef}`);
  }
  // Playwright's strict locators reject ambiguous controls rather than acting on row one.
  return page.locator(selector);
};

export type PointerReporter = (
  point: { readonly x: number; readonly y: number },
  phase: "move" | "click",
) => Promise<void>;

// Locator.scrollIntoViewIfNeeded resolves its node once and fails when the page replaces it; the
// input actions after it re-resolve, so the scroll does too, within the same timeout.
const DETACHED = /^locator\.scrollIntoViewIfNeeded: Element is not attached to the DOM(?:\n|$)/;

const scrollIntoView = async (locator: Locator, timeout: number) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await locator.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      if (!(cause instanceof Error && DETACHED.test(cause.message)) || Date.now() >= deadline) {
        throw cause;
      }
    }
  }
};

// 只用于判断是否需要为指针预滚动。坐标仍由 Playwright 读取，真正的输入仍做完整可操作性检查。
const pointerTargetInView = async (locator: Locator, timeout: number) => {
  // 探测只提供是否可跳过预滚动的提示，页面脚本不应占满操作的超时预算。
  const budget = Math.min(100, Math.max(1, Math.floor(timeout / 2)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), budget);
  });
  try {
    const visible = locator.evaluateAll(async (elements) => {
      // 一次查询读取当前匹配项，不额外等待目标。未出现或不唯一时回到原生严格定位。
      if (elements.length !== 1) return false;
      const element = elements[0]!;
      try {
        const view = element.ownerDocument.defaultView;
        // 子框架坐标相对自身视口，交给原有的跨框架滚动流程。
        if (!view || view !== view.top || !element.isConnected) return false;
        if (element.getClientRects().length !== 1) return false;
        const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
        if (
          width < 2 ||
          height < 2 ||
          left < 0 ||
          top < 0 ||
          right > view.innerWidth ||
          bottom > view.innerHeight
        )
          return false;

        // 边框可能在主视口内，却被嵌套滚动容器裁切。在元素所属的根上检查，兼容 Shadow DOM。
        const root = element.getRootNode();
        const hits = (x: number, y: number) => element.contains(root.elementFromPoint(x, y));
        const x = left + width / 2;
        const y = top + height / 2;
        if (
          !hits(x, y) ||
          !hits(left + 0.5, y) ||
          !hits(right - 0.5, y) ||
          !hits(x, top + 0.5) ||
          !hits(x, bottom - 0.5)
        )
          return false;
        // 平滑滚动、脚本或祖先动画都可能移动目标，跨一帧复核后再上报录制指针。
        await new Promise<void>((resolve) => view.requestAnimationFrame(() => resolve()));
        const current = element.getBoundingClientRect();
        return (
          element.isConnected &&
          current.left === left &&
          current.top === top &&
          current.width === width &&
          current.height === height
        );
      } catch {
        // 页面可覆写 DOM 方法。异常可能含表单值，只回退到 Playwright。
        return false;
      }
    });
    return (await Promise.race([visible, expired])) === true;
  } catch (cause) {
    if (isTimeout(cause)) return false;
    throw cause;
  } finally {
    clearTimeout(timer);
  }
};

const locatorPoint = async (page: Page, locator: Locator, timeout: () => number) => {
  const box = await locator.boundingBox({ timeout: timeout() });
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
};

const checkPointerDeadline = (deadline: number, timeoutMs: number) => {
  if (Date.now() < deadline) return;
  throw new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: "指针就绪前操作已超时，未向页面发送输入。",
    detail: { timeoutMs },
  });
};

const preparePointer = async (
  page: Page,
  locator: Locator | null,
  input: PreviewAutomationHoverInput,
  phase: "move" | "click",
  pointer?: PointerReporter,
) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 没有直播、桌面或录屏需要投影时，原生输入已包含自动滚动和可操作性检查。
  if (locator !== null && !pointer) return { point: null, timeout: timeoutMs };
  const deadline = Date.now() + timeoutMs;
  // 全部步骤共享同一截止时间。Playwright 将 0 视作永不超时。
  const remaining = () => Math.max(1, deadline - Date.now());
  if (locator !== null && !(await pointerTargetInView(locator, remaining()))) {
    await scrollIntoView(locator, remaining());
  }
  const point =
    locator === null
      ? { x: input.x ?? 0, y: input.y ?? 0 }
      : await locatorPoint(page, locator, remaining);
  if (pointer) {
    // 录制回调须在交接控制权前排空，超时后不能再向页面派发输入。
    checkPointerDeadline(deadline, timeoutMs);
    await pointer(point, phase);
    checkPointerDeadline(deadline, timeoutMs);
  }
  return { point, timeout: remaining() };
};

type TextRun = readonly [text: string, start: number, end: number];
type FrameViewport = {
  readonly index: number;
  readonly scope: string;
  readonly context: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};
type ViewportLayout = {
  readonly index: number;
  readonly runs: TextRun[];
  readonly visibleBoxes: string[];
  readonly overlaps: Array<[key: string, index: number]>;
  readonly frames: Record<number, FrameViewport>;
};

// Playwright 会把整段正文合并到一个矩形，甚至把多段合成没有矩形的 text 行。
// 存在密码时只额外保留可见区间两侧有限的上下文，供 visibleRun 先脱敏再裁切。
const VIEWPORT_LAYOUT = `((viewport) => {
  if (!viewport) return;
  const runs = [];
  const frames = {};
  const range = document.createRange();
  const intersects = (r, clip) => r.width > 0 && r.height > 0 &&
    Math.max(r.left, clip.left) < Math.min(r.right, clip.right) &&
    Math.max(r.top, clip.top) < Math.min(r.bottom, clip.bottom);
  // 可访问性树可能折叠滚动容器。用实际 DOM 祖先计算裁剪区，子元素可溢出普通父框。
  const clips = new WeakMap();
  const parentOf = (node) => node.assignedSlot || node.parentElement || node.getRootNode().host;
  // 滚动区不含边框和滚动条，iframe 的子页还要扣除内边距。
  const clientBox = (node, rect, padding) => {
    const sx = node.offsetWidth ? rect.width / node.offsetWidth : 1;
    const sy = node.offsetHeight ? rect.height / node.offsetHeight : 1;
    const x = rect.left + node.clientLeft * sx, y = rect.top + node.clientTop * sy;
    return {
      sx, sy,
      left: x + (padding ? parseFloat(padding.paddingLeft) * sx : 0),
      top: y + (padding ? parseFloat(padding.paddingTop) * sy : 0),
      right: x + (node.clientWidth - (padding ? parseFloat(padding.paddingRight) : 0)) * sx,
      bottom: y + (node.clientHeight - (padding ? parseFloat(padding.paddingBottom) : 0)) * sy,
    };
  };
  const clipOf = (node) => {
    if (!node || node === document.documentElement) return viewport;
    if (clips.has(node)) return clips.get(node);
    const style = getComputedStyle(node);
    let clip = style.position === "fixed" ? viewport : clipOf(parentOf(node));
    const x = style.overflowX !== "visible";
    const y = style.overflowY !== "visible";
    if (x || y) {
      const rect = clientBox(node, node.getBoundingClientRect());
      clip = {
        left: x ? Math.max(clip.left, rect.left) : clip.left,
        top: y ? Math.max(clip.top, rect.top) : clip.top,
        right: x ? Math.min(clip.right, rect.right) : clip.right,
        bottom: y ? Math.min(clip.bottom, rect.bottom) : clip.bottom,
      };
    }
    clips.set(node, clip);
    return clip;
  };
  const ambiguous = new Set(), visible = new Map();
  const context = viewport.context;
  let previous, prefix = "", remaining = 0;
  // 穿过屏幕边缘或祖先裁切边缘时，下一行和上一行都可能是同一口令的一部分。
  // 只拼接可渲染的非空字符，不把屏外节点加入输出区间。
  const outside = (text) => {
    previous = undefined;
    if (!context) return;
    const fragment = text.replace(/[\\s\\u200b\\u00ad]+/gu, "");
    if (!fragment) return;
    if (remaining > 0) {
      runs.at(-1)[0] += "\\n" + fragment.slice(0, remaining);
      remaining -= fragment.length;
    }
    prefix = (prefix + fragment).slice(-context);
  };
  const visit = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = root === document.body ? root : walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.shadowRoot) visit(node.shadowRoot);
        const rect = node.getBoundingClientRect();
        if (!intersects(rect, viewport)) continue;
        const key = viewport.scope + [rect.x, rect.y, rect.width, rect.height].map(Math.round).join(",");
        const style = getComputedStyle(node);
        const clip = style.position === "fixed" ? viewport : clipOf(parentOf(node));
        if (style.visibility !== "visible" || !intersects(rect, clip)) {
          ambiguous.add(key);
          continue;
        }
        const same = visible.get(key);
        if (same) same.push(node);
        else visible.set(key, [node]);
        if (node.localName === "iframe" && node.contentWindow) {
          if (same?.some((other) => other !== node && other.localName === "iframe")) ambiguous.add(key);
          // 以内容区为原点，把祖先的裁切区换算为子页 CSS 坐标。
          const index = Array.prototype.indexOf.call(window, node.contentWindow);
          const box = clientBox(node, rect, style);
          const left = Math.max(0, (clip.left - box.left) / box.sx);
          const top = Math.max(0, (clip.top - box.top) / box.sy);
          const right = (Math.min(clip.right, box.right) - box.left) / box.sx;
          const bottom = (Math.min(clip.bottom, box.bottom) - box.top) / box.sy;
          if (index >= 0 && right > left && bottom > top)
            frames[index] = { index, scope: key + "/", context, left, top, right, bottom };
        }
        continue;
      }
      if (!node.data.trim()) continue;
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const parent = parentOf(node);
      const clip = intersects(rect, viewport) ? clipOf(parent) : undefined;
      const onScreen = clip && intersects(rect, clip);
      if (!onScreen && !context) continue;
      const style = getComputedStyle(parent);
      if (style.visibility !== "visible" || style.webkitTextSecurity !== "none") continue;
      if (!onScreen) {
        outside(node.data);
        continue;
      }
      // 单一文本节点可能跨越数千行。只在发生换行和越界时二分定位首尾可见行。
      const boundary = (past) => {
        let low = 0, high = node.length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          range.setStart(node, mid);
          range.setEnd(node, mid + 1);
          if (past(range.getBoundingClientRect())) high = mid;
          else low = mid + 1;
        }
        return low;
      };
      let start = 0, end = node.length;
      if ((rect.left < clip.left || rect.right > clip.right) && range.getClientRects().length === 1) {
        const rtl = style.direction === "rtl";
        start = boundary((box) => rtl ? box.left < clip.right : box.right > clip.left);
        end = boundary((box) => rtl ? box.right <= clip.left : box.left >= clip.right);
      } else {
        if (rect.top < clip.top) start = boundary((box) => box.bottom > clip.top);
        if (rect.bottom > clip.bottom) end = boundary((box) => box.top >= clip.bottom);
      }
      if (start >= end) {
        outside(node.data);
        continue;
      }
      if (start > 0) outside(node.data.slice(0, start));
      const part = node.data.slice(start, end);
      const inline = previous && Math.abs(previous.right - rect.left) < 1 &&
        previous.bottom > rect.top && previous.top < rect.bottom;
      if (inline || (context && previous)) {
        const last = runs.at(-1);
        last[0] += (inline ? "" : "\\n") + part;
        last[2] = last[0].length;
      } else {
        const head = prefix ? prefix + "\\n" : "";
        runs.push([head + part, head.length, head.length + part.length]);
      }
      previous = rect;
      prefix = "";
      remaining = context;
      if (end < node.length) outside(node.data.slice(end));
    }
  };
  if (document.body) visit(document.body);
  const overlaps = [], positions = new Map();
  // 只在矩形发生冲突时，按 Playwright 的 CSS * 顺序编号，先当前文档再逐个开放影子根。
  const number = (root) => {
    const elements = root.querySelectorAll("*");
    for (const node of elements) positions.set(node, positions.size);
    for (const node of elements) if (node.shadowRoot) number(node.shadowRoot);
  };
  for (const key of ambiguous) {
    const nodes = visible.get(key);
    if (!nodes) continue;
    visible.delete(key);
    if (!positions.size) number(document);
    for (const node of nodes) {
      const index = positions.get(node);
      if (index === undefined) continue;
      overlaps.push([key, index]);
      if (node.localName !== "iframe") continue;
      const frame = frames[Array.prototype.indexOf.call(window, node.contentWindow)];
      if (frame) frame.scope = key + "#" + index + "/";
    }
  }
  return { index: viewport.index ?? 0, runs, visibleBoxes: [...visible.keys()], overlaps, frames };
})`;

const snapshotScript = (
  viewport: { width: number; height: number } | undefined,
  context: number,
) => `(() => {
  return {
    url: location.href,
    title: document.title,
    loading: document.readyState !== "complete",
    visibleText: ${
      viewport
        ? `${VIEWPORT_LAYOUT}({scope:"",context:${context},left:0,top:0,right:${viewport.width},bottom:${viewport.height}})`
        : 'document.body?.innerText || ""'
    },
  };
})()`;

const MASKED_VALUE = "••••••••";

// 先替换完整内容，再把原始边界换算到脱敏文本中。跨边界的密码始终只显示整组圆点。
const visibleRun = ([text, from, to]: TextRun, dotted: DottedPattern | undefined) => {
  // 未裁剪的节点留到拼接后统一处理，避免先遮住较短密码而漏出跨节点长密码的后半段。
  if (!dotted || (from === 0 && to === text.length)) return text.slice(from, to).trim();
  let start = from;
  let end = to;
  const masked = maskRanges(text, dottedRanges(text, dotted), (match, offset) => {
    if (offset < from)
      start += offset + match.length <= from ? MASKED_VALUE.length - match.length : offset - from;
    if (offset < to) end += MASKED_VALUE.length - Math.min(to - offset, match.length);
    return MASKED_VALUE;
  });
  return masked.slice(start, end).trim();
};

/**
 * A `data:` URL carries its content, which can be a whole file, and URLs and diagnostics
 * reach tool results and provider logs. Keeps only the media type: the payload can hold any
 * character and parameters are page-chosen too.
 */
export const withoutDataPayload = (url: string) => {
  // Read the scheme as a browser would: it ignores leading controls and spaces, and tabs and
  // newlines anywhere. A snapshot's YAML value may be quoted and escaped; an escape that isn't a
  // tab or newline still decodes to something that can't start a scheme.
  const value = url
    .replace(/^["']/, "")
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" }[code] ?? "\u0001"),
    )
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : "";
  return `data:${mediaType},…`;
};

/**
 * Chromium's own console messages, which carry no arguments, quote `data:` URLs whole, as in a
 * blocked navigation or a CSP violation. Everything after the first one goes, since Chromium
 * accepts any type and a payload can hold any character. What a page logs itself is its own
 * text, like anything else it shows, so it stays.
 */
export const consoleText = (message: ConsoleMessage) =>
  message.args().length > 0
    ? message.text()
    : message.text().replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

// Split on LF alone: a value keeps any U+2028 that a multiline regex would treat as a line end.
const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const url = /^(\s*- \/url: )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join("\n");

// The broker waits 15s for the host; a snapshot, retry included, answers well before.
const SNAPSHOT_TIMEOUT_MS = 10_000;
const FRAME_ANSWER_MS = 1_000;

// Include password and CSS-masked text in open shadow roots, normalized like accessible text.
const DOTTED_SCRIPT = `(() => {
  const values = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot);
      const field = element.localName === "input" || element.localName === "textarea";
      if (!field && !element.isContentEditable) continue;
      const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
      if (element.type !== "password" && (dots === "none" || dots === "")) continue;
      // Raw as page text shows it, and normalized as the tree does.
      for (const value of field ? [element.value, element.defaultValue] : [element.textContent ?? ""])
        values.push(value, value.replace(/[\\u200b\\u00ad]/g, "").trim().replace(/\\s+/g, " "));
    }
  };
  visit(document);
  return [...new Set(values.filter((value) => value.trim()))];
})()`;

const pageChanged = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: "The page changed while capturing its snapshot. Take another snapshot.",
  });

type SnapshotStage = typeof PreviewAutomationSnapshotStage.Type;

/**
 * Running stages are counted, since a retry can overlap the previous attempt's unanswered
 * screenshot. A stage whose own timeout fired has stopped running but is still the cause.
 */
interface SnapshotStages {
  readonly running: Map<SnapshotStage, number>;
  readonly timedOut: Set<SnapshotStage>;
}

const snapshotTimedOut = (stages?: SnapshotStages) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `Snapshot capture timed out after ${SNAPSHOT_TIMEOUT_MS}ms. Try the snapshot again.`,
    detail: {
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      pendingStages: stages ? [...new Set([...stages.timedOut, ...stages.running.keys()])] : [],
    },
  });

const frameUnanswered = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    detail: { timeoutMs: FRAME_ANSWER_MS, pendingStages: ["frames"] },
  });

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === "TimeoutError";

const VALUE_TOO_LONG = "A password field holds a value too long to hide, so no snapshot was taken.";

/** Reuse one CDP session per out-of-process frame across snapshots. */
const frameSessions = new WeakMap<Frame, Promise<CDPSession>>();

/** Returns undefined on failure or frame timeout. */
const answered = <A>(promise: Promise<A>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), FRAME_ANSWER_MS);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

/** Isolated worlds prevent spoofing; desktop out-of-process frames use page worlds. Missing own-frame reads or changed frames fail; other missing reads return undefined. */
const openReaders = async (page: Page, cdp: CDPSession) => {
  const frames = page.frames();
  const owners = new Map<Frame, CDPSession | null | undefined>(
    await Promise.all(
      frames.map(async (frame) => {
        if (frame === page.mainFrame()) return [frame, cdp] as const;
        const session = frameSessions.get(frame) ?? page.context().newCDPSession(frame);
        frameSessions.set(frame, session);
        try {
          return [frame, await session] as const;
        } catch (cause) {
          frameSessions.delete(frame);
          // CdpRelay supports only the page; other refusals fall back to the parent session, failing if the frame is absent.
          const desktop = String(cause).includes("Only this preview tab's page can be attached");
          return [frame, desktop ? null : undefined] as const;
        }
      }),
    ),
  );
  const ownerOf = (frame: Frame): CDPSession | null => {
    const owner = owners.get(frame);
    if (owner !== undefined) return owner;
    const parent = frame.parentFrame();
    return parent ? ownerOf(parent) : null;
  };
  const sessionReader = (frame: Frame, session: CDPSession) => {
    const owned = frames.filter((each) => ownerOf(each) === session);
    const open = async () => {
      const { frameTree } = await session.send("Page.getFrameTree");
      const ids = (node: typeof frameTree): Array<string> => [
        node.frame.id,
        ...(node.childFrames ?? []).flatMap(ids),
      ];
      // A frame Playwright knows but this session doesn't would go unread.
      if (ids(frameTree).length !== owned.length) throw pageChanged();
      return Promise.all(
        ids(frameTree).map(async (frameId) => {
          const world = await session.send("Page.createIsolatedWorld", {
            frameId,
            worldName: "prismux-preview",
          });
          return world.executionContextId;
        }),
      );
    };
    let contexts: ReturnType<typeof open> | undefined;
    const read = async () => {
      const values = (contexts ??= open()).then((ids) =>
        Promise.all(
          ids.map(async (contextId) => {
            const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
              contextId,
              expression: DOTTED_SCRIPT,
              returnByValue: true,
            });
            if (exceptionDetails) throw pageChanged();
            return result.value as Array<string>;
          }),
        ),
      );
      try {
        return (await values).flat();
      } catch (cause) {
        // The frame may have moved to another process; the next snapshot opens a new session.
        if (session !== cdp) {
          frameSessions.delete(frame);
          void session.detach().catch(constVoid);
        }
        throw cause;
      }
    };
    return { frames: owned, read };
  };
  const readers = [
    sessionReader(page.mainFrame(), cdp),
    ...frames.flatMap((frame) => {
      const owner = owners.get(frame);
      if (owner) return owner === cdp ? [] : [sessionReader(frame, owner)];
      const own = () => frame.evaluate(DOTTED_SCRIPT) as Promise<Array<string>>;
      return ownerOf(frame) === null ? [{ frames: [frame], read: own }] : [];
    }),
  ];
  return {
    readers,
    read: async (before?: ReadonlyArray<unknown>) => {
      const now = page.frames();
      if (now.length !== frames.length || now.some((frame, i) => frame !== frames[i])) {
        throw pageChanged();
      }
      return Promise.all(
        readers.map((reader, i) => {
          if (i === 0) return reader.read().catch(() => Promise.reject(pageChanged()));
          return before && !before[i] ? undefined : answered(reader.read());
        }),
      );
    },
  };
};

// 对密码及回显使用同一种空白规则，兼容密码自身的空格、换行和可访问文本省略的字符。
const TEXT_GAPS = /[\s\u200b\u00ad]+/gu;
type DottedPattern = { pattern: RegExp; words: ReadonlySet<string> };
type TextRange = readonly [from: number, to: number];

const dottedPattern = (values: ReadonlyArray<string>) => {
  const forms = new Set<string>();
  const words = new Set<string>();
  for (const value of values) {
    const json = JSON.stringify(value).slice(1, -1);
    // Playwright 的控制字符转义与 JSON 相近，未命名字符用 \xNN 表示。
    const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
      '\\"\b\f\n\r\t'.includes(char)
        ? JSON.stringify(char).slice(1, -1)
        : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
    for (const source of [value, json, quoted]) {
      const joined = source.replace(TEXT_GAPS, "");
      if (!joined) continue;
      for (const form of [joined, joined.replaceAll("'", "''")]) {
        forms.add(form);
        if (value.length < 4 || joined.length < 4) words.add(form);
      }
    }
  }
  if (!forms.size) return undefined;
  // 相同前缀优先匹配长值，字面量之间没有可变长度的正则分支。
  const sources = [...forms]
    .sort((a, b) => b.length - a.length)
    .map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  try {
    // 构造和编译错误可能包含密码，统一转成无原文的失败结果。
    const pattern = new RegExp(sources.join("|"), "gu");
    pattern.test("");
    pattern.test("\u2022");
    pattern.lastIndex = 0;
    return { pattern, words };
  } catch {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: VALUE_TOO_LONG,
    });
  }
};

// 布局、换行和可访问名称会在同一个值中插入空白。只在匹配时忽略这些间隔，
// 不给密码逐字插入可回溯的正则分支，也不替换未能拼成完整值的片段。
function* dottedRanges(text: string, { pattern, words }: DottedPattern): Generator<TextRange> {
  const joined = text.replace(TEXT_GAPS, "");
  // 两个游标只前进，按命中位置换算原文偏移，大文档无需为每个字符保存索引。
  const gaps = text.matchAll(TEXT_GAPS);
  let gap = gaps.next().value;
  let skipped = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(joined); match; match = pattern.exec(joined)) {
    while (gap && gap.index <= match.index + skipped) {
      skipped += gap[0].length;
      gap = gaps.next().value;
    }
    const from = match.index + skipped;
    const form = match[0];
    const short = words.has(form);
    let to = from + form.length;
    if (short || (gap && gap.index < to)) {
      // 短值以原文判断词边界。多个短值前缀相同时，选择边界有效的最长一个。
      to = from;
      if (!short || !/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, from - 2), from))) {
        let matched = 0;
        for (let i = from; i < text.length && matched < form.length; i++) {
          if (text[i] !== form[matched]) continue;
          matched++;
          if (short) {
            const prefix = form.slice(0, matched);
            if (!words.has(prefix) || (matched < form.length && !prefix.isWellFormed())) continue;
            if (/^[\p{L}\p{N}_]/u.test(text.slice(i + 1, i + 3))) continue;
            pattern.lastIndex = match.index + matched;
          }
          to = i + 1;
        }
      }
    }
    if (to === from) {
      // 无效的短值不能吞掉从下一个码点开始的密码。
      pattern.lastIndex = match.index + (form.codePointAt(0)! > 0xffff ? 2 : 1);
      continue;
    }
    yield [from, to];
  }
}

const maskRanges = (
  text: string,
  ranges: Iterable<TextRange>,
  replace: (match: string, offset: number) => string = () => MASKED_VALUE,
) => {
  const parts: string[] = [];
  let cursor = 0;
  for (const [from, to] of ranges) {
    if (from >= cursor) parts.push(text.slice(cursor, from), replace(text.slice(from, to), from));
    cursor = Math.max(cursor, to);
  }
  return cursor ? parts.join("") + text.slice(cursor) : text;
};

// 单个值也可能分散在多条 ARIA 节点中。只连接名称和正文，角色、引用、坐标与引号原样保留。
const maskTree = (tree: string, dotted: DottedPattern) => {
  const names: TextRange[] = [];
  const bodies: TextRange[] = [];
  const field = (from: number, to: number): TextRange | undefined =>
    from < to ? [from, to] : undefined;
  let offset = 0;
  for (const line of tree.split("\n")) {
    const node = TREE_LINE.exec(line);
    const end = offset + line.length;
    let label: TextRange | undefined;
    let value: TextRange | undefined;
    if (!node) {
      value = field(offset, end);
    } else {
      const [, heading = "", name = "", , body = ""] = node;
      const start = offset + heading.length;
      if (name) label = field(start + 2, start + name.length - 1);
      if (body.length > 2) {
        const quote = body[2];
        const quoted = (quote === '"' || quote === "'") && body.endsWith(quote);
        value = field(end - body.length + 2 + Number(quoted), end - Number(quoted));
      }
    }
    // 控件同时含名称和正文时，分别校验两列，避免一列打断另一列里的完整回显。
    if (label !== undefined || value !== undefined) {
      names.push(label ?? value!);
      bodies.push(value ?? label!);
    }
    offset = end + 1;
  }
  // 两列都从原文收集区间，再合并重叠命中，避免短密码的圆点打断另一列的长密码。
  const ranges: TextRange[] = [];
  const collect = (fields: TextRange[]) => {
    const text = fields.map(([from, to]) => tree.slice(from, to)).join("\n");
    let index = 0;
    let start = 0;
    for (const [from, to] of dottedRanges(text, dotted)) {
      while (index < fields.length) {
        const [left, right] = fields[index]!;
        const end = start + right - left;
        if (from < end) {
          ranges.push([left + Math.max(0, from - start), left + Math.min(end, to) - start]);
        }
        if (to <= end) break;
        start = end + 1;
        index++;
      }
    }
  };
  collect(bodies);
  if (names.some((name, i) => name !== bodies[i])) {
    collect(names);
    ranges.sort(([a], [b]) => a - b);
  }
  return maskRanges(tree, ranges);
};

/** Chromium sizes the capture, so the reported size is read from the PNG header. */
const pngSize = (base64: string) => {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

export const jpegSize = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8)
    throw new Error("Invalid JPEG screenshot.");
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error("Invalid JPEG screenshot.");
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error("Invalid JPEG screenshot.");
};

const scaledSize = (size: { readonly width: number; readonly height: number }, scale: number) =>
  scale < 1
    ? { width: Math.round(size.width * scale), height: Math.round(size.height * scale) }
    : size;

type CssMetrics = {
  readonly width: number;
  readonly height: number;
  readonly ratio: number;
  readonly contextId?: number;
  readonly pageX?: number;
  readonly pageY?: number;
  readonly pixels?: { readonly width: number; readonly height: number };
};

// 桌面原生缩放后，innerWidth/Height 丢掉不足一个 CSS 像素的小数，而视觉视口不含滚动条。
// 媒体查询包含滚动条，在这一小段区间内按半个设备像素的分界查出 Chromium 的实际取整值。
const DISPLAY_METRICS = `(() => {
  const ratio = devicePixelRatio;
  const pixels = (axis, size) => {
    let low = Math.floor((size - 1) * ratio);
    let high = Math.ceil((size + 1) * ratio);
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (matchMedia("(min-" + axis + ": " + ((mid + 0.5) / ratio) + "px)").matches) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  return {
    ratio, width: innerWidth, height: innerHeight,
    pixels: { width: pixels("width", innerWidth), height: pixels("height", innerHeight) },
  };
})()`;

/**
 * A page's display ratio and CSS viewport, read in an isolated world since page script can
 * reassign `devicePixelRatio`, `innerWidth`, and `innerHeight` in its own, and its page zoom.
 */
const readPageMetrics = async (cdp: CDPSession, measureDisplay = false) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "prismux-preview-metrics",
  });
  let { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
  // Desktop zoom applies asynchronously; bracket the CSS metrics to reject a torn read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const zoom = cssVisualViewport.zoom ?? 1;
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
      expression: measureDisplay
        ? DISPLAY_METRICS
        : "({ ratio: devicePixelRatio, width: innerWidth, height: innerHeight })",
      contextId: executionContextId,
      returnByValue: true,
    });
    if (exceptionDetails) throw pageChanged();
    ({ cssVisualViewport } = await cdp.send("Page.getLayoutMetrics"));
    if ((cssVisualViewport.zoom ?? 1) === zoom) {
      const metrics = result.value as CssMetrics;
      return {
        ...metrics,
        zoom,
        contextId: executionContextId,
        pageX: cssVisualViewport.pageX ?? 0,
        pageY: cssVisualViewport.pageY ?? 0,
      };
    }
  }
  throw new Error(
    "The page's zoom kept changing while the snapshot read its size. Try the snapshot again.",
  );
};

// Never pass a clip scale < 1: Chromium mirrors the top-left of the page into a `backdrop-filter`
// in any capture it shrinks. A scale=1 clip preserves backdrop-filter and avoids host-window cropping.
export const captureViewport = async (
  cdp: CDPSession,
  options: {
    readonly format: "png" | "jpeg";
    readonly quality?: number;
    readonly clip?: {
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly scale: number;
    };
  },
) => {
  const capture = cdp.send("Page.captureScreenshot", {
    format: options.format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
    ...(options.clip === undefined ? {} : { clip: options.clip }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message:
              "The browser is not producing screenshot frames. For a desktop tab, show or restore the Prismux window and try again.",
          }),
        ),
      SCREENSHOT_TIMEOUT_MS,
    );
  });
  // Hidden native guests can leave CDP captures pending forever. This deadline also
  // releases a viewer's still-capture lock, which an agent snapshot may be waiting for.
  const { data } = await Promise.race([capture, expired]).finally(() => clearTimeout(timer));
  return data;
};

export const captureFinalRecordingFrame = (cdp: CDPSession, quality: number) =>
  answered(
    cdp
      .send("Runtime.evaluate", {
        // Capture the destination of finite transitions, not their initially transparent frame.
        expression: `(async () => {
          const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await paint();
          await Promise.allSettled(document.getAnimations()
            .filter(animation => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity)
            .map(animation => animation.finished));
          await paint();
        })()`,
        awaitPromise: true,
      })
      .then(() => captureViewport(cdp, { format: "jpeg", quality })),
  );

/** Runs in the page's own isolated world, as the server has no image library. */
const SHRINK_PNG = `async function (png, width, height) {
  const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  // Namespaced, as an XML document's createElement makes a plain element with no getContext.
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
}`;

const shrinkPng = async (cdp: CDPSession, png: string, scale: number) => {
  const size = pngSize(png);
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "prismux-preview-screenshot",
  });
  const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
    functionDeclaration: SHRINK_PNG,
    executionContextId,
    arguments: [
      { value: png },
      { value: Math.round(size.width * scale) },
      { value: Math.round(size.height * scale) },
    ],
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error("The snapshot could not shrink its screenshot.");
  return result.value as string;
};

const captureFullViewportPng = async (
  cdp: CDPSession,
  css: CssMetrics,
  renderScale: number | "display",
) => {
  const initial = await captureViewport(cdp, { format: "png" });
  if (renderScale !== "display" || css.width <= 0 || css.height <= 0 || css.ratio <= 0) {
    return initial;
  }
  const actual = pngSize(initial);
  const expectedWidth = css.pixels?.width ?? Math.round(css.width * css.ratio);
  const expectedHeight = css.pixels?.height ?? Math.round(css.height * css.ratio);
  if (
    Math.abs(actual.width - expectedWidth) <= 4 &&
    Math.abs(actual.height - expectedHeight) <= 4
  ) {
    return initial;
  }
  const initialDelta =
    Math.abs(actual.width - expectedWidth) + Math.abs(actual.height - expectedHeight);
  try {
    const clipped = await captureViewport(cdp, {
      format: "png",
      clip: {
        x: css.pageX ?? 0,
        y: css.pageY ?? 0,
        width: css.width,
        height: css.height,
        scale: 1,
      },
    });
    const retried = pngSize(clipped);
    const retriedDelta =
      Math.abs(retried.width - expectedWidth) + Math.abs(retried.height - expectedHeight);
    return retriedDelta < initialDelta ? clipped : initial;
  } catch {
    return initial;
  }
};

type SnapshotInput = {
  readonly page: Page;
  readonly cdp: CDPSession;
  /** Headless pages render at the scale the server set; a desktop page at its display's. */
  readonly renderScale: number | "display";
  readonly fullScreenshot?: boolean | undefined;
  readonly viewportOnly?: boolean | undefined;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
};

/** The scale a page renders at and its viewport in device-independent pixels. */
const renderingOf = async (input: SnapshotInput, measurePixels: boolean) => {
  if (input.renderScale !== "display") {
    const viewport = input.page.viewportSize() ?? { width: 1280, height: 800 };
    // 无头缩放通过 CDP 覆盖了 CSS 尺寸与像素比，Playwright 仍报告覆盖前的面板尺寸。
    const metrics = input.viewportOnly === true ? await readPageMetrics(input.cdp) : undefined;
    const css: CssMetrics =
      metrics?.width && metrics.height && metrics.ratio
        ? metrics
        : { ...viewport, ratio: input.renderScale };
    return { renderScale: input.renderScale, viewport, css };
  }
  // The display ratio a desktop page reports includes its page zoom, and its sizes are CSS pixels.
  const page = await readPageMetrics(input.cdp, measurePixels);
  return {
    css: page,
    renderScale: page.ratio / page.zoom,
    viewport: {
      width: Math.round(page.width * page.zoom),
      height: Math.round(page.height * page.zoom),
    },
  };
};

type SnapshotPageState = Pick<PreviewAutomationSnapshot, "url" | "title" | "loading"> & {
  readonly visibleText: string | ViewportLayout;
};

// 跨域子页可能与主页面共用进程，也可能有独立会话。复用已打开的会话，只在隔离环境中测量。
const includeFrameLayouts = async (input: SnapshotInput, root: ViewportLayout) => {
  if (!Object.keys(root.frames).length) return root;
  const children = new Map<string, Array<{ id: string; session: CDPSession }>>();
  const sessions = [Promise.resolve(input.cdp)];
  for (const frame of input.page.frames()) {
    const session = frameSessions.get(frame);
    if (session) sessions.push(session);
  }
  let rootId = "";
  await Promise.all(
    sessions.map(async (pending) => {
      const session = await pending;
      const reply = await answered(session.send("Page.getFrameTree"));
      if (!reply) return;
      const { frameTree } = reply;
      if (session === input.cdp) rootId = frameTree.frame.id;
      const visit = (node: typeof frameTree) => {
        const { id, parentId } = node.frame;
        if (parentId) {
          const siblings = children.get(parentId) ?? [];
          siblings.push({ id, session });
          children.set(parentId, siblings);
        }
        node.childFrames?.forEach(visit);
      };
      visit(frameTree);
    }),
  );
  const collect = async (id: string, layout: ViewportLayout): Promise<ViewportLayout[]> => {
    if (!Object.keys(layout.frames).length) return [layout];
    const frames = JSON.stringify(layout.frames);
    const nested: ViewportLayout[][] = [];
    await Promise.all(
      (children.get(id) ?? []).map(async ({ id: childId, session }) => {
        // CDP 的子树顺序不一定等于 DOM 顺序。跨源窗口也能比较身份，无须读取其页面内容。
        const measure = async () => {
          const { executionContextId } = await session.send("Page.createIsolatedWorld", {
            frameId: childId,
            worldName: "prismux-preview-metrics",
          });
          const { result } = await session.send("Runtime.evaluate", {
            contextId: executionContextId,
            expression: `${VIEWPORT_LAYOUT}(${frames}[Array.prototype.indexOf.call(parent, window)])`,
            returnByValue: true,
          });
          return result.value as ViewportLayout | undefined;
        };
        const child = await answered(measure());
        if (child) nested[child.index] = await collect(childId, child);
      }),
    );
    return [layout, ...nested.flat()];
  };
  const layouts = await collect(rootId, root);
  return {
    index: root.index,
    runs: layouts.flatMap((layout) => layout.runs),
    visibleBoxes: layouts.flatMap((layout) => layout.visibleBoxes),
    overlaps: layouts.flatMap((layout) => layout.overlaps),
    frames: {},
  };
};

// 只在矩形冲突时核对 DOM 身份。限制额外查询次数，无法确认的目标保守省略。
const MAX_OVERLAP_CHECKS = 32;
const checkViewportOverlaps = async (page: Page, tree: string, layout: ViewportLayout) => {
  const byBox = Map.groupBy(layout.overlaps, ([key]) => key.slice(key.lastIndexOf("/") + 1));
  const checks: Array<Promise<readonly [string, string] | undefined>> = [];
  for (const line of tree.split("\n")) {
    if (checks.length >= MAX_OVERLAP_CHECKS) break;
    const attributes = TREE_LINE.exec(line)?.[3] ?? "";
    const match = /\[ref=((?:f\d+)?e\d+)\].*\[box=([-\d,]+)\]/.exec(attributes);
    if (!match) continue;
    const [, ref, box] = match;
    for (const [key, index] of byBox.get(box!) ?? []) {
      // 只核对隔离环境中的位置和 Playwright 原生引用，不按名称猜测或读取页面的 _ariaRef。
      if (checks.length >= MAX_OVERLAP_CHECKS) break;
      const target = page.locator(`aria-ref=${ref}`).and(page.locator("*").nth(index));
      checks.push(
        target
          .count()
          .then((count) =>
            count === 1 ? ([`${key}#${ref}`, `${key}#${index}`] as const) : undefined,
          ),
      );
    }
  }
  const confirmed = await answered(Promise.all(checks));
  return new Map(confirmed?.filter((match) => match !== undefined));
};

const readSnapshotPage = async (input: SnapshotInput, css: CssMetrics, context: number) => {
  const viewport = input.viewportOnly === true ? css : undefined;
  const expression = snapshotScript(viewport, context);
  if (viewport?.contextId === undefined) {
    const state = await input.page.evaluate<SnapshotPageState>(expression);
    // 缺少隔离环境时，页面脚本能篡改几何数据，不能据此授予视口引用。
    return viewport ? { ...state, visibleText: "" } : state;
  }
  // 复用读取 CSS 尺寸的隔离环境，避免页面覆写 Range 或滚动容器的测量方法。
  const { result, exceptionDetails } = await input.cdp.send("Runtime.evaluate", {
    contextId: viewport.contextId,
    expression,
    returnByValue: true,
  });
  if (exceptionDetails) throw pageChanged();
  const state = result.value as SnapshotPageState;
  if (typeof state.visibleText === "string") return state;
  return { ...state, visibleText: await includeFrameLayouts(input, state.visibleText) };
};

const capture = async (
  input: SnapshotInput,
  deadline: number,
  stages: SnapshotStages,
  metadataOnly: boolean,
  turn: number,
) => {
  const { running } = stages;
  const track = async <A>(stage: SnapshotStage, operation: () => Promise<A>) => {
    running.set(stage, (running.get(stage) ?? 0) + 1);
    try {
      const result = await operation();
      stages.timedOut.delete(stage);
      return result;
    } catch (cause) {
      if (isTimeout(cause)) stages.timedOut.add(stage);
      throw cause;
    } finally {
      const count = (running.get(stage) ?? 1) - 1;
      if (count === 0) running.delete(stage);
      else running.set(stage, count);
    }
  };
  const measurePixels = metadataOnly && input.viewportOnly === true;
  const { renderScale, viewport, css } = await track("metrics", () =>
    renderingOf(input, measurePixels),
  );
  // A late metrics reply must not begin a capture after viewers have resumed.
  if (Date.now() >= deadline) throw snapshotTimedOut();
  // 观察者允许并发读取。过期的测量不能注销新快照已经交给调用者的引用。
  if (snapshotTurns.get(input.page) !== turn) throw pageChanged();
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (viewport.width * renderScale));
  const state = refsFor(input.page);
  invalidateRefs(input.page);
  const generation = state.generation;
  const { readers, read } = await track("frames", () => openReaders(input.page, input.cdp));
  const before = await track("frames", () => read());
  if (snapshotTurns.get(input.page) !== turn || state.generation !== generation)
    throw pageChanged();
  // Bracket the tree with value reads to detect changes; await tree completion before retrying failed captures.
  const pageAndScreenshot = Promise.all([
    track("page state", () => {
      // 对转义形式也保留两侧的词边界，隔离环境只需要长度，无需传回密码原文。
      let context = 0;
      for (const values of before) {
        for (const value of values ?? []) context = Math.max(context, value.length * 6 + 2);
      }
      return readSnapshotPage(input, css, context);
    }),
    // 旧请求仍按实际 JPEG 计量。纯文本视口快照不提交任何截帧命令。
    measurePixels
      ? undefined
      : track("screenshot", () =>
          metadataOnly
            ? captureViewport(input.cdp, { format: "jpeg", quality: 10 }).then((data) => ({
                data,
                full: undefined,
              }))
            : captureFullViewportPng(input.cdp, css, input.renderScale).then(async (full) =>
                scale < 1
                  ? {
                      data: await shrinkPng(input.cdp, full, scale),
                      full: input.fullScreenshot ? full : undefined,
                    }
                  : { data: full, full: undefined },
              ),
        ),
  ]);
  void pageAndScreenshot.catch(constVoid);
  // Leaves time for the second read; a frame that never loads holds the tree until then.
  const tree = await track("accessibility tree", () =>
    input.page.ariaSnapshot({
      mode: "ai",
      boxes: true,
      timeout: Math.max(1, deadline - Date.now() - 2_000),
    }),
  );
  const after = await track("frames", () => read(before));
  // A value that changed meanwhile may be in the tree under neither reading.
  if (after.some((values, i) => values && JSON.stringify(values) !== JSON.stringify(before[i])))
    throw pageChanged();
  const dotted = dottedPattern(after.flatMap((values) => values ?? []));
  // Unread frames can expose values only if their content appears in the tree.
  const unread = readers.flatMap((reader, i) => (after[i] ? [] : reader.frames));
  const filled = /^\s*- iframe (?:\[active\] )?\[ref=(\S+?)\].*:$/gm;
  for (const [, ref] of unread.length ? tree.matchAll(filled) : []) {
    const iframe = await track("frames", () =>
      input.page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 2_000 }),
    );
    if (!iframe) throw pageChanged();
    const frame = await track("frames", () => iframe.contentFrame());
    void iframe.dispose().catch(constVoid);
    if (frame && unread.includes(frame)) throw frameUnanswered();
  }
  const [page, frame] = await pageAndScreenshot;
  const layout = page.visibleText;
  const confirmed =
    typeof layout !== "string" && layout.overlaps.length
      ? await track("page state", () => checkViewportOverlaps(input.page, tree, layout))
      : undefined;
  if (snapshotTurns.get(input.page) !== turn || state.generation !== generation)
    throw pageChanged();
  const mask = (text: string) => (dotted ? maskRanges(text, dottedRanges(text, dotted)) : text);
  // Redacted before the cut, so a payload crossing it can't leave its start showing, and before
  // masking, which could hide the `data:` scheme behind a password value's dots.
  const redacted = withoutTreeDataPayloads(tree);
  const masked = dotted ? maskTree(redacted, dotted) : redacted;
  const prefix = `prismux-${generation}-`;
  const rendered = mask(
    typeof page.visibleText === "string"
      ? page.visibleText
      : page.visibleText.runs
          .map((run) => visibleRun(run, dotted))
          .filter(Boolean)
          .join("\n"),
  );
  const current =
    input.viewportOnly === true
      ? viewportSnapshot(masked, {
          rendered,
          visibleBoxes: new Set(typeof layout === "string" ? [] : layout.visibleBoxes),
          confirmed,
          refPrefix: prefix,
          limit: MAX_VISIBLE_TEXT_LENGTH,
        })
      : undefined;
  for (const ref of current?.refs ?? []) state.refs.set(prefix + ref, ref);
  const accessibilityTree =
    current?.tree ??
    masked
      .slice(0, MAX_VISIBLE_TEXT_LENGTH)
      .replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
        const ref = prefix + nativeRef;
        state.refs.set(ref, nativeRef);
        return `[ref=${ref}]`;
      });
  const screenshot = !frame
    ? scaledSize(
        css.pixels ?? {
          width: Math.round(css.width * css.ratio),
          height: Math.round(css.height * css.ratio),
        },
        scale,
      )
    : metadataOnly
      ? scaledSize(jpegSize(frame.data), scale)
      : { mimeType: "image/png" as const, data: frame.data, ...pngSize(frame.data) };
  const includeViewportMetrics = current !== undefined || !metadataOnly;
  const screenshotScale =
    includeViewportMetrics &&
    css.width > 0 &&
    css.height > 0 &&
    screenshot.width > 0 &&
    screenshot.height > 0
      ? {
          x: Number((screenshot.width / css.width).toFixed(6)),
          y: Number((screenshot.height / css.height).toFixed(6)),
        }
      : undefined;
  return {
    ...page,
    url: withoutDataPayload(page.url),
    title: mask(page.title),
    ...(includeViewportMetrics ? { viewport: { width: css.width, height: css.height } } : {}),
    ...(includeViewportMetrics && css.ratio > 0
      ? { devicePixelRatio: Number(css.ratio.toFixed(4)) }
      : {}),
    ...(screenshotScale === undefined ? {} : { screenshotScale }),
    // Mask text before truncating so a value crossing the cut cannot leak its prefix.
    visibleText: current?.visibleText ?? rendered.slice(0, MAX_VISIBLE_TEXT_LENGTH),
    accessibilityTree,
    consoleEntries: [...input.consoleEntries],
    networkEntries: [...input.networkEntries],
    actionTimeline: [...input.actionTimeline],
    // Chromium 先把 CSS 尺寸乘以实际像素比并取整，再由 PNG 路径按原面板宽度缩小。
    screenshot,
    ...(frame?.full !== undefined
      ? { fullScreenshot: { data: frame.full, ...pngSize(frame.full) } }
      : {}),
  };
};

/** Snapshots begun per page; observers' snapshots aren't queued, so two can overlap. */
const snapshotTurns = new WeakMap<Page, number>();

const runSnapshot = async (input: SnapshotInput, metadataOnly: boolean) => {
  const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  const stages: SnapshotStages = { running: new Map(), timedOut: new Set() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(snapshotTimedOut(stages)), SNAPSHOT_TIMEOUT_MS);
  });
  const turn = (snapshotTurns.get(input.page) ?? 0) + 1;
  snapshotTurns.set(input.page, turn);
  // Retry only before the deadline and the next snapshot, whose refs a later retry would revoke.
  const captured = capture(input, deadline, stages, metadataOnly, turn).catch((cause: unknown) =>
    Date.now() < deadline &&
    snapshotTurns.get(input.page) === turn &&
    !(cause instanceof Error && cause.message === VALUE_TOO_LONG)
      ? capture(input, deadline, stages, metadataOnly, turn)
      : Promise.reject(cause),
  );
  try {
    return await Promise.race([captured, expired]);
  } catch (cause) {
    throw isTimeout(cause) ? snapshotTimedOut(stages) : cause;
  } finally {
    clearTimeout(timer);
  }
};

export const snapshot = (input: SnapshotInput) =>
  runSnapshot(input, false) as Promise<PreviewAutomationSnapshot>;

export const snapshotMetadata = (input: SnapshotInput) =>
  runSnapshot(input, true) as Promise<PreviewAutomationSnapshotMetadata>;

export interface ClickActionContext {
  readonly visible?: boolean | undefined;
}

/** Return when a dialog opens; waiting for the action to finish would block until dialog resolution. */
export const click = async (
  page: Page,
  input: PreviewAutomationClickInput,
  pointer?: PointerReporter,
  context?: ClickActionContext,
): Promise<{ readonly x: number; readonly y: number } | null> => {
  const locator = targetLocator(page, input);
  try {
    return await clickTarget(page, locator, input, pointer);
  } catch (cause) {
    if (locator !== null) throw await namedTargetTimeout(locator, input, cause, context);
    if (cause instanceof Error && cause.name === "TimeoutError") {
      const point = `(${input.x ?? 0}, ${input.y ?? 0})`;
      const suffix =
        context?.visible === false
          ? ' The preview tab is currently in the background (visible: false); if this page requires foreground visibility, call preview_session(action="open", tabId, open=true) first.'
          : "";
      const message = `Coordinate click at CSS ${point} timed out.${suffix}`;
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message,
        detail: { reason: message },
        cause,
      });
    }
    throw cause;
  }
};

/**
 * Playwright's timeout names neither the target nor why it waited. Counting only after the
 * wait failed keeps auto-wait intact, but the count describes the page after the timeout, not
 * what the click did: Playwright can dispatch the click and then time out waiting for the
 * navigation it started.
 */
const namedTargetTimeout = async (
  locator: Locator,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
  cause: unknown,
  context?: ClickActionContext,
) => {
  if (!(cause instanceof Error && cause.name === "TimeoutError")) return cause;
  const selector = JSON.stringify(input.locator ?? input.selector);
  // The warning leads and the target is capped, so a reply cut short still carries the warning.
  const target =
    selector.length > MAX_TARGET_CHARS ? `${selector.slice(0, MAX_TARGET_CHARS)}...` : selector;
  // The host's reply must still beat the broker's short grace after the operation timeout.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const matches = await Promise.race([
    locator.count().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TARGET_COUNT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const reason =
    matches === undefined
      ? `The click may have happened; check the page before retrying. Whether ${target} still matches an element is unknown.`
      : matches === 0
        ? `The click may have happened and removed its target or navigated; check the page before retrying. No element matches ${target} after the timeout; take a fresh snapshot and use its locator.`
        : `The click may have happened; check the page before retrying. ${target} still matches an element after the timeout.`;
  const backgroundNote =
    context?.visible === false
      ? ' The preview tab is currently in the background (visible: false); if this page requires foreground visibility, call preview_session(action="open", tabId, open=true) first.'
      : "";
  const message = `${withActionabilityReason(reason, cause)}${backgroundNote}`;
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message,
    detail: { reason: message },
    cause,
  });
};

const clickTarget = async (
  page: Page,
  locator: Locator | null,
  input: PreviewAutomationClickInput,
  pointer?: PointerReporter,
) => {
  const { point, timeout } = await preparePointer(page, locator, input, "click", pointer);
  const options = { button: input.button ?? "left", clickCount: input.clickCount ?? 1 } as const;
  const clicked =
    locator === null
      ? page.mouse.click(point!.x, point!.y, options)
      : locator.click({ ...options, timeout });
  let onDialog = constVoid;
  const dialogOpened = new Promise<"dialog">((resolve) => {
    onDialog = () => resolve("dialog");
    page.once("dialog", onDialog);
  });
  try {
    if ((await Promise.race([clicked, dialogOpened])) === "dialog") void clicked.catch(constVoid);
  } finally {
    page.off("dialog", onDialog);
  }
  return point;
};

type FocusCandidate = {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly shadowRoot?: { readonly activeElement: FocusCandidate | null } | null;
  readonly focus?: () => void;
  matches(selector: string): boolean;
  closest(selector: string): FocusCandidate | null;
  getRootNode(): { readonly activeElement?: FocusCandidate | null };
  contains(other: FocusCandidate): boolean;
};

// Serialized into the page's main world, so it must not reference module scope.
const focusTextTarget = (target: FocusCandidate | null) => {
  let element =
    target ??
    (globalThis as unknown as { document: { activeElement: FocusCandidate | null } }).document
      .activeElement;
  if (target === null) {
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    // Focus inside a frame cannot be checked from here, and an editable frame would pass as contentEditable.
    if (element && ["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"].includes(element.tagName))
      return false;
  }
  if (element == null) return false;
  // Require an enabled, focused text target to avoid losing input or sending it to the previous field.
  const nonText = [
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ];
  const textControl =
    element.tagName === "TEXTAREA" ||
    (element.tagName === "INPUT" && !nonText.includes(element.type ?? "text"));
  // 颜色等非文本控件只能交给原生 fill 校验，不能向当前焦点派发文本。
  if (!(textControl || element.isContentEditable)) return "nontext" as const;
  // :disabled 包括外层 fieldset 的禁用状态，最近的 aria-disabled 声明可覆盖祖先的声明。
  if (
    element.disabled ||
    element.matches(":disabled") ||
    element.closest("[aria-disabled]")?.matches('[aria-disabled="true" i]')
  ) {
    return "disabled" as const;
  }
  if (element.readOnly) return "readonly" as const;
  element.focus?.();
  const active = element.getRootNode().activeElement;
  return active != null && (active === element || element.contains(active));
};

const textTargetReasons = {
  disabled: "输入框已禁用（disabled）。请等待输入框启用后再试，或选择其他可编辑的输入框。",
  readonly: "输入框为只读（readonly）。请先进入编辑模式，或选择其他可编辑的输入框。",
};

const typeTimedOut = (timeoutMs: number, reason: string) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: reason,
    detail: { timeoutMs, reason },
  });

const typeFailure = (cause: unknown, timeoutMs: number) => {
  if (isServerBrowserOperationError(cause) || isBrowserControlInterrupted(cause)) return cause;
  // fill 日志可能含输入值、密码框原值和定位符。只识别固定的状态行，不转发日志或原始异常。
  if (cause instanceof Error && isTimeout(cause)) {
    const state = NodeUtil.stripVTControlCharacters(cause.message)
      .match(/^[ \t]*- element is not (?:enabled|editable|visible)\r?$/gm)
      ?.at(-1)
      ?.trim();
    if (state === "- element is not enabled")
      return typeTimedOut(timeoutMs, textTargetReasons.disabled);
    if (state === "- element is not editable")
      return typeTimedOut(timeoutMs, textTargetReasons.readonly);
    return typeTimedOut(
      timeoutMs,
      "未能及时定位可见的输入框。请重新获取快照，确认目标可见且可编辑。",
    );
  }
  return new ServerBrowserOperationError({
    tag: toOperationError(cause).tag,
    message: "无法输入文本。请重新获取快照，确认目标是唯一可编辑的输入框，并检查输入格式。",
  });
};

const focusedTextField = async (
  page: Page,
  locator: Locator | null,
  timeout: number,
  signal: AbortSignal | undefined,
  fill: boolean,
) => {
  const deadline = Date.now() + timeout;
  let reason = "未能及时确认输入焦点。请重新获取快照，点击可编辑的输入框后重试。";
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(typeTimedOut(timeout, reason)), timeout);
  const onAbort = () => reject(signal?.reason);
  signal?.addEventListener("abort", onAbort);
  try {
    // 未指定目标时只检查当前焦点，避免重试时把内容发给其他输入框。部分桌面页没有可用的隔离世界。
    if (locator === null)
      return await Promise.race([page.evaluate(focusTextTarget, null), expired]);
    if (fill && signal) {
      // 覆盖输入保留原生 fill 的可见性等待，与后续聚焦共用同一超时。
      await Promise.race([locator.waitFor({ state: "visible", timeout, signal }), expired]);
    }
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const focused = await Promise.race([
        locator.evaluate(focusTextTarget, undefined, {
          timeout: Math.max(1, deadline - Date.now()),
          ...(signal && { signal }),
        }),
        expired,
      ]);
      if (focused !== "disabled" && focused !== "readonly") return focused;
      reason = textTargetReasons[focused];
      const poll = new Promise<void>((resolve) => {
        pollTimer = setTimeout(resolve, WAIT_EARLY_POLLS_MS[attempt] ?? WAIT_POLL_MS);
      });
      await Promise.race([poll, expired]);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(pollTimer);
    clearTimeout(timer);
  }
};

// Matches editable text controls so broad selectors like `input` skip submit/hidden/button controls.
const EDITABLE_TEXT_CONTROL_SELECTOR =
  'textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="button" i]):not([type="checkbox" i]):not([type="color" i]):not([type="file" i]):not([type="hidden" i]):not([type="image" i]):not([type="radio" i]):not([type="range" i]):not([type="reset" i]):not([type="submit" i])';

const isStrictModeViolation = (cause: unknown) =>
  cause instanceof Error && /strict mode violation/i.test(cause.message);

const boundedCount = async (locator: Locator, budgetMs: number): Promise<number | undefined> => {
  if (budgetMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      locator.count().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.min(TARGET_COUNT_MS, budgetMs));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

type SanitizedTypeTargetsSummary = {
  readonly total: number;
  readonly editableTextCount: number;
  readonly summary: string;
};

/** Reads only tag names and input types (never selectors, IDs, classes, values, or text) for safe diagnostics. */
const describeMatchedTypeTargets = async (
  locator: Locator,
  budgetMs: number,
): Promise<SanitizedTypeTargetsSummary | undefined> => {
  if (budgetMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      locator
        .evaluateAll((elements) => {
          const nonText = new Set([
            "button",
            "checkbox",
            "color",
            "file",
            "hidden",
            "image",
            "radio",
            "range",
            "reset",
            "submit",
          ]);
          const descriptors: string[] = [];
          let editableTextCount = 0;
          for (const element of elements) {
            const tag = element.tagName.toLowerCase();
            if (tag === "input") {
              const rawType = (element.getAttribute("type") ?? "text").trim().toLowerCase();
              const safeType = /^[a-z-]{1,20}$/.test(rawType) ? rawType : "text";
              if (!nonText.has(safeType)) editableTextCount += 1;
              descriptors.push(`input[type=${safeType}]`);
            } else if (tag === "textarea") {
              editableTextCount += 1;
              descriptors.push("textarea");
            } else if ("isContentEditable" in element && element.isContentEditable) {
              editableTextCount += 1;
              descriptors.push(`${tag}[contenteditable]`);
            } else {
              descriptors.push(/^[a-z][a-z0-9-]{0,20}$/.test(tag) ? tag : "element");
            }
          }
          return { total: elements.length, editableTextCount, descriptors };
        })
        .catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.min(TARGET_COUNT_MS, budgetMs));
      }),
    ]);
    if (!raw || raw.total === 0) return undefined;
    const counts = new Map<string, number>();
    for (const descriptor of raw.descriptors) {
      counts.set(descriptor, (counts.get(descriptor) ?? 0) + 1);
    }
    const entries = [...counts.entries()];
    const shown = entries
      .slice(0, 5)
      .map(([kind, count]) => (count > 1 ? `${kind} × ${count}` : kind));
    if (entries.length > 5) shown.push(`等 ${entries.length} 类`);
    return {
      total: raw.total,
      editableTextCount: raw.editableTextCount,
      summary: shown.join("、"),
    };
  } finally {
    clearTimeout(timer);
  }
};

const typeOnTarget = async (
  page: Page,
  locator: Locator | null,
  input: PreviewAutomationTypeInput,
  deadline: number,
  signal: AbortSignal | undefined,
) => {
  const remaining = () => Math.max(1, deadline - Date.now());
  const fill = locator !== null && input.clear === true;
  // 快照目标聚焦时可能触发同页导航或转移焦点，须在 fill 或 insertText 前复核。
  const focused =
    fill && !signal ? true : await focusedTextField(page, locator, remaining(), signal, fill);
  signal?.throwIfAborted();
  if (fill && (focused === true || focused === "nontext")) {
    await locator.fill(input.text, {
      timeout: remaining(),
      ...(signal && { signal }),
    });
    return;
  }
  if (focused !== true) {
    const info =
      locator !== null && focused === "nontext"
        ? await describeMatchedTypeTargets(locator, remaining())
        : undefined;
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message:
        focused === "disabled" || focused === "readonly"
          ? textTargetReasons[focused]
          : info
            ? `目标元素（${info.summary}）不是可编辑的文本输入框。请重新获取快照并使用目标输入框的 locator="aria-ref=..."。`
            : "请先聚焦可编辑的输入框，再输入文本。",
      ...(locator === null ? { detail: { selectorKind: "focused-element" } } : {}),
    });
  }
  if (input.clear) {
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Delete");
  }
  await page.keyboard.insertText(input.text);
};

export const type = async (page: Page, input: PreviewAutomationTypeInput) => {
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  // 只给已验证的快照引用绑定本代信号。撤销时同时打断轮询和 Playwright 内部的等待。
  const isDirectRef = Boolean(directRef(input.locator ?? input.selector ?? ""));
  const state = isDirectRef ? pageRefs.get(page) : undefined;
  const signal = state && (state.typing ??= new AbortController()).signal;
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(0, deadline - Date.now());
  try {
    await typeOnTarget(page, locator, input, deadline, signal);
  } catch (cause) {
    if (signal?.aborted) throw staleRefError();
    if (!isDirectRef && locator !== null && isStrictModeViolation(cause)) {
      const textCandidates = locator.and(page.locator(EDITABLE_TEXT_CONTROL_SELECTOR));
      const textCount = await boundedCount(textCandidates, remaining());
      let resolved: Locator | null = textCount === 1 ? textCandidates : null;
      if (resolved === null && textCount !== undefined && textCount > 1) {
        const visibleTextCandidates = textCandidates.filter({ visible: true });
        if ((await boundedCount(visibleTextCandidates, remaining())) === 1) {
          resolved = visibleTextCandidates;
        }
      }
      if (resolved !== null) {
        try {
          await typeOnTarget(page, resolved, input, deadline, signal);
          return;
        } catch (retryCause) {
          if (signal?.aborted) throw staleRefError();
          throw typeFailure(retryCause, timeout);
        }
      }
      const info = await describeMatchedTypeTargets(locator, remaining());
      if (info && info.editableTextCount === 0) {
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationTargetNotEditableError",
          message: `目标共匹配到 ${info.total} 个元素（${info.summary}），均不是可编辑的文本输入框。请重新获取快照并使用目标输入框的 locator="aria-ref=..."。`,
        });
      }
      if (info) {
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationExecutionError",
          message: `目标共匹配到 ${info.total} 个元素，其中包含 ${info.editableTextCount} 个可编辑输入框（${info.summary}），无法确定唯一目标。请使用更具体的选择器或最新快照中的 locator="aria-ref=..."。`,
        });
      }
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message:
          '目标匹配到多个元素，无法确定唯一可编辑的输入框。请使用更具体的选择器或最新快照中的 locator="aria-ref=..."。',
      });
    }
    if (
      locator !== null &&
      cause instanceof Error &&
      !isTimeout(cause) &&
      /not an <input>|Input of type "[a-z-]+" cannot be filled|not an editable/i.test(cause.message)
    ) {
      const info = await describeMatchedTypeTargets(locator, remaining());
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTargetNotEditableError",
        message: info
          ? `目标元素（${info.summary}）不是可编辑的文本输入框。请重新获取快照并使用目标输入框的 locator="aria-ref=..."。`
          : '目标元素不是可编辑的文本输入框。请重新获取快照并使用目标输入框的 locator="aria-ref=..."。',
      });
    }
    if (
      cause instanceof Error &&
      /Cannot type text into input\[type=|Malformed value/i.test(cause.message)
    ) {
      const inputType = /input\[type=([a-z-]{1,20})\]/i.exec(cause.message)?.[1];
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: inputType
          ? `输入框（input[type=${inputType}]）不接受当前文本格式，请检查输入格式后重试。`
          : "目标输入框不接受当前文本格式，请检查输入格式后重试。",
      });
    }
    throw typeFailure(cause, timeout);
  }
};

export const hover = async (
  page: Page,
  input: PreviewAutomationHoverInput,
  pointer?: PointerReporter,
) => {
  const locator = targetLocator(page, input);
  const { point, timeout } = await preparePointer(page, locator, input, "move", pointer);
  if (locator === null) {
    await page.mouse.move(point!.x, point!.y);
    return;
  }
  await locator.hover({ timeout });
};

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
): Promise<PreviewAutomationSelectResult> => {
  const locator = targetLocator(page, input)!;
  const timeout = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  const options = await locator.evaluate(
    (element) =>
      element.tagName === "SELECT"
        ? Array.from(
            (element as unknown as { options: ArrayLike<{ value: string; label: string }> })
              .options,
            ({ value, label }) => ({ value, label: label.trim() }),
          )
        : null,
    undefined,
    { timeout },
  );
  const values =
    options &&
    input.values.map(
      (entry) =>
        (
          options.find((option) => option.value === entry) ??
          options.find((option) => option.label === entry.trim())
        )?.value ?? entry,
    );
  if (values === null)
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: "This element is not a <select>. Click a custom dropdown, then click its option.",
    });
  // 选项读取与实际选择共享预算。0 会关闭 Playwright 的超时保护。
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: "读取下拉框后操作已超时，未更改选项。",
      detail: { timeoutMs: timeout },
    });
  }
  return { selected: await locator.selectOption(values, { timeout: remaining }) };
};

export const drag = async (
  page: Page,
  input: PreviewAutomationDragInput,
  pointer?: PointerReporter,
) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const source = targetLocator(page, { locator: input.source })!;
  const target = targetLocator(page, { locator: input.target })!;
  if (!pointer) return source.dragTo(target, { timeout: remaining(), steps: 5 });
  await scrollIntoView(source, remaining());
  const start = await locatorPoint(page, source, remaining);
  checkPointerDeadline(deadline, timeoutMs);
  await pointer(start, "move");
  checkPointerDeadline(deadline, timeoutMs);
  // Observe drag rejection immediately; an unhandled rejection during cursor movement exits the server.
  // Chromium delivers a single move before dragstart; steps give the page mousemoves during the drag.
  const dragFailure = source.dragTo(target, { timeout: remaining(), steps: 5 }).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const end = await target.boundingBox({ timeout: remaining() }).catch(() => null);
  if (end && Date.now() < deadline) {
    await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, "move");
  }
  const failure = await dragFailure;
  if (failure) throw failure.error;
};

export const setInputFiles = async (page: Page, input: PreviewAutomationUploadInput) => {
  const locator = targetLocator(page, input);
  if (locator === null) return false;
  await locator.setInputFiles([...input.paths], { timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  return true;
};

export const press = async (page: Page, input: PreviewAutomationPressInput) => {
  const held: string[] = [];
  let key = "";
  try {
    // 沿用 Playwright 的组合键语法，键名开头的「+」表示加号本身（如 Control++）。
    for (const char of [...(input.modifiers ?? []), input.key].join("+")) {
      if (char === "+" && key) {
        await page.keyboard.down(key);
        held.push(key);
        key = "";
      } else {
        key += char;
      }
    }
    await page.keyboard.press(key);
    while (held.length) await page.keyboard.up(held.pop()!);
  } finally {
    // 未知键会中断原生 press。只逆序松开本次已按下的键，清理失败也保留原始错误。
    for (const pressed of held.reverse()) await page.keyboard.up(pressed).catch(constVoid);
  }
};

export const scroll = async (page: Page, input: PreviewAutomationScrollInput) => {
  const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
  const locator = targetLocator(page, input);
  if (locator === null) {
    // Page-side code is passed as source: the server compiles without DOM types.
    await page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`);
    return;
  }
  await locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta, {
    timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
};

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/**
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
export const stopUnresponsiveScript = async (cdp: CDPSession, budgetMs = Infinity) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = cdp.send("Runtime.evaluate", { expression: "0" }).then(
    () => true,
    () => true,
  );
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
  });
  const responsive = await Promise.race([answered, expired]).finally(() => clearTimeout(timer));
  // Not awaited: a renderer blocked on something other than script may never acknowledge it.
  if (!responsive) void cdp.send("Runtime.terminateExecution").catch(constVoid);
};

/** Terminate expired page scripts so a hung expression cannot block the tab's control queue. */
export const evaluate = async (
  cdp: CDPSession,
  input: PreviewAutomationEvaluateInput,
  timeoutMs: number,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      // Stops a busy script; an awaited promise is abandoned and settles unread.
      void cdp.send("Runtime.terminateExecution").catch(constVoid);
      reject(
        new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: `Evaluation did not finish within ${timeoutMs}ms and was stopped.`,
        }),
      );
    }, timeoutMs);
  });
  const params = {
    expression: input.expression,
    awaitPromise: input.awaitPromise ?? true,
    returnByValue: true,
  };
  // The devtools console's replMode allows top-level await but returns a trailing promise unawaited,
  // so it only retries what the page's parser rejected. A parse error has a scriptId but no stack and
  // ran nothing; a browser-internal rejection has neither.
  const evaluation = cdp.send("Runtime.evaluate", params).then((classic) => {
    const failure = classic.exceptionDetails;
    const unparsed =
      failure?.exception?.className === "SyntaxError" &&
      failure.scriptId !== undefined &&
      failure.stackTrace === undefined;
    return unparsed && !timedOut && input.expression.includes("await")
      ? cdp.send("Runtime.evaluate", { ...params, replMode: true })
      : classic;
  });
  void evaluation.catch(constVoid);
  const result = await Promise.race([evaluation, expired]).finally(() => clearTimeout(timer));
  if (result.exceptionDetails) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
    });
  }
  const value =
    "value" in result.result ? result.result.value : (result.result.description ?? null);
  const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  if (actualBytes > MAX_EVALUATION_BYTES) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationResultTooLargeError",
      message: `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`,
      detail: { maximumBytes: MAX_EVALUATION_BYTES },
    });
  }
  return value;
};

export const waitFor = async (page: Page, input: PreviewAutomationWaitForInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [];
  if (locator !== null) checks.push(async () => (await locator.count()) > 0);
  if (text !== undefined) {
    // A navigation can destroy the context mid-check; that counts as not yet.
    checks.push(() =>
      page
        .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
        .then((found) => found === true)
        .catch(() => false),
    );
  }
  if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
  // `count()` and `evaluate()` take no timeout; a stalled check would hold the tab's control queue.
  let nextPollAt = performance.now();
  let earlyPoll = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Waited ${timeoutMs}ms without every condition holding.`,
          }),
        ),
      timeoutMs,
    );
  });
  try {
    for (;;) {
      const results = await Promise.race([Promise.all(checks.map((check) => check())), expired]);
      if (results.every(Boolean)) return;
      // 从等待开始时计时，跳过已错过的检查点，避免叠加跨进程耗时或集中补发。
      const now = performance.now();
      while (earlyPoll < WAIT_EARLY_POLLS_MS.length && nextPollAt <= now) {
        nextPollAt += WAIT_EARLY_POLLS_MS[earlyPoll++]!;
      }
      const poll = new Promise<void>((resolve) => {
        pollTimer = setTimeout(
          resolve,
          nextPollAt > now ? Math.ceil(nextPollAt - now) : WAIT_POLL_MS,
        );
      });
      await Promise.race([poll, expired]);
    }
  } finally {
    clearTimeout(pollTimer);
    clearTimeout(timer);
  }
};

const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

export const parseNetError = (errorText: string) => {
  // Names can hold digits, as in ERR_HTTP2_PROTOCOL_ERROR.
  const description = /ERR_[A-Z\d_]+/.exec(errorText)?.[0] ?? errorText;
  return { description, code: NET_ERROR_CODES[description] ?? -2 };
};

export const recordingEncoderScript = (
  frameRate: BrowserRecordingFrameRate,
  theme?: PreviewReportProfilesInput["recordingCursorTheme"],
) => `(() => {
  const accent = ${JSON.stringify(theme?.primary ?? "#2563eb")};
  const ink = ${JSON.stringify(theme?.primaryForeground ?? "#ffffff")};
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const chunks = [];
  let recorder = null;
  let started = null;
  let stopped = null;
  let sizeBytes = 0;
  let tooLarge = false;
  let frame = null;
  let cursor = null;
  let ring = null;
  const AGENT_CURSOR_PATH = new Path2D("M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z");
  let ringTimer = null;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  const paint = () => {
    if (!frame) return;
    const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const width = frame.width * fit;
    const height = frame.height * fit;
    offsetX = (canvas.width - width) / 2;
    offsetY = (canvas.height - height) / 2;
    if (width < canvas.width || height < canvas.height) {
      context.fillStyle = "#000";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(frame, offsetX, offsetY, width, height);
    scale = (width / frame.width) * frame.cssScale;
    if (ring) {
      const age = (performance.now() - ring.at) / 400;
      if (age < 1) {
        context.save();
        context.beginPath();
        context.arc(offsetX + ring.x * scale, offsetY + ring.y * scale, (8 + 18 * age) * scale, 0, Math.PI * 2);
        context.globalAlpha = 0.9 * (1 - age);
        context.strokeStyle = accent;
        context.lineWidth = 2 * scale;
        context.stroke();
        context.restore();
      }
    }
    if (cursor) {
      // The agent cursor (lucide MousePointer2, as in the live panel), never the human arrow.
      const s = 26 / 24 * scale;
      context.save();
      context.translate(offsetX + cursor.x * scale, offsetY + cursor.y * scale);
      context.scale((cursor.x + 23) * scale > width ? -s : s, (cursor.y + 23) * scale > height ? -s : s);
      context.translate(-4 * 24 / 26, -4 * 24 / 26);
      // 缩小录制时至少给描边两个编码像素，降低色度抽样与抗锯齿造成的对比度损失。
      context.lineWidth = Math.max(1.7, 2 / s);
      context.lineJoin = "round";
      context.lineCap = "round";
      context.fillStyle = accent;
      context.strokeStyle = ink;
      context.shadowColor = "rgba(0,0,0,0.25)";
      context.shadowBlur = 2;
      context.fill(AGENT_CURSOR_PATH);
      context.shadowColor = "transparent";
      context.stroke(AGENT_CURSOR_PATH);
      context.restore();
    }
  };
  window.__prismuxRecorder = {
    async frame(base64, cssWidth) {
      if (tooLarge) return false;
      // A per-character atob copy costs ~30 ms on a 3200x1800 frame and throttles recordings.
      const bytes = Uint8Array.fromBase64(base64);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      if (tooLarge) { bitmap.close(); return false; }
      if (!recorder) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const mimeType = ["video/mp4;codecs=avc1.640033", "video/webm;codecs=vp9", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type));
        const bitsPerSecond = Math.min(50e6, Math.max(2.5e6, bitmap.width * bitmap.height * ${frameRate} * 0.05));
        recorder = new MediaRecorder(canvas.captureStream(${frameRate}), { mimeType, videoBitsPerSecond: bitsPerSecond });
        started = new Promise((resolve, reject) => {
          recorder.onstart = resolve;
          recorder.onerror = (event) => reject(event.error);
        });
        stopped = new Promise((resolve) => { recorder.onstop = resolve; });
        recorder.ondataavailable = (event) => {
          if (tooLarge || event.data.size === 0) return;
          sizeBytes += event.data.size;
          if (sizeBytes > ${PROVIDER_SEND_TURN_MAX_FILE_BYTES}) {
            tooLarge = true;
            chunks.length = 0;
            clearInterval(ringTimer);
            frame?.close();
            frame = null;
            if (recorder.state !== "inactive") recorder.stop();
            for (const track of recorder.stream.getTracks()) track.stop();
            return;
          }
          chunks.push(event.data);
        };
        recorder.start(1000);
      }
      // Frame px per page CSS px, before fitting into the canvas.
      bitmap.cssScale = bitmap.width / cssWidth;
      frame?.close();
      frame = bitmap;
      paint();
      await started;
      return true;
    },
    cursor(x, y, click) {
      if (tooLarge) return;
      cursor = { x, y };
      if (click) {
        ring = { x, y, at: performance.now() };
        clearInterval(ringTimer);
        ringTimer = setInterval(() => {
          paint();
          if (performance.now() - ring.at > 400) { ring = null; clearInterval(ringTimer); paint(); }
        }, ${Math.round(1000 / frameRate)});
      }
      paint();
    },
    async stop() {
      if (!recorder) return { mimeType: null, count: 0, bytes: 0 };
      if (recorder.state !== "inactive") {
        // Consume the cached frame, then wait for the final paint to reach the
        // capture stream. Animation ticks alone can stop before it is delivered.
        const video = document.createElement("video");
        video.muted = true;
        video.srcObject = recorder.stream;
        const nextFrame = () => Promise.race([
          new Promise(resolve => video.requestVideoFrameCallback(resolve)),
          stopped,
        ]);
        const initial = nextFrame();
        void video.play().catch(() => {});
        await initial;
        if (recorder.state !== "inactive") {
          const delivered = nextFrame();
          recorder.stream.getVideoTracks()[0].requestFrame();
          paint();
          await delivered;
        }
        video.pause();
        video.srcObject = null;
        if (recorder.state !== "inactive") recorder.stop();
      }
      await stopped;
      return { mimeType: recorder.mimeType, count: chunks.length, bytes: sizeBytes };
    },
    async chunk(index) {
      const bytes = new Uint8Array(await chunks[index].arrayBuffer());
      if (typeof bytes.toBase64 === "function") return bytes.toBase64();
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    },
    download() {
      const link = document.createElement("a");
      const url = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType }));
      link.href = url;
      link.download = "recording";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    },
  };
})()`;
