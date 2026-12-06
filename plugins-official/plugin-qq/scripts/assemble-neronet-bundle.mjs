#!/usr/bin/env node
/**
 * Prismux Custom NeroNet Bundle Assembler
 *
 * Takes an upstream NeroNet runtime directory (extracted win-x64 or linux-x64-with-node)
 * and overlays `@prismux/plugin-qq/assets/neronet-pack` (adapted NapCat/SnowLuma/Lagrange/community
 * plugin pack + whole-site redesigned WebUI overlay + original index.html backup) into a
 * distributable custom archive + SHA256SUMS.txt for optional QQ plugin release channels.
 *
 * Compliance:
 * - Preserves NeroNet's original LICENSE, EULA.md, THIRD_PARTY_NOTICES.md, and Required Notice verbatim.
 * - Never bundles NeroNet binaries into the Prismux MIT main repository or desktop installer.
 * - Never enables high-risk `web-credentials`.
 *
 * Usage:
 *   node plugins-official/plugin-qq/scripts/assemble-neronet-bundle.mjs \
 *     --source <extracted-neronet-dir> \
 *     --platform <win-x64|linux-x64|linux-x64-with-node> \
 *     --out <output-dir> \
 *     [--version 2.1.1]
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(SCRIPT_DIR, "..");
const PACK_ROOT = join(PLUGIN_ROOT, "assets", "neronet-pack");
const OVERLAY_START = "<!-- prismux-panel-overlay:start -->";
const OVERLAY_END = "<!-- prismux-panel-overlay:end -->";

function injectOverlayIntoHtml(rawHtml) {
  const block = [
    OVERLAY_START,
    '    <link rel="stylesheet" href="/prismux-panel-overlay.css" />',
    '    <script defer src="/prismux-panel-overlay.js"></script>',
    `    ${OVERLAY_END}`,
  ].join("\n");
  const startIdx = rawHtml.indexOf(OVERLAY_START);
  const endIdx = rawHtml.indexOf(OVERLAY_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    return `${rawHtml.slice(0, startIdx)}${block}${rawHtml.slice(endIdx + OVERLAY_END.length)}`;
  }
  const bodyClose = rawHtml.lastIndexOf("</body>");
  if (bodyClose >= 0) {
    return `${rawHtml.slice(0, bodyClose)}${block}\n  ${rawHtml.slice(bodyClose)}`;
  }
  return `${rawHtml}\n${block}\n`;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function main() {
  const { values } = parseArgs({
    options: {
      source: { type: "string" },
      platform: { type: "string", default: "win-x64" },
      out: { type: "string" },
      version: { type: "string", default: "2.1.1" },
    },
  });

  if (!values.source || !values.out) {
    console.error(
      "Usage: node assemble-neronet-bundle.mjs --source <neronet-dir> --platform <win-x64|linux-x64|linux-x64-with-node> --out <out-dir> [--version 2.1.1]",
    );
    process.exit(1);
  }

  const sourceDir = resolve(values.source);
  const outDir = resolve(values.out);
  const platform = values.platform;
  const version = values.version;

  if (!existsSync(join(sourceDir, "app", "index.mjs"))) {
    throw new Error(`Invalid NeroNet runtime directory (missing app/index.mjs): ${sourceDir}`);
  }
  if (!existsSync(join(sourceDir, "LICENSE"))) {
    throw new Error(`Refusing to assemble NeroNet bundle without original LICENSE: ${sourceDir}`);
  }
  if (!existsSync(join(PACK_ROOT, "manifest.json"))) {
    throw new Error(`Missing Prismux neronet-pack manifest: ${PACK_ROOT}`);
  }

  const manifest = JSON.parse(readFileSync(join(PACK_ROOT, "manifest.json"), "utf8"));
  const stagingRoot = join(outDir, `.assemble-staging-${Date.now()}`);
  const folderName = `NeroNet-${version}-${platform}`;
  const bundleDir = join(stagingRoot, folderName);

  mkdirSync(bundleDir, { recursive: true });
  try {
    cpSync(sourceDir, bundleDir, { recursive: true });

    // 1. Copy adapted plugin pack into data/prismux-plugins/
    const targetPluginsDir = join(bundleDir, "data", "prismux-plugins");
    mkdirSync(targetPluginsDir, { recursive: true });
    cpSync(join(PACK_ROOT, "manifest.json"), join(targetPluginsDir, "manifest.json"));
    cpSync(join(PACK_ROOT, "plugins"), join(targetPluginsDir, "plugins"), { recursive: true });

    // 2. Write default native NeroNet 2.1.1 action policy (only safe defaults, never web-credentials)
    const cfgDir = join(bundleDir, "data", "config");
    mkdirSync(cfgDir, { recursive: true });
    const defaultProfiles = new Set();
    const defaultExtras = new Set();
    for (const p of manifest.plugins || []) {
      if (!p.defaultEnabled) continue;
      for (const prof of p.linkedProfiles || []) {
        if (prof !== "web-credentials") defaultProfiles.add(prof);
      }
      for (const act of p.linkedExtraActions || []) {
        if (!["get_cookies", "get_csrf_token", "get_credentials"].includes(act)) {
          defaultExtras.add(act);
        }
      }
    }
    const defaultPolicy = {
      profiles: [...defaultProfiles].sort(),
      extraActions: [...defaultExtras].sort(),
    };
    writeFileSync(
      join(cfgDir, "neronet-actions.json"),
      `${JSON.stringify(defaultPolicy, null, 2)}\n`,
      "utf8",
    );

    // 3. Overlay redesigned WebUI & preserve original index.html backup
    const webuiDir = join(bundleDir, "webui");
    if (existsSync(join(webuiDir, "index.html"))) {
      const indexPath = join(webuiDir, "index.html");
      const backupPath = join(webuiDir, "index.html.prismux-orig.bak");
      const origHtml = readFileSync(indexPath, "utf8");
      if (!existsSync(backupPath)) {
        writeFileSync(backupPath, origHtml, "utf8");
      }
      writeFileSync(indexPath, injectOverlayIntoHtml(origHtml), "utf8");
      cpSync(
        join(PACK_ROOT, "webui", "prismux-panel-overlay.css"),
        join(webuiDir, "prismux-panel-overlay.css"),
      );
      cpSync(
        join(PACK_ROOT, "webui", "prismux-panel-overlay.js"),
        join(webuiDir, "prismux-panel-overlay.js"),
      );
      writeFileSync(
        join(webuiDir, "prismux-pack-state.json"),
        `${JSON.stringify(
          {
            schema: 1,
            packId: manifest.packId,
            packVersion: manifest.packVersion,
            panelPosition: manifest.defaultPanelPosition || "top",
            deployedAt: new Date().toISOString(),
            requiredNotice: manifest.requiredNotice,
            actionPolicy: defaultPolicy,
            plugins: (manifest.plugins || []).map((p) => ({
              id: p.id,
              name: p.name,
              description: p.description,
              ecosystemOrigin: p.ecosystemOrigin,
              enabled: Boolean(p.defaultEnabled),
              order: p.defaultOrder,
              linkedProfiles: p.linkedProfiles || [],
              linkedExtraActions: p.linkedExtraActions || [],
            })),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }

    // 4. Pack archive using platform-native standard format
    const archiveName =
      platform === "win-x64"
        ? `NeroNet-${version}-win-x64-with-node.zip`
        : `NeroNet-${version}-${platform}.tar.gz`;
    const archivePath = join(outDir, archiveName);
    rmSync(archivePath, { force: true });

    if (platform === "win-x64") {
      if (process.platform === "win32") {
        const srcEsc = bundleDir.replace(/'/g, "''");
        const dstEsc = archivePath.replace(/'/g, "''");
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Compress-Archive -LiteralPath '${srcEsc}' -DestinationPath '${dstEsc}' -Force`,
          ],
          { stdio: "inherit" },
        );
      } else {
        execFileSync("zip", ["-rq", archivePath, folderName], {
          cwd: stagingRoot,
          stdio: "inherit",
        });
      }
    } else {
      execFileSync("tar", ["-czf", archivePath, "-C", stagingRoot, folderName], {
        stdio: "inherit",
      });
    }

    const digest = sha256File(archivePath);
    const sumsPath = join(outDir, "SHA256SUMS.txt");
    const existingLines = existsSync(sumsPath)
      ? readFileSync(sumsPath, "utf8")
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0 && !l.endsWith(` ${archiveName}`))
      : [];
    existingLines.push(`${digest}  ${archiveName}`);
    writeFileSync(sumsPath, `${existingLines.join("\n")}\n`, "utf8");

    console.log(`Assembled Prismux custom NeroNet bundle: ${archivePath}`);
    console.log(`SHA-256: ${digest}`);
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

main();
