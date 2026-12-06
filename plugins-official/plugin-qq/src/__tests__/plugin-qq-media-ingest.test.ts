import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { OneBotCapabilityAdapter, type OneBotActionCaller } from "../capabilityAdapter.js";
import { extractQqInboundMedia, sniffMimeFromBytes } from "../mediaIngest.js";

const TINY_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const TINY_MP4_BYTES = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const TINY_PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");

function createMockBridge(
  handlers: Record<string, (params?: Record<string, unknown>) => unknown>,
): OneBotActionCaller {
  return {
    isConnected: () => true,
    callAction: async <TData = unknown>(action: string, params?: Record<string, unknown>) => {
      const fn = handlers[action];
      if (!fn) {
        return { status: "failed", retcode: 1404, message: "unsupported" };
      }
      return { status: "ok", retcode: 0, data: fn(params) as TData };
    },
  };
}

describe("M8 QQ multimodal mediaIngest", () => {
  it("sniffs PNG, MP4, and PDF magic bytes accurately", () => {
    assert.equal(sniffMimeFromBytes(TINY_PNG_BYTES), "image/png");
    assert.equal(sniffMimeFromBytes(TINY_MP4_BYTES), "video/mp4");
    assert.equal(sniffMimeFromBytes(TINY_PDF_BYTES), "application/pdf");
  });

  it("extracts QQ faces, stickers (mface + image subType=1), images, videos with keyframes, and private files", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "prismux-qq-media-test-"));
    try {
      const kfPath = join(tempDir, "frame-1.jpg");
      writeFileSync(kfPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));

      const capability = new OneBotCapabilityAdapter("napcat");
      const bridge = createMockBridge({
        get_image: () => ({
          url: "https://mock.qq.test/sticker.png",
          file_name: "cat-meme.png",
        }),
        get_file: (params) => {
          if (params?.["file_id"] === "vid-01") {
            return { url: "https://mock.qq.test/demo.mp4", file_name: "demo.mp4" };
          }
          return { file_name: "report.pdf" };
        },
        get_private_file_url: () => ({
          url: "https://mock.qq.test/report.pdf",
        }),
      });

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith(".png")) {
          return new Response(TINY_PNG_BYTES, { status: 200 });
        }
        if (url.endsWith(".mp4")) {
          return new Response(TINY_MP4_BYTES, { status: 200 });
        }
        if (url.endsWith(".pdf")) {
          return new Response(TINY_PDF_BYTES, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const res = await extractQqInboundMedia({
        segments: [
          { type: "face", data: { id: "179" } },
          { type: "mface", data: { file: "sticker-hash", summary: "[动画表情]", emoji_id: "e42" } },
          { type: "image", data: { url: "https://mock.qq.test/photo.png", filename: "photo.png" } },
          { type: "video", data: { file: "vid-01" } },
          { type: "file", data: { file_id: "file-09", name: "设计稿.pdf" } },
        ],
        channel: "qq_private",
        bridge,
        capabilityAdapter: capability,
        stagingDir: join(tempDir, "staged"),
        fetchFn: mockFetch,
        extractKeyframesFn: async () => [kfPath],
      });

      assert.deepEqual(res.mediaNotes, ["[QQ表情 #179:doge]"]);
      assert.equal(res.attachments.length, 4);

      const [sticker, image, video, pdf] = res.attachments;
      assert.equal(sticker?.kind, "sticker");
      assert.equal(sticker?.mimeType, "image/png");
      assert.equal(sticker?.emojiId, "e42");
      assert.ok(sticker?.localPath && readFileSync(sticker.localPath).equals(TINY_PNG_BYTES));

      assert.equal(image?.kind, "image");
      assert.equal(image?.mimeType, "image/png");

      assert.equal(video?.kind, "video");
      assert.equal(video?.mimeType, "video/mp4");
      assert.deepEqual(video?.keyframePaths, [kfPath]);

      assert.equal(pdf?.kind, "file");
      assert.equal(pdf?.mimeType, "application/pdf");
      assert.equal(pdf?.name, "设计稿.pdf");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves OneBot reply (quoted text + image), cache fallback, and merged-forward chat records with nested media", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "prismux-qq-reply-fwd-"));
    try {
      const capability = new OneBotCapabilityAdapter("neronet");
      const bridge = createMockBridge({
        get_msg: (params) => {
          if (String(params?.["message_id"]) === "msg-quoted-1") {
            return {
              message_id: "msg-quoted-1",
              message_type: "group",
              group_id: "945310176",
              user_id: "1661715118",
              sender: { card: "巨龙群主", nickname: "Fish", role: "owner" },
              message: [
                { type: "text", data: { text: "睡醒看到汇报截图" } },
                {
                  type: "image",
                  data: {
                    url: "https://mock.qq.test/quoted-report.png",
                    filename: "quoted-report.png",
                  },
                },
              ],
            };
          }
          return undefined;
        },
        get_forward_msg: (params) => {
          if (String(params?.["id"]) === "fwd-res-99") {
            return {
              messages: [
                {
                  type: "node",
                  data: {
                    user_id: "111222",
                    nickname: "ネ",
                    content: [
                      {
                        type: "image",
                        data: { url: "https://mock.qq.test/fwd-pic.png", filename: "fwd-pic.png" },
                      },
                    ],
                  },
                },
                {
                  type: "node",
                  data: {
                    user_id: "1661715118",
                    nickname: "FISH",
                    content: [{ type: "text", data: { text: "only test 看看这张图" } }],
                  },
                },
              ],
            };
          }
          return { messages: [] };
        },
      });

      const mockFetch: typeof fetch = async () => new Response(TINY_PNG_BYTES, { status: 200 });

      // 1. Quoted reply containing text + image (reproduces user Figure 2)
      const replyRes = await extractQqInboundMedia({
        segments: [
          { type: "reply", data: { id: "msg-quoted-1" } },
          { type: "at", data: { qq: "999000", name: "区区" } },
          { type: "text", data: { text: "only test" } },
        ],
        channel: "qq_group",
        groupId: "945310176",
        ownerQqId: "1661715118",
        botQqId: "999000",
        bridge,
        capabilityAdapter: capability,
        stagingDir: join(tempDir, "staged"),
        fetchFn: mockFetch,
      });

      assert.ok(replyRes.quotedMessage);
      assert.equal(replyRes.quotedMessage.messageId, "msg-quoted-1");
      assert.equal(replyRes.quotedMessage.senderId, "1661715118");
      assert.equal(replyRes.quotedMessage.isFromOwner, true);
      assert.equal(replyRes.quotedMessage.isFromBot, false);
      assert.equal(replyRes.quotedMessage.attachmentCount, 1);
      assert.equal(replyRes.attachments.length, 1);
      assert.match(replyRes.attachments[0]?.caption ?? "", /引用消息图片.*1661715118.*主人/);
      assert.ok(
        replyRes.mediaNotes.some((n) => n.includes("引用回复") && n.includes("睡醒看到汇报截图")),
      );

      // 2. Cache fallback when bridge has no get_msg support
      const cachedRes = await extractQqInboundMedia({
        segments: [{ type: "reply", data: { id: "msg-cached-2" } }],
        channel: "qq_group",
        groupId: "945310176",
        botQqId: "999000",
        resolveCachedMessage: (id) =>
          id === "msg-cached-2"
            ? {
                messageId: "msg-cached-2",
                userId: "999000",
                senderName: "区区",
                segments: [{ type: "text", data: { text: "这是猫猫上一条回复" } }],
              }
            : undefined,
        stagingDir: join(tempDir, "staged"),
      });
      assert.equal(cachedRes.quotedMessage?.isFromBot, true);
      assert.ok(
        cachedRes.mediaNotes.some(
          (n) => n.includes("机器人自己") && n.includes("这是猫猫上一条回复"),
        ),
      );

      // 3. Merged forward chat record with nested image + owner text (reproduces user Figure 3)
      const fwdRes = await extractQqInboundMedia({
        segments: [{ type: "forward", data: { id: "fwd-res-99" } }],
        channel: "qq_group",
        groupId: "945310176",
        ownerQqId: "1661715118",
        botQqId: "999000",
        bridge,
        capabilityAdapter: capability,
        stagingDir: join(tempDir, "staged"),
        fetchFn: mockFetch,
      });
      assert.equal(fwdRes.hasForwardContent, true);
      assert.equal(fwdRes.attachments.length, 1);
      assert.match(fwdRes.attachments[0]?.caption ?? "", /合并转发第1条/);
      assert.ok(
        fwdRes.mediaNotes.some(
          (n) =>
            n.includes("合并转发") && n.includes("only test 看看这张图") && n.includes("[主人]"),
        ),
      );

      // 4. JSON com.tencent.multimsg card falls back cleanly to visible news preview when get_forward_msg fails
      const jsonFwdRes = await extractQqInboundMedia({
        segments: [
          {
            type: "json",
            data: {
              data: JSON.stringify({
                app: "com.tencent.multimsg",
                prompt: "[聊天记录]",
                meta: {
                  detail: {
                    source: "群聊的聊天记录",
                    summary: "查看3条转发消息",
                    news: [{ text: "ネ: [图片]" }, { text: "FISH: @？！区区！？ only test" }],
                  },
                },
              }),
            },
          },
        ],
        channel: "qq_group",
        stagingDir: join(tempDir, "staged"),
      });
      assert.equal(jsonFwdRes.hasForwardContent, true);
      assert.ok(
        jsonFwdRes.mediaNotes.some(
          (n) => n.includes("群聊的聊天记录") && n.includes("FISH: @？！区区！？ only test"),
        ),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
