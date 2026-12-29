import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/**
 * Strips JS/TS comments (`// ...`, `/* ... *\/`) while preserving string literals,
 * template literals, and RegExp literals (including quotes inside regex character classes
 * like `/[^"]+/`) so static import and hot-path scans never match commented-out code.
 */
function stripCommentsPreservingStrings(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  let prevNonWs = "";
  let prevIdent = "";

  const canPrecedeRegex = (): boolean => {
    if (prevNonWs === "") return true;
    if ("([{:;,=!?&|+-*%^~<>".includes(prevNonWs)) return true;
    return (
      prevIdent === "return" ||
      prevIdent === "case" ||
      prevIdent === "throw" ||
      prevIdent === "in" ||
      prevIdent === "of" ||
      prevIdent === "typeof" ||
      prevIdent === "void" ||
      prevIdent === "delete" ||
      prevIdent === "await" ||
      prevIdent === "yield"
    );
  };

  const scanTemplateLiteral = (): void => {
    out += "`";
    i += 1;
    while (i < len) {
      const cur = source[i]!;
      if (cur === "\\") {
        out += cur;
        if (i + 1 < len) {
          out += source[i + 1]!;
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (cur === "`") {
        out += "`";
        i += 1;
        break;
      }
      if (cur === "$" && source[i + 1] === "{") {
        out += "${";
        i += 2;
        prevNonWs = "{";
        prevIdent = "";
        scanCode(true);
        continue;
      }
      out += cur;
      i += 1;
    }
    prevNonWs = "`";
    prevIdent = "";
  };

  const scanCode = (stopOnCloseBrace: boolean): void => {
    let braceDepth = stopOnCloseBrace ? 1 : 0;

    while (i < len) {
      const ch = source[i]!;
      const next = source[i + 1];

      // Single/double quoted strings
      if (ch === "'" || ch === '"') {
        const quote = ch;
        out += ch;
        i += 1;
        while (i < len) {
          const cur = source[i]!;
          out += cur;
          if (cur === "\\") {
            if (i + 1 < len) {
              out += source[i + 1]!;
              i += 2;
              continue;
            }
          }
          i += 1;
          if (cur === quote) {
            break;
          }
        }
        prevNonWs = quote;
        prevIdent = "";
        continue;
      }

      // Template literals (tracks nested ${...} expressions so inner quotes/backticks stay balanced)
      if (ch === "`") {
        scanTemplateLiteral();
        continue;
      }

      // Line comment
      if (ch === "/" && next === "/") {
        i += 2;
        while (i < len && source[i] !== "\n") {
          i += 1;
        }
        continue;
      }

      // Block comment
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
          if (source[i] === "\n") {
            out += "\n";
          }
          i += 1;
        }
        i += 2;
        continue;
      }

      // RegExp literal (handles quotes/slashes inside [...] character classes)
      if (ch === "/" && next !== "/" && next !== "*" && canPrecedeRegex()) {
        out += ch;
        i += 1;
        let inClass = false;
        while (i < len) {
          const cur = source[i]!;
          out += cur;
          if (cur === "\\") {
            if (i + 1 < len) {
              out += source[i + 1]!;
              i += 2;
              continue;
            }
          } else if (cur === "[") {
            inClass = true;
          } else if (cur === "]") {
            inClass = false;
          } else if (cur === "/" && !inClass) {
            i += 1;
            while (i < len && /[a-z]/i.test(source[i]!)) {
              out += source[i]!;
              i += 1;
            }
            break;
          } else if (cur === "\n") {
            i += 1;
            break;
          }
          i += 1;
        }
        prevNonWs = "/";
        prevIdent = "";
        continue;
      }

      if (stopOnCloseBrace) {
        if (ch === "{") {
          braceDepth += 1;
        } else if (ch === "}") {
          braceDepth -= 1;
          if (braceDepth === 0) {
            out += "}";
            i += 1;
            prevNonWs = "}";
            prevIdent = "";
            return;
          }
        }
      }

      out += ch;
      if (/[A-Za-z0-9_$]/.test(ch)) {
        prevIdent = /[A-Za-z0-9_$]/.test(prevNonWs) ? prevIdent + ch : ch;
        prevNonWs = ch;
      } else if (!/\s/.test(ch)) {
        prevNonWs = ch;
        prevIdent = "";
      }
      i += 1;
    }
  };

  scanCode(false);
  return out;
}

/**
 * Extracts static (and optional dynamic/CommonJS) module specifiers from TypeScript source.
 * When `includeTypeOnly` is false, ignores `import type`, `export type`, and named
 * import/export clauses whose specifiers are all `type`-only.
 */
function extractModuleImports(
  source: string,
  options: {
    readonly includeTypeOnly?: boolean;
    readonly includeDynamic?: boolean;
    readonly specifierPrefix?: string;
  } = {},
): string[] {
  const includeTypeOnly = options.includeTypeOnly === true;
  const includeDynamic = options.includeDynamic === true;
  const prefix = options.specifierPrefix;
  const clean = stripCommentsPreservingStrings(source);
  const specifiers: string[] = [];

  const pushIfMatched = (spec: string): void => {
    if (prefix === undefined || spec.startsWith(prefix)) {
      specifiers.push(spec);
    }
  };

  // 1. Static `import ... from "..."` and `export ... from "..."`
  //    Clause intentionally excludes `;`, quotes, and nested statement terminators to avoid cross-statement bleed.
  const fromClauseRe = /(?:^|[;\n])\s*(import|export)\s+([^;'"`]*?)\s+from\s*["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = fromClauseRe.exec(clean)) !== null) {
    const clause = match[2]!.trim();
    const spec = match[3]!;
    if (!includeTypeOnly) {
      if (/^type\b/.test(clause)) {
        continue;
      }
      if (/^\{[\s\S]*\}$/.test(clause)) {
        const inner = clause
          .slice(1, -1)
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        if (inner.length > 0 && inner.every((item) => /^type\s+/.test(item))) {
          continue;
        }
      }
    }
    pushIfMatched(spec);
  }

  // 2. Side-effect static imports: `import "./side-effect.js";`
  const sideEffectRe = /(?:^|[;\n])\s*import\s*["']([^"']+)["']/g;
  while ((match = sideEffectRe.exec(clean)) !== null) {
    pushIfMatched(match[1]!);
  }

  // 3. Optional dynamic `import("...")` and CommonJS `require("...")`
  if (includeDynamic) {
    const dynamicImportRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
    while ((match = dynamicImportRe.exec(clean)) !== null) {
      pushIfMatched(match[1]!);
    }
    const requireRe = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
    while ((match = requireRe.exec(clean)) !== null) {
      pushIfMatched(match[1]!);
    }
  }

  return specifiers;
}

function extractRelativeImports(
  source: string,
  options: { readonly includeTypeOnly?: boolean } = {},
): string[] {
  return extractModuleImports(source, { ...options, specifierPrefix: "." });
}

function walkProductionTsFiles(rootDir: string, acc: string[] = []): string[] {
  for (const entry of NodeFS.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = NodePath.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "dist" || entry.name === "node_modules") {
        continue;
      }
      walkProductionTsFiles(fullPath, acc);
      continue;
    }
    if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx") &&
      !entry.name.endsWith(".d.ts")
    ) {
      acc.push(NodePath.resolve(fullPath));
    }
  }
  return acc;
}

function resolveRelativeTarget(
  fromFile: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  const withoutExt = specifier.replace(/\.(?:js|mjs|cjs|ts|tsx)$/i, "");
  const base = NodePath.resolve(NodePath.dirname(fromFile), withoutExt);
  const candidates = [
    `${base}.ts`,
    `${base}.tsx`,
    NodePath.join(base, "index.ts"),
    NodePath.join(base, "index.tsx"),
    NodePath.resolve(NodePath.dirname(fromFile), specifier),
  ];
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Tarjan Strongly Connected Components (SCC) cycle detector over a directed adjacency graph.
 */
function findDirectedCycles(adjacency: ReadonlyMap<string, ReadonlyArray<string>>): string[][] {
  let currentIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const cycles: string[][] = [];

  const strongConnect = (node: string): void => {
    indices.set(node, currentIndex);
    lowLink.set(node, currentIndex);
    currentIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(neighbor)!));
      } else if (onStack.has(neighbor)) {
        lowLink.set(node, Math.min(lowLink.get(node)!, indices.get(neighbor)!));
      }
    }

    if (lowLink.get(node) === indices.get(node)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== node);

      if (component.length > 1) {
        cycles.push(component.sort());
      } else if ((adjacency.get(node) ?? []).includes(node)) {
        cycles.push([node]);
      }
    }
  };

  for (const node of adjacency.keys()) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return cycles;
}

function scanDirectoryCycles(
  relativeDir: string,
  options: { readonly includeTypeOnly?: boolean } = {},
): string[][] {
  const rootDir = NodePath.resolve(REPO_ROOT, relativeDir);
  const files = walkProductionTsFiles(rootDir);
  const fileSet = new Set(files);
  const adjacency = new Map<string, string[]>();

  for (const file of files) {
    const source = NodeFS.readFileSync(file, "utf8");
    const edges = new Set<string>();
    for (const spec of extractRelativeImports(source, options)) {
      const target = resolveRelativeTarget(file, spec, fileSet);
      if (target !== undefined) {
        edges.add(target);
      }
    }
    adjacency.set(file, [...edges]);
  }

  return findDirectedCycles(adjacency).map((cycle) =>
    cycle.map((file) => NodePath.relative(rootDir, file).replace(/\\/g, "/")),
  );
}

/**
 * Extracts the brace-balanced body of a named function / arrow function declaration
 * from comment-stripped TypeScript source.
 */
function extractFunctionBody(source: string, declarationPattern: RegExp): string {
  const clean = stripCommentsPreservingStrings(source);
  const match = declarationPattern.exec(clean);
  NodeAssert.ok(
    match !== null,
    `Expected declaration matching ${String(declarationPattern)} to exist`,
  );
  const openBraceIndex = clean.indexOf("{", match.index + match[0].length - 1);
  NodeAssert.ok(openBraceIndex >= 0, `Could not find opening brace for ${match[0]}`);

  let depth = 0;
  let i = openBraceIndex;
  const len = clean.length;
  while (i < len) {
    const ch = clean[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (clean[i] === "\\") {
          i += 2;
          continue;
        }
        const cur = clean[i]!;
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return clean.slice(openBraceIndex, i + 1);
      }
    }
    i += 1;
  }
  throw new Error(`Unclosed brace while extracting function body for ${match[0]}`);
}

NodeTest.describe("Architecture Governance Guards", () => {
  NodeTest.describe("Tarjan SCC cycle detector self-check", () => {
    NodeTest.it("detects runtime cycles while ignoring type-only imports", () => {
      const a = `import { b } from "./b.js";\nexport const a = b + 1;\n`;
      const b = `import type { A } from "./a.js";\nimport { type A2 } from "./a.js";\nexport const b = 2;\n`;
      NodeAssert.deepEqual(extractRelativeImports(a), ["./b.js"]);
      NodeAssert.deepEqual(extractRelativeImports(b), []);
      NodeAssert.deepEqual(extractRelativeImports(b, { includeTypeOnly: true }), [
        "./a.js",
        "./a.js",
      ]);

      const cyclicGraph = new Map<string, string[]>([
        ["a.ts", ["b.ts"]],
        ["b.ts", ["c.ts"]],
        ["c.ts", ["a.ts"]],
        ["leaf.ts", []],
      ]);
      NodeAssert.deepEqual(findDirectedCycles(cyclicGraph), [["a.ts", "b.ts", "c.ts"]]);

      const acyclicGraph = new Map<string, string[]>([
        ["a.ts", ["b.ts"]],
        ["b.ts", ["leaf.ts"]],
        ["leaf.ts", []],
      ]);
      NodeAssert.deepEqual(findDirectedCycles(acyclicGraph), []);

      // Regex literal containing quotes must not swallow subsequent block comments.
      const withRegexAndComment = `const re = /^[^"]+$/i;\n/* execFileSync("reg.exe") */\nexport const ok = 1;\n`;
      const stripped = stripCommentsPreservingStrings(withRegexAndComment);
      NodeAssert.equal(stripped.includes("execFileSync"), false);

      // Nested template literal inside ${...} must not desync subsequent block comments.
      const withNestedTemplate =
        "const opt = `--base-dir '${x.replaceAll(\"'\", `'\"'\"'`)}'`;\n/** T3 home comment */\nexport const ok = 1;\n";
      NodeAssert.equal(
        stripCommentsPreservingStrings(withNestedTemplate).includes("T3 home"),
        false,
      );
    });
  });

  NodeTest.describe("Zero runtime circular dependency guards", () => {
    const zeroRuntimeCycleRoots = [
      "apps/daemon/src",
      "apps/desktop/src",
      "apps/server/src",
      "apps/web/src",
      "packages/memory-core/src",
      "packages/cordis-kernel/src",
      "packages/sync-vault/src",
      "packages/protocol/src",
      "packages/contracts/src",
      "packages/shared/src",
      "packages/client-runtime/src",
      "packages/prismux-appearance/src",
      "packages/prismux-wallpaper/src",
      "packages/provider-core/src",
      "packages/provider-acp/src",
      "packages/provider-acp-registry/src",
      "packages/provider-opencode/src",
      "packages/provider-pi/src",
      "packages/provider-testing/src",
      "packages/source-control-github/src",
    ] as const;

    for (const relDir of zeroRuntimeCycleRoots) {
      NodeTest.it(`${relDir} has 0 runtime circular dependencies`, () => {
        const cycles = scanDirectoryCycles(relDir, { includeTypeOnly: false });
        NodeAssert.deepEqual(
          cycles,
          [],
          `Runtime circular dependencies detected in ${relDir}: ${JSON.stringify(cycles)}`,
        );
      });
    }

    const zeroAllImportCycleSubmodules = [
      "apps/daemon/src/system",
      "apps/daemon/src/agentAux",
      "apps/server/src/usage",
    ] as const;

    for (const relDir of zeroAllImportCycleSubmodules) {
      NodeTest.it(`${relDir} has 0 module cycles (including type imports)`, () => {
        const cycles = scanDirectoryCycles(relDir, { includeTypeOnly: true });
        NodeAssert.deepEqual(
          cycles,
          [],
          `Module cycles detected in ${relDir}: ${JSON.stringify(cycles)}`,
        );
      });
    }
  });

  NodeTest.describe("Hot-path sync blocking prevention guards", () => {
    NodeTest.it(
      "ServiceDiagnosticsService.ts and CliBinaryDiscovery.ts contain no synchronous execFileSync('reg.exe')",
      () => {
        for (const relPath of [
          "apps/daemon/src/system/ServiceDiagnosticsService.ts",
          "apps/daemon/src/system/CliBinaryDiscovery.ts",
        ]) {
          const source = stripCommentsPreservingStrings(
            NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, relPath), "utf8"),
          );
          NodeAssert.equal(
            /\bexecFileSync\s*\(\s*["']reg(?:\.exe)?["']/i.test(source),
            false,
            `${relPath} must not call synchronous execFileSync("reg.exe")`,
          );
          NodeAssert.equal(
            /\bexecFileSync\b/.test(source),
            false,
            `${relPath} must not import or call execFileSync`,
          );
        }
      },
    );

    NodeTest.it(
      "dshSessionUsage.ts hot paths (discoverDescendantChildLogs & scanDshUsageFiles) forbid sync FS and sync Zstd",
      () => {
        const source = NodeFS.readFileSync(
          NodePath.resolve(
            REPO_ROOT,
            "packages/provider-acp-registry/src/server/dshSessionUsage.ts",
          ),
          "utf8",
        );

        const discoverBody = extractFunctionBody(
          source,
          /\bconst\s+discoverDescendantChildLogs\s*=\s*async\b[\s\S]*?=>\s*\{/,
        );
        const scanBody = extractFunctionBody(
          source,
          /\bexport\s+async\s+function\s+scanDshUsageFiles\b[\s\S]*?\)\s*:\s*Promise<[^>]+>\s*\{/,
        );

        const forbiddenSyncTokens = [
          "zstdDecompressSync",
          "readdirSync",
          "readFileSync",
          "statSync",
          "decompressZstdFrameSafe(",
          "readDshSessionFileSync(",
          "findBestSessionFileInDir(",
        ] as const;

        for (const token of forbiddenSyncTokens) {
          NodeAssert.equal(
            discoverBody.includes(token),
            false,
            `discoverDescendantChildLogs must not regress to synchronous call "${token}"`,
          );
          NodeAssert.equal(
            scanBody.includes(token),
            false,
            `scanDshUsageFiles must not regress to synchronous call "${token}"`,
          );
        }

        // Ensure scanDshUsageFiles reuses stat from findBestSessionFileInDirAsync instead of double-statting.
        NodeAssert.equal(
          /\bNodeFSP\.stat\s*\(/.test(scanBody),
          false,
          "scanDshUsageFiles must reuse stat returned by findBestSessionFileInDirAsync without redundant NodeFSP.stat()",
        );
      },
    );

    NodeTest.it(
      "WallpaperMediaService.ts HTTP serving path contains no synchronous FS calls",
      () => {
        const source = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "apps/daemon/src/wallpapers/WallpaperMediaService.ts"),
            "utf8",
          ),
        );
        for (const forbidden of [
          "realpathSync",
          "statSync",
          "lstatSync",
          "readFileSync",
          "readdirSync",
          "existsSync",
          "openSync",
          "readSync",
        ] as const) {
          NodeAssert.equal(
            new RegExp(`\\b${forbidden}\\b`).test(source),
            false,
            `WallpaperMediaService.ts must not call synchronous "${forbidden}"`,
          );
        }
      },
    );
  });

  NodeTest.describe("Dead rule removal & SSOT non-regression guards", () => {
    NodeTest.it("oxlint-plugin-prismux keeps retired mobile/Hermes rules deleted", () => {
      const retiredRules = [
        "no-hermes-unsupported-apis",
        "no-mobile-uniwind-theme-escape-hatches",
        "no-mobile-pull-request-glyph-literals",
        "no-ambiguous-detail-navigation",
        "require-registered-list-scroll",
      ] as const;
      const indexSource = NodeFS.readFileSync(
        NodePath.resolve(REPO_ROOT, "oxlint-plugin-prismux/index.ts"),
        "utf8",
      );

      for (const ruleName of retiredRules) {
        NodeAssert.equal(
          indexSource.includes(ruleName),
          false,
          `Retired rule "${ruleName}" must remain absent from oxlint-plugin-prismux/index.ts`,
        );
        NodeAssert.equal(
          NodeFS.existsSync(
            NodePath.resolve(REPO_ROOT, `oxlint-plugin-prismux/rules/${ruleName}.ts`),
          ),
          false,
          `Retired rule source "${ruleName}.ts" must remain deleted`,
        );
        NodeAssert.equal(
          NodeFS.existsSync(
            NodePath.resolve(REPO_ROOT, `oxlint-plugin-prismux/rules/${ruleName}.test.ts`),
          ),
          false,
          `Retired rule test "${ruleName}.test.ts" must remain deleted`,
        );
      }
    });

    NodeTest.it(
      "retired Obsidian vault import modules remain permanently deleted across all layers",
      () => {
        const retiredObsidianPaths = [
          "packages/memory-core/src/ObsidianImporter.ts",
          "packages/memory-core/src/obsidianImport.ts",
          "apps/daemon/src/chief/ChiefObsidianCurator.ts",
          "apps/web/src/prismux/settings/ObsidianAgentImportCard.tsx",
        ];
        for (const relPath of retiredObsidianPaths) {
          NodeAssert.equal(
            NodeFS.existsSync(NodePath.resolve(REPO_ROOT, relPath)),
            false,
            `Retired Obsidian import module "${relPath}" must remain deleted`,
          );
        }
      },
    );
  });

  NodeTest.describe("G-01 Script test gate zero-orphan guard", () => {
    NodeTest.it(
      "root package.json test:scripts includes every scripts/__tests__/*.test.ts suite",
      () => {
        const testsDir = NodePath.resolve(REPO_ROOT, "scripts/__tests__");
        const diskSuites = NodeFS.readdirSync(testsDir)
          .filter((name) => name.endsWith(".test.ts"))
          .sort();
        NodeAssert.ok(
          diskSuites.length >= 5,
          `Expected at least 5 script test suites, found ${diskSuites.length}`,
        );

        const rootPkg = JSON.parse(
          NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, "package.json"), "utf8"),
        ) as { scripts?: Record<string, string> };
        const testScriptsCmd = rootPkg.scripts?.["test:scripts"] ?? "";
        NodeAssert.ok(
          testScriptsCmd.length > 0,
          "Root package.json must define scripts.test:scripts",
        );

        const missingSuites = diskSuites.filter(
          (suite) => !testScriptsCmd.includes(`scripts/__tests__/${suite}`),
        );
        NodeAssert.deepEqual(
          missingSuites,
          [],
          `Orphan test suites under scripts/__tests__/ are disconnected from root package.json test:scripts: ${missingSuites.join(", ")}`,
        );

        const referencedSuites = [
          ...testScriptsCmd.matchAll(/scripts\/__tests__\/([A-Za-z0-9._-]+\.test\.ts)/g),
        ].map((m) => m[1]!);
        for (const ref of referencedSuites) {
          NodeAssert.equal(
            NodeFS.existsSync(NodePath.join(testsDir, ref)),
            true,
            `test:scripts references missing test file scripts/__tests__/${ref}`,
          );
        }
      },
    );
  });

  NodeTest.describe("Desktop packaging dependency & release ordering guards", () => {
    NodeTest.it(
      "PRISMUX_DAEMON_WORKSPACE_PACKAGES covers every @prismux/* dependency in apps/daemon/package.json",
      () => {
        const daemonPkg = JSON.parse(
          NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, "apps/daemon/package.json"), "utf8"),
        ) as { dependencies?: Record<string, string> };
        const daemonWorkspaceDeps = Object.keys(daemonPkg.dependencies ?? {})
          .filter((dep) => dep.startsWith("@prismux/"))
          .map((dep) => dep.slice("@prismux/".length))
          .sort();
        NodeAssert.ok(
          daemonWorkspaceDeps.length > 0,
          "apps/daemon/package.json should declare @prismux/* deps",
        );

        const buildArtifactSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "scripts/build-desktop-artifact.ts"),
            "utf8",
          ),
        );
        const listMatch =
          /const\s+PRISMUX_DAEMON_WORKSPACE_PACKAGES\s*=\s*\[([\s\S]*?)\]\s*as\s+const/.exec(
            buildArtifactSource,
          );
        NodeAssert.ok(
          listMatch !== null,
          "Expected PRISMUX_DAEMON_WORKSPACE_PACKAGES in scripts/build-desktop-artifact.ts",
        );

        const entries = [
          ...listMatch[1]!.matchAll(/sourceDir:\s*"([^"]+)"\s*,\s*packageName:\s*"([^"]+)"/g),
        ].map((m) => ({ sourceDir: m[1]!, packageName: m[2]! }));
        const stagedNames = entries.map((e) => e.packageName).sort();

        const missingFromStager = daemonWorkspaceDeps.filter((dep) => !stagedNames.includes(dep));
        NodeAssert.deepEqual(
          missingFromStager,
          [],
          `PRISMUX_DAEMON_WORKSPACE_PACKAGES is missing apps/daemon dependencies: ${missingFromStager.join(", ")}`,
        );

        for (const entry of entries) {
          const pkgJsonPath = NodePath.resolve(
            REPO_ROOT,
            "packages",
            entry.sourceDir,
            "package.json",
          );
          NodeAssert.equal(
            NodeFS.existsSync(pkgJsonPath),
            true,
            `PRISMUX_DAEMON_WORKSPACE_PACKAGES points to missing package directory packages/${entry.sourceDir}`,
          );
          const pkg = JSON.parse(NodeFS.readFileSync(pkgJsonPath, "utf8")) as { name?: string };
          NodeAssert.equal(
            pkg.name,
            `@prismux/${entry.packageName}`,
            `packages/${entry.sourceDir}/package.json name mismatch for staged package "${entry.packageName}"`,
          );
        }
      },
    );

    NodeTest.it(
      "PRISMUX_DAEMON_EXTRA_RESOURCES stages daemon files before prismux-daemon/node_modules",
      () => {
        const buildArtifactSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "scripts/build-desktop-artifact.ts"),
            "utf8",
          ),
        );
        const extraMatch =
          /export\s+const\s+PRISMUX_DAEMON_EXTRA_RESOURCES\s*=\s*\[([\s\S]*?)\]\s*as\s+const/.exec(
            buildArtifactSource,
          );
        NodeAssert.ok(
          extraMatch !== null,
          "Expected PRISMUX_DAEMON_EXTRA_RESOURCES in scripts/build-desktop-artifact.ts",
        );
        const block = extraMatch[1]!;

        const daemonIdx = block.indexOf('to: "prismux-daemon"');
        const depsIdx = block.indexOf('to: "prismux-daemon/node_modules"');
        NodeAssert.ok(
          daemonIdx >= 0,
          'PRISMUX_DAEMON_EXTRA_RESOURCES must include to: "prismux-daemon"',
        );
        NodeAssert.ok(
          depsIdx >= 0,
          'PRISMUX_DAEMON_EXTRA_RESOURCES must include to: "prismux-daemon/node_modules"',
        );
        NodeAssert.ok(
          daemonIdx < depsIdx,
          'PRISMUX_DAEMON_EXTRA_RESOURCES must copy "prismux-daemon" before "prismux-daemon/node_modules"',
        );
        NodeAssert.ok(
          block.includes('from: "apps/desktop/prod-resources/prismux-daemon-deps"'),
          "Daemon dependencies must stage from prismux-daemon-deps to bypass electron-builder default node_modules filtering",
        );
      },
    );

    NodeTest.it(
      "scripts/release-all.ts packs official plugins and updates official.json before buildPrismuxDesktop",
      () => {
        const releaseAllSource = NodeFS.readFileSync(
          NodePath.resolve(REPO_ROOT, "scripts/release-all.ts"),
          "utf8",
        );
        const runReleaseBody = extractFunctionBody(
          releaseAllSource,
          /\bexport\s+function\s+runReleaseAll\([^)]*\)\s*:\s*ReleaseAllResult\s*\{/,
        );
        const packIdx = runReleaseBody.indexOf("packPlugin(");
        const desktopIdx = runReleaseBody.indexOf("buildPrismuxDesktop(");
        NodeAssert.ok(packIdx >= 0, "runReleaseAll must call packPlugin(");
        NodeAssert.ok(desktopIdx >= 0, "runReleaseAll must call buildPrismuxDesktop(");
        NodeAssert.ok(
          packIdx < desktopIdx,
          "runReleaseAll must pack official plugins (updating catalog/official.json) before buildPrismuxDesktop",
        );
      },
    );
  });

  NodeTest.describe("CI workflow retired-plugin guard", () => {
    NodeTest.it(
      "publish-github-packages.yml never builds, packs, or publishes retired official plugins",
      () => {
        const catalog = JSON.parse(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "plugins-official/catalog/official.json"),
            "utf8",
          ),
        ) as {
          plugins?: Array<{ id: string }>;
          retiredPlugins?: Array<{ id: string }>;
        };
        const retiredIds = (catalog.retiredPlugins ?? []).map((p) => p.id);
        NodeAssert.ok(
          retiredIds.length >= 3,
          "Expected retiredPlugins entries in catalog/official.json",
        );
        for (const expectedRetired of ["pet", "ssh", "fishdock-hook"]) {
          NodeAssert.ok(
            retiredIds.includes(expectedRetired),
            `catalog/official.json retiredPlugins must keep "${expectedRetired}" listed`,
          );
        }

        const workflowPath = NodePath.resolve(
          REPO_ROOT,
          ".github/workflows/publish-github-packages.yml",
        );
        const workflowYaml = NodeFS.readFileSync(workflowPath, "utf8");
        const pruneMarker = "Prune retired official plugin packages";
        const pruneIdx = workflowYaml.indexOf(pruneMarker);
        const activeBuildAndPublishSection =
          pruneIdx >= 0 ? workflowYaml.slice(0, pruneIdx) : workflowYaml;

        for (const retiredId of retiredIds) {
          NodeAssert.equal(
            NodeFS.existsSync(NodePath.resolve(REPO_ROOT, `plugins-official/plugin-${retiredId}`)),
            false,
            `Retired official plugin directory plugins-official/plugin-${retiredId} must remain deleted`,
          );
          const escaped = retiredId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          NodeAssert.equal(
            new RegExp(
              `(?:@prismux/plugin-${escaped}|plugins-official/plugin-${escaped}|prismux-plugin-${escaped})\\b`,
            ).test(activeBuildAndPublishSection),
            false,
            `Active build/pack/publish steps in publish-github-packages.yml must not reference retired plugin "${retiredId}"`,
          );
          const forLoops = [...activeBuildAndPublishSection.matchAll(/for\s+id\s+in\s+([^;\n]+)/g)];
          for (const loopMatch of forLoops) {
            const loopIds = loopMatch[1]!.trim().split(/\s+/);
            NodeAssert.equal(
              loopIds.includes(retiredId),
              false,
              `publish-github-packages.yml loop "for id in ${loopMatch[1]!.trim()}" must not contain retired plugin "${retiredId}"`,
            );
          }
        }
      },
    );
  });

  NodeTest.describe("AGY & native CLI identity static compliance guards", () => {
    NodeTest.it(
      "production runtime sources contain zero forbidden private AGY endpoints, IDE credential theft, or CLI identity spoofing",
      () => {
        const scanRoots: string[] = [];
        for (const parent of ["apps", "packages", "plugins-official"] as const) {
          const parentDir = NodePath.resolve(REPO_ROOT, parent);
          if (!NodeFS.existsSync(parentDir)) continue;
          for (const entry of NodeFS.readdirSync(parentDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const srcDir = NodePath.join(parentDir, entry.name, "src");
            if (NodeFS.existsSync(srcDir)) {
              scanRoots.push(srcDir);
            }
          }
        }
        NodeAssert.ok(
          scanRoots.length >= 10,
          `Expected >= 10 production src directories, found ${scanRoots.length}`,
        );

        const forbiddenPatterns: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> =
          [
            { label: "private cloudcode-pa endpoint", regex: /cloudcode-pa/i },
            { label: "private v1internal endpoint", regex: /\bv1internal\b/i },
            { label: "IDE state.vscdb credential theft", regex: /state\.vscdb/i },
            { label: "private acp_token.json read", regex: /acp_token\.json/i },
            {
              label: "Codex originator identity override",
              regex: /\bCODEX_INTERNAL_ORIGINATOR_OVERRIDE\b/,
            },
            {
              label: "Claude Code hardcoded entrypoint spoofing",
              regex: /\bCLAUDE_CODE_ENTRYPOINT\s*[:=]\s*["'`]/,
            },
          ];

        const violations: string[] = [];
        for (const root of scanRoots) {
          for (const file of walkProductionTsFiles(root)) {
            const stripped = stripCommentsPreservingStrings(NodeFS.readFileSync(file, "utf8"));
            const relPath = NodePath.relative(REPO_ROOT, file).replace(/\\/g, "/");
            for (const rule of forbiddenPatterns) {
              if (rule.regex.test(stripped)) {
                violations.push(`${relPath}: matched forbidden ${rule.label}`);
              }
            }
          }
        }

        NodeAssert.deepEqual(
          violations,
          [],
          `Detected AGY / native CLI identity compliance violations:\n${violations.join("\n")}`,
        );
      },
    );
  });

  NodeTest.describe("Official standalone plugin zero-runtime-workspace-import guards", () => {
    NodeTest.it(
      "extractModuleImports catches runtime @prismux/* imports while ignoring type-only imports",
      () => {
        const sample = [
          'import type { PluginContext } from "@prismux/protocol";',
          'import { type CallerScope, type MemoryNamespace } from "@prismux/protocol";',
          'export type { DispatchEnvelope } from "@prismux/protocol";',
          'import { runtimeFn } from "@prismux/protocol";',
          'import "@prismux/side-effect";',
          'const dyn = import("@prismux/dynamic");',
          'const req = require("@prismux/cjs");',
        ].join("\n");
        NodeAssert.deepEqual(
          extractModuleImports(sample, {
            includeTypeOnly: false,
            includeDynamic: true,
            specifierPrefix: "@prismux/",
          }),
          ["@prismux/protocol", "@prismux/side-effect", "@prismux/dynamic", "@prismux/cjs"],
        );
      },
    );

    NodeTest.it(
      "plugins-official/plugin-*/src/** forbids runtime @prismux/* imports (import type only)",
      () => {
        const officialDir = NodePath.resolve(REPO_ROOT, "plugins-official");
        const pluginDirs = NodeFS.readdirSync(officialDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name.startsWith("plugin-"))
          .map((entry) => entry.name)
          .sort();
        NodeAssert.ok(
          pluginDirs.length >= 1,
          "Expected at least 1 plugins-official/plugin-* directory",
        );

        const violations: string[] = [];
        for (const pluginDir of pluginDirs) {
          const srcDir = NodePath.join(officialDir, pluginDir, "src");
          if (!NodeFS.existsSync(srcDir)) continue;
          for (const file of walkProductionTsFiles(srcDir)) {
            const relPath = NodePath.relative(REPO_ROOT, file).replace(/\\/g, "/");
            const source = NodeFS.readFileSync(file, "utf8");
            const runtimeWorkspaceImports = extractModuleImports(source, {
              includeTypeOnly: false,
              includeDynamic: true,
              specifierPrefix: "@prismux/",
            });
            for (const spec of runtimeWorkspaceImports) {
              violations.push(`${relPath}: forbidden runtime import "${spec}"`);
            }
          }
        }

        NodeAssert.deepEqual(
          violations,
          [],
          `Official standalone plugins must not contain runtime @prismux/* imports (unpackaged .wb-plugin runs without node_modules):\n${violations.join("\n")}`,
        );
      },
    );
  });

  NodeTest.describe("Brand purity & MCP server namespace static guards", () => {
    NodeTest.it(
      "forbids FishDockShip paths, T3 Connect / T3 Chat / T3 home / t3-code-for-github leaks, and non-allowlisted t3-code MCP literals across the entire repo",
      () => {
        const scanDirs = [
          "apps/web/src",
          "apps/desktop/src",
          "apps/daemon/src",
          "apps/server/src",
          "packages/protocol/src",
          "packages/cordis-kernel/src",
          "packages/memory-core/src",
          "packages/sync-vault/src",
          "packages/prismux-appearance/src",
          "packages/prismux-wallpaper/src",
          "packages/contracts/src",
          "packages/shared/src",
          "packages/client-runtime/src",
          "packages/provider-core/src",
          "packages/provider-acp/src",
          "packages/provider-acp-registry/src",
          "packages/provider-opencode/src",
          "packages/provider-pi/src",
          "packages/provider-testing/src",
          "packages/source-control-github/src",
          "scripts",
        ] as const;

        // Explicit read-only legacy compatibility decoder & reserved ID allowlist:
        // - prismuxMcpToolPresentation.ts / themePalettes.ts: UI legacy MCP display & reserved theme IDs
        // - CodexAdapterV2.ts / runtimeModel.ts: historical t3-code* replay server key normalizers
        const t3CodeMcpAllowlist = new Set<string>([
          "packages/shared/src/prismuxMcpToolPresentation.ts",
          "packages/shared/src/themePalettes.ts",
          "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts",
          "packages/provider-acp/src/server/runtimeModel.ts",
        ]);

        const globalForbidden: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
          { label: "FishDockShip hardcoded path", regex: /\bFishDockShip\b/i },
          {
            label: "PRISMUX_CONNECT_NAME pointing to T3 Connect",
            regex: /\bPRISMUX_CONNECT_NAME\s*=\s*["'`]T3 Connect["'`]/,
          },
          {
            label: "user-facing T3 Connect string literal",
            regex: /["'`][^"'`]*\bT3 Connect\b[^"'`]*["'`]|<T>[^<]*\bT3 Connect\b[^<]*<\/T>/,
          },
          {
            label: "user-facing T3 Chat string literal",
            regex: /["'`][^"'`]*\bT3 Chat\b[^"'`]*["'`]|<T>[^<]*\bT3 Chat\b[^<]*<\/T>/,
          },
          {
            label: "user-facing T3 home string literal",
            regex: /["'`][^"'`]*\bT3 home\b[^"'`]*["'`]/i,
          },
          { label: "retired t3-code-for-github GitHub App URL", regex: /t3-code-for-github/i },
          { label: "retired Cursor Models usage copy", regex: /["'`]Cursor Models["'`]/ },
          { label: "retired Grok/Composer usage copy", regex: /Grok,\s*Composer,\s*and Auto/ },
        ];

        const t3CodeMcpForbidden: ReadonlyArray<{
          readonly label: string;
          readonly regex: RegExp;
        }> = [
          {
            label: "t3-code MCP server key or prefix",
            regex: /["'`][^"'`]*\bt3[-_]code\b[^"'`]*["'`]/i,
          },
          { label: "t3-code.* pattern literal", regex: /\bt3[-_]code\b/i },
          {
            label: "legacy T3_MCP_* environment variable",
            regex: /\bT3_MCP_(?:URL|BEARER_TOKEN)\b/,
          },
        ];

        const violations: string[] = [];
        for (const relDir of scanDirs) {
          const absDir = NodePath.resolve(REPO_ROOT, relDir);
          if (!NodeFS.existsSync(absDir)) continue;
          for (const file of walkProductionTsFiles(absDir)) {
            const relPath = NodePath.relative(REPO_ROOT, file).replace(/\\/g, "/");
            const stripped = stripCommentsPreservingStrings(NodeFS.readFileSync(file, "utf8"));
            for (const rule of globalForbidden) {
              if (rule.regex.test(stripped)) {
                violations.push(`${relPath}: matched forbidden ${rule.label}`);
              }
            }
            if (!t3CodeMcpAllowlist.has(relPath)) {
              for (const rule of t3CodeMcpForbidden) {
                if (rule.regex.test(stripped)) {
                  violations.push(`${relPath}: matched forbidden ${rule.label}`);
                }
              }
            }
          }
        }

        NodeAssert.deepEqual(
          violations,
          [],
          `Detected brand purity / MCP namespace violations:\n${violations.join("\n")}`,
        );
      },
    );

    NodeTest.it(
      "requires UI MCP tool display extractors to normalize names via shared prismuxMcpToolPresentation",
      () => {
        const overviewSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(
              REPO_ROOT,
              "apps/web/src/components/overview/sessionOverview.logic.ts",
            ),
            "utf8",
          ),
        );
        NodeAssert.ok(
          overviewSource.includes("@prismux/core-shared/prismuxMcpToolPresentation"),
          "sessionOverview.logic.ts must import from @prismux/core-shared/prismuxMcpToolPresentation",
        );
        NodeAssert.ok(
          /\bnormalizePrismuxMcpServerKey\s*\(/.test(overviewSource) &&
            /\bextractPrismuxMcpBareToolName\s*\(/.test(overviewSource) &&
            /\bformatPrismuxMcpToolDisplayName\s*\(/.test(overviewSource),
          "sessionOverview.logic.ts must normalize server keys and tool names via shared prismuxMcpToolPresentation helpers",
        );

        for (const relPath of [
          "apps/web/src/components/assets/sessionAssets.logic.ts",
          "apps/web/src/session-logic.ts",
        ]) {
          const source = stripCommentsPreservingStrings(
            NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, relPath), "utf8"),
          );
          NodeAssert.ok(
            source.includes("@prismux/core-shared/prismuxMcpToolPresentation") &&
              /\bformatPrismuxMcpToolDisplayName\s*\(/.test(source),
            `${relPath} must normalize MCP tool names via formatPrismuxMcpToolDisplayName()`,
          );
        }
      },
    );
  });

  NodeTest.describe("Cross-layer consistency & regression guards (Issues #35/#36/#37)", () => {
    NodeTest.it(
      "DEFAULT_SERVER_SETTINGS.textGenerationModelSelection defaults to null and never hardcodes a coding agent CLI",
      () => {
        const settingsSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "packages/contracts/src/settings.ts"),
            "utf8",
          ),
        );
        NodeAssert.match(
          settingsSource,
          /textGenerationModelSelection:\s*Schema\.NullOr\(ModelSelection\)\.pipe\(\s*Schema\.withDecodingDefault\(Effect\.succeed\(null\)\)/,
          "textGenerationModelSelection must default to null (never a hardcoded coding agent CLI such as codex)",
        );
        const textGenSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "apps/server/src/textGeneration/TextGeneration.ts"),
            "utf8",
          ),
        );
        NodeAssert.equal(
          /\bFALLBACK_ORDER\b/.test(textGenSource),
          false,
          "TextGeneration.ts must not reintroduce silent cross-agent FALLBACK_ORDER loops",
        );
      },
    );

    NodeTest.it(
      "Chief workspace deletion is unconditionally hard-blocked in ProjectService and MCP regardless of deleteFolderOnDisk",
      () => {
        const projectServiceSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "apps/server/src/project/ProjectService.ts"),
            "utf8",
          ),
        );
        const deleteBody = extractFunctionBody(
          projectServiceSource,
          /\bconst\s+deleteProject\b[\s\S]*?function\*\s*\([^)]*\)\s*\{/,
        );
        const chiefCheckIdx = deleteBody.indexOf("isChiefWorkspacePath(");
        const diskCheckIdx = deleteBody.indexOf("deleteFolderOnDisk");
        NodeAssert.ok(
          chiefCheckIdx >= 0,
          "ProjectService.deleteProject must explicitly guard Chief workspace via isChiefWorkspacePath()",
        );
        NodeAssert.ok(
          diskCheckIdx >= 0 && chiefCheckIdx < diskCheckIdx,
          "ProjectService.deleteProject must reject Chief workspace BEFORE checking deleteFolderOnDisk",
        );

        const mcpHandlersSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "apps/server/src/mcp/toolkits/project/handlers.ts"),
            "utf8",
          ),
        );
        const deleteBranchIdx = mcpHandlersSource.indexOf('input.action === "delete"');
        NodeAssert.ok(deleteBranchIdx >= 0, "Expected delete branch in MCP project handlers");
        const deleteBranchSlice = mcpHandlersSource.slice(deleteBranchIdx, deleteBranchIdx + 1200);
        NodeAssert.ok(
          deleteBranchSlice.includes("isScratchProject") &&
            deleteBranchSlice.includes("isChiefWorkspacePath"),
          "MCP prismux_project delete handler must block BOTH Scratch and Chief workspace projects",
        );
      },
    );

    NodeTest.it(
      "WorkspaceBoardPage and ScheduledTasksSettings exclude BOTH Chief workspace and Scratch projects",
      () => {
        for (const relPath of [
          "apps/web/src/components/workspaceBoard/WorkspaceBoardPage.tsx",
          "apps/web/src/components/settings/ScheduledTasksSettings.tsx",
        ]) {
          const source = stripCommentsPreservingStrings(
            NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, relPath), "utf8"),
          );
          NodeAssert.ok(
            source.includes("isChiefWorkspaceProject(") && source.includes("isScratchProject("),
            `${relPath} must exclude both Chief workspace and Scratch projects`,
          );
        }
      },
    );

    NodeTest.it(
      "purged dead orphans, dead IPC channels, and obsolete locale orphan keys remain absent",
      () => {
        for (const deletedPath of [
          "apps/web/src/prismux/providers/ProviderCliVersionBadge.tsx",
          "apps/web/src/prismux/providers/ProviderCliVersionBadge.test.tsx",
          "apps/web/src/appearanceContrast.ts",
        ]) {
          NodeAssert.equal(
            NodeFS.existsSync(NodePath.resolve(REPO_ROOT, deletedPath)),
            false,
            `Purged dead orphan "${deletedPath}" must remain deleted`,
          );
        }

        const channelsSource = NodeFS.readFileSync(
          NodePath.resolve(REPO_ROOT, "apps/desktop/src/ipc/channels.ts"),
          "utf8",
        );
        for (const deadChannel of ["PICK_THEME_FILES_CHANNEL", "CHECK_SYSTEM_PERMISSION_CHANNEL"]) {
          NodeAssert.equal(
            channelsSource.includes(deadChannel),
            false,
            `Purged zero-caller IPC channel "${deadChannel}" must remain removed`,
          );
        }

        const translationsDir = NodePath.resolve(REPO_ROOT, "apps/web/src/i18n/translations");
        const enKeys = new Set(
          Object.keys(
            JSON.parse(
              NodeFS.readFileSync(NodePath.join(translationsDir, "en.json"), "utf8"),
            ) as Record<string, unknown>,
          ),
        );
        const localeOrphans: string[] = [];
        for (const file of NodeFS.readdirSync(translationsDir).filter((f) => f.endsWith(".json"))) {
          const data = JSON.parse(
            NodeFS.readFileSync(NodePath.join(translationsDir, file), "utf8"),
          ) as Record<string, unknown>;
          const extras = Object.keys(data).filter((key) => !enKeys.has(key));
          if (extras.length > 0) {
            localeOrphans.push(`${file}: ${extras.length} orphan keys`);
          }
        }
        NodeAssert.deepEqual(
          localeOrphans,
          [],
          `Detected obsolete orphan locale keys not present in en.json:\n${localeOrphans.join("\n")}`,
        );
      },
    );
  });

  NodeTest.describe("Storage single-owner, modularization & anti-bloat ratchet guards", () => {
    NodeTest.it(
      "enforces single-owner SQLite boundaries: apps/daemon must not open statev2.sqlite directly or hand-roll renameSync",
      () => {
        const daemonSrc = NodePath.resolve(REPO_ROOT, "apps/daemon/src");
        const allowedRenameSync = new Set<string>(["apps/daemon/src/utils/atomicWrite.ts"]);
        // Only DaemonStateDb (owned daemon-state.db) and AgentAuxService (read-only external Codex session sqlite)
        // may import node:sqlite directly inside apps/daemon/src.
        const allowedSqliteFiles = new Set<string>([
          "apps/daemon/src/storage/DaemonStateDb.ts",
          "apps/daemon/src/agentAux/AgentAuxService.ts",
        ]);
        const violations: string[] = [];

        for (const file of walkProductionTsFiles(daemonSrc)) {
          const relPath = NodePath.relative(REPO_ROOT, file).replace(/\\/g, "/");
          const stripped = stripCommentsPreservingStrings(NodeFS.readFileSync(file, "utf8"));

          if (!allowedRenameSync.has(relPath) && /\brenameSync\s*\(/.test(stripped)) {
            violations.push(
              `${relPath}: calls raw renameSync() instead of shared apps/daemon/src/utils/atomicWrite.ts`,
            );
          }

          if (!allowedSqliteFiles.has(relPath) && /node:sqlite/.test(stripped)) {
            violations.push(
              `${relPath}: imports node:sqlite directly outside DaemonStateDb.ts (must use @prismux/memory-core, DaemonStateDb, or Server /api/internal/storage/*)`,
            );
          }

          if (/DatabaseSync[\s\S]{0,160}statev2\.sqlite/.test(stripped)) {
            violations.push(
              `${relPath}: attempts to open server-owned statev2.sqlite directly via DatabaseSync`,
            );
          }
        }

        NodeAssert.deepEqual(
          violations,
          [],
          `Detected daemon storage ownership or atomic-write violations:\n${violations.join("\n")}`,
        );
      },
    );

    NodeTest.it(
      "enforces modular facade line-count ratchets so refactored monoliths cannot regress into god files",
      () => {
        const facadeRatchets: ReadonlyArray<{
          readonly relPath: string;
          readonly maxLines: number;
          readonly extensionDir: string;
        }> = [
          {
            relPath: "apps/server/src/orchestration-v2/ProjectionStore.ts",
            maxLines: 400,
            extensionDir: "apps/server/src/orchestration-v2/storage/*",
          },
          {
            relPath: "apps/server/src/orchestration-v2/Orchestrator.ts",
            maxLines: 460,
            extensionDir: "apps/server/src/orchestration-v2/Adapters/orchestrator/*",
          },
          {
            relPath: "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
            maxLines: 450,
            extensionDir: "apps/server/src/orchestration-v2/Adapters/claude/*",
          },
          {
            relPath: "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts",
            maxLines: 450,
            extensionDir: "apps/server/src/orchestration-v2/Adapters/codex/*",
          },
          {
            relPath: "packages/provider-acp/src/server/adapter.ts",
            maxLines: 200,
            extensionDir: "packages/provider-acp/src/server/adapter/*",
          },
          {
            relPath: "packages/provider-opencode/src/server/v2/adapter.ts",
            maxLines: 140,
            extensionDir: "packages/provider-opencode/src/server/v2/*",
          },
          {
            relPath: "packages/provider-pi/src/server/adapter.ts",
            maxLines: 140,
            extensionDir: "packages/provider-pi/src/server/adapter/*",
          },
          {
            relPath: "apps/server/src/vcs/GitVcsDriverCore.ts",
            maxLines: 310,
            extensionDir: "apps/server/src/vcs/gitCore/*",
          },
          {
            relPath: "apps/server/src/git/GitManager.ts",
            maxLines: 270,
            extensionDir: "apps/server/src/git/manager/*",
          },
          {
            relPath: "apps/server/src/terminal/Manager.ts",
            maxLines: 1520,
            extensionDir: "apps/server/src/terminal/Terminal*.ts",
          },
          {
            relPath: "apps/daemon/src/server/DaemonRpcServer.ts",
            maxLines: 2200,
            extensionDir: "apps/daemon/src/server/routes/*",
          },
          {
            relPath: "apps/daemon/src/server/OvernightRoutes.ts",
            maxLines: 1020,
            extensionDir: "apps/daemon/src/server/overnight/*",
          },
          {
            relPath: "apps/daemon/src/server/DaemonBusinessRoutes.ts",
            maxLines: 270,
            extensionDir: "apps/daemon/src/server/business/*",
          },
          {
            relPath: "apps/daemon/src/updater/AppUpdater.ts",
            maxLines: 1490,
            extensionDir: "apps/daemon/src/updater/updater*.ts",
          },
          {
            relPath: "apps/daemon/src/workflows/OvernightFactory.ts",
            maxLines: 1540,
            extensionDir: "apps/daemon/src/workflows/overnight/*",
          },
          {
            relPath: "apps/daemon/src/system/ServiceDiagnosticsService.ts",
            maxLines: 1540,
            extensionDir: "apps/daemon/src/system/*",
          },
          {
            relPath: "apps/web/src/prismux/daemonClient.ts",
            maxLines: 750,
            extensionDir: "apps/web/src/prismux/daemon/*",
          },
          {
            relPath: "apps/web/src/composerDraftStore.ts",
            maxLines: 3100,
            extensionDir: "apps/web/src/composer/*",
          },
          {
            relPath: "apps/web/src/rightPanelStore.ts",
            maxLines: 1800,
            extensionDir: "apps/web/src/rightPanel/*",
          },
          {
            relPath: "apps/web/src/components/Sidebar.tsx",
            maxLines: 1600,
            extensionDir: "apps/web/src/components/sidebar/*",
          },
          {
            relPath: "apps/web/src/components/ChatView.tsx",
            maxLines: 1980,
            extensionDir: "apps/web/src/components/ChatView.*.ts",
          },
          {
            relPath: "apps/web/src/prismux/settings/PrismuxOvernightFactorySettingsPage.tsx",
            maxLines: 490,
            extensionDir: "apps/web/src/prismux/settings/PrismuxOvernightFactory*.{ts,tsx}",
          },
          {
            relPath: "apps/web/src/components/chat/ChatComposer.tsx",
            maxLines: 1700,
            extensionDir: "apps/web/src/components/chat/useComposer*.ts",
          },
          {
            relPath: "apps/web/src/prismux/PrismuxRuntimeProvider.tsx",
            maxLines: 1700,
            extensionDir: "apps/web/src/prismux/runtime*.ts",
          },
        ];

        const violations: string[] = [];
        for (const entry of facadeRatchets) {
          const absPath = NodePath.resolve(REPO_ROOT, entry.relPath);
          const lineCount = NodeFS.readFileSync(absPath, "utf8").split("\n").length;
          if (lineCount > entry.maxLines) {
            violations.push(
              `${entry.relPath} grew to ${lineCount} lines (ratchet max: ${entry.maxLines}); add new logic under ${entry.extensionDir}`,
            );
          }
        }

        NodeAssert.deepEqual(
          violations,
          [],
          `Modular facade ratchet violations:\n${violations.join("\n")}`,
        );
      },
    );

    NodeTest.it(
      "forbids raw sync FS and sync child_process calls across runtime hot-path directories",
      () => {
        const hotPathDirs = [
          "apps/daemon/src/server",
          "apps/daemon/src/workflows",
          "apps/daemon/src/updater",
          "apps/daemon/src/dispatch",
          "apps/server/src/device",
        ] as const;

        // 仅允许既有启动期一次性加载或域外同步兼容包装保留精确上限，禁止任何新增或扩散至其他文件。
        const legacySyncRatchetByFile: ReadonlyMap<string, number> = new Map([
          ["apps/daemon/src/server/overnight/overnightStorage.ts", 5],
          ["apps/daemon/src/updater/AppUpdater.ts", 1],
          ["apps/daemon/src/updater/updaterArchive.ts", 1],
          ["apps/daemon/src/dispatch/ArtifactResultBackdoor.ts", 2],
          ["apps/daemon/src/dispatch/TaskDispatchRouter.ts", 6],
        ]);

        const forbiddenSyncCallRe =
          /\b(?:existsSync|readFileSync|writeFileSync|mkdirSync|rmSync|statSync|lstatSync|readdirSync|renameSync|openSync|readSync|writeSync|realpathSync|unlinkSync|copyFileSync|execSync|execFileSync|spawnSync)\s*\(/g;

        const violations: string[] = [];
        for (const relDir of hotPathDirs) {
          const absDir = NodePath.resolve(REPO_ROOT, relDir);
          if (!NodeFS.existsSync(absDir)) continue;
          for (const file of walkProductionTsFiles(absDir)) {
            const relPath = NodePath.relative(REPO_ROOT, file).replace(/\\/g, "/");
            const stripped = stripCommentsPreservingStrings(NodeFS.readFileSync(file, "utf8"));
            const matches = [...stripped.matchAll(forbiddenSyncCallRe)].map((m) => m[0]);
            const maxAllowed = legacySyncRatchetByFile.get(relPath) ?? 0;
            if (matches.length > maxAllowed) {
              violations.push(
                `${relPath}: found ${matches.length} sync FS/process call(s) (ratchet max ${maxAllowed}): ${[...new Set(matches)].join(", ")}`,
              );
            }
          }
        }

        NodeAssert.deepEqual(
          violations,
          [],
          `Detected forbidden sync FS or execSync/execFileSync/spawnSync calls in runtime hot paths:\n${violations.join("\n")}`,
        );
      },
    );

    NodeTest.it(
      "forbids committing static .sqlite / .sqlite3 / .db binary fixtures into the repository",
      () => {
        const forbiddenExts = new Set([".sqlite", ".sqlite3", ".db"]);
        const skippedDirs = new Set([
          ".git",
          ".work",
          "node_modules",
          "dist",
          "dist-electron",
          "target",
          "prod-resources",
        ]);
        const found: string[] = [];

        const walkForBinaryDb = (dir: string): void => {
          for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
              if (skippedDirs.has(entry.name)) continue;
              walkForBinaryDb(NodePath.join(dir, entry.name));
              continue;
            }
            const ext = NodePath.extname(entry.name).toLowerCase();
            if (forbiddenExts.has(ext)) {
              found.push(
                NodePath.relative(REPO_ROOT, NodePath.join(dir, entry.name)).replace(/\\/g, "/"),
              );
            }
          }
        };

        walkForBinaryDb(REPO_ROOT);
        NodeAssert.deepEqual(
          found,
          [],
          `Static binary SQLite/DB fixtures must be generated dynamically from schema, not committed to repo:\n${found.join("\n")}`,
        );
      },
    );

    NodeTest.it(
      "keeps retired cloud IDB, Tailscale CLI flags removed, and preserves Desktop dev-daemon isolation & Linux basic_text guard",
      () => {
        const dpopSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, "apps/web/src/cloud/dpop.ts"), "utf8"),
        );
        NodeAssert.equal(
          /\bindexedDB\.open\s*\(/.test(dpopSource),
          false,
          "apps/web/src/cloud/dpop.ts must not reopen the retired prismux:cloud-auth IndexedDB",
        );

        const cliConfigSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, "apps/server/src/cli/config.ts"), "utf8"),
        );
        NodeAssert.equal(
          /--tailscale-serve/.test(cliConfigSource),
          false,
          "apps/server/src/cli/config.ts must not reintroduce --tailscale-serve CLI flags",
        );

        const daemonSvcSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "apps/desktop/src/prismux/PrismuxDaemonService.ts"),
            "utf8",
          ),
        );
        NodeAssert.ok(
          daemonSvcSource.includes('"--data-dir"'),
          "PrismuxDaemonService.ts must explicitly pass --data-dir to isolate dev and prod daemon data",
        );

        const safeStorageSource = stripCommentsPreservingStrings(
          NodeFS.readFileSync(
            NodePath.resolve(REPO_ROOT, "apps/desktop/src/electron/ElectronSafeStorage.ts"),
            "utf8",
          ),
        );
        NodeAssert.ok(
          safeStorageSource.includes("canProtectCredentials") &&
            safeStorageSource.includes('"basic_text"'),
          "ElectronSafeStorage.ts must expose canProtectCredentials guarding against Linux basic_text",
        );

        for (const relPath of [
          "apps/desktop/src/app/DesktopConnectionCatalogStore.ts",
          "apps/desktop/src/settings/DesktopSavedEnvironments.ts",
        ]) {
          const source = stripCommentsPreservingStrings(
            NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, relPath), "utf8"),
          );
          NodeAssert.ok(
            source.includes("canProtectCredentials"),
            `${relPath} must guard credential persistence via ElectronSafeStorage.canProtectCredentials()`,
          );
        }
      },
    );
  });
});
