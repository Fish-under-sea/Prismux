import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { StickerLibraryStore } from "../stickerStore.js";
NodeTest.test("清扫媒体、关键帧、头像对和语音残留，容量优先淘汰最久未访问项", async (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "qq-clean-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const now = 1780000000000;
  const paths = [
    "inbound-media/keyframes/expired",
    "inbound-media/old",
    "inbound-media/new",
    "avatar-cache/a.bin",
    "avatar-cache/a.meta.json",
    "avatar-cache/b.bin",
    "avatar-cache/b.meta.json",
    "prismux-qq-voice/expired",
    "avatar-cache/expired.bin",
    "prismux-qq-voice/new",
  ];
  for (const [i, name] of paths.entries()) {
    const path = NodePath.join(root, name);
    NodeFS.mkdirSync(NodePath.join(path, ".."), { recursive: true });
    NodeFS.writeFileSync(path, "x");
    const time = new Date(now - (name.includes("expired") ? 32 * 86400000 : 100000 - i * 1000));
    NodeFS.utimesSync(path, time, time);
  }
  const { maintainQqCaches } = await import("../cacheMaintenance.js");
  await maintainQqCaches(root, { now, tempDir: root, maxMediaBytes: 1, maxAvatars: 1 });
  NodeAssert.deepEqual(
    paths.filter((name) => NodeFS.existsSync(NodePath.join(root, name))),
    [paths[2], paths[5], paths[6], paths[9]],
  );
});
NodeTest.test("贴纸损坏先备份，容量限制不阻止去重", (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "qq-sticker-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const dir = NodePath.join(root, "stickers");
  NodeFS.mkdirSync(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "stickers.json"), "{");
  const store = new StickerLibraryStore(root, { maxCount: 1, maxBytes: 2 });
  NodeAssert.ok(NodeFS.readdirSync(dir).some((f) => f.includes(".corrupt.")));
  const upload = (text: string) =>
    store.uploadBase64({ base64Data: Buffer.from(text).toString("base64"), fileName: "x.png" });
  NodeAssert.equal(upload("abc").ok, false);
  NodeAssert.ok(upload("a").ok);
  NodeAssert.ok(upload("a").ok);
  NodeAssert.equal(upload("b").ok, false);
  NodeAssert.equal(store.importQqFavoriteUrls(["https://example.invalid/x"]).imported, 0);
});
