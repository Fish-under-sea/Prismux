import { sourceControlClients } from "@prismux/client-runtime/source-control-clients";
import { PullRequestDetail } from "@prismux/core-contracts";
import * as Schema from "effect/Schema";

export interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key?: (index: number) => string | null;
  readonly length?: number;
}

export interface PullRequestDetailSnapshotRef {
  readonly host?: string | undefined;
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
}

const pullRequestDetailSnapshotKey = (
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
) =>
  reference.host
    ? `prismux.pullRequests.detail:${JSON.stringify([environmentId, reference.projectId, reference.host.toLowerCase(), reference.repository.toLowerCase(), reference.number])}`
    : `prismux.pullRequests.detail:${environmentId}:${reference.projectId}:${reference.repository}#${reference.number}`;

const decodeDetailSnapshot = Schema.decodeUnknownOption(PullRequestDetail);

export function readPullRequestDetailSnapshot(
  storage: SnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
): PullRequestDetail | null {
  try {
    const raw =
      storage?.getItem(pullRequestDetailSnapshotKey(environmentId, reference)) ??
      (reference.host === undefined
        ? null
        : storage?.getItem(
            pullRequestDetailSnapshotKey(environmentId, { ...reference, host: undefined }),
          ));
    if (!raw) return null;
    const decoded = decodeDetailSnapshot(JSON.parse(raw));
    return decoded._tag === "Some"
      ? resolveDisplayedPullRequestDetail({ live: null, cached: decoded.value, reference })
      : null;
  } catch {
    return null;
  }
}

const PULL_REQUEST_DETAIL_SNAPSHOT_KEY_PREFIX = "prismux.pullRequests.detail:";
const PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY = "prismux.pullRequests.recentDetails";
const PULL_REQUEST_DETAIL_SNAPSHOT_LIMIT = 20;

function extractDetailSnapshotEnvironmentId(key: string): string | null {
  if (!key.startsWith(PULL_REQUEST_DETAIL_SNAPSHOT_KEY_PREFIX)) {
    return null;
  }
  const rest = key.slice(PULL_REQUEST_DETAIL_SNAPSHOT_KEY_PREFIX.length);
  if (rest.startsWith("[")) {
    try {
      const parsed = JSON.parse(rest) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string") {
        return parsed[0];
      }
    } catch {
      return null;
    }
  }
  const firstColon = rest.indexOf(":");
  return firstColon > 0 ? rest.slice(0, firstColon) : null;
}

export function clearPullRequestDetailSnapshotsForEnvironment(
  storage: SnapshotStorage | undefined,
  environmentId: string,
): void {
  if (!storage) return;
  try {
    const indexedKeys = readPullRequestDetailSnapshotIndex(storage);
    const allCandidateKeys = new Set<string>(indexedKeys);
    if (typeof storage.key === "function" && typeof storage.length === "number") {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key?.startsWith(PULL_REQUEST_DETAIL_SNAPSHOT_KEY_PREFIX)) {
          allCandidateKeys.add(key);
        }
      }
    }
    const removedKeys = new Set<string>();
    for (const key of allCandidateKeys) {
      if (extractDetailSnapshotEnvironmentId(key) === environmentId) {
        storage.removeItem(key);
        removedKeys.add(key);
      }
    }
    if (removedKeys.size > 0) {
      const remaining = indexedKeys.filter((key) => !removedKeys.has(key));
      if (remaining.length === 0) {
        storage.removeItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY);
      } else {
        storage.setItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY, JSON.stringify(remaining));
      }
    }
  } catch {
    // Ignore storage failures when cleaning up detail snapshots.
  }
}

function readPullRequestDetailSnapshotIndex(storage: SnapshotStorage): string[] {
  try {
    const keys: unknown = JSON.parse(
      storage.getItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY) ?? "[]",
    );
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

export function writePullRequestDetailSnapshot(
  storage: SnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
  detail: PullRequestDetail,
): void {
  if (!storage) return;
  try {
    const key = pullRequestDetailSnapshotKey(environmentId, reference);
    const recent = readPullRequestDetailSnapshotIndex(storage).filter((entry) => entry !== key);
    recent.push(key);
    for (const evicted of recent.splice(0, recent.length - PULL_REQUEST_DETAIL_SNAPSHOT_LIMIT)) {
      storage.removeItem(evicted);
    }
    storage.setItem(PULL_REQUEST_DETAIL_SNAPSHOT_INDEX_KEY, JSON.stringify(recent));
    storage.setItem(key, JSON.stringify(detail));
  } catch {}
}

export function resolveDisplayedPullRequestDetail(input: {
  readonly live: PullRequestDetail | null;
  readonly cached: PullRequestDetail | null;
  readonly reference: PullRequestDetailSnapshotRef;
}): PullRequestDetail | null {
  if (input.live !== null) return input.live;
  if (
    input.cached === null ||
    input.cached.projectId !== input.reference.projectId ||
    input.cached.repository.toLowerCase() !== input.reference.repository.toLowerCase() ||
    input.cached.number !== input.reference.number
  ) {
    return null;
  }
  if (input.reference.host === undefined) return input.cached;
  const link = sourceControlClients.parseChangeRequestUrl(input.cached.url)?.link;
  return link !== undefined && (link.authority ?? link.host) === input.reference.host.toLowerCase()
    ? input.cached
    : null;
}
