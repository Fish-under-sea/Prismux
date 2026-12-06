import * as NodeAssert from "node:assert/strict";
import * as NodeBuffer from "node:buffer";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import {
  getMimeType,
  isPathStrictlyInsideDirAsync,
  parseByteRangeHeader,
  parseLibraryFoldersVdf,
  readImageDimensionsAsync,
  readImageDimensionsSync,
  readVideoDimensionsAsync,
  readVideoDimensionsSync,
  resolveWebAssetPathAsync,
} from "@prismux/wallpaper/node";
import {
  inspectSteamScenePackage,
  inspectSteamScenePackageAsync,
} from "../wallpapers/SteamScenePackage.js";
import {
  mapWithConcurrency,
  WALLPAPER_INDEX_CACHE_SCHEMA_VERSION,
} from "../wallpapers/WallpaperCatalogIndex.js";
import { getMimeTypeForFile, WallpaperMediaService } from "../wallpapers/WallpaperMediaService.js";
import { injectWebBridgeIntoHtml } from "../wallpapers/WallpaperWebBridge.js";

const assert: typeof NodeAssert = NodeAssert;
const { Buffer } = NodeBuffer;
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} = NodeFS;
const { createServer, request: httpRequest } = NodeHttp;
type AddressInfo = NodeNet.AddressInfo;
const { tmpdir } = NodeOS;
const { dirname, join } = NodePath;
const { after, test } = NodeTest;
const { fileURLToPath } = NodeURL;

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMinimalPngBuffer(width: number, height: number, salt = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrCrc = Buffer.alloc(4);
  ihdrCrc.writeUInt32BE(salt >>> 0, 0);
  const iend = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

function buildSyntheticScenePkg(
  magic: string,
  entries: ReadonlyArray<{ name: string; data: Buffer }>,
): Buffer {
  const magicBuf = Buffer.from(magic, "utf8");
  const magicLen = Buffer.alloc(4);
  magicLen.writeInt32LE(magicBuf.byteLength, 0);
  const countBuf = Buffer.alloc(4);
  countBuf.writeInt32LE(entries.length, 0);

  const headerParts: Buffer[] = [magicLen, magicBuf, countBuf];
  const dataParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const nameLen = Buffer.alloc(4);
    nameLen.writeInt32LE(nameBuf.byteLength, 0);
    const meta = Buffer.alloc(8);
    meta.writeUInt32LE(offset, 0);
    meta.writeUInt32LE(e.data.byteLength, 4);
    headerParts.push(nameLen, nameBuf, meta);
    dataParts.push(e.data);
    offset += e.data.byteLength;
  }
  return Buffer.concat([...headerParts, ...dataParts]);
}

function buildSyntheticTex(options: {
  texbVersion?: "TEXB0003" | "TEXB0004";
  format?: number;
  flags?: number;
  width: number;
  height: number;
  isVideoMp4?: number;
  payload: Buffer;
}): Buffer {
  const ver = options.texbVersion ?? "TEXB0004";
  const texi = Buffer.alloc(28);
  texi.writeInt32LE(options.format ?? 0, 0);
  texi.writeInt32LE(options.flags ?? 2, 4);
  texi.writeInt32LE(options.width, 8);
  texi.writeInt32LE(options.height, 12);
  texi.writeInt32LE(options.width, 16);
  texi.writeInt32LE(options.height, 20);
  texi.writeInt32LE(0, 24);

  const parts: Buffer[] = [
    Buffer.from("TEXV0005\0", "ascii"),
    Buffer.from("TEXI0001\0", "ascii"),
    texi,
    Buffer.from(`${ver}\0`, "ascii"),
  ];
  const imgCount = Buffer.alloc(4);
  imgCount.writeInt32LE(1, 0);
  parts.push(imgCount);

  if (ver === "TEXB0003") {
    const extra = Buffer.alloc(4);
    extra.writeInt32LE(-1, 0);
    parts.push(extra);
  } else {
    const extra = Buffer.alloc(8);
    extra.writeInt32LE(-1, 0);
    extra.writeUInt32LE(options.isVideoMp4 ?? 0, 4);
    parts.push(extra);
  }

  const mipCount = Buffer.alloc(4);
  mipCount.writeInt32LE(1, 0);
  parts.push(mipCount);

  const mip = Buffer.alloc(20);
  mip.writeInt32LE(options.width, 0);
  mip.writeInt32LE(options.height, 4);
  mip.writeInt32LE(0, 8);
  mip.writeInt32LE(0, 12);
  mip.writeInt32LE(options.payload.byteLength, 16);
  parts.push(mip, options.payload);
  return Buffer.concat(parts);
}

function makeFakeMp4Payload(): Buffer {
  const ftyp = Buffer.alloc(24, 0);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write("ftyp", 4, 4, "ascii");
  ftyp.write("mp42", 8, 4, "ascii");
  return Buffer.concat([ftyp, Buffer.from("SCENE-CHUNKED-MP4-DATA-0123456789", "ascii")]);
}

test("P2-B: bounded concurrency pool preserves deterministic order and caps active workers", async () => {
  const inputs = Array.from({ length: 40 }, (_, i) => i);
  let active = 0;
  let maxActive = 0;

  // Deterministic microtask-yield barrier (zero wall-clock timers) that completes later indices earlier
  const outputs = await mapWithConcurrency(inputs, 8, async (val) => {
    active += 1;
    if (active > maxActive) maxActive = active;
    const yields = (40 - val) % 7;
    for (let y = 0; y < yields; y += 1) {
      await Promise.resolve();
    }
    active -= 1;
    return val * 10;
  });

  assert.ok(maxActive <= 8, `Expected max concurrency <= 8, got ${maxActive}`);
  assert.ok(maxActive >= 2, `Expected real parallelism, got maxActive=${maxActive}`);
  assert.deepEqual(
    outputs,
    inputs.map((i) => i * 10),
  );
});

test("P2-B: Steam 431960 concurrent scan deterministic order, persistent incremental cache hit, mtime/size invalidation, and corrupt cache recovery", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "prismux-wp-cache-data-"));
  const steamRoot = mkdtempSync(join(tmpdir(), "prismux-wp-cache-steam-"));
  const extraCustom = mkdtempSync(join(tmpdir(), "prismux-wp-cache-custom-"));
  tempDirs.push(dataDir, steamRoot, extraCustom);

  const wsRoot = join(steamRoot, "steamapps", "workshop", "content", "431960");
  mkdirSync(wsRoot, { recursive: true });

  // Populate 24 workshop items (mixed image/web/scene)
  for (let i = 1; i <= 20; i += 1) {
    const id = String(100000 + i);
    const dir = join(wsRoot, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bg.png"), createMinimalPngBuffer(1920, 1080, i));
    writeFileSync(
      join(dir, "project.json"),
      JSON.stringify({
        id,
        title: `Wallpaper ${id}`,
        type: "image",
        file: "bg.png",
        preview: "bg.png",
        contentrating: "everyone",
        tags: [`tag-${i}`, "Nature"],
        general: {
          properties: {
            schemecolor: { type: "color", value: "0.2 0.5 0.8", order: 0 },
            speed: { type: "slider", value: 1.5, min: 0.5, max: 3, order: 1 },
          },
        },
      }),
      "utf8",
    );
  }

  // Add a live Scene item with scene.pkg
  const sceneId = "200001";
  const sceneDir = join(wsRoot, sceneId);
  mkdirSync(sceneDir, { recursive: true });
  writeFileSync(join(sceneDir, "preview.png"), createMinimalPngBuffer(512, 512, 99));
  writeFileSync(
    join(sceneDir, "scene.pkg"),
    buildSyntheticScenePkg("PKGV0021", [
      {
        name: "scene.json",
        data: Buffer.from(
          JSON.stringify({
            general: { orthogonalprojection: { width: 2560, height: 1440 } },
            objects: [
              {
                name: "hero",
                image: "models/hero.json",
                origin: "1280 720 0",
                size: "2560 1440",
              },
            ],
          }),
          "utf8",
        ),
      },
      {
        name: "models/hero.json",
        data: Buffer.from(JSON.stringify({ material: "materials/hero.json" }), "utf8"),
      },
      {
        name: "materials/hero.json",
        data: Buffer.from(JSON.stringify({ passes: [{ textures: ["hero"] }] }), "utf8"),
      },
      {
        name: "materials/hero.tex",
        data: buildSyntheticTex({
          width: 2560,
          height: 1440,
          flags: 34,
          isVideoMp4: 1,
          payload: makeFakeMp4Payload(),
        }),
      },
    ]),
  );
  writeFileSync(
    join(sceneDir, "project.json"),
    JSON.stringify({
      id: sceneId,
      title: "Live Scene",
      type: "scene",
      file: "scene.json",
      preview: "preview.png",
      contentrating: "everyone",
    }),
    "utf8",
  );

  // Add custom wallpapers + byte-identical duplicate to verify deterministic dedup + cache
  const dupImg = createMinimalPngBuffer(2560, 1440, 777);
  writeFileSync(join(extraCustom, "alpha.png"), dupImg);
  writeFileSync(join(extraCustom, "alpha-1.png"), dupImg);
  writeFileSync(join(extraCustom, "beta.png"), createMinimalPngBuffer(1080, 1920, 888));

  // 1. Cold scan (advancedEngineEnabled: true) -> all cache misses, writes wallpaper-index-v1.json
  const svc1 = new WallpaperMediaService({
    dataDir,
    customDirs: [extraCustom],
    advancedEngineEnabled: true,
    steamRootsDiscoverer: async () => [steamRoot],
  });
  const inv1 = await svc1.rescan();
  const stats1 = svc1.getLastScanStats();

  assert.equal(inv1.totalCount, 23); // 20 image + 1 scene + 2 unique custom
  assert.equal(stats1.cacheHits, 0);
  assert.equal(stats1.cacheMisses, 23);
  assert.equal(existsSync(svc1.getCacheFilePath()), true);

  const expectedOrder = inv1.items.map((x) => x.id);
  const sceneItem1 = inv1.items.find((x) => x.id === sceneId)!;
  assert.equal(sceneItem1.sceneLiveSupported, true);
  assert.equal(sceneItem1.width, 2560);
  assert.equal(sceneItem1.height, 1440);

  // 2. Restart simulation: brand-new service instance loads wallpaper-index-v1.json -> 100% cache hit!
  const svc2 = new WallpaperMediaService({
    dataDir,
    customDirs: [extraCustom],
    advancedEngineEnabled: true,
    steamRootsDiscoverer: async () => [steamRoot],
  });
  const inv2 = await svc2.rescan();
  const stats2 = svc2.getLastScanStats();

  assert.deepEqual(
    inv2.items.map((x) => x.id),
    expectedOrder,
    "concurrent scan ordering must be 100% deterministic across restarts",
  );
  assert.equal(stats2.cacheHits, 23);
  assert.equal(stats2.cacheMisses, 0);

  const cachedImageItem = inv2.items.find((x) => x.id === "100001")!;
  assert.equal(cachedImageItem.width, 1920);
  assert.equal(cachedImageItem.height, 1080);
  assert.deepEqual(cachedImageItem.tags, ["tag-1", "Nature"]);
  assert.equal(cachedImageItem.schemeColor, "#3380cc");
  assert.equal(cachedImageItem.userProperties?.length, 2);

  // 3. Modify ONE project.json + touch ONE custom file mtime -> only those 2 items miss cache!
  const targetDir = join(wsRoot, "100005");
  writeFileSync(
    join(targetDir, "project.json"),
    JSON.stringify({
      id: "100005",
      title: "Wallpaper 100005 Updated",
      type: "image",
      file: "bg.png",
      preview: "bg.png",
      contentrating: "everyone",
      tags: ["updated-tag"],
    }),
    "utf8",
  );
  const betaPath = join(extraCustom, "beta.png");
  const betaMtimeMs = statSync(betaPath).mtimeMs;
  const futureTime = new Date(betaMtimeMs + 10_000);
  utimesSync(betaPath, futureTime, futureTime);

  const inv3 = await svc2.rescan();
  const stats3 = svc2.getLastScanStats();
  assert.equal(
    stats3.cacheMisses,
    2,
    "only modified Steam item and touched custom file should miss",
  );
  assert.equal(stats3.cacheHits, 21, "all 21 untouched items must remain cache hits");
  const updatedItem = inv3.items.find((x) => x.id === "100005")!;
  assert.equal(updatedItem.title, "Wallpaper 100005 Updated");
  assert.deepEqual(updatedItem.tags, ["updated-tag"]);

  // 4. Adding visibility.json { hidden: true } invalidates cache and hides item
  writeFileSync(
    join(wsRoot, "100002", "visibility.json"),
    JSON.stringify({ hidden: true }),
    "utf8",
  );
  const inv4 = await svc2.rescan();
  assert.equal(
    inv4.items.some((x) => x.id === "100002"),
    false,
  );

  // 5. Corrupt cache JSON + bad schemaVersion -> graceful fallback to full scan without throwing
  writeFileSync(svc2.getCacheFilePath(), "{corrupted-json-truncated", "utf8");
  const svc3 = new WallpaperMediaService({
    dataDir,
    customDirs: [extraCustom],
    advancedEngineEnabled: true,
    steamRootsDiscoverer: async () => [steamRoot],
  });
  const inv5 = await svc3.rescan();
  assert.equal(inv5.totalCount, 22); // 100002 hidden
  const recoveredCache = JSON.parse(readFileSync(svc3.getCacheFilePath(), "utf8")) as {
    schemaVersion: number;
  };
  assert.equal(recoveredCache.schemaVersion, WALLPAPER_INDEX_CACHE_SCHEMA_VERSION);

  // Schema version mismatch also cleanly rebuilds cache
  writeFileSync(
    svc3.getCacheFilePath(),
    JSON.stringify({ schemaVersion: 999, updatedAt: 1, steam: {}, custom: {} }),
    "utf8",
  );
  const svc4 = new WallpaperMediaService({
    dataDir,
    customDirs: [extraCustom],
    advancedEngineEnabled: true,
    steamRootsDiscoverer: async () => [steamRoot],
  });
  const inv6 = await svc4.rescan();
  assert.equal(inv6.totalCount, 22);
  assert.equal(svc4.getLastScanStats().cacheHits, 0);
});

test("P2-B: SteamScenePackage 64KB chunked multi-chunk header (>140KB) & async parity + Puppet/DXT fallback redlines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prismux-scene-chunked-"));
  tempDirs.push(dir);

  // 1. Large header (>140KB, 2,500+ entries straddling multiple 64KB chunk boundaries)
  const mp4Bytes = makeFakeMp4Payload();
  const bigEntries: Array<{ name: string; data: Buffer }> = [
    {
      name: "scene.json",
      data: Buffer.from(
        JSON.stringify({
          general: { orthogonalprojection: { width: 3840, height: 2160 } },
          objects: [
            {
              name: "hero_4k",
              image: "models/hero.json",
              origin: "1920 1080 0",
              size: "3840 2160",
            },
          ],
        }),
        "utf8",
      ),
    },
    {
      name: "models/hero.json",
      data: Buffer.from(JSON.stringify({ material: "materials/hero.json" }), "utf8"),
    },
    {
      name: "materials/hero.json",
      data: Buffer.from(JSON.stringify({ passes: [{ textures: ["hero"] }] }), "utf8"),
    },
    {
      name: "materials/hero.tex",
      data: buildSyntheticTex({
        width: 3840,
        height: 2160,
        flags: 34,
        isVideoMp4: 1,
        payload: mp4Bytes,
      }),
    },
  ];
  for (let i = 0; i < 2500; i += 1) {
    bigEntries.push({
      name: `shaders/effects/generated_chunk_boundary_entry_${String(i).padStart(5, "0")}.frag`,
      data: Buffer.from("x"),
    });
  }
  const bigPkgBuf = buildSyntheticScenePkg("PKGV0023", bigEntries);
  assert.ok(bigPkgBuf.byteLength > 140 * 1024, "header must span multiple 64KB chunks");
  const bigPkgPath = join(dir, "big-header.pkg");
  writeFileSync(bigPkgPath, bigPkgBuf);

  const syncManifest = inspectSteamScenePackage(bigPkgPath);
  const asyncManifest = await inspectSteamScenePackageAsync(bigPkgPath);
  assert.ok(syncManifest);
  assert.ok(asyncManifest);
  assert.deepEqual(asyncManifest, syncManifest);
  assert.equal(asyncManifest.width, 3840);
  assert.equal(asyncManifest.height, 2160);
  assert.equal(asyncManifest.hasVideo, true);
  const slice = asyncManifest.assets[asyncManifest.layers[0]!.assetIndex]!;
  assert.deepEqual(
    bigPkgBuf.subarray(slice.byteStart, slice.byteStart + slice.byteLength),
    mp4Bytes,
  );

  // 2. Puppet bone-mesh scene (no video layer) -> BOTH sync and async MUST return null
  const puppetPkgPath = join(dir, "puppet.pkg");
  writeFileSync(
    puppetPkgPath,
    buildSyntheticScenePkg("PKGV0021", [
      {
        name: "scene.json",
        data: Buffer.from(
          JSON.stringify({
            general: { orthogonalprojection: { width: 1920, height: 1080 } },
            objects: [
              { name: "char", image: "models/char.json", origin: "960 540 0", size: "1920 1080" },
            ],
          }),
          "utf8",
        ),
      },
      {
        name: "models/char.json",
        data: Buffer.from(
          JSON.stringify({ material: "materials/char.json", puppet: "models/char.mdl" }),
          "utf8",
        ),
      },
      {
        name: "materials/char.json",
        data: Buffer.from(JSON.stringify({ passes: [{ textures: ["char"] }] }), "utf8"),
      },
      {
        name: "materials/char.tex",
        data: buildSyntheticTex({
          width: 1920,
          height: 1080,
          payload: createMinimalPngBuffer(1920, 1080),
        }),
      },
    ]),
  );
  assert.equal(inspectSteamScenePackage(puppetPkgPath), null);
  assert.equal(await inspectSteamScenePackageAsync(puppetPkgPath), null);

  // 3. DXT primary backdrop without full-frame replacement -> BOTH sync and async MUST return null
  const dxtPkgPath = join(dir, "dxt.pkg");
  writeFileSync(
    dxtPkgPath,
    buildSyntheticScenePkg("PKGV0021", [
      {
        name: "scene.json",
        data: Buffer.from(
          JSON.stringify({
            general: { orthogonalprojection: { width: 3840, height: 2160 } },
            objects: [
              { name: "bg", image: "models/bg.json", origin: "1920 1080 0", size: "3840 2160" },
              { name: "leaf", image: "models/leaf.json", origin: "1920 400 0", size: "600 400" },
            ],
          }),
          "utf8",
        ),
      },
      {
        name: "models/bg.json",
        data: Buffer.from(JSON.stringify({ material: "materials/bg.json" }), "utf8"),
      },
      {
        name: "materials/bg.json",
        data: Buffer.from(JSON.stringify({ passes: [{ textures: ["bg"] }] }), "utf8"),
      },
      {
        name: "materials/bg.tex",
        data: buildSyntheticTex({
          format: 4,
          width: 3840,
          height: 2160,
          payload: Buffer.alloc(64, 0xaa),
        }),
      },
      {
        name: "models/leaf.json",
        data: Buffer.from(JSON.stringify({ material: "materials/leaf.json" }), "utf8"),
      },
      {
        name: "materials/leaf.json",
        data: Buffer.from(JSON.stringify({ passes: [{ textures: ["leaf"] }] }), "utf8"),
      },
      {
        name: "materials/leaf.tex",
        data: buildSyntheticTex({
          width: 600,
          height: 400,
          payload: createMinimalPngBuffer(600, 400),
        }),
      },
    ]),
  );
  assert.equal(inspectSteamScenePackage(dxtPkgPath), null);
  assert.equal(await inspectSteamScenePackageAsync(dxtPkgPath), null);
});

test("P2-C & P2-A: batch importWallpaper uses async SHA-256 + O(1) incremental indexing with ZERO full Steam rescans", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "prismux-wp-import-data-"));
  const steamRoot = mkdtempSync(join(tmpdir(), "prismux-wp-import-steam-"));
  const srcDir = mkdtempSync(join(tmpdir(), "prismux-wp-import-src-"));
  tempDirs.push(dataDir, steamRoot, srcDir);

  const wsItemDir = join(steamRoot, "steamapps", "workshop", "content", "431960", "555001");
  mkdirSync(wsItemDir, { recursive: true });
  writeFileSync(join(wsItemDir, "cover.png"), createMinimalPngBuffer(1920, 1080, 1));
  writeFileSync(
    join(wsItemDir, "project.json"),
    JSON.stringify({
      id: "555001",
      title: "Existing Steam Item",
      type: "image",
      file: "cover.png",
      preview: "cover.png",
      contentrating: "everyone",
    }),
    "utf8",
  );

  let discoverCalls = 0;
  const service = new WallpaperMediaService({
    dataDir,
    steamRootsDiscoverer: async () => {
      discoverCalls += 1;
      return [steamRoot];
    },
  });

  // Initial hydration -> exactly 1 scan
  const initial = await service.getInventory();
  assert.equal(initial.totalCount, 1);
  assert.equal(service.getRescanCount(), 1);
  assert.equal(discoverCalls, 1);

  // Daemon-side P2-A: getInventory with unchanged options must NOT rescan
  await service.getInventory({
    advancedEngineEnabled: false,
    steamRootOverride: "",
    customDirs: [],
  });
  assert.equal(service.getRescanCount(), 1);
  assert.equal(discoverCalls, 1);

  // Batch import 5 files via sourcePath + 1 via base64 + 1 duplicate -> ZERO Steam rescans!
  const importedIds: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const srcPath = join(srcDir, `batch-${i}.png`);
    writeFileSync(srcPath, createMinimalPngBuffer(1600 + i * 10, 900, i + 10));
    const res = await service.importWallpaper({ sourcePath: srcPath });
    assert.equal(res.item.width, 1600 + i * 10);
    assert.equal(res.item.height, 900);
    assert.equal(res.item.source, "custom");
    assert.equal(res.inventory.totalCount, 1 + i + 1);
    importedIds.push(res.item.id);
  }

  const b64Bytes = createMinimalPngBuffer(1280, 720, 99);
  const b64Res = await service.importWallpaper({
    fileName: "from-base64.png",
    base64: `data:image/png;base64,${b64Bytes.toString("base64")}`,
    title: "Custom Named",
  });
  assert.equal(b64Res.item.title, "Custom Named");
  assert.equal(b64Res.inventory.totalCount, 7);

  // Duplicate re-import must reuse existing item & write zero extra files
  const dupRes = await service.importWallpaper({
    fileName: "from-base64-copy.png",
    base64: b64Bytes.toString("base64"),
  });
  assert.equal(dupRes.item.id, b64Res.item.id);
  assert.equal(dupRes.inventory.totalCount, 7);

  // Core assertion: 7 importWallpaper calls caused ZERO Steam rescans!
  assert.equal(service.getRescanCount(), 1, "importWallpaper must never trigger full Steam rescan");
  assert.equal(discoverCalls, 1, "importWallpaper must never re-discover Steam roots");

  // Verify managed folder has exactly 6 unique files (no -1 duplicate)
  assert.equal(readdirSync(service.customWallpaperDir).length, 6);

  // Verify cold-start importWallpaper (before getInventory) also triggers 0 rescans and preserves future Steam scan
  const coldDataDir = mkdtempSync(join(tmpdir(), "prismux-wp-cold-import-"));
  tempDirs.push(coldDataDir);
  let coldDiscoverCalls = 0;
  const coldService = new WallpaperMediaService({
    dataDir: coldDataDir,
    steamRootsDiscoverer: async () => {
      coldDiscoverCalls += 1;
      return [steamRoot];
    },
  });
  const coldImported = await coldService.importWallpaper({
    fileName: "cold.png",
    base64: createMinimalPngBuffer(640, 480, 5).toString("base64"),
  });
  assert.equal(coldService.getRescanCount(), 0);
  assert.equal(coldDiscoverCalls, 0);
  assert.equal(coldImported.inventory.totalCount, 1);

  const afterColdInv = await coldService.getInventory();
  assert.equal(coldService.getRescanCount(), 1);
  assert.equal(
    afterColdInv.totalCount,
    2,
    "subsequent getInventory must merge Steam + imported file",
  );
});

test("P2-D & G1/G3: HTTP media/web/scene serving enforces fail-closed async path fence with zero hot-path sync FS", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "prismux-wp-http-data-"));
  const steamRoot = mkdtempSync(join(tmpdir(), "prismux-wp-http-steam-"));
  tempDirs.push(dataDir, steamRoot);

  const secretPath = join(steamRoot, "secret.txt");
  writeFileSync(secretPath, "SECRET_DO_NOT_LEAK", "utf8");

  const wsRoot = join(steamRoot, "steamapps", "workshop", "content", "431960");
  const webDir = join(wsRoot, "88001");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(
    join(webDir, "index.html"),
    "<!doctype html><html><head><title>TestWeb</title></head><body>Hi</body></html>",
    "utf8",
  );
  writeFileSync(join(webDir, "assets", "data.txt"), "0123456789ABCDEF", "utf8");
  writeFileSync(
    join(webDir, "project.json"),
    JSON.stringify({
      id: "88001",
      title: "Async Web Test",
      type: "web",
      file: "index.html",
      contentrating: "everyone",
    }),
    "utf8",
  );

  // Attempt to create a symlink escaping webDir (best-effort on Windows if developer mode is off)
  const escapeLinkPath = join(webDir, "assets", "escape-link.txt");
  let symlinkCreated = false;
  try {
    await NodeFSP.symlink(secretPath, escapeLinkPath, "file");
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }

  const service = new WallpaperMediaService({
    dataDir,
    advancedEngineEnabled: true,
    steamRootsDiscoverer: async () => [steamRoot],
  });
  await service.getInventory();

  const server = createServer((req, res) => {
    const rawPathname = (req.url || "/").split("?")[0] ?? "/";
    if (rawPathname.startsWith("/web/")) {
      const rest = rawPathname.slice("/web/".length);
      const slash = rest.indexOf("/");
      const id = slash >= 0 ? rest.slice(0, slash) : rest;
      const rel = slash >= 0 ? rest.slice(slash + 1) : "";
      void service.serveWebAsset(id, rel, req, res);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address() as AddressInfo;

  try {
    // 1. HTML entry serves 200 with injected WebBridge from WallpaperWebBridge.ts
    const htmlRes = await fetch(`http://127.0.0.1:${port}/web/88001/index.html`);
    assert.equal(htmlRes.status, 200);
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, /data-pmx-we-bridge="1"/);

    // 2. Subresource Range 206 + 416
    const rangeRes = await fetch(`http://127.0.0.1:${port}/web/88001/assets/data.txt`, {
      headers: { Range: "bytes=2-7" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), "bytes 2-7/16");
    assert.equal(await rangeRes.text(), "234567");

    const badRangeRes = await fetch(`http://127.0.0.1:${port}/web/88001/assets/data.txt`, {
      headers: { Range: "bytes=100-200" },
    });
    assert.equal(badRangeRes.status, 416);

    // 3. Missing in-root asset returns 404 (not 403)
    const missingRes = await fetch(`http://127.0.0.1:${port}/web/88001/assets/missing.png`);
    assert.equal(missingRes.status, 404);

    // 4. Raw traversal & encoded traversal return 403
    for (const rawPath of [
      "/web/88001/../../../../../../secret.txt",
      "/web/88001/%2e%2e/%2e%2e/secret.txt",
    ]) {
      const status = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          { host: "127.0.0.1", port, method: "GET", path: rawPath },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.once("error", rejectStatus);
        req.end();
      });
      assert.equal(status, 403, `Expected 403 for ${rawPath}`);
    }

    // 5. Symlink escape inside webRootDir returns 403 when symlink creation is supported
    if (symlinkCreated) {
      const escapeRes = await fetch(`http://127.0.0.1:${port}/web/88001/assets/escape-link.txt`);
      assert.equal(escapeRes.status, 403, "symlink escape must be blocked with 403");
      const resolveOut = await resolveWebAssetPathAsync(webDir, "assets/escape-link.txt");
      assert.deepEqual(resolveOut, { ok: false, kind: "traversal" });
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }

  // 6. SSOT parity checks between @prismux/wallpaper/node and @prismux/daemon re-exports
  assert.equal(getMimeTypeForFile("spine.skel"), getMimeType("spine.skel"));
  assert.equal(getMimeTypeForFile("shader.glsl"), "text/plain; charset=utf-8");
  assert.deepEqual(parseByteRangeHeader("bytes=0-9", 100), {
    ok: true,
    start: 0,
    end: 9,
    totalSize: 100,
    isPartial: true,
  });
  assert.deepEqual(parseLibraryFoldersVdf(`"0" { "path" "D:\\\\Steam" }`), ["D:\\Steam"]);
  const samplePng = join(dataDir, "sample-ssot.png");
  writeFileSync(samplePng, createMinimalPngBuffer(1366, 768));
  assert.deepEqual(readImageDimensionsSync(samplePng), { width: 1366, height: 768 });
  assert.deepEqual(await readImageDimensionsAsync(samplePng), { width: 1366, height: 768 });
  assert.equal(readVideoDimensionsSync(samplePng), null);
  assert.equal(await readVideoDimensionsAsync(samplePng), null);
  assert.equal(await isPathStrictlyInsideDirAsync(samplePng, dataDir), true);
  assert.equal(await isPathStrictlyInsideDirAsync(secretPath, dataDir), false);

  // 7. Bridge extraction sanity check
  const injected = injectWebBridgeIntoHtml("<html><head></head><body></body></html>", {
    speed: { value: 1.25 },
  });
  assert.match(injected, /data-pmx-we-bridge="1"/);
  assert.match(injected, /"speed":\{"value":1\.25\}/);

  // 8. Static hot-path zero-sync-FS guard on WallpaperMediaService.ts
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const daemonSrcRoot = join(thisDir, "..", "..", "src", "wallpapers");
  const serviceSrc = readFileSync(join(daemonSrcRoot, "WallpaperMediaService.ts"), "utf8");
  for (const forbidden of [
    "realpathSync",
    "statSync",
    "readFileSync",
    "readdirSync",
    "existsSync",
    "copyFileSync",
    "writeFileSync",
    "renameSync",
  ]) {
    assert.equal(
      serviceSrc.includes(forbidden),
      false,
      `WallpaperMediaService.ts must not contain hot-path sync FS call "${forbidden}"`,
    );
  }
});
