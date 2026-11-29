import {
  ChatAttachmentId,
  MessageId,
  NodeId,
  PlanId,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type OrchestrationV2ThreadProjection,
} from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifySessionAsset,
  collectSessionAssets,
  countSessionAssetsByCategory,
  filterSessionAssets,
  formatSessionAssetSize,
  resolveSafeMediaPreviewUrl,
} from "./sessionAssets.logic";

const THREAD_ID = ThreadId.make("thread-assets-1");

function utc(iso: string) {
  return DateTime.makeUnsafe(iso);
}

function createProjection(
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: THREAD_ID,
      title: "Session assets test",
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: utc("2026-11-29T10:00:00Z"),
    ...overrides,
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("sessionAssets.logic — classification", () => {
  it("classifies document, video, and image files accurately while strictly excluding source code files", () => {
    for (const doc of [
      "README.md",
      "guide.mdx",
      "report.pdf",
      "brief.doc",
      "spec.docx",
      "budget.xls",
      "sheet.xlsx",
      "metrics.csv",
      "deck.ppt",
      "slides.pptx",
      "notes.txt",
      "memo.rtf",
      "paper.odt",
      "calc.ods",
      "talk.odp",
      "preview.html",
      "export.htm",
      "book.epub",
      "thesis.tex",
    ]) {
      expect(classifySessionAsset({ path: doc }), doc).toBe("document");
    }

    for (const video of [
      "demo.mp4",
      "capture.webm",
      "screen.mov",
      "clip.mkv",
      "legacy.avi",
      "reel.m4v",
      "sample.ogv",
    ]) {
      expect(classifySessionAsset({ path: video }), video).toBe("video");
    }

    for (const image of [
      "shot.png",
      "photo.jpg",
      "banner.jpeg",
      "anim.gif",
      "hero.webp",
      "logo.svg",
      "hd.avif",
      "bitmap.bmp",
      "favicon.ico",
    ]) {
      expect(classifySessionAsset({ path: image }), image).toBe("image");
    }

    // Source code & config files MUST be excluded from documents even with text/plain MIME
    for (const code of [
      "src/App.tsx",
      "src/utils.ts",
      "index.js",
      "main.jsx",
      "styles.css",
      "theme.scss",
      "lib.rs",
      "train.py",
      "server.go",
      "package.json",
      "config.yaml",
      "Cargo.toml",
      "deploy.sh",
      "schema.sql",
    ]) {
      expect(classifySessionAsset({ path: code }), code).toBeNull();
      expect(
        classifySessionAsset({ path: code, mimeType: "text/plain" }),
        `${code} text/plain`,
      ).toBeNull();
    }

    // Extensionless attachments or MIME-typed items classify by MIME
    expect(classifySessionAsset({ path: "quarterly-report", mimeType: "application/pdf" })).toBe(
      "document",
    );
    expect(classifySessionAsset({ path: "notes", mimeType: "text/markdown" })).toBe("document");
    expect(classifySessionAsset({ path: "pasted-note", mimeType: "text/plain" })).toBe("document");
    expect(classifySessionAsset({ path: "clip", mimeType: "video/mp4" })).toBe("video");
    expect(classifySessionAsset({ path: "snapshot", attachmentType: "image" })).toBe("image");
  });

  it("blocks unsafe preview URLs while allowing safe media protocols", () => {
    expect(resolveSafeMediaPreviewUrl("https://cdn.example.com/a.png")).toBe(
      "https://cdn.example.com/a.png",
    );
    expect(resolveSafeMediaPreviewUrl("http://localhost:5733/api/assets/1/a.mp4")).toBe(
      "http://localhost:5733/api/assets/1/a.mp4",
    );
    expect(resolveSafeMediaPreviewUrl("/api/assets/tok/shot.png")).toBe("/api/assets/tok/shot.png");
    expect(resolveSafeMediaPreviewUrl("blob:https://app.local/123")).toBe(
      "blob:https://app.local/123",
    );
    expect(resolveSafeMediaPreviewUrl("data:image/png;base64,AAAA")).toBe(
      "data:image/png;base64,AAAA",
    );
    expect(resolveSafeMediaPreviewUrl("data:video/mp4;base64,AAAA")).toBe(
      "data:video/mp4;base64,AAAA",
    );

    expect(resolveSafeMediaPreviewUrl("javascript:alert(1)")).toBeNull();
    expect(resolveSafeMediaPreviewUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(resolveSafeMediaPreviewUrl("vbscript:msgbox(1)")).toBeNull();
    expect(resolveSafeMediaPreviewUrl("")).toBeNull();
  });
});

describe("sessionAssets.logic — collection, deduplication & sorting", () => {
  it("collects plans, generated docs/videos/images, tool output images, attachments, and subagent outputs while filtering out code files", () => {
    const imgAttachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make("att-img-1"),
      name: "wireframe.png",
      mimeType: "image/png",
      sizeBytes: 24_576,
    };
    const pdfAttachment: ChatAttachment = {
      type: "file",
      id: ChatAttachmentId.make("att-pdf-1"),
      name: "requirements.pdf",
      mimeType: "application/pdf",
      sizeBytes: 102_400,
    };
    const videoAttachment: ChatAttachment = {
      type: "file",
      id: ChatAttachmentId.make("att-vid-1"),
      name: "repro.mp4",
      mimeType: "video/mp4",
      sizeBytes: 2_048_000,
    };
    const codeAttachment: ChatAttachment = {
      type: "file",
      id: ChatAttachmentId.make("att-ts-1"),
      name: "snippet.ts",
      mimeType: "text/plain",
      sizeBytes: 512,
    };

    const projection = createProjection({
      plans: [
        {
          id: PlanId.make("plan-old"),
          kind: "proposed_plan",
          status: "superseded",
          markdown: "# Superseded plan",
          createdAt: utc("2026-11-29T08:00:00Z"),
          updatedAt: utc("2026-11-29T08:01:00Z"),
        },
        {
          id: PlanId.make("plan-active"),
          kind: "proposed_plan",
          status: "active",
          markdown: "# RC.5 会话资产实施方案\n\n- 收集文档、视频与图片",
          createdAt: utc("2026-11-29T09:00:00Z"),
          updatedAt: utc("2026-11-29T09:05:00Z"),
        },
      ] as unknown as OrchestrationV2ThreadProjection["plans"],
      messages: [
        {
          id: MessageId.make("msg-u1"),
          role: "user",
          text: "请帮我分析这些素材",
          attachments: [imgAttachment, pdfAttachment, videoAttachment, codeAttachment],
          createdAt: utc("2026-11-29T08:30:00Z"),
          updatedAt: utc("2026-11-29T08:30:00Z"),
        },
        {
          id: MessageId.make("msg-a1"),
          role: "assistant",
          text: [
            "已生成交付文档 [验收报告](docs/acceptance-report.md) 与统计表 `exports/metrics.csv`。",
            "同时产出演示视频 https://cdn.example.com/demos/walkthrough.webm 与架构图 ![架构](assets/arch.webp)。",
            "参考仓库 [GitHub](https://github.com/Fish-under-sea/Prismux) 与网页 [Guide](https://example.com/index.html)。",
            "```ts",
            'const fake = "ignored/in-code-block.png";',
            'const doc = "ignored/in-code-block.md";',
            "```",
          ].join("\n"),
          createdAt: utc("2026-11-29T09:40:00Z"),
          updatedAt: utc("2026-11-29T09:40:00Z"),
        },
      ] as unknown as OrchestrationV2ThreadProjection["messages"],
      turnItems: [
        {
          id: TurnItemId.make("item-fc-doc"),
          threadId: THREAD_ID,
          type: "file_change",
          ordinal: 1,
          status: "completed",
          title: "Write report",
          fileName: "/work/prismux/docs/acceptance-report.md",
          newStr: "# 验收报告\n\n全部通过。",
          changes: [
            { operation: "create", path: "/work/prismux/docs/acceptance-report.md" },
            { operation: "update", path: "/work/prismux/apps/web/src/App.tsx" },
            { operation: "delete", path: "/work/prismux/docs/deleted-draft.md" },
          ],
          startedAt: utc("2026-11-29T09:10:00Z"),
          completedAt: utc("2026-11-29T09:12:00Z"),
          updatedAt: utc("2026-11-29T09:12:00Z"),
        },
        {
          id: TurnItemId.make("item-tool-img"),
          threadId: THREAD_ID,
          type: "dynamic_tool",
          ordinal: 2,
          status: "completed",
          title: "Browser screenshot",
          toolName: "take_screenshot",
          input: { target: "right-sidebar" },
          output: {
            content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
          },
          startedAt: utc("2026-11-29T09:20:00Z"),
          completedAt: utc("2026-11-29T09:21:00Z"),
          updatedAt: utc("2026-11-29T09:21:00Z"),
        },
        {
          id: TurnItemId.make("item-tool-read"),
          threadId: THREAD_ID,
          type: "dynamic_tool",
          ordinal: 3,
          status: "completed",
          title: "Read AGENTS.md",
          toolName: "read_file",
          input: { path: "AGENTS.md" },
          output: "# Prismux",
          startedAt: utc("2026-11-29T09:22:00Z"),
          completedAt: utc("2026-11-29T09:22:00Z"),
          updatedAt: utc("2026-11-29T09:22:00Z"),
        },
        {
          id: TurnItemId.make("item-cmd-vid"),
          threadId: THREAD_ID,
          type: "command_execution",
          ordinal: 4,
          status: "completed",
          title: "Record demo",
          input: "ffmpeg -i raw.mkv -o recordings/release-demo.mp4",
          output: "Saved video to recordings/release-demo.mp4\nCompiled src/main.ts",
          startedAt: utc("2026-11-29T09:30:00Z"),
          completedAt: utc("2026-11-29T09:31:00Z"),
          updatedAt: utc("2026-11-29T09:31:00Z"),
        },
        {
          id: TurnItemId.make("item-subagent"),
          threadId: THREAD_ID,
          type: "subagent",
          ordinal: 5,
          status: "completed",
          subagentId: NodeId.make("sub-1"),
          origin: "app_owned",
          driver: "codex",
          childThreadId: null,
          prompt: "Audit UI",
          result:
            "已完成审查，详见 [审计清单](docs/qa-audit.docx) 和截图 `captures/qa-glass.png`。",
          startedAt: utc("2026-11-29T09:50:00Z"),
          completedAt: utc("2026-11-29T09:55:00Z"),
          updatedAt: utc("2026-11-29T09:55:00Z"),
        },
      ] as unknown as OrchestrationV2ThreadProjection["turnItems"],
      checkpoints: [
        {
          id: "cp-1",
          runId: "run-1",
          files: [
            { path: "docs/acceptance-report.md", additions: 10, deletions: 0 },
            { path: "apps/web/src/index.css", additions: 5, deletions: 1 },
          ],
          capturedAt: utc("2026-11-29T09:15:00Z"),
        },
      ] as unknown as OrchestrationV2ThreadProjection["checkpoints"],
    });

    const assets = collectSessionAssets({
      projection,
      threadAttachments: [pdfAttachment],
      draftImages: [
        {
          id: "draft-img-1",
          name: "pasted-mock.png",
          mimeType: "image/png",
          sizeBytes: 4096,
          previewUrl: "blob:https://app.local/draft-mock",
        },
      ],
      threadId: THREAD_ID,
      workspaceRoot: "/work/prismux",
      isServerThread: true,
    });

    const counts = countSessionAssetsByCategory(assets);
    expect(counts.all).toBe(assets.length);
    expect(counts.document).toBe(5); // plan-active, acceptance-report.md (deduped!), requirements.pdf (deduped!), exports/metrics.csv, docs/qa-audit.docx
    expect(counts.video).toBe(3); // repro.mp4, recordings/release-demo.mp4, https://cdn.example.com/demos/walkthrough.webm
    expect(counts.image).toBe(5); // wireframe.png, tool-output-image, assets/arch.webp, captures/qa-glass.png, draft-img-1

    // Code files, superseded plan, deleted files, read_file inputs, fenced code paths, and plain web links are strictly absent
    const titlesAndPaths = assets.map(
      (item) => `${item.title}|${item.relativePath ?? item.filePath ?? ""}`,
    );
    expect(titlesAndPaths.join("\n")).not.toContain("App.tsx");
    expect(titlesAndPaths.join("\n")).not.toContain("index.css");
    expect(titlesAndPaths.join("\n")).not.toContain("snippet.ts");
    expect(titlesAndPaths.join("\n")).not.toContain("Superseded plan");
    expect(titlesAndPaths.join("\n")).not.toContain("deleted-draft.md");
    expect(titlesAndPaths.join("\n")).not.toContain("AGENTS.md");
    expect(titlesAndPaths.join("\n")).not.toContain("in-code-block");
    expect(titlesAndPaths.join("\n")).not.toContain("github.com");
    expect(titlesAndPaths.join("\n")).not.toContain("example.com/index.html");

    // Deduped acceptance-report.md keeps inline markdown from file_change + normalized relativePath
    const report = assets.find((item) => item.relativePath === "docs/acceptance-report.md");
    expect(report).toBeDefined();
    expect(report?.category).toBe("document");
    expect(report?.source).toBe("generated");
    expect(report?.formatBadge).toBe("MD");
    expect(report?.markdown).toContain("# 验收报告");

    // Active plan preserves markdown & PLAN badge
    const plan = assets.find((item) => item.source === "plan");
    expect(plan).toMatchObject({
      category: "document",
      title: "RC.5 会话资产实施方案",
      formatBadge: "PLAN",
    });

    // Tool output image uses tool-output-image AssetResource & inline data URI preview
    const toolImg = assets.find((item) => item.assetResource?._tag === "tool-output-image");
    expect(toolImg).toBeDefined();
    expect(toolImg?.category).toBe("image");
    expect(toolImg?.previewUrl).toBe("data:image/png;base64,iVBORw0KGgo=");

    // Workspace video gets media-file AssetResource for playable preview
    const recVideo = assets.find((item) => item.relativePath === "recordings/release-demo.mp4");
    expect(recVideo).toBeDefined();
    expect(recVideo?.category).toBe("video");
    expect(recVideo?.assetResource).toEqual({
      _tag: "media-file",
      threadId: THREAD_ID,
      path: "recordings/release-demo.mp4",
    });

    // Newest-first ordering: subagent assets (09:55) precede earlier msg-a1 (09:40) and msg-u1 (08:30)
    const qaAuditIndex = assets.findIndex((item) => item.relativePath === "docs/qa-audit.docx");
    const reproVideoIndex = assets.findIndex((item) => item.title === "repro.mp4");
    expect(qaAuditIndex).toBeGreaterThanOrEqual(0);
    expect(reproVideoIndex).toBeGreaterThan(qaAuditIndex);

    // Category + search filtering
    expect(filterSessionAssets(assets, "video")).toHaveLength(3);
    expect(filterSessionAssets(assets, "document", "csv").map((a) => a.relativePath)).toEqual([
      "exports/metrics.csv",
    ]);
    expect(filterSessionAssets(assets, "all", "qa-glass").map((a) => a.relativePath)).toEqual([
      "captures/qa-glass.png",
    ]);
    expect(formatSessionAssetSize(24_576)).toBe("24.0 KB");
  });

  it("normalizes Windows drive paths relative to workspaceRoot cleanly", () => {
    const projection = createProjection({
      turnItems: [
        {
          id: TurnItemId.make("item-win-1"),
          threadId: THREAD_ID,
          type: "file_change",
          ordinal: 1,
          status: "completed",
          title: "Write spec",
          fileName: "D:\\Fish-code\\AGY\\Prismux\\docs\\plans\\rc5.md",
          newStr: "# RC.5",
          startedAt: utc("2026-11-29T10:00:00Z"),
          completedAt: utc("2026-11-29T10:01:00Z"),
          updatedAt: utc("2026-11-29T10:01:00Z"),
        },
      ] as unknown as OrchestrationV2ThreadProjection["turnItems"],
    });

    const assets = collectSessionAssets({
      projection,
      threadId: THREAD_ID,
      workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
      isServerThread: true,
    });
    expect(assets).toHaveLength(1);
    expect(assets[0]?.relativePath).toBe("docs/plans/rc5.md");
    expect(assets[0]?.filePath).toBe("docs/plans/rc5.md");
    expect(assets[0]?.title).toBe("rc5.md");
  });
});
