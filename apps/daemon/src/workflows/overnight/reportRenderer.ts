import { BRAND, type IslandHookEvent } from "@prismux/protocol";
import { escapeHtml, sanitizeDeepLinkUrl } from "./textAndRiskUtils.js";
import type {
  FactoryMorningReport,
  FactoryPluginNotification,
  MorningReportTokenStats,
} from "./types.js";

export function renderDiffHtmlBlock(rawDiff: string | undefined): string {
  if (rawDiff === undefined || rawDiff.trim().length === 0) {
    return `<div style="padding:12px 14px;background:#f6f8fa;border:1px solid #d0d7de;border-radius:8px;color:#57606a;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;">（无代码 Diff 内容）</div>`;
  }

  const lines = rawDiff.replace(/\r\n?/g, "\n").split("\n");
  const maxLines = 400;
  const truncated = lines.length > maxLines;
  const visibleLines = truncated ? lines.slice(0, maxLines) : lines;

  const renderedLines = visibleLines.map((line) => {
    const escaped = line.length > 0 ? escapeHtml(line) : "&nbsp;";
    if (line.startsWith("+++") || line.startsWith("---")) {
      return `<div style="padding:1px 10px;background:#f6f8fa;color:#57606a;font-weight:600;white-space:pre-wrap;word-break:break-all;">${escaped}</div>`;
    }
    if (line.startsWith("diff --git") || line.startsWith("index ")) {
      return `<div style="padding:2px 10px;background:#f1f5f9;color:#475569;font-weight:600;border-top:1px solid #e2e8f0;white-space:pre-wrap;word-break:break-all;">${escaped}</div>`;
    }
    if (line.startsWith("@@")) {
      return `<div style="padding:2px 10px;background:#ddf4ff;color:#0550ae;font-weight:600;white-space:pre-wrap;word-break:break-all;">${escaped}</div>`;
    }
    if (line.startsWith("+")) {
      return `<div data-diff="add" style="padding:1px 10px;background:#dafbe1;color:#116329;white-space:pre-wrap;word-break:break-all;">${escaped}</div>`;
    }
    if (line.startsWith("-")) {
      return `<div data-diff="del" style="padding:1px 10px;background:#ffebe9;color:#cf222e;white-space:pre-wrap;word-break:break-all;">${escaped}</div>`;
    }
    return `<div style="padding:1px 10px;background:#ffffff;color:#24292f;white-space:pre-wrap;word-break:break-all;">${escaped}</div>`;
  });

  if (truncated) {
    renderedLines.push(
      `<div style="padding:6px 10px;background:#f6f8fa;color:#57606a;font-style:italic;">... 已截断其余 ${lines.length - maxLines} 行 Diff</div>`,
    );
  }

  return `<div style="border:1px solid #d0d7de;border-radius:8px;overflow:hidden;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.55;">${renderedLines.join("")}</div>`;
}

export function renderDraftConfirmationHtml(input: {
  jobId: string;
  subject: string;
  branchName: string;
  worktreePath: string;
  memoryContextSummary?: string;
  deepLink: string;
  reason: string;
}): string {
  const safeAppName = escapeHtml(BRAND.appName);
  const safeSubject = escapeHtml(input.subject);
  const safeJobId = escapeHtml(input.jobId);
  const safeBranch = escapeHtml(input.branchName);
  const safeWorktree = escapeHtml(input.worktreePath);
  const safeReason = escapeHtml(input.reason);
  const safeDeepLink = escapeHtml(input.deepLink);
  const safeMemory = input.memoryContextSummary
    ? escapeHtml(input.memoryContextSummary)
    : "（未命中额外记忆条目）";

  return [
    `<!doctype html>`,
    `<html lang="zh-CN">`,
    `<head><meta charset="utf-8"><title>${safeAppName} 个人版 AGY 草稿待确认</title></head>`,
    `<body style="margin:0;padding:24px 12px;background:#f4f6fb;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">`,
    `<div style="max-width:720px;margin:0 auto;background:#ffffff;border:1px solid #f59e0b;border-radius:14px;overflow:hidden;">`,
    `<div style="padding:20px 24px;background:#fffbeb;border-bottom:1px solid #fde68a;">`,
    `<div style="font-size:12px;font-weight:700;color:#b45309;">${safeAppName} · 个人版 Antigravity（AGY）硬锁定安全拦截</div>`,
    `<h1 style="margin:6px 0 0 0;font-size:18px;color:#78350f;">任务已就位至 Draft-Only 草稿，等待本人桌面端确认放行</h1>`,
    `</div>`,
    `<div style="padding:20px 24px;font-size:14px;line-height:1.65;color:#1e293b;">`,
    `<p style="margin:0 0 12px 0;">${safeReason}</p>`,
    `<ul style="margin:0 0 16px 0;padding-left:20px;">`,
    `<li><strong>原始主题：</strong>${safeSubject}</li>`,
    `<li><strong>任务 ID：</strong><code>${safeJobId}</code></li>`,
    `<li><strong>隔离分支：</strong><code>${safeBranch}</code></li>`,
    `<li><strong>Worktree 目录：</strong><code>${safeWorktree}</code></li>`,
    `<li><strong>已召回记忆：</strong>${safeMemory}</li>`,
    `</ul>`,
    `<div style="padding:14px 16px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;text-align:center;">`,
    `<div style="margin-bottom:8px;font-size:13px;color:#334155;">请回到桌面端确认草稿内容后手动点击「确认放行并发送」</div>`,
    `<a href="${safeDeepLink}" style="display:inline-block;padding:10px 18px;background:#d97706;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">在 ${safeAppName} 桌面端确认放行</a>`,
    `</div>`,
    `</div>`,
    `</div>`,
    `</body>`,
    `</html>`,
  ].join("\n");
}

/**
 * Renders an XSS-safe, email-client-compatible minimalist HTML morning report containing all 7 required sections.
 */
export function renderMorningReportHtml(report: FactoryMorningReport): string {
  const safeAppName = escapeHtml(BRAND.appName);
  const safeJobId = escapeHtml(report.jobId);
  const safeThreadId = escapeHtml(report.threadId);
  const safeBranchName = escapeHtml(report.branchName);
  const safeSummary = escapeHtml(report.summary);
  const safeDeepLinkUrl = sanitizeDeepLinkUrl(report.deepLink, report.threadId);
  const safeDeepLink = escapeHtml(safeDeepLinkUrl);
  const safeRepoName = escapeHtml(report.repoName ?? "Workspace");
  const safeCommitSha =
    report.commitSha !== undefined ? escapeHtml(report.commitSha.slice(0, 12)) : "";
  const safeTestCommand =
    report.testCommand !== undefined ? escapeHtml(report.testCommand) : "（未指定测试命令）";
  const safeTestOutput = escapeHtml(
    report.testOutput !== undefined && report.testOutput.trim().length > 0
      ? report.testOutput
      : "（无单测输出记录）",
  );

  const testBadgeBg =
    report.testPassed === false ? "#ffebe9" : report.testPassed === true ? "#dafbe1" : "#f1f5f9";
  const testBadgeFg =
    report.testPassed === false ? "#cf222e" : report.testPassed === true ? "#116329" : "#475569";
  const testBadgeLabel =
    report.testPassed === false ? "FAILED" : report.testPassed === true ? "PASSED" : "PENDING";

  const changedFiles = report.changedFiles ?? [];
  const totalAdditions = changedFiles.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = changedFiles.reduce((sum, f) => sum + f.deletions, 0);

  const fileRowsHtml =
    changedFiles.length > 0
      ? changedFiles
          .map((file) => {
            const safePath = escapeHtml(file.path);
            const safeStatus = escapeHtml(file.status.toUpperCase());
            return [
              `<tr>`,
              `<td style="padding:8px 12px;border-top:1px solid #e2e8f0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:#0f172a;word-break:break-all;">${safePath}</td>`,
              `<td style="padding:8px 12px;border-top:1px solid #e2e8f0;font-size:12px;color:#475569;">${safeStatus}</td>`,
              `<td style="padding:8px 12px;border-top:1px solid #e2e8f0;font-family:ui-monospace,monospace;font-size:12px;color:#116329;text-align:right;">+${file.additions}</td>`,
              `<td style="padding:8px 12px;border-top:1px solid #e2e8f0;font-family:ui-monospace,monospace;font-size:12px;color:#cf222e;text-align:right;">-${file.deletions}</td>`,
              `</tr>`,
            ].join("");
          })
          .join("")
      : `<tr><td colspan="4" style="padding:10px 12px;border-top:1px solid #e2e8f0;color:#475569;font-size:13px;">共修改 ${report.changedFilesCount} 个文件</td></tr>`;

  const reviewItems =
    report.reviewComments.length > 0 ? report.reviewComments : ["（暂无额外 Oracle 审阅意见）"];
  const reviewListHtml = reviewItems
    .map(
      (comment) =>
        `<li style="margin:0 0 8px 0;padding:8px 12px;background:#f8fafc;border-left:3px solid #2563eb;border-radius:4px;color:#1e293b;font-size:13px;line-height:1.55;">${escapeHtml(comment)}</li>`,
    )
    .join("");

  const tokenStats: MorningReportTokenStats = report.tokenStats ?? {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
  const modelLine = tokenStats.model !== undefined ? ` · 模型 ${escapeHtml(tokenStats.model)}` : "";

  const diffBlockHtml = renderDiffHtmlBlock(report.diff);

  return [
    `<!doctype html>`,
    `<html lang="zh-CN">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${safeAppName} 夜间工场完工早报</title>`,
    `</head>`,
    `<body style="margin:0;padding:24px 12px;background:#f4f6fb;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">`,
    `<div style="max-width:780px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;box-shadow:0 8px 24px rgba(15,23,42,0.06);">`,
    // Header
    `<div style="padding:22px 26px;background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);color:#f8fafc;">`,
    `<div style="font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#93c5fd;font-weight:600;">${safeAppName} Overnight Factory · ${safeRepoName}</div>`,
    `<h1 style="margin:6px 0 10px 0;font-size:20px;line-height:1.35;font-weight:700;color:#ffffff;">夜间全自动工场完工早报</h1>`,
    `<div style="font-size:12px;color:#cbd5e1;line-height:1.6;">`,
    `<span>任务 ID：<code style="color:#e2e8f0;">${safeJobId}</code></span>`,
    ` · <span>线程：<code style="color:#e2e8f0;">${safeThreadId}</code></span>`,
    ` · <span>交付分支：<code style="color:#86efac;">${safeBranchName}</code></span>`,
    safeCommitSha.length > 0
      ? ` · <span>Commit：<code style="color:#e2e8f0;">${safeCommitSha}</code></span>`
      : "",
    `</div>`,
    `</div>`,
    // Body container
    `<div style="padding:22px 26px;">`,
    // 1. One-sentence summary
    `<section style="margin-bottom:20px;">`,
    `<h2 style="margin:0 0 8px 0;font-size:14px;color:#334155;letter-spacing:0.02em;">1. 一句话成果总结</h2>`,
    `<div style="padding:14px 16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;font-size:14px;line-height:1.6;color:#1e3a8a;font-weight:500;">${safeSummary}</div>`,
    `</section>`,
    // 2. Changed files table
    `<section style="margin-bottom:20px;">`,
    `<h2 style="margin:0 0 8px 0;font-size:14px;color:#334155;">2. 修改文件统计（${report.changedFilesCount} 个文件 · <span style="color:#116329;">+${totalAdditions}</span> / <span style="color:#cf222e;">-${totalDeletions}</span>）</h2>`,
    `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;">`,
    `<thead><tr style="background:#f8fafc;text-align:left;font-size:12px;color:#475569;">`,
    `<th style="padding:8px 12px;font-weight:600;">文件路径</th>`,
    `<th style="padding:8px 12px;font-weight:600;">状态</th>`,
    `<th style="padding:8px 12px;font-weight:600;text-align:right;">新增</th>`,
    `<th style="padding:8px 12px;font-weight:600;text-align:right;">删除</th>`,
    `</tr></thead>`,
    `<tbody>${fileRowsHtml}</tbody>`,
    `</table>`,
    `</section>`,
    // 3. Colorized Diff block
    `<section style="margin-bottom:20px;">`,
    `<h2 style="margin:0 0 8px 0;font-size:14px;color:#334155;">3. 关键 Diff 高亮（绿 + / 红 -）</h2>`,
    diffBlockHtml,
    `</section>`,
    // 4. Full unit test output
    `<section style="margin-bottom:20px;">`,
    `<h2 style="margin:0 0 8px 0;font-size:14px;color:#334155;">4. 单测完整输出 <span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;background:${testBadgeBg};color:${testBadgeFg};font-size:11px;font-weight:700;">${testBadgeLabel}</span></h2>`,
    `<div style="margin-bottom:6px;font-size:12px;color:#475569;">命令：<code>${safeTestCommand}</code></div>`,
    `<pre style="margin:0;padding:12px 14px;background:#0f172a;color:#e2e8f0;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.5;overflow-x:auto;white-space:pre-wrap;word-break:break-word;">${safeTestOutput}</pre>`,
    `</section>`,
    // 5. Oracle review comments
    `<section style="margin-bottom:20px;">`,
    `<h2 style="margin:0 0 8px 0;font-size:14px;color:#334155;">5. Oracle 只读审阅评语</h2>`,
    `<ul style="list-style:none;margin:0;padding:0;">${reviewListHtml}</ul>`,
    `</section>`,
    // 6. Token consumption & estimated cost
    `<section style="margin-bottom:22px;">`,
    `<h2 style="margin:0 0 8px 0;font-size:14px;color:#334155;">6. Token 消耗与估算成本${modelLine}</h2>`,
    `<table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;"><tr>`,
    `<td style="padding:10px 14px;width:25%;border-right:1px solid #e2e8f0;"><div style="font-size:11px;color:#64748b;">输入 Tokens</div><div style="font-size:15px;font-weight:700;color:#0f172a;">${tokenStats.inputTokens.toLocaleString("en-US")}</div></td>`,
    `<td style="padding:10px 14px;width:25%;border-right:1px solid #e2e8f0;"><div style="font-size:11px;color:#64748b;">输出 Tokens</div><div style="font-size:15px;font-weight:700;color:#0f172a;">${tokenStats.outputTokens.toLocaleString("en-US")}</div></td>`,
    `<td style="padding:10px 14px;width:25%;border-right:1px solid #e2e8f0;"><div style="font-size:11px;color:#64748b;">总计 Tokens</div><div style="font-size:15px;font-weight:700;color:#0f172a;">${tokenStats.totalTokens.toLocaleString("en-US")}</div></td>`,
    `<td style="padding:10px 14px;width:25%;"><div style="font-size:11px;color:#64748b;">估算成本 (USD)</div><div style="font-size:15px;font-weight:700;color:#0369a1;">$${tokenStats.estimatedCostUsd.toFixed(4)}</div></td>`,
    `</tr></table>`,
    `</section>`,
    // 7. One-click deep link CTA
    `<section style="padding:16px 18px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;text-align:center;">`,
    `<div style="margin-bottom:10px;font-size:13px;color:#334155;">7. 一键唤醒桌面工作台审阅并合并分支 <code>${safeBranchName}</code></div>`,
    `<a href="${safeDeepLink}" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">在 ${safeAppName} 中审阅合并</a>`,
    `<div style="margin-top:8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:#64748b;word-break:break-all;">${safeDeepLink}</div>`,
    `</section>`,
    `</div>`,
    `</div>`,
    `</body>`,
    `</html>`,
  ].join("\n");
}

export function renderMorningReportPlainText(input: {
  readonly report: FactoryMorningReport;
  readonly commitSha: string;
  readonly tokenStats: MorningReportTokenStats;
  readonly deepLink: string;
}): string {
  return [
    `${BRAND.appName} 夜间工场完工早报`,
    `成果总结：${input.report.summary}`,
    `交付分支：${input.report.branchName} (${input.commitSha})`,
    `变更文件数：${input.report.changedFilesCount}`,
    `Oracle 评语：\n${input.report.reviewComments.map((c) => `- ${c}`).join("\n")}`,
    `Token 消耗：${input.tokenStats.totalTokens}（估算 $${input.tokenStats.estimatedCostUsd.toFixed(4)}）`,
    `工作台审阅深链：${input.deepLink}`,
  ].join("\n\n");
}

export function buildFactoryPluginNotification(input: {
  readonly jobId: string;
  readonly repoSlug: string;
  readonly report: FactoryMorningReport;
  readonly testPassed: boolean;
  readonly tokenStats: MorningReportTokenStats;
  readonly deepLink: string;
  readonly completedAt: number;
}): FactoryPluginNotification {
  const islandCard: IslandHookEvent = {
    cardId: `island-factory-${input.jobId}`,
    kind: "factory_complete",
    title: `${BRAND.appName} 夜间工场完工 · ${input.repoSlug}`,
    subtitle: input.report.summary,
    deepLink: input.deepLink,
    actions: ["open_workbench", "dismiss"],
    createdAt: input.completedAt,
  };
  return {
    jobId: input.jobId,
    threadId: input.report.threadId,
    branchName: input.report.branchName,
    title: islandCard.title,
    summary: input.report.summary,
    changedFilesCount: input.report.changedFilesCount,
    testPassed: input.testPassed,
    reviewComments: [...input.report.reviewComments],
    deepLink: input.deepLink,
    estimatedCostUsd: input.tokenStats.estimatedCostUsd,
    totalTokens: input.tokenStats.totalTokens,
    islandCard,
    shortMessage: `【${BRAND.appName} 早报】${input.report.summary} | 分支 ${input.report.branchName} | ${input.deepLink}`,
  };
}
