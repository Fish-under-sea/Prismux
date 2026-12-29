import { normalizeAppearanceConfig, type AppearanceConfig } from "@prismux/appearance";
import type { WallpaperSettingsState } from "@prismux/wallpaper";

const MAX_DIFF_DEPTH = 3;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 归一化会重建嵌套对象。仅发布实际改变的分区，保留其余订阅者的快照引用。 */
export function shareAppearanceSections(
  previous: AppearanceConfig,
  normalized: AppearanceConfig,
): AppearanceConfig {
  if (previous === normalized) return previous;
  const shared = { ...normalized };
  let changed = false;
  for (const key of Object.keys(normalized) as Array<keyof AppearanceConfig>) {
    if (valuesEqual(previous[key], normalized[key])) {
      if (previous[key] !== normalized[key]) Object.assign(shared, { [key]: previous[key] });
    } else {
      changed = true;
    }
  }
  return changed || Object.keys(previous).length !== Object.keys(shared).length ? shared : previous;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => valuesEqual(item, right[index]))
    );
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && valuesEqual(left[key], right[key]));
  }
  return false;
}

export function collectDirtyFieldPaths(
  previous: unknown,
  next: unknown,
  prefix = "",
  depth = 0,
): string[] {
  if (Object.is(previous, next)) {
    return [];
  }
  if (!isPlainRecord(previous) || !isPlainRecord(next) || depth >= MAX_DIFF_DEPTH) {
    return prefix.length > 0 ? [prefix] : [];
  }
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  const dirty: string[] = [];
  for (const key of keys) {
    const path = prefix.length > 0 ? `${prefix}.${key}` : key;
    const prevValue = previous[key];
    const nextValue = next[key];
    if (valuesEqual(prevValue, nextValue)) {
      continue;
    }
    if (isPlainRecord(prevValue) && isPlainRecord(nextValue) && depth + 1 < MAX_DIFF_DEPTH) {
      dirty.push(...collectDirtyFieldPaths(prevValue, nextValue, path, depth + 1));
    } else {
      dirty.push(path);
    }
  }
  return dirty;
}

function cloneRecord(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(cloneRecord);
  }
  if (isPlainRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = cloneRecord(entry);
    }
    return copy;
  }
  return value;
}

function readPath(
  source: Record<string, unknown>,
  segments: readonly string[],
): {
  readonly found: boolean;
  readonly value: unknown;
} {
  let cursor: unknown = source;
  for (const segment of segments) {
    if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, segment)) {
      return { found: false, value: undefined };
    }
    cursor = cursor[segment];
  }
  return { found: true, value: cursor };
}

function writePath(
  target: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
): void {
  let cursor: Record<string, unknown> = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const existing = cursor[segment];
    if (!isPlainRecord(existing)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  const leaf = segments.at(-1);
  if (leaf !== undefined) {
    cursor[leaf] = cloneRecord(value);
  }
}

function deletePath(target: Record<string, unknown>, segments: readonly string[]): void {
  let cursor: Record<string, unknown> = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const existing = cursor[segment];
    if (!isPlainRecord(existing)) {
      return;
    }
    cursor = existing;
  }
  const leaf = segments.at(-1);
  if (leaf !== undefined) {
    delete cursor[leaf];
  }
}

export function mergeHydratedAppearanceConfig(
  remote: AppearanceConfig,
  local: AppearanceConfig,
  dirtyPaths: ReadonlySet<string>,
): AppearanceConfig {
  if (dirtyPaths.size === 0) {
    return remote;
  }
  const merged = cloneRecord(remote) as Record<string, unknown>;
  const localRecord = local as unknown as Record<string, unknown>;
  for (const path of dirtyPaths) {
    const segments = path.split(".").filter((segment) => segment.length > 0);
    if (segments.length === 0) continue;
    const localValue = readPath(localRecord, segments);
    if (localValue.found) {
      writePath(merged, segments, localValue.value);
    } else {
      deletePath(merged, segments);
    }
  }
  return normalizeAppearanceConfig(merged as unknown as AppearanceConfig, remote);
}

export function mergeHydratedWallpaperPatch(
  remotePatch: Partial<WallpaperSettingsState> | null,
  localSettings: WallpaperSettingsState,
  dirtyPaths: ReadonlySet<string>,
): Partial<WallpaperSettingsState> {
  if (!remotePatch) {
    return {};
  }
  if (dirtyPaths.size === 0) {
    return remotePatch;
  }
  const next = cloneRecord(remotePatch) as Record<string, unknown>;
  const localRecord = localSettings as unknown as Record<string, unknown>;
  for (const path of dirtyPaths) {
    const segments = path.split(".").filter((segment) => segment.length > 0);
    if (segments.length === 0) continue;
    if (segments.length === 1) {
      delete next[segments[0]!];
      continue;
    }
    const topKey = segments[0]!;
    if (!Object.hasOwn(next, topKey)) {
      continue;
    }
    const localValue = readPath(localRecord, segments);
    if (localValue.found) {
      writePath(next, segments, localValue.value);
    } else {
      deletePath(next, segments);
    }
  }
  return next as Partial<WallpaperSettingsState>;
}
