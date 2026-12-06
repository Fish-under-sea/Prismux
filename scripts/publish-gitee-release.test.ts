import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertFlat7zSplitArchive,
  assertSplitSha256SumsCoversAllVolumes,
  createGiteeSplitVolumes,
  parseAndAssertFlat7zSltOutput,
  resolveSevenZipExecutable,
} from "./publish-gitee-release.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSltOutput(blocks: ReadonlyArray<Record<string, string>>): string {
  const header = [
    "7-Zip 24.09 (x64) : Copyright (c) 1999-2024 Igor Pavlov",
    "",
    "Listing archive: Prismux-Setup-0.3.4-rc.1.exe.7z.001",
    "--",
    "Path = Prismux-Setup-0.3.4-rc.1.exe.7z.001",
    "Type = Split",
    "Volumes = 2",
    "",
    "----------",
  ];
  const body = blocks.map((block) =>
    Object.entries(block)
      .map(([k, v]) => `${k} = ${v}`)
      .join("\n"),
  );
  return `${header.join("\n")}\n${body.join("\n\n")}\n`;
}

describe("publish-gitee-release flat 7z split gate (Issue #22)", () => {
  it("accepts a single flat .exe entry in 7z -slt listing", () => {
    const slt = makeSltOutput([
      {
        Path: "Prismux-Setup-0.3.4-rc.1.exe",
        Size: "218804484",
        Attributes: "A",
        Encrypted: "-",
      },
    ]);
    const parsed = parseAndAssertFlat7zSltOutput(slt);
    assert.equal(parsed.entryPath, "Prismux-Setup-0.3.4-rc.1.exe");
  });

  it("rejects nested path prefixes (.work\\release-*\\), forward slashes, traversal, multi-file, and non-exe entries", () => {
    const nestedWinSlt = makeSltOutput([
      {
        Path: ".work\\release-v0.3.3-rc.2\\Prismux-Setup-0.3.3-rc.2.exe",
        Size: "218804484",
        Attributes: "A",
      },
    ]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(nestedWinSlt), /NOT flat|directory|prefix/i);

    const nestedPosixSlt = makeSltOutput([
      {
        Path: "release/Prismux-Setup-0.3.4-rc.1.exe",
        Size: "1024",
        Attributes: "-rw-r--r--",
      },
    ]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(nestedPosixSlt), /NOT flat/i);

    const traversalSlt = makeSltOutput([
      {
        Path: "..\\Prismux-Setup-0.3.4-rc.1.exe",
        Size: "1024",
      },
    ]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(traversalSlt), /NOT flat/i);

    const multiFileSlt = makeSltOutput([
      { Path: "Prismux-Setup-0.3.4-rc.1.exe", Size: "1024" },
      { Path: "extra.dll", Size: "256" },
    ]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(multiFileSlt), /exactly 1 flat \.exe/i);

    const nonExeSlt = makeSltOutput([{ Path: "Prismux-Setup-0.3.4-rc.1.zip", Size: "1024" }]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(nonExeSlt), /must be a \.exe/i);

    const folderSlt = makeSltOutput([
      { Path: "Prismux-Setup-0.3.4-rc.1.exe", Folder: "+", Attributes: "D" },
    ]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(folderSlt), /directory/i);

    const encryptedSlt = makeSltOutput([{ Path: "Prismux-Setup-0.3.4-rc.1.exe", Encrypted: "+" }]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(encryptedSlt), /encrypted/i);

    const symlinkSlt = makeSltOutput([
      { Path: "Prismux-Setup-0.3.4-rc.1.exe", "Symbolic Link": "target.exe" },
    ]);
    assert.throws(() => parseAndAssertFlat7zSltOutput(symlinkSlt), /symlink/i);
  });

  it("creates flat split 7z volumes under cwd=releaseDir and rejects polluted nested-path split archives", () => {
    let sevenZipPath: string | null = null;
    try {
      sevenZipPath = resolveSevenZipExecutable();
    } catch {
      sevenZipPath = null;
    }
    if (sevenZipPath === null) {
      return;
    }

    const root = createTempDir("prismux-issue22-flat-7z-");
    const releaseDir = join(root, ".work", "release-v0.3.4-rc.1");
    mkdirSync(releaseDir, { recursive: true });

    const version = "0.3.4-rc.1";
    const installerFilename = `Prismux-Setup-${version}.exe`;
    const installerPath = join(releaseDir, installerFilename);
    // Write 1.5 MiB random payload and split with 1m volumes -> guarantees .7z.001 + .7z.002
    writeFileSync(installerPath, randomBytes(1_536 * 1024));

    const created = createGiteeSplitVolumes(releaseDir, version, {
      volumeSize: "1m",
      sevenZipPath,
    });

    assert.equal(created.installerFilename, installerFilename);
    assert.equal(created.entryPath, installerFilename);
    assert.ok(created.volumes.length >= 2, `Expected >= 2 volumes, got ${created.volumes.length}`);
    assert.ok(existsSync(created.firstVolumePath));
    assert.ok(created.sumsPath !== null && existsSync(created.sumsPath));

    // Re-running assertFlat7zSplitArchive passes with exact bare filename
    const verified = assertFlat7zSplitArchive(created.firstVolumePath, sevenZipPath);
    assert.equal(verified.entryPath, installerFilename);

    // Generated SHA256SUMS covers the full .exe and every split volume
    const sumsContent = readFileSync(created.sumsPath!, "utf8");
    assert.doesNotThrow(() => assertSplitSha256SumsCoversAllVolumes(sumsContent, created.volumes));

    // Deliberately pack from repo root with nested `.work/release-v0.3.4-rc.1/...` (reproducing Issue #22)
    const pollutedDir = join(root, "polluted-split");
    mkdirSync(pollutedDir, { recursive: true });
    const pollutedBase = join(pollutedDir, `${installerFilename}.7z`);
    execFileSync(
      sevenZipPath,
      [
        "a",
        "-t7z",
        "-mx=0",
        "-v1m",
        pollutedBase,
        join(".work", "release-v0.3.4-rc.1", installerFilename),
      ],
      { cwd: root, stdio: "pipe", windowsHide: true },
    );
    const pollutedFirst = `${pollutedBase}.001`;
    assert.ok(existsSync(pollutedFirst));

    assert.throws(() => assertFlat7zSplitArchive(pollutedFirst, sevenZipPath!), /NOT flat/i);
  });
});
