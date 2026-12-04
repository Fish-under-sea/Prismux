import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import {
  ChiefIngressDispatcher,
  formatQqUserInputCard,
  parseQqUserInputReply,
} from "../chief/ChiefIngressDispatcher.js";
import type { CoreChiefBridgeClient } from "../chief/CoreChiefBridgeClient.js";
import type { GroupChatWorkerPool } from "../chief/GroupChatWorkerPool.js";
import {
  decodeRfc2047EncodedWords,
  parseRawRfc822Email,
} from "../workflows/OvernightFactory.js";

describe("Phase 3 M6/M7/M8 daemon primitives", () => {
  it("M6: persists Chief master enabled toggle and blocks ingress with CHIEF_DISABLED when off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prismux-chief-m6-"));
    try {
      const mgr = new ChiefThreadManager({ dataDir: dir });
      const initial = await mgr.init();
      assert.equal(initial.enabled, true);
      assert.equal(mgr.isEnabled(), true);

      const disabled = mgr.setEnabled(false);
      assert.equal(disabled.enabled, false);
      assert.equal(mgr.isEnabled(), false);

      // Re-open from disk to verify persistence
      const mgr2 = new ChiefThreadManager({ dataDir: dir });
      const reloaded = await mgr2.init();
      assert.equal(reloaded.enabled, false);
      assert.equal(mgr2.isEnabled(), false);

      const dummyGroupPool = {
        enqueue: async () => ({ ok: true, reply: "group" }),
      } as unknown as GroupChatWorkerPool;
      const dispatcher = new ChiefIngressDispatcher({
        chiefManager: mgr2,
        groupPool: dummyGroupPool,
        ownerDebounceMs: 0,
      });

      const privateRes = await dispatcher.dispatchPluginReply({
        callerScope: "owner_chief",
        channel: "qq_private",
        message: "你好主秘书",
      });
      assert.equal(privateRes.ok, false);
      assert.ok(privateRes.error?.includes("CHIEF_DISABLED"));

      const groupRes = await dispatcher.dispatchPluginReply({
        callerScope: "qq_group:123456",
        channel: "qq_group",
        groupId: "123456",
        message: "大家好",
      });
      assert.equal(groupRes.ok, false);
      assert.ok(groupRes.error?.includes("CHIEF_DISABLED"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M7: Ask-User QQ DM parity supports single-select, multi-select, multi-question stepping, #Q101 targeting, and cancel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prismux-chief-m7-"));
    try {
      const mgr = new ChiefThreadManager({ dataDir: dir, defaultSecretaryName: "小棱镜" });
      await mgr.init();

      const outboundPushes: string[] = [];
      const submittedCalls: Array<Record<string, unknown>> = [];
      const fakeBridge = {
        isConfigured: () => true,
        respondUserInput: async (req: Record<string, unknown>) => {
          submittedCalls.push(req);
          return { ok: true, threadId: String(req.threadId), requestId: String(req.requestId) };
        },
        dispatchTurn: async () => ({ ok: true, settled: true, fastAck: false, replyText: "ok" }),
      } as unknown as CoreChiefBridgeClient;

      const dummyGroupPool = {
        enqueue: async () => ({ ok: true, reply: "" }),
      } as unknown as GroupChatWorkerPool;

      const dispatcher = new ChiefIngressDispatcher({
        chiefManager: mgr,
        coreBridge: fakeBridge,
        groupPool: dummyGroupPool,
        ownerDebounceMs: 0,
        onPushOwnerOutbound: async (payload) => {
          outboundPushes.push(payload.message);
          return { ok: true };
        },
      });

      // Multi-question prompt (#Q101): Q1 single-select, Q2 multi-select
      const push1 = await dispatcher.handleUserInputRequested({
        requestId: "req-1",
        threadId: "chief-main-1",
        title: "部署方案确认",
        questions: [
          {
            id: "env",
            header: "目标环境",
            question: "要发布到哪个渠道？",
            multiSelect: false,
            allowCustom: true,
            options: [
              { label: "仅本地", description: "不推送远端" },
              { label: "四渠道发布", description: "GitHub + Gitee + GHCR + npm" },
            ],
          },
          {
            id: "checks",
            header: "检查项",
            question: "开启哪些检查？",
            multiSelect: true,
            allowCustom: false,
            options: [
              { label: "单测" },
              { label: "截图自审" },
              { label: "包体积检查" },
            ],
          },
        ],
        createdAt: Date.now(),
      });
      assert.equal(push1.accepted, true);
      assert.equal(push1.pushed, true);
      assert.equal(push1.shortCode, "Q101");
      assert.ok(outboundPushes[0]?.includes("#Q101"));
      assert.ok(outboundPushes[0]?.includes("四渠道发布"));

      // Answer Q1 via QQ DM
      const step1 = await dispatcher.dispatchPluginReply({
        callerScope: "owner_chief",
        channel: "qq_private",
        message: "2",
      });
      assert.equal(step1.ok, true);
      assert.ok(step1.reply.includes("第 2/2 题"));
      assert.equal(submittedCalls.length, 0);

      // Answer Q2 multi-select (`1、3`) via QQ DM -> submits full answers!
      const step2 = await dispatcher.dispatchPluginReply({
        callerScope: "owner_chief",
        channel: "qq_private",
        message: "1、3",
      });
      assert.equal(step2.ok, true);
      assert.equal(submittedCalls.length, 1);
      assert.deepEqual(submittedCalls[0], {
        threadId: "chief-main-1",
        requestId: "req-1",
        answers: {
          env: "四渠道发布",
          checks: ["单测", "包体积检查"],
        },
      });
      assert.equal(dispatcher.listPendingUserInputs().length, 0);

      // Second prompt (#Q102): verify `取消` dismisses cleanly
      const push2 = await dispatcher.handleUserInputRequested({
        requestId: "req-2",
        threadId: "chief-main-1",
        questions: [
          {
            id: "confirm",
            question: "是否继续？",
            options: [{ label: "是" }, { label: "否" }],
          },
        ],
        createdAt: Date.now(),
      });
      assert.equal(push2.shortCode, "Q102");
      const cancelRes = await dispatcher.dispatchPluginReply({
        callerScope: "owner_chief",
        channel: "qq_private",
        message: "#Q102 取消",
      });
      assert.equal(cancelRes.ok, true);
      assert.deepEqual(submittedCalls[1], {
        threadId: "chief-main-1",
        requestId: "req-2",
        dismiss: true,
      });

      // Pure helper sanity check
      const parsedCustom = parseQqUserInputReply("自定义方案", {
        id: "q",
        question: "选一个",
        allowCustom: true,
        options: [{ label: "A" }],
      });
      assert.deepEqual(parsedCustom, {
        kind: "answer",
        value: "自定义方案",
        displayLabel: "自定义方案",
      });

      const cardPreview = formatQqUserInputCard("小棱镜", {
        shortCode: "Q199",
        requestId: "r",
        threadId: "t",
        questions: [{ id: "q", question: "测试", options: [{ label: "A" }] }],
        currentQuestionIndex: 0,
        collectedAnswers: {},
        createdAt: Date.now(),
      });
      assert.ok(cardPreview.includes("#Q199"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M8: decodes RFC 2047 Chinese headers & recursive multipart IMAP emails with inline cid PNG and PDF attachments", () => {
    assert.equal(
      decodeRfc2047EncodedWords("=?UTF-8?B?5rWL6K+V5Lit5paH5Li76aKY?="),
      "测试中文主题",
    );

    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const pdfBase64 = Buffer.from("%PDF-1.4\nhello", "utf8").toString("base64");
    const rawEmail = [
      "Message-ID: <m8-test@prismux.local>",
      "From: =?UTF-8?B?5Li75Lq6?= <owner@example.com>",
      "To: chief@example.com",
      "Subject: =?UTF-8?B?5bim6ZmE5Lu255qE6YKu5Lu2?=",
      'Content-Type: multipart/mixed; boundary="OUTER"',
      "",
      "--OUTER",
      'Content-Type: multipart/related; boundary="INNER"',
      "",
      "--INNER",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("请帮我看看这张截图和附件 PDF。", "utf8").toString("base64"),
      "--INNER",
      'Content-Type: image/png; name="screenshot.png"',
      "Content-Transfer-Encoding: base64",
      "Content-ID: <img001>",
      'Content-Disposition: inline; filename="screenshot.png"',
      "",
      pngBase64,
      "--INNER--",
      "--OUTER",
      'Content-Type: application/pdf',
      "Content-Transfer-Encoding: base64",
      "Content-Disposition: attachment; filename*=UTF-8''%E6%96%B9%E6%A1%88%E8%AF%B4%E6%98%8E.pdf",
      "",
      pdfBase64,
      "--OUTER--",
      "",
    ].join("\r\n");

    const parsed = parseRawRfc822Email(rawEmail);
    assert.equal(parsed.subject, "带附件的邮件");
    assert.ok(parsed.from.includes("主人"));
    assert.equal(parsed.textBody, "请帮我看看这张截图和附件 PDF。");
    assert.equal(parsed.attachments?.length, 2);
    assert.equal(parsed.attachments?.[0]?.kind, "image");
    assert.equal(parsed.attachments?.[0]?.name, "screenshot.png");
    assert.ok(parsed.attachments?.[0]?.caption?.includes("cid:img001"));
    assert.equal(parsed.attachments?.[1]?.kind, "file");
    assert.equal(parsed.attachments?.[1]?.name, "方案说明.pdf");
    assert.equal(parsed.attachments?.[1]?.mimeType, "application/pdf");
  });

  it("M8: merges attachments across 1.5s QQ debounce window and forwards media-only messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prismux-chief-m8-debounce-"));
    try {
      const mgr = new ChiefThreadManager({ dataDir: dir });
      await mgr.init();
      const dispatched: Array<{ text: string; attachmentsCount: number }> = [];
      const fakeBridge = {
        isConfigured: () => true,
        dispatchTurn: async (req: { text: string; attachments?: unknown[] }) => {
          dispatched.push({
            text: req.text,
            attachmentsCount: req.attachments?.length ?? 0,
          });
          return { ok: true, settled: true, fastAck: false, replyText: "已收到两张图" };
        },
      } as unknown as CoreChiefBridgeClient;
      const dummyGroupPool = {
        enqueue: async () => ({ ok: true, reply: "" }),
      } as unknown as GroupChatWorkerPool;

      const dispatcher = new ChiefIngressDispatcher({
        chiefManager: mgr,
        coreBridge: fakeBridge,
        groupPool: dummyGroupPool,
        ownerDebounceMs: 40,
      });

      const p1 = dispatcher.dispatchPluginReply({
        callerScope: "owner_chief",
        channel: "qq_private",
        message: "",
        attachments: [{ kind: "image", name: "a.png", mimeType: "image/png", base64: "iVBORw==" }],
      });
      const p2 = dispatcher.dispatchPluginReply({
        callerScope: "owner_chief",
        channel: "qq_private",
        message: "帮我对比这两张图",
        attachments: [{ kind: "image", name: "b.png", mimeType: "image/png", base64: "iVBORw==" }],
      });

      const [, r2] = await Promise.all([p1, p2]);
      assert.equal(r2.ok, true);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]?.text, "帮我对比这两张图");
      assert.equal(dispatched[0]?.attachmentsCount, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
