import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectRasterImageFromMagicBytes,
  extractFreshHtmlInlineImages,
  stripQuotedEmailReply,
} from "../chief/EmailGovernanceHelpers.js";

describe("Email inbound media extraction & magic-byte detection", () => {
  it("extracts QQ Mail inline body images while ignoring quoted original mail & Agent Mail footer icons", () => {
    const qqReplyHtml = [
      `<div>呜呜谢谢猫猫，给猫猫跑了个美图嘿嘿。<img src="https://wx.mail.qq.com/download/download?target=075AA48C-D85D-4824-B193-7AF606FF5986&amp;fname=inline_image_-998390677" width="543" height="724" image-inside-content="1" fileid="ZF0005_iyjM" /></div>`,
      `<div class="xm_mail_oringinal_describe">---原始邮件---</div>`,
      `<div><img src="https://example.com/quoted-old-photo.png" width="400" height="300" /></div>`,
      `<div data-xmail_bot_mail_report="true"><img src="https://rescdn.qqmail.com/qqmail/images/unrealname.svg" width="12" height="12" /></div>`,
    ].join("");

    const images = extractFreshHtmlInlineImages(qqReplyHtml);
    assert.equal(images.length, 1);
    assert.equal(images[0]?.kind, "url");
    assert.equal(
      images[0]?.src,
      "https://wx.mail.qq.com/download/download?target=075AA48C-D85D-4824-B193-7AF606FF5986&fname=inline_image_-998390677",
    );
    assert.equal(images[0]?.suggestedName, "inline_image_-998390677");

    const stripped = stripQuotedEmailReply({
      htmlBody: qqReplyHtml,
      subject: "回复：【区区】给委屈主人的专属抱抱邮件",
    });
    assert.equal(stripped.cleanBody, "呜呜谢谢猫猫，给猫猫跑了个美图嘿嘿。");
    assert.equal(stripped.isReply, true);
  });

  it("extracts data:image URI and filters 1x1 tracking pixels and svg icons", () => {
    const html = [
      `<div><img src="https://tracker.example.com/pixel.png" width="1" height="1" />`,
      `<img src="https://cdn.example.com/badge.svg" width="24" height="24" />`,
      `<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" /></div>`,
    ].join("");

    const images = extractFreshHtmlInlineImages(html);
    assert.equal(images.length, 1);
    assert.equal(images[0]?.kind, "data_uri");
    assert.equal(images[0]?.mimeType, "image/png");
    assert.equal(images[0]?.suggestedName, "inline-image-1.png");
    assert.equal(images[0]?.base64, "iVBORw0KGgoAAAANSUhEUg==");
  });

  it("detects PNG, JPEG, GIF, WebP magic bytes and rejects HTML/text payloads", () => {
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
    ]);
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);
    const html = new TextEncoder().encode("<!DOCTYPE html><html><body>Login</body></html>");

    assert.deepEqual(detectRasterImageFromMagicBytes(jpeg), {
      mimeType: "image/jpeg",
      ext: ".jpg",
    });
    assert.deepEqual(detectRasterImageFromMagicBytes(png), { mimeType: "image/png", ext: ".png" });
    assert.deepEqual(detectRasterImageFromMagicBytes(gif), { mimeType: "image/gif", ext: ".gif" });
    assert.deepEqual(detectRasterImageFromMagicBytes(webp), {
      mimeType: "image/webp",
      ext: ".webp",
    });
    assert.equal(detectRasterImageFromMagicBytes(html), null);
  });
});
