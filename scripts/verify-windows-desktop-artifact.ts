#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - WSL runtime archive SHA-256 and tar member inspection use Node built-ins alongside standalone host probes.

// Runs the native-load probes a cross-built Windows desktop artifact skipped,
// on a host of the target's architecture.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { Command, Flag } from "effect/cli";

import {
  WSL_RUNTIME_ARCHIVE_HASH_NAME,
  WSL_RUNTIME_ARCHIVE_NAME,
  WindowsPackagedPayloadValidationError,
  parseWslRuntimeArchiveMembers,
  resolveDesktopProductName,
  verifyWindowsPackagedRuntime,
  wslRuntimeArchiveStem,
} from "./build-desktop-artifact.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function computeSha256Hex(filePath: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

const verifyPackagedWslRuntime = Effect.fn("verifyPackagedWslRuntime")(function* (input: {
  readonly packagedAppDir: string;
  readonly appVersion: string;
  readonly targetArch: "arm64" | "x64";
  readonly expectWslRuntime: boolean;
}) {
  const resourcesDir = NodePath.join(input.packagedAppDir, "resources");
  const wslArchivePath = NodePath.join(resourcesDir, WSL_RUNTIME_ARCHIVE_NAME);
  const wslArchiveHashPath = NodePath.join(resourcesDir, WSL_RUNTIME_ARCHIVE_HASH_NAME);
  const [hasWslArchive, hasWslArchiveHash] = yield* Effect.promise(() =>
    Promise.all([isRegularFile(wslArchivePath), isRegularFile(wslArchiveHashPath)]),
  );

  if (input.expectWslRuntime && (!hasWslArchive || !hasWslArchiveHash)) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "wsl-runtime-missing",
      packagedAppDir: input.packagedAppDir,
      missingFiles: [
        ...(hasWslArchive ? [] : [WSL_RUNTIME_ARCHIVE_NAME]),
        ...(hasWslArchiveHash ? [] : [WSL_RUNTIME_ARCHIVE_HASH_NAME]),
      ],
    });
  }
  if (hasWslArchive !== hasWslArchiveHash) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "wsl-runtime-missing",
      packagedAppDir: input.packagedAppDir,
      missingFiles: [hasWslArchive ? WSL_RUNTIME_ARCHIVE_HASH_NAME : WSL_RUNTIME_ARCHIVE_NAME],
    });
  }
  if (!hasWslArchive || !hasWslArchiveHash) {
    return;
  }

  const invalidWslRuntime = (cause: unknown) =>
    new WindowsPackagedPayloadValidationError({
      reason: "wsl-runtime-invalid",
      packagedAppDir: input.packagedAppDir,
      cause,
    });

  const recordedHash = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(wslArchiveHashPath, "utf8"),
    catch: invalidWslRuntime,
  });
  const expectedHash = recordedHash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
    return yield* invalidWslRuntime(new Error("invalid WSL runtime SHA-256 sidecar"));
  }

  const actualHash = yield* Effect.tryPromise({
    try: () => computeSha256Hex(wslArchivePath),
    catch: invalidWslRuntime,
  });
  if (actualHash !== expectedHash) {
    return yield* invalidWslRuntime(
      new Error(`WSL runtime SHA-256 mismatch: expected ${expectedHash}, got ${actualHash}`),
    );
  }

  const listing = yield* Effect.tryPromise({
    try: () =>
      execFileAsync("tar", ["-tzf", WSL_RUNTIME_ARCHIVE_NAME], {
        cwd: resourcesDir,
        encoding: "utf8",
      }),
    catch: invalidWslRuntime,
  });
  const members = parseWslRuntimeArchiveMembers(listing.stdout);
  const stem = wslRuntimeArchiveStem(input.appVersion, input.targetArch);
  const topLevel = new Set(members.map((member) => member.split("/")[0]));
  if (topLevel.size !== 1 || !topLevel.has(stem)) {
    return yield* invalidWslRuntime(
      new Error(
        `WSL runtime archive must contain a single top-level directory ${stem}, found ${[...topLevel].join(", ") || "nothing"}`,
      ),
    );
  }
  const requiredMembers = [`${stem}/prismux`, `${stem}/client`, `${stem}/node_modules`];
  const missingMembers = requiredMembers.filter((member) => !members.includes(member));
  const ptyCandidates = [
    `${stem}/node_modules/node-pty/build/Release/pty.node`,
    `${stem}/node_modules/node-pty/prebuilds/linux-${input.targetArch}/pty.node`,
  ];
  if (!ptyCandidates.some((member) => members.includes(member))) {
    missingMembers.push(...ptyCandidates);
  }
  if (missingMembers.length > 0) {
    return yield* new WindowsPackagedPayloadValidationError({
      reason: "wsl-runtime-invalid",
      packagedAppDir: input.packagedAppDir,
      missingFiles: missingMembers,
      cause: new Error("WSL runtime archive is not a Linux CLI release archive"),
    });
  }
  const bundleEntry = members.find((member) => member.endsWith("/bin.mjs"));
  if (bundleEntry !== undefined) {
    return yield* invalidWslRuntime(
      new Error(`WSL runtime archive contains a server bundle entry ${bundleEntry}`),
    );
  }
});

const verifyWindowsDesktopArtifactCli = Command.make("verify-windows-desktop-artifact", {
  appDir: Flag.String("app-dir").pipe(
    Flag.withDescription("The electron-builder `win-<arch>-unpacked` directory."),
  ),
  arch: Flag.Literals("arch", ["arm64", "x64"] as const),
  buildVersion: Flag.String("build-version").pipe(
    Flag.withDescription("The artifact's build version."),
  ),
  expectWslRuntime: Flag.Boolean("expect-wsl-runtime").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Require resources/wsl-runtime.tar.gz and verify its archive & SHA-256."),
  ),
  verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Verify a Windows desktop artifact's packaged natives load."),
  Command.withHandler(({ appDir, arch, buildVersion, expectWslRuntime, verbose }) =>
    Effect.gen(function* () {
      yield* verifyPackagedWslRuntime({
        packagedAppDir: appDir,
        appVersion: buildVersion,
        targetArch: arch,
        expectWslRuntime,
      });
      yield* verifyWindowsPackagedRuntime({
        packagedAppDir: appDir,
        appExecutableName: `${resolveDesktopProductName(buildVersion)}.exe`,
        targetArch: arch,
        verbose,
      });
      yield* Effect.log(`[verify-windows-desktop-artifact] ${appDir} passed.`);
    }),
  ),
);

// No import.meta.main guard: CI bundles this file into one module together with
// build-desktop-artifact.ts, whose own guard is defined false in that bundle.
Command.run(verifyWindowsDesktopArtifactCli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
  NodeRuntime.runMain,
);
