// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_ANDROID_AVD_NAME } from "@prismux/core-contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  cloneLocalAvd,
  deleteLocalAvd,
  listLocalAvds,
  normalizeProxyForAndroidEmulator,
  parseAvdConfigIni,
  preferredAndroidSystemImage,
  renameLocalAvd,
  validateAvdName,
} from "./AndroidAvdManager.ts";

const tempDirs: Array<string> = [];

async function makeTempAvdHome(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "prismux-avd-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("AndroidAvdManager", () => {
  it("validates AVD names and blocks traversal characters", () => {
    expect(validateAvdName(DEFAULT_ANDROID_AVD_NAME)).toEqual({
      ok: true,
      name: DEFAULT_ANDROID_AVD_NAME,
    });
    expect(validateAvdName("pixel_playstore-35")).toEqual({
      ok: true,
      name: "pixel_playstore-35",
    });
    expect(validateAvdName("../evil").ok).toBe(false);
    expect(validateAvdName("bad name with spaces").ok).toBe(false);
    expect(validateAvdName("").ok).toBe(false);
  });

  it("maps dual-track imageVariant cleanly between root (google_apis) and playstore", () => {
    expect(preferredAndroidSystemImage("root", 35, "x86_64")).toBe(
      "system-images;android-35;google_apis;x86_64",
    );
    expect(preferredAndroidSystemImage("playstore", 35, "x86_64")).toBe(
      "system-images;android-35;google_apis_playstore;x86_64",
    );
  });

  it("parses AVD config.ini into accurate root vs Play Store capability metadata", () => {
    const rootCfg = parseAvdConfigIni(
      [
        "image.sysdir.1=system-images/android-35/google_apis/x86_64/",
        "abi.type=x86_64",
        "hw.device.name=pixel_7",
        "PlayStore.enabled=false",
      ].join("\n"),
    );
    expect(rootCfg).toMatchObject({
      apiLevel: 35,
      imageTag: "google_apis",
      abi: "x86_64",
      deviceProfile: "pixel_7",
      supportsRoot: true,
      hasPlayStore: false,
    });

    const playCfg = parseAvdConfigIni(
      [
        "image.sysdir.1=system-images/android-35/google_apis_playstore/x86_64/",
        "PlayStore.enabled=true",
      ].join("\n"),
    );
    expect(playCfg.hasPlayStore).toBe(true);
    expect(playCfg.supportsRoot).toBe(false);
  });

  it("rewrites loopback host proxy addresses to Android emulator gateway 10.0.2.2", () => {
    expect(normalizeProxyForAndroidEmulator("http://127.0.0.1:7890/")).toBe("10.0.2.2:7890");
    expect(normalizeProxyForAndroidEmulator("localhost:10809")).toBe("10.0.2.2:10809");
    expect(normalizeProxyForAndroidEmulator("http://[::1]:8888")).toBe("10.0.2.2:8888");
    expect(normalizeProxyForAndroidEmulator("192.168.1.50:8080")).toBe("192.168.1.50:8080");
    expect(normalizeProxyForAndroidEmulator("")).toBeNull();
  });

  it("lists, clones, renames, and protects the global default prismux_pixel AVD on delete", async () => {
    const avdHome = await makeTempAvdHome();
    const avdDir = NodePath.join(avdHome, `${DEFAULT_ANDROID_AVD_NAME}.avd`);
    await NodeFSP.mkdir(avdDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(avdHome, `${DEFAULT_ANDROID_AVD_NAME}.ini`),
      `avd.ini.encoding=UTF-8\npath=${avdDir}\npath.rel=avd/${DEFAULT_ANDROID_AVD_NAME}.avd\ntarget=android-35\n`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(avdDir, "config.ini"),
      [
        `AvdId=${DEFAULT_ANDROID_AVD_NAME}`,
        `avd.ini.displayname=${DEFAULT_ANDROID_AVD_NAME}`,
        "image.sysdir.1=system-images/android-35/google_apis/x86_64/",
        "PlayStore.enabled=false",
      ].join("\n"),
      "utf8",
    );
    await NodeFSP.writeFile(NodePath.join(avdDir, "hardware-qemu.ini.lock"), "locked", "utf8");

    const listed = await listLocalAvds(avdHome);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      name: DEFAULT_ANDROID_AVD_NAME,
      isDefault: true,
      supportsRoot: true,
      hasPlayStore: false,
      apiLevel: 35,
    });

    const cloned = await cloneLocalAvd(DEFAULT_ANDROID_AVD_NAME, "prismux_exp_1", avdHome);
    expect(cloned.ok).toBe(true);
    const clonedDir = NodePath.join(avdHome, "prismux_exp_1.avd");
    const clonedConfig = await NodeFSP.readFile(NodePath.join(clonedDir, "config.ini"), "utf8");
    expect(clonedConfig).toContain("AvdId=prismux_exp_1");
    expect(
      await NodeFSP.access(NodePath.join(clonedDir, "hardware-qemu.ini.lock")).then(
        () => true,
        () => false,
      ),
    ).toBe(false);

    const renamed = await renameLocalAvd("prismux_exp_1", "prismux_exp_2", avdHome);
    expect(renamed.ok).toBe(true);

    // Deleting global default without explicit confirmation is refused
    const refused = await deleteLocalAvd(DEFAULT_ANDROID_AVD_NAME, false, avdHome);
    expect(refused.ok).toBe(false);

    // Deleting non-default succeeds immediately
    const deletedClone = await deleteLocalAvd("prismux_exp_2", false, avdHome);
    expect(deletedClone.ok).toBe(true);

    // Deleting default with confirmDefaultDelete=true succeeds
    const deletedDefault = await deleteLocalAvd(DEFAULT_ANDROID_AVD_NAME, true, avdHome);
    expect(deletedDefault.ok).toBe(true);
    expect(await listLocalAvds(avdHome)).toEqual([]);
  });
});
