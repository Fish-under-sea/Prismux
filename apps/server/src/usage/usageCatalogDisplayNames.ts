// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { UsageProviderKind } from "@prismux/core-contracts";

export interface CatalogDisplayNameLookup {
  readonly get: (provider: UsageProviderKind | string, model: string) => string | undefined;
  readonly size: number;
}

function mapCachedProviderToUsageProvider(
  driver: string | undefined,
  instanceId: string | undefined,
): UsageProviderKind | undefined {
  const normalizedDriver = driver?.trim().toLowerCase() ?? "";
  const normalizedInstance = instanceId?.trim().toLowerCase() ?? "";
  if (normalizedDriver === "codex") return "codex";
  if (normalizedDriver === "claudeagent" || normalizedDriver === "claude") return "claude";
  if (normalizedDriver === "antigravity") return "antigravity";
  if (normalizedDriver === "opencode") return "opencode";
  if (normalizedDriver === "pi") return "pi";
  if (
    normalizedDriver === "acpregistry" &&
    (normalizedInstance === "dsh" ||
      normalizedInstance.includes("deepseek") ||
      normalizedInstance.includes("dsh"))
  ) {
    return "dsh";
  }
  return undefined;
}

function extractSlugVariants(slug: string): ReadonlyArray<string> {
  const trimmed = slug.trim();
  if (trimmed.length === 0) return [];
  const variants = new Set<string>([trimmed, trimmed.toLowerCase()]);
  // DSH ACP model catalogs serialize provider-qualified slugs as JSON 2-tuples, e.g.:
  // `["magpie","group/glm"]` -> also index `group/glm` and `magpie/group/glm`.
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.length >= 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string"
      ) {
        const relay = parsed[0].trim();
        const modelPart = parsed[1].trim();
        if (modelPart.length > 0) {
          variants.add(modelPart);
          variants.add(modelPart.toLowerCase());
          if (relay.length > 0) {
            const combined = `${relay}/${modelPart}`;
            variants.add(combined);
            variants.add(combined.toLowerCase());
          }
        }
      }
    } catch {
      // Non-JSON bracketed slug; keep literal form only.
    }
  }
  return [...variants];
}

/**
 * Parses provider model catalog JSON documents from `<baseDir>/caches/*.json` into a lookup
 * mapping `(provider, rawSlug)` -> human display name (e.g. `("dsh", "group/glm")` ->
 * `"GLM5.4-Max · 付费组"`). Used as a secondary pricing fallback strictly after exact slug /
 * `rateModel` lookups, and frozen onto newly captured ledger records.
 */
export function buildCatalogDisplayNameLookup(
  documents: ReadonlyArray<unknown>,
): CatalogDisplayNameLookup {
  const scoped = new Map<string, string>();
  const unscoped = new Map<string, string>();

  for (const doc of documents) {
    if (typeof doc !== "object" || doc === null) continue;
    const record = doc as {
      readonly driver?: unknown;
      readonly instanceId?: unknown;
      readonly models?: unknown;
    };
    if (!Array.isArray(record.models)) continue;
    const driver = typeof record.driver === "string" ? record.driver : undefined;
    const instanceId = typeof record.instanceId === "string" ? record.instanceId : undefined;
    const usageProvider = mapCachedProviderToUsageProvider(driver, instanceId);

    for (const entry of record.models) {
      if (typeof entry !== "object" || entry === null) continue;
      const modelEntry = entry as { readonly slug?: unknown; readonly name?: unknown };
      if (typeof modelEntry.slug !== "string" || typeof modelEntry.name !== "string") continue;
      const displayName = modelEntry.name.trim();
      if (displayName.length === 0) continue;

      for (const variant of extractSlugVariants(modelEntry.slug)) {
        if (usageProvider !== undefined) {
          const scopedKey = `${usageProvider}\0${variant}`;
          if (!scoped.has(scopedKey)) {
            scoped.set(scopedKey, displayName);
          }
        }
        if (instanceId !== undefined && instanceId.trim().length > 0) {
          const instKey = `${instanceId.trim().toLowerCase()}\0${variant}`;
          if (!scoped.has(instKey)) {
            scoped.set(instKey, displayName);
          }
        }
        if (!unscoped.has(variant)) {
          unscoped.set(variant, displayName);
        }
      }
    }
  }

  return {
    size: scoped.size,
    get: (provider, model) => {
      const trimmed = model.trim();
      if (trimmed.length === 0) return undefined;
      const lower = trimmed.toLowerCase();
      const normProvider = String(provider).trim().toLowerCase();
      return (
        scoped.get(`${normProvider}\0${trimmed}`) ??
        scoped.get(`${normProvider}\0${lower}`) ??
        unscoped.get(trimmed) ??
        unscoped.get(lower)
      );
    },
  };
}

export async function loadCatalogDisplayNamesFromDir(
  cacheDir: string,
): Promise<CatalogDisplayNameLookup> {
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(cacheDir);
  } catch {
    return buildCatalogDisplayNameLookup([]);
  }

  const docs: Array<unknown> = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const filePath = NodePath.join(cacheDir, name);
    try {
      const raw = await NodeFSP.readFile(filePath, "utf8");
      if (raw.length === 0) continue;
      docs.push(JSON.parse(raw));
    } catch {
      // Ignore unreadable or non-catalog JSON files in the cache dir.
    }
  }
  return buildCatalogDisplayNameLookup(docs);
}
