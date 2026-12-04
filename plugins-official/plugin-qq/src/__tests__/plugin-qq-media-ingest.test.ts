import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  OneBotCapabilityAdapter,
  type OneBotActionCaller
} from "../capabilityAdapter.js";
import {
  extractQqInboundMedia,
  sniffMimeFromBytes
} from "../mediaIngest.js";

const TINY_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);
const TINY_MP4_BYTES = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
const TINY_PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");

function createMockBridge(
  handlers: Record<string, (params?: Record<string, unknown>) => unknown>
): OneBotActionCaller {
  return {
    isConnected: () => true,
    callAction: async <TData = unknown>(action: string, params?: Record<string, unknown>) => {
      const fn = handlers[action];
      if (!fn) {
        return { status: "failed", retcode: 1404, message: "unsupported" };
      }
      return { status: "ok", retcode: 0, data: fn(params) as TData };
    }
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
          file_name: "cat-meme.png"
        }),
        get_file: (params) => {
          if (params?.["file_id"] === "vid-01") {
            return { url: "https://mock.qq.test/demo.mp4", file_name: "demo.mp4" };
          }
          return { file_name: "report.pdf" };
        },
        get_private_file_url: () => ({
          url: "https://mock.qq.test/report.pdf"
        })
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
          { type: "file", data: { file_id: "file-09", name: "设计稿.pdf" } }
        ],
        channel: "qq_private",
        bridge,
        capabilityAdapter: capability,
        stagingDir: join(tempDir, "staged"),
        fetchFn: mockFetch,
        extractKeyframesFn: async () => [kfPath]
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
});
