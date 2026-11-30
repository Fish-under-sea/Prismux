import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..", "..");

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

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // String / template literals
    if (ch === "'" || ch === '"' || ch === "`") {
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
  return out;
}

/**
 * Extracts relative static module specifiers (`./...`, `../...`) from TypeScript source.
 * When `includeTypeOnly` is false, ignores `import type`, `export type`, and named
 * import/export clauses whose specifiers are all `type`-only.
 */
function extractRelativeImports(
  source: string,
  options: { readonly includeTypeOnly?: boolean } = {}
): string[] {
  const includeTypeOnly = options.includeTypeOnly === true;
  const clean = stripCommentsPreservingStrings(source);
  const specifiers: string[] = [];

  // 1. Static `import ... from "./..."` and `export ... from "./..."`
  //    Clause intentionally excludes `;`, quotes, and nested statement terminators to avoid cross-statement bleed.
  const fromClauseRe =
    /(?:^|[;\n])\s*(import|export)\s+([^;'"`]*?)\s+from\s*["'](\.[^"']+)["']/g;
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
    specifiers.push(spec);
  }

  // 2. Side-effect static imports: `import "./side-effect.js";`
  const sideEffectRe = /(?:^|[;\n])\s*import\s*["'](\.[^"']+)["']/g;
  while ((match = sideEffectRe.exec(clean)) !== null) {
    specifiers.push(match[1]!);
  }

  return specifiers;
}

function walkProductionTsFiles(rootDir: string, acc: string[] = []): string[] {
  for (const entry of NodeFS.readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = NodePath.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "__tests__" ||
        entry.name === "dist" ||
        entry.name === "node_modules"
      ) {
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
  knownFiles: ReadonlySet<string>
): string | undefined {
  const withoutExt = specifier.replace(/\.(?:js|mjs|cjs|ts|tsx)$/i, "");
  const base = NodePath.resolve(NodePath.dirname(fromFile), withoutExt);
  const candidates = [
    `${base}.ts`,
    `${base}.tsx`,
    NodePath.join(base, "index.ts"),
    NodePath.join(base, "index.tsx"),
    NodePath.resolve(NodePath.dirname(fromFile), specifier)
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
  options: { readonly includeTypeOnly?: boolean } = {}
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
    cycle.map((file) => NodePath.relative(rootDir, file).replace(/\\/g, "/"))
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
    `Expected declaration matching ${String(declarationPattern)} to exist`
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
      NodeAssert.deepEqual(extractRelativeImports(b, { includeTypeOnly: true }), ["./a.js", "./a.js"]);

      const cyclicGraph = new Map<string, string[]>([
        ["a.ts", ["b.ts"]],
        ["b.ts", ["c.ts"]],
        ["c.ts", ["a.ts"]],
        ["leaf.ts", []]
      ]);
      NodeAssert.deepEqual(findDirectedCycles(cyclicGraph), [["a.ts", "b.ts", "c.ts"]]);

      const acyclicGraph = new Map<string, string[]>([
        ["a.ts", ["b.ts"]],
        ["b.ts", ["leaf.ts"]],
        ["leaf.ts", []]
      ]);
      NodeAssert.deepEqual(findDirectedCycles(acyclicGraph), []);

      // Regex literal containing quotes must not swallow subsequent block comments.
      const withRegexAndComment = `const re = /^[^"]+$/i;\n/* execFileSync("reg.exe") */\nexport const ok = 1;\n`;
      const stripped = stripCommentsPreservingStrings(withRegexAndComment);
      NodeAssert.equal(stripped.includes("execFileSync"), false);
    });
  });

  NodeTest.describe("Zero runtime circular dependency guards", () => {
    const zeroRuntimeCycleRoots = [
      "apps/daemon/src",
      "packages/memory-core/src",
      "packages/prismux-appearance/src",
      "packages/prismux-wallpaper/src",
      "packages/cordis-kernel/src",
      "packages/sync-vault/src",
      "apps/server/src/usage"
    ] as const;

    for (const relDir of zeroRuntimeCycleRoots) {
      NodeTest.it(`${relDir} has 0 runtime circular dependencies`, () => {
        const cycles = scanDirectoryCycles(relDir, { includeTypeOnly: false });
        NodeAssert.deepEqual(
          cycles,
          [],
          `Runtime circular dependencies detected in ${relDir}: ${JSON.stringify(cycles)}`
        );
      });
    }

    const zeroAllImportCycleSubmodules = [
      "apps/daemon/src/system",
      "apps/daemon/src/agentAux",
      "apps/server/src/usage"
    ] as const;

    for (const relDir of zeroAllImportCycleSubmodules) {
      NodeTest.it(`${relDir} has 0 module cycles (including type imports)`, () => {
        const cycles = scanDirectoryCycles(relDir, { includeTypeOnly: true });
        NodeAssert.deepEqual(
          cycles,
          [],
          `Module cycles detected in ${relDir}: ${JSON.stringify(cycles)}`
        );
      });
    }
  });

  NodeTest.describe("Hot-path sync blocking prevention guards", () => {
    NodeTest.it("ServiceDiagnosticsService.ts and CliBinaryDiscovery.ts contain no synchronous execFileSync('reg.exe')", () => {
      for (const relPath of [
        "apps/daemon/src/system/ServiceDiagnosticsService.ts",
        "apps/daemon/src/system/CliBinaryDiscovery.ts"
      ]) {
        const source = stripCommentsPreservingStrings(
          NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, relPath), "utf8")
        );
        NodeAssert.equal(
          /\bexecFileSync\s*\(\s*["']reg(?:\.exe)?["']/i.test(source),
          false,
          `${relPath} must not call synchronous execFileSync("reg.exe")`
        );
        NodeAssert.equal(
          /\bexecFileSync\b/.test(source),
          false,
          `${relPath} must not import or call execFileSync`
        );
      }
    });

    NodeTest.it("dshSessionUsage.ts hot paths (discoverDescendantChildLogs & scanDshUsageFiles) forbid sync FS and sync Zstd", () => {
      const source = NodeFS.readFileSync(
        NodePath.resolve(REPO_ROOT, "packages/provider-acp-registry/src/server/dshSessionUsage.ts"),
        "utf8"
      );

      const discoverBody = extractFunctionBody(
        source,
        /\bconst\s+discoverDescendantChildLogs\s*=\s*async\b[\s\S]*?=>\s*\{/
      );
      const scanBody = extractFunctionBody(
        source,
        /\bexport\s+async\s+function\s+scanDshUsageFiles\b[\s\S]*?\)\s*:\s*Promise<[^>]+>\s*\{/
      );

      const forbiddenSyncTokens = [
        "zstdDecompressSync",
        "readdirSync",
        "readFileSync",
        "statSync",
        "decompressZstdFrameSafe(",
        "readDshSessionFileSync(",
        "findBestSessionFileInDir("
      ] as const;

      for (const token of forbiddenSyncTokens) {
        NodeAssert.equal(
          discoverBody.includes(token),
          false,
          `discoverDescendantChildLogs must not regress to synchronous call "${token}"`
        );
        NodeAssert.equal(
          scanBody.includes(token),
          false,
          `scanDshUsageFiles must not regress to synchronous call "${token}"`
        );
      }

      // Ensure scanDshUsageFiles reuses stat from findBestSessionFileInDirAsync instead of double-statting.
      NodeAssert.equal(
        /\bNodeFSP\.stat\s*\(/.test(scanBody),
        false,
        "scanDshUsageFiles must reuse stat returned by findBestSessionFileInDirAsync without redundant NodeFSP.stat()"
      );
    });

    NodeTest.it("WallpaperMediaService.ts HTTP serving path contains no synchronous FS calls", () => {
      const source = stripCommentsPreservingStrings(
        NodeFS.readFileSync(
          NodePath.resolve(REPO_ROOT, "apps/daemon/src/wallpapers/WallpaperMediaService.ts"),
          "utf8"
        )
      );
      for (const forbidden of [
        "realpathSync",
        "statSync",
        "lstatSync",
        "readFileSync",
        "readdirSync",
        "existsSync",
        "openSync",
        "readSync"
      ] as const) {
        NodeAssert.equal(
          new RegExp(`\\b${forbidden}\\b`).test(source),
          false,
          `WallpaperMediaService.ts must not call synchronous "${forbidden}"`
        );
      }
    });
  });

  NodeTest.describe("Dead rule removal & SSOT non-regression guards", () => {
    NodeTest.it("oxlint-plugin-prismux keeps retired mobile/Hermes rules deleted", () => {
      const retiredRules = [
        "no-hermes-unsupported-apis",
        "no-mobile-uniwind-theme-escape-hatches",
        "no-mobile-pull-request-glyph-literals"
      ] as const;
      const indexSource = NodeFS.readFileSync(
        NodePath.resolve(REPO_ROOT, "oxlint-plugin-prismux/index.ts"),
        "utf8"
      );

      for (const ruleName of retiredRules) {
        NodeAssert.equal(
          indexSource.includes(ruleName),
          false,
          `Retired rule "${ruleName}" must remain absent from oxlint-plugin-prismux/index.ts`
        );
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.resolve(REPO_ROOT, `oxlint-plugin-prismux/rules/${ruleName}.ts`)),
          false,
          `Retired rule source "${ruleName}.ts" must remain deleted`
        );
        NodeAssert.equal(
          NodeFS.existsSync(NodePath.resolve(REPO_ROOT, `oxlint-plugin-prismux/rules/${ruleName}.test.ts`)),
          false,
          `Retired rule test "${ruleName}.test.ts" must remain deleted`
        );
      }
    });

    NodeTest.it("packages/memory-core/src/obsidianImport.ts consumes Obsidian directory constants from ObsidianImporter.ts (SSOT)", () => {
      const obsidianImportSource = stripCommentsPreservingStrings(
        NodeFS.readFileSync(NodePath.resolve(REPO_ROOT, "packages/memory-core/src/obsidianImport.ts"), "utf8")
      );
      NodeAssert.equal(
        /\bconst\s+IGNORED_DIRECTORY_NAMES\b/.test(obsidianImportSource),
        false,
        "obsidianImport.ts must not duplicate IGNORED_DIRECTORY_NAMES"
      );
      NodeAssert.equal(
        /\bconst\s+PRIVATE_TOP_DIRECTORIES\b/.test(obsidianImportSource),
        false,
        "obsidianImport.ts must not duplicate PRIVATE_TOP_DIRECTORIES"
      );
      NodeAssert.equal(
        /\basync\s+function\s+collectMarkdownFiles\b/.test(obsidianImportSource),
        false,
        "obsidianImport.ts must not duplicate collectMarkdownFiles"
      );
    });
  });
});
