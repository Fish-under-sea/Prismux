import { isChiefWorkspacePath } from "../chief/chiefWorkspace.ts";

export const MEMORY_KINDS = [
  "fact",
  "preference",
  "episodic",
  "handoff_note",
  "member_profile",
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export type MemoryNamespace = "private/chief" | `workspace/${string}` | `social/qq-group-${string}`;

export type MemoryCallerScope = "owner_chief" | `qq_group:${string}`;

export interface ResolvedMemoryCallerIdentity {
  readonly callerScope: MemoryCallerScope;
  readonly isQqGroup: boolean;
  readonly groupId: string | null;
  readonly groupNamespace: `social/qq-group-${string}` | null;
}

export interface MemoryCallerAuthorityInput {
  readonly requestNamespace?: string | null | undefined;
  readonly clientLabel?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly threadTags?: ReadonlyArray<string> | undefined;
  readonly creationSource?: string | null | undefined;
}

const QQ_GROUP_MARKER_PATTERNS = [
  /^qq_group:([a-zA-Z0-9_-]+)$/,
  /^qq-group:([a-zA-Z0-9_-]+)$/,
  /^social\/qq-group-([a-zA-Z0-9_-]+)$/,
  /^qq_group:([a-zA-Z0-9_-]+)[:/]/,
  /^qq-group-([a-zA-Z0-9_-]+)(?:$|[:/])/,
] as const;

function extractQqGroupIdFromMarker(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  for (const pattern of QQ_GROUP_MARKER_PATTERNS) {
    const match = pattern.exec(trimmed);
    const gid = match?.[1]?.trim();
    if (gid && gid.length > 0) {
      return gid;
    }
  }
  return null;
}

/**
 * Resolves the authoritative transport-layer `CallerScope` strictly from trusted invocation
 * and thread metadata — NEVER from model-provided tool parameters.
 */
export function resolveMemoryCallerScope(
  input: MemoryCallerAuthorityInput,
): ResolvedMemoryCallerIdentity {
  const candidates: Array<string | null | undefined> = [
    input.requestNamespace,
    input.clientLabel,
    input.threadId,
    input.creationSource,
    ...(input.threadTags ?? []),
  ];

  for (const marker of candidates) {
    const gid = extractQqGroupIdFromMarker(marker);
    if (gid !== null) {
      return {
        callerScope: `qq_group:${gid}`,
        isQqGroup: true,
        groupId: gid,
        groupNamespace: `social/qq-group-${gid}`,
      };
    }
  }

  return {
    callerScope: "owner_chief",
    isQqGroup: false,
    groupId: null,
    groupNamespace: null,
  };
}

/**
 * Normalizes a workspace root path or project title into a deterministic `workspace/<repoSlug>` namespace.
 * Returns `null` for the dedicated Chief Secretary workspace (`~/.prismux/chief-workspace`)
 * so Chief always reads/writes its canonical `private/chief` namespace instead of a bogus `workspace/chief-workspace`.
 */
export function buildWorkspaceMemoryNamespace(
  workspaceRoot?: string | null,
  projectTitle?: string | null,
): `workspace/${string}` | null {
  if (isChiefWorkspacePath(workspaceRoot)) {
    return null;
  }
  let rawBase = "";
  if (typeof workspaceRoot === "string" && workspaceRoot.trim().length > 0) {
    const normalized = workspaceRoot.trim().replaceAll("\\", "/").replace(/\/+$/, "");
    const lastSlash = normalized.lastIndexOf("/");
    rawBase = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
  }
  if (rawBase.length === 0 && typeof projectTitle === "string") {
    rawBase = projectTitle.trim();
  }
  const slug = rawBase
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64);

  return slug.length > 0 ? `workspace/${slug}` : null;
}
