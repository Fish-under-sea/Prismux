import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { OFFICIAL_PLUGIN_IDS } from "../build-release-packages.ts";

const { describe, it } = NodeTest;
const assert = NodeAssert;

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

function listTrackedMarkdownFiles(): string[] {
  const stdout = NodeChildProcess.execFileSync("git", ["ls-files", "*.md"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/gu, "");
}

describe("Documentation integrity & SSOT parity guards", () => {
  it("keeps all relative Markdown links valid across every active repository document", () => {
    const mdFiles = listTrackedMarkdownFiles();
    assert.ok(mdFiles.length >= 10, `Expected at least 10 Markdown files, found ${mdFiles.length}`);

    const linkRe = /\[([^\]]*)\]\(([^)\s]+)(?:\s+[^)]*)?\)/gu;
    const broken: string[] = [];

    for (const rel of mdFiles) {
      // Immutable historical constitution docs are archived snapshots.
      if (rel.startsWith("docs/specs/")) continue;

      const absPath = NodePath.join(REPO_ROOT, rel);
      const cleaned = stripFencedCodeBlocks(NodeFS.readFileSync(absPath, "utf8"));
      for (const match of cleaned.matchAll(linkRe)) {
        const rawTarget = match[2]!.trim();
        if (/^(?:https?:|mailto:|#|file:|prismux:)/iu.test(rawTarget)) continue;
        const targetPath = rawTarget.split("#")[0]!.split("?")[0]!;
        if (!targetPath) continue;

        let decoded: string;
        try {
          decoded = decodeURIComponent(targetPath);
        } catch {
          decoded = targetPath;
        }
        const resolved = NodePath.resolve(NodePath.dirname(absPath), decoded);
        if (!NodeFS.existsSync(resolved)) {
          broken.push(`${rel} -> ${rawTarget}`);
        }
      }
    }

    assert.deepEqual(broken, [], `Found broken relative Markdown links:\n${broken.join("\n")}`);
  });

  it("keeps official plugin catalog, build-release-packages OFFICIAL_PLUGIN_IDS, and plugins-official/plugin-* directories in 100% parity", () => {
    const catalogPath = NodePath.join(REPO_ROOT, "plugins-official/catalog/official.json");
    const catalog = JSON.parse(NodeFS.readFileSync(catalogPath, "utf8")) as {
      plugins: Array<{ id: string; packageName: string; status: string }>;
      retiredPlugins?: Array<{ id: string }>;
    };

    const catalogIds = catalog.plugins.map((entry) => entry.id).sort();
    const buildIds = [...OFFICIAL_PLUGIN_IDS].sort();
    const diskIds = NodeFS.readdirSync(NodePath.join(REPO_ROOT, "plugins-official"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("plugin-"))
      .map((entry) => entry.name.slice("plugin-".length))
      .sort();

    assert.deepEqual(
      catalogIds,
      buildIds,
      "plugins-official/catalog/official.json plugins must match OFFICIAL_PLUGIN_IDS in scripts/build-release-packages.ts",
    );
    assert.deepEqual(
      diskIds,
      buildIds,
      "plugins-official/plugin-* directories must match OFFICIAL_PLUGIN_IDS in scripts/build-release-packages.ts",
    );

    const retiredIds = new Set((catalog.retiredPlugins ?? []).map((entry) => entry.id));
    for (const activeId of catalogIds) {
      assert.equal(
        retiredIds.has(activeId),
        false,
        `Active official plugin "${activeId}" must not also appear in retiredPlugins`,
      );
    }
  });

  it("keeps active human & plugin documentation free of stale single-plugin claims and unresolved brand placeholders", () => {
    const activeDocPaths = [
      "AGENTS.md",
      "README.md",
      "README.en.md",
      "docs/plugins/plugin-development-guide.md",
      "docs/plugins/official-hooks-and-theme-tokens.md",
      "docs/plugins/qq-anthropomorphism-guide.md",
      "docs/agents/README.md",
      "assets/README.md",
      "assets/readme/MAINTAINING.md",
    ] as const;

    const stalePatterns: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
      { label: "stale '活跃 1 款' plugin count", regex: /活跃\s*1\s*款/u },
      { label: "stale '当前活跃官方插件仅 qq' claim", regex: /当前活跃官方插件仅\s*`?qq`?/u },
      {
        label: "stale '活跃官方插件 qq' singular guardrail",
        regex: /活跃官方插件\s*`qq`\s*作为独立包/u,
      },
      {
        label: "stale 'Active official plugin qq remains' singular guardrail",
        regex: /Active official plugin `qq` remains isolated/u,
      },
      {
        label: "unresolved brand placeholder token",
        regex: /<(?:APP_NAME|APP_SLUG|NPM_SCOPE|PLUGIN_PREFIX)>/u,
      },
    ];

    const violations: string[] = [];
    for (const rel of activeDocPaths) {
      const content = NodeFS.readFileSync(NodePath.join(REPO_ROOT, rel), "utf8");
      for (const rule of stalePatterns) {
        if (rule.regex.test(content)) {
          violations.push(`${rel}: matched ${rule.label}`);
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Detected stale or placeholder documentation:\n${violations.join("\n")}`,
    );
  });

  it("preserves required root legal/entrypoint documents and immutable historical constitution specs", () => {
    const requiredDocs = [
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "README.md",
      "README.en.md",
      "AGENTS.md",
      "docs/specs/master-prompt-v1.3.md",
      "docs/specs/ui-ux-design-mandate.md",
    ] as const;

    for (const rel of requiredDocs) {
      const fullPath = NodePath.join(REPO_ROOT, rel);
      assert.equal(NodeFS.existsSync(fullPath), true, `Required document missing: ${rel}`);
      assert.ok(
        NodeFS.statSync(fullPath).size > 100,
        `Required document unexpectedly empty or truncated: ${rel}`,
      );
    }
  });
});
