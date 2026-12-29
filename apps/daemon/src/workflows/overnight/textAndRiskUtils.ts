import * as NodeCrypto from "node:crypto";
import { BRAND } from "@prismux/protocol";
import type { HandoffExecutionResult } from "../../handoff/HandoffEngine.js";
import type {
  FactoryChangedFileStat,
  InboundEmailMessage,
  MorningReportTokenStats,
} from "./types.js";

export function buildReviewDeepLink(threadId: string): string {
  return `${BRAND.uriScheme}://review/${encodeURIComponent(threadId)}`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function sanitizeDeepLinkUrl(rawUrl: string, fallbackThreadId: string): string {
  const trimmed = rawUrl.trim();
  const expectedPrefix = `${BRAND.uriScheme}://`;
  if (trimmed.toLowerCase().startsWith(expectedPrefix.toLowerCase())) {
    return trimmed;
  }
  return buildReviewDeepLink(fallbackThreadId);
}

export function normalizeMessageId(rawId: string): string {
  return rawId.trim().replace(/^<|>$/g, "").toLowerCase();
}

function normalizeAddressList(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return raw.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function extractEmailAddressOnly(raw: string): string {
  const angleMatch = /<([^<>]+)>/.exec(raw);
  return (angleMatch?.[1] ?? raw).trim();
}

function hasPlusAliasInRecipient(recipient: string, aliasToken: string): boolean {
  const address = extractEmailAddressOnly(recipient).toLowerCase();
  const atIndex = address.indexOf("@");
  const localPart = atIndex >= 0 ? address.slice(0, atIndex) : address;
  const normalizedAlias = aliasToken.startsWith("+") ? aliasToken : `+${aliasToken}`;
  const escaped = normalizedAlias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`${escaped}(?=$|[+.])`, "i");
  return regex.test(localPart);
}

/**
 * Checks whether an inbound email matches the Overnight Factory triggers:
 * - Recipient (`to` / `cc`) contains `+factory` plus-addressing alias
 * - Subject or labels contain `#factory` or `[Idea]` (case-insensitive)
 * - Or matches an explicit custom `matchAliasOrTag`
 */
export function matchesFactoryTrigger(
  email: InboundEmailMessage,
  matchAliasOrTag?: string,
): boolean {
  const recipients = [...normalizeAddressList(email.to), ...normalizeAddressList(email.cc)];
  const labels = (email.labels ?? []).map((label) => label.trim());
  const subject = email.subject ?? "";

  if (recipients.some((addr) => hasPlusAliasInRecipient(addr, "+factory"))) {
    return true;
  }

  const tagPattern = /#factory(?=$|[^a-z0-9_-])|\[idea\]/i;
  if (tagPattern.test(subject)) {
    return true;
  }

  if (
    labels.some((label) => {
      const lower = label.toLowerCase();
      return (
        lower === "factory" ||
        lower === "#factory" ||
        lower === "idea" ||
        lower === "[idea]" ||
        tagPattern.test(label)
      );
    })
  ) {
    return true;
  }

  const custom = matchAliasOrTag?.trim();
  if (custom !== undefined && custom.length > 0) {
    const customLower = custom.toLowerCase();
    if (customLower.startsWith("+")) {
      if (recipients.some((addr) => hasPlusAliasInRecipient(addr, customLower))) {
        return true;
      }
    } else {
      if (subject.toLowerCase().includes(customLower)) {
        return true;
      }
      if (labels.some((label) => label.toLowerCase().includes(customLower))) {
        return true;
      }
      if (recipients.some((addr) => addr.toLowerCase().includes(customLower))) {
        return true;
      }
    }
  }

  return false;
}

function sanitizeSlugComponent(raw: string, maxLength = 36): string {
  const ascii = raw
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/#[a-z0-9_-]+/gi, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  let trimmed = ascii.slice(0, maxLength).replace(/-+$/g, "");
  if (trimmed.endsWith(".lock")) {
    trimmed = trimmed.slice(0, -5).replace(/-+$/g, "");
  }
  return trimmed;
}

export function buildFactoryBranchName(subject: string, timestampMs: number = Date.now()): string {
  const date = new Date(timestampMs);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const mmdd = `${mm}${dd}`;

  const cleanedSlug = sanitizeSlugComponent(subject, 36);
  const shortHash = NodeCrypto.createHash("sha256")
    .update(subject || String(timestampMs))
    .digest("hex")
    .slice(0, 8);
  const slug = cleanedSlug.length >= 2 ? cleanedSlug : `idea-${shortHash}`;
  return `factory/${mmdd}-${slug}`;
}

export function extractSearchKeywords(subject: string, body: string, repoSlug: string): string {
  const stopWords = new Set<string>([
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "into",
    "have",
    "will",
    "please",
    "idea",
    "factory",
    "subject",
    "fix",
    "add",
  ]);

  const rawText = `${repoSlug} ${subject} ${body}`
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/#[a-z0-9_-]+/gi, " ");

  const tokens = rawText
    .split(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/)
    .map((t) => t.trim())
    .filter((t) => [...t].length >= 3)
    .filter((t) => !stopWords.has(t.toLowerCase()));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(token);
    if (unique.length >= 8) {
      break;
    }
  }

  if (unique.length === 0) {
    return `${repoSlug} architecture`.trim();
  }
  return unique.join(" ");
}

export function extractDirective(text: string, key: string): string | undefined {
  const regex = new RegExp(`^(?:[-*]\\s*)?${key}\\s*[:：]\\s*(.+)$`, "im");
  const match = regex.exec(text);
  return match?.[1]?.trim();
}

export function extractSummarySentence(
  explicitSummary: string | undefined,
  handoff: HandoffExecutionResult,
  changedFiles: ReadonlyArray<FactoryChangedFileStat>,
  testPassed: boolean,
): string {
  if (explicitSummary !== undefined && explicitSummary.trim().length > 0) {
    return explicitSummary.trim();
  }
  const fileCount = changedFiles.length;
  const totalAdd = changedFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDel = changedFiles.reduce((acc, f) => acc + f.deletions, 0);
  const statusTag = testPassed ? "单测全绿通过" : "单测未通过";
  return `${handoff.summary.goal}（共变更 ${fileCount} 个文件，+${totalAdd}/-${totalDel} 行，${statusTag}）`;
}

/**
 * Built-in static risk analyzer for Stage C read-only Oracle review.
 * Inspects added diff lines for potential unhandled errors, hardcoded secrets,
 * debug statements, dangerous execution primitives, and test coverage gaps.
 */
export function analyzeDiffStaticRisks(
  diff: string,
  changedFiles: ReadonlyArray<FactoryChangedFileStat>,
  testPassed: boolean,
): string[] {
  const findings: string[] = [];
  const lines = diff.split(/\r?\n/);

  let currentFile = "";
  let hasCredentialRisk = false;
  let hasEmptyCatch = false;
  let hasDebugStatement = false;
  let hasDangerousPrimitive = false;
  let hasNullAssertionOrAny = false;

  for (const rawLine of lines) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).trim();
      continue;
    }
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++")) {
      continue;
    }
    const added = rawLine.slice(1);

    if (
      !hasCredentialRisk &&
      /(?:api[_-]?key|secret|password|token|private[_-]?key)\s*[:=]\s*["'`][^"'`\s]{8,}["'`]|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}/i.test(
        added,
      )
    ) {
      hasCredentialRisk = true;
      findings.push(
        `[Security] 疑似在 ${currentFile || "变更代码"} 中包含硬编码凭据或敏感密钥字面量，请确认并改用加密存储/环境变量。`,
      );
    }

    if (
      !hasEmptyCatch &&
      (/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(added) ||
        /\.catch\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/.test(added))
    ) {
      hasEmptyCatch = true;
      findings.push(
        `[Reliability] 在 ${currentFile || "变更代码"} 发现空 catch 吞没异常块，建议记录错误上下文或显式向上传递。`,
      );
    }

    if (
      !hasDebugStatement &&
      /\b(?:console\.log|console\.debug|debugger)\b|\/\/\s*(?:TODO|FIXME|XXX)\b/i.test(added) &&
      !/(?:^|\/)__tests__\/|\.test\.[cm]?[jt]sx?$/i.test(currentFile)
    ) {
      hasDebugStatement = true;
      findings.push(
        `[Hygiene] 在 ${currentFile || "变更代码"} 检测到调试语句或未清理的 TODO/FIXME 标记。`,
      );
    }

    if (
      !hasDangerousPrimitive &&
      /\b(?:eval|Function)\s*\(|shell\s*:\s*true|innerHTML\s*=/.test(added)
    ) {
      hasDangerousPrimitive = true;
      findings.push(
        `[Security] 在 ${currentFile || "变更代码"} 使用了潜在注入风险原语（eval / shell:true / innerHTML），请复核输入边界。`,
      );
    }

    if (!hasNullAssertionOrAny && /:\s*any\b|\bas\s+any\b/.test(added)) {
      hasNullAssertionOrAny = true;
      findings.push(
        `[Typing] 在 ${currentFile || "变更代码"} 引入了 \`any\` 宽松类型，建议收敛为显式接口或联合类型。`,
      );
    }
  }

  const touchedSource = changedFiles.some(
    (f) =>
      /\.[cm]?[jt]sx?$/i.test(f.path) &&
      !/(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(f.path),
  );
  const touchedTest = changedFiles.some((f) =>
    /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(f.path),
  );

  if (touchedSource && !touchedTest) {
    findings.push(
      "[Coverage] 本次源码改动未附带测试文件变更，建议核对回归测试与边界用例是否充分。",
    );
  }

  if (!testPassed) {
    findings.push("[Tests] 验收测试尚未全部通过，合并前需人工排查失败用例。");
  }

  if (findings.length === 0) {
    findings.push(
      "[Review OK] 只读 Diff 静态审计未发现硬编码凭据、空异常吞没或遗留调试语句；测试全部通过，可审阅合并。",
    );
  }

  return findings;
}

export function mergeTokenStats(
  codingStats?: Partial<MorningReportTokenStats>,
  reviewStats?: Partial<MorningReportTokenStats>,
): MorningReportTokenStats {
  const inputTokens = (codingStats?.inputTokens ?? 0) + (reviewStats?.inputTokens ?? 0);
  const outputTokens = (codingStats?.outputTokens ?? 0) + (reviewStats?.outputTokens ?? 0);
  const explicitTotal = (codingStats?.totalTokens ?? 0) + (reviewStats?.totalTokens ?? 0);
  const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
  const estimatedCostUsd =
    (codingStats?.estimatedCostUsd ?? 0) + (reviewStats?.estimatedCostUsd ?? 0);

  const model = codingStats?.model ?? reviewStats?.model;
  const provider = codingStats?.provider ?? reviewStats?.provider;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd,
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
  };
}
