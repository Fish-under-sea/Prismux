import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import {
  MEMORY_KINDS,
  isValidMemoryNamespace,
  type MemoryKind,
  type MemoryNamespace,
  type ObsidianImportRequest,
  type ObsidianImportResult
} from "@prismux/protocol";
import type { MemoryStore, ObsidianVaultImporter } from "./types.js";

/** Single source of truth for directory names ignored while scanning Obsidian vaults. */
export const OBSIDIAN_IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ".obsidian",
  ".trash",
  ".git",
  "node_modules",
  ".smart-env",
  ".stversions"
]);

/** Single source of truth for top-level Obsidian vault folders mapped to `private/chief`. */
export const OBSIDIAN_PRIVATE_TOP_DIRECTORIES: ReadonlySet<string> = new Set([
  "daily",
  "journal",
  "inbox",
  "private"
]);

export interface ScannedObsidianVaultFile {
  readonly absPath: string;
  readonly posixRelPath: string;
}

export interface ObsidianImporterOptions {
  defaultKind?: MemoryKind;
  defaultImportance?: number;
}

export interface ParsedWikiLink {
  raw: string;
  target: string;
  alias?: string;
}

export interface ParsedObsidianFrontmatter {
  title?: string;
  kind?: string;
  importance?: number;
  rawImportance?: string;
  namespace?: string;
  tags: string[];
}

export interface ParsedObsidianNote {
  frontmatter: ParsedObsidianFrontmatter;
  body: string;
  title: string;
  wikiLinks: ParsedWikiLink[];
  hasFrontmatter: boolean;
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function stripInlineComment(value: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && value[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function parseInlineYamlArray(rawValue: string): string[] {
  const inner = rawValue.slice(1, -1).trim();
  if (inner.length === 0) {
    return [];
  }
  const items: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle && inner[i - 1] !== "\\") {
      inDouble = !inDouble;
      current += ch;
    } else if (ch === "," && !inSingle && !inDouble) {
      const cleaned = stripOptionalQuotes(current).replace(/^#/, "").trim();
      if (cleaned.length > 0) {
        items.push(cleaned);
      }
      current = "";
    } else {
      current += ch;
    }
  }

  const tail = stripOptionalQuotes(current).replace(/^#/, "").trim();
  if (tail.length > 0) {
    items.push(tail);
  }
  return items;
}

function parseFrontmatterLines(lines: string[]): ParsedObsidianFrontmatter {
  const fm: ParsedObsidianFrontmatter = { tags: [] };
  let activeListKey: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    if (activeListKey !== null) {
      const listMatch = /^-\s+(.+)$/.exec(trimmed);
      if (listMatch) {
        const item = stripOptionalQuotes(stripInlineComment(listMatch[1]!))
          .replace(/^#/, "")
          .trim();
        if (activeListKey === "tags" && item.length > 0) {
          fm.tags.push(item);
        }
        continue;
      }
      if (!/^\s/.test(rawLine)) {
        activeListKey = null;
      }
    }

    const kvMatch = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
    if (!kvMatch) {
      continue;
    }

    const key = kvMatch[1]!.toLowerCase();
    const rawRest = stripInlineComment(kvMatch[2]!);

    if (rawRest.length === 0) {
      activeListKey = key;
      continue;
    }
    activeListKey = null;

    if (key === "tags" || key === "tag") {
      if (rawRest.startsWith("[") && rawRest.endsWith("]")) {
        fm.tags.push(...parseInlineYamlArray(rawRest));
      } else {
        const singleTags = rawRest
          .split(/[,\s]+/)
          .map((t) => stripOptionalQuotes(t).replace(/^#/, "").trim())
          .filter((t) => t.length > 0);
        fm.tags.push(...singleTags);
      }
      continue;
    }

    const scalar = stripOptionalQuotes(rawRest);
    switch (key) {
      case "title":
        if (scalar.length > 0) {
          fm.title = scalar;
        }
        break;
      case "kind":
        if (scalar.length > 0) {
          fm.kind = scalar;
        }
        break;
      case "namespace":
        if (scalar.length > 0) {
          fm.namespace = scalar;
        }
        break;
      case "importance": {
        fm.rawImportance = scalar;
        const parsed = Number(scalar);
        if (Number.isFinite(parsed)) {
          fm.importance = parsed;
        }
        break;
      }
      default:
        break;
    }
  }

  fm.tags = [...new Set(fm.tags)];
  return fm;
}

export function extractWikiLinks(markdownBody: string): ParsedWikiLink[] {
  const links: ParsedWikiLink[] = [];
  const regex = /!?\[\[([^\[\]\r\n]+?)\]\]/g;
  for (const match of markdownBody.matchAll(regex)) {
    const inner = match[1]!.trim();
    if (inner.length === 0) {
      continue;
    }
    const pipeIdx = inner.indexOf("|");
    if (pipeIdx >= 0) {
      const target = inner.slice(0, pipeIdx).trim();
      const alias = inner.slice(pipeIdx + 1).trim();
      if (target.length > 0) {
        links.push({
          raw: match[0],
          target,
          ...(alias.length > 0 ? { alias } : {})
        });
      }
    } else {
      links.push({
        raw: match[0],
        target: inner
      });
    }
  }
  return links;
}

/**
 * Zero-dependency Obsidian Markdown parser extracting YAML frontmatter and `[[wikilink]]` references.
 */
export function parseObsidianMarkdown(
  rawMarkdown: string,
  fallbackTitle: string
): ParsedObsidianNote {
  const normalized = rawMarkdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  let frontmatter: ParsedObsidianFrontmatter = { tags: [] };
  let body = normalized;
  let hasFrontmatter = false;

  if (lines[0]?.trim() === "---") {
    let closeIndex = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const marker = lines[i]!.trim();
      if (marker === "---" || marker === "...") {
        closeIndex = i;
        break;
      }
    }
    if (closeIndex > 0) {
      hasFrontmatter = true;
      frontmatter = parseFrontmatterLines(lines.slice(1, closeIndex));
      body = lines.slice(closeIndex + 1).join("\n");
    }
  }

  const trimmedBody = body.trim();
  const h1Match = /^#\s+(.+?)\s*#*$/m.exec(trimmedBody);
  const title = frontmatter.title ?? h1Match?.[1]?.trim() ?? fallbackTitle;
  const wikiLinks = extractWikiLinks(trimmedBody);

  return {
    frontmatter,
    body: trimmedBody,
    title,
    wikiLinks,
    hasFrontmatter
  };
}

export function normalizeObsidianWorkspaceFolder(folderName: string): string {
  const slug = folderName
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "default";
}

export function resolveObsidianNoteNamespace(
  posixRelPath: string,
  targetNamespace: MemoryNamespace | undefined,
  frontmatterNamespace: string | undefined,
  warnings: string[]
): MemoryNamespace {
  if (targetNamespace !== undefined) {
    return targetNamespace;
  }

  if (frontmatterNamespace !== undefined) {
    if (isValidMemoryNamespace(frontmatterNamespace)) {
      return frontmatterNamespace;
    }
    warnings.push(
      `Ignored invalid frontmatter namespace "${frontmatterNamespace}" in ${posixRelPath}.`
    );
  }

  const segments = posixRelPath.split("/").filter((s) => s.length > 0);
  if (segments.length <= 1) {
    return "private/chief";
  }

  const topDir = segments[0]!;
  if (OBSIDIAN_PRIVATE_TOP_DIRECTORIES.has(topDir.toLowerCase())) {
    return "private/chief";
  }

  return `workspace/${normalizeObsidianWorkspaceFolder(topDir)}`;
}

export const DEFAULT_OBSIDIAN_MAX_DEPTH = 16;
export const DEFAULT_OBSIDIAN_MAX_FILES = 10_000;
export const DEFAULT_OBSIDIAN_MAX_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB

export interface CollectObsidianFilesOptions {
  ignoredDirectoryNames?: ReadonlySet<string>;
  maxDepth?: number;
  maxFiles?: number;
  warnings?: string[];
}

export function stripMarkdownExtension(fileName: string): string {
  return fileName.replace(/\.md$/i, "");
}

async function walkObsidianMarkdownFiles(
  rootDir: string,
  relDir: string,
  depth: number,
  results: ScannedObsidianVaultFile[],
  ignoredDirectoryNames: ReadonlySet<string>,
  maxDepth: number,
  maxFiles: number,
  warnings?: string[]
): Promise<void> {
  if (results.length >= maxFiles) {
    return;
  }
  const currentDir = relDir.length > 0 ? join(rootDir, ...relDir.split("/")) : rootDir;
  const dirEntries = await readdir(currentDir, { withFileTypes: true });
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of dirEntries) {
    if (results.length >= maxFiles) {
      warnings?.push(
        `Reached maximum scanned Markdown file limit (${maxFiles}); remaining files skipped.`
      );
      return;
    }
    const childRel = relDir.length > 0 ? posix.join(relDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (ignoredDirectoryNames.has(entry.name.toLowerCase())) {
        continue;
      }
      if (depth >= maxDepth) {
        warnings?.push(
          `Skipped directory "${childRel}" exceeding max nesting depth (${maxDepth}).`
        );
        continue;
      }
      await walkObsidianMarkdownFiles(
        rootDir,
        childRel,
        depth + 1,
        results,
        ignoredDirectoryNames,
        maxDepth,
        maxFiles,
        warnings
      );
      continue;
    }

    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      results.push({
        absPath: join(currentDir, entry.name),
        posixRelPath: childRel
      });
    }
  }
}

/**
 * Recursively collects all `.md` files under an Obsidian vault root in deterministic
 * `posixRelPath` order, skipping directories in `OBSIDIAN_IGNORED_DIRECTORY_NAMES`
 * and enforcing safe nesting depth & file count ceilings.
 */
export async function collectObsidianMarkdownFiles(
  rootDir: string,
  ignoredOrOptions:
    | ReadonlySet<string>
    | CollectObsidianFilesOptions = OBSIDIAN_IGNORED_DIRECTORY_NAMES
): Promise<ScannedObsidianVaultFile[]> {
  const isSet = ignoredOrOptions instanceof Set || typeof (ignoredOrOptions as ReadonlySet<string>).has === "function";
  const opts: CollectObsidianFilesOptions = isSet
    ? { ignoredDirectoryNames: ignoredOrOptions as ReadonlySet<string> }
    : (ignoredOrOptions as CollectObsidianFilesOptions);
  const ignoredDirectoryNames =
    opts.ignoredDirectoryNames ?? OBSIDIAN_IGNORED_DIRECTORY_NAMES;
  const maxDepth = Math.max(1, Math.trunc(opts.maxDepth ?? DEFAULT_OBSIDIAN_MAX_DEPTH));
  const maxFiles = Math.max(1, Math.trunc(opts.maxFiles ?? DEFAULT_OBSIDIAN_MAX_FILES));

  const results: ScannedObsidianVaultFile[] = [];
  await walkObsidianMarkdownFiles(
    rootDir,
    "",
    0,
    results,
    ignoredDirectoryNames,
    maxDepth,
    maxFiles,
    opts.warnings
  );
  results.sort((a, b) => a.posixRelPath.localeCompare(b.posixRelPath));
  return results;
}

/**
 * Zero-client Obsidian Vault importer that scans `.md` notes, parses YAML
 * frontmatter and `[[wikilink]]` syntax, maps folder paths to Prismux namespaces,
 * and performs idempotent upserts keyed by `obsidian:<posixRelPath>`.
 */
export class ObsidianVaultImporterImpl implements ObsidianVaultImporter {
  private readonly store: MemoryStore;
  private readonly machineId: string;
  private readonly defaultKind: MemoryKind;
  private readonly defaultImportance: number;

  constructor(
    store: MemoryStore,
    machineId: string,
    options?: ObsidianImporterOptions
  ) {
    this.store = store;
    this.machineId = machineId;
    this.defaultKind = options?.defaultKind ?? "fact";
    this.defaultImportance = options?.defaultImportance ?? 0.5;
  }

  async importVault(request: ObsidianImportRequest): Promise<ObsidianImportResult> {
    if (
      request.targetNamespace !== undefined &&
      !isValidMemoryNamespace(request.targetNamespace)
    ) {
      throw new Error(`Invalid targetNamespace: "${request.targetNamespace}"`);
    }

    const vaultStats = await stat(request.vaultPath);
    if (!vaultStats.isDirectory()) {
      throw new Error(`Obsidian vaultPath is not a directory: "${request.vaultPath}"`);
    }

    const warnings: string[] = [];
    const files = await collectObsidianMarkdownFiles(request.vaultPath, { warnings });

    let scannedFiles = 0;
    let importedEntries = 0;
    let skippedFiles = 0;

    // Read files with bounded concurrency (8) + size guard before touching SQLite.
    const READ_CONCURRENCY = 8;
    const rawContents: Array<{ ok: true; content: string } | { ok: false; warning: string }> =
      new Array(files.length);
    let readCursor = 0;
    const readWorker = async (): Promise<void> => {
      while (readCursor < files.length) {
        const idx = readCursor++;
        const file = files[idx]!;
        try {
          const st = await stat(file.absPath);
          if (st.size > DEFAULT_OBSIDIAN_MAX_FILE_BYTES) {
            rawContents[idx] = {
              ok: false,
              warning: `Skipped oversized note (${st.size} bytes > ${DEFAULT_OBSIDIAN_MAX_FILE_BYTES}): ${file.posixRelPath}`
            };
            continue;
          }
          const content = await readFile(file.absPath, "utf8");
          rawContents[idx] = { ok: true, content };
        } catch (error) {
          rawContents[idx] = {
            ok: false,
            warning: `Failed to read ${file.posixRelPath}: ${
              error instanceof Error ? error.message : String(error)
            }`
          };
        }
      }
    };
    const workerCount = Math.min(READ_CONCURRENCY, Math.max(1, files.length));
    await Promise.all(Array.from({ length: workerCount }, () => readWorker()));

    const pendingUpserts: Array<{
      input: {
        namespace: MemoryNamespace;
        kind: MemoryKind;
        title: string;
        content: string;
        sourceRef: string;
        importance: number;
        machineId: string;
      };
    }> = [];

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!;
      const readRes = rawContents[i]!;
      scannedFiles += 1;

      if (!readRes.ok) {
        skippedFiles += 1;
        warnings.push(readRes.warning);
        continue;
      }

      const fileStem = stripMarkdownExtension(basename(file.posixRelPath));
      const parsed = parseObsidianMarkdown(readRes.content, fileStem);

      if (
        parsed.body.length === 0 &&
        !parsed.hasFrontmatter &&
        parsed.frontmatter.tags.length === 0
      ) {
        skippedFiles += 1;
        warnings.push(`Skipped empty note: ${file.posixRelPath}`);
        continue;
      }

      let kind: MemoryKind = this.defaultKind;
      if (parsed.frontmatter.kind !== undefined) {
        if (MEMORY_KINDS.includes(parsed.frontmatter.kind as MemoryKind)) {
          kind = parsed.frontmatter.kind as MemoryKind;
        } else {
          warnings.push(
            `Unknown frontmatter kind "${parsed.frontmatter.kind}" in ${file.posixRelPath}; defaulted to "${this.defaultKind}".`
          );
        }
      }

      let importance = this.defaultImportance;
      if (parsed.frontmatter.rawImportance !== undefined) {
        if (parsed.frontmatter.importance !== undefined) {
          importance = Math.max(0, Math.min(1, parsed.frontmatter.importance));
        } else {
          warnings.push(
            `Invalid frontmatter importance "${parsed.frontmatter.rawImportance}" in ${file.posixRelPath}; defaulted to ${this.defaultImportance}.`
          );
        }
      }

      const namespace = resolveObsidianNoteNamespace(
        file.posixRelPath,
        request.targetNamespace,
        parsed.frontmatter.namespace,
        warnings
      );

      const contentParts: string[] = [];
      if (parsed.body.length > 0) {
        contentParts.push(parsed.body);
      } else {
        contentParts.push(parsed.title);
      }

      if (parsed.frontmatter.tags.length > 0) {
        contentParts.push(`[Tags: ${parsed.frontmatter.tags.join(", ")}]`);
      }

      if (parsed.wikiLinks.length > 0) {
        const formattedLinks = parsed.wikiLinks.map((link) =>
          link.alias ? `${link.target} (${link.alias})` : link.target
        );
        contentParts.push(`[WikiLinks: ${formattedLinks.join(", ")}]`);
      }

      const content = contentParts.join("\n\n");
      const sourceRef = `obsidian:${file.posixRelPath}`;

      if (request.dryRun) {
        continue;
      }

      pendingUpserts.push({
        input: {
          namespace,
          kind,
          title: parsed.title,
          content,
          sourceRef,
          importance,
          machineId: this.machineId
        }
      });
    }

    if (!request.dryRun && pendingUpserts.length > 0) {
      const maybeBatchStore = this.store as MemoryStore & {
        upsertBatch?: (
          items: ReadonlyArray<{ input: typeof pendingUpserts[number]["input"] }>
        ) => Promise<unknown[]>;
      };
      if (typeof maybeBatchStore.upsertBatch === "function") {
        const inserted = await maybeBatchStore.upsertBatch(pendingUpserts);
        importedEntries = inserted.length;
      } else {
        for (const item of pendingUpserts) {
          await this.store.upsert(item.input);
          importedEntries += 1;
        }
      }
    }

    return {
      scannedFiles,
      importedEntries,
      skippedFiles,
      warnings
    };
  }
}
