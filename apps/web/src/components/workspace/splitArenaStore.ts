import type {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScopedThreadRef,
} from "@prismux/core-contracts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

export const SPLIT_ARENA_STORAGE_KEY = "prismux.splitArena.v1";

export interface ArenaModelChoice {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly displayName: string;
  readonly providerDisplayName?: string | undefined;
  readonly modelDisplayName?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly acpCommandPath?: string | undefined;
}

export interface ArenaCompetitorState {
  readonly side: "left" | "right";
  readonly paneId: string;
  readonly threadRef: ScopedThreadRef;
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly displayName: string;
  readonly providerDisplayName?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly acpCommandPath?: string | undefined;
  readonly branch: string;
  readonly worktreePath: string | null;
}

export interface SplitArenaSession {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly baseBranch: string;
  readonly promptPreview: string;
  readonly createdAt: string;
  readonly left: ArenaCompetitorState;
  readonly right: ArenaCompetitorState;
}

export interface ArenaCandidateModel extends ArenaModelChoice {}

const THIRD_PARTY_AGY_MODEL_PATTERN =
  /\b(?:claude|opus|sonnet|haiku|gpt|chatgpt|o1|o3|o4|codex|deepseek|qwen|glm|minimax|grok|llama|mistral|kimi)\b/i;

/**
 * Mirrors server `isAntigravityThirdPartyModelSlug` semantics for pre-flight UI feedback:
 * inside Antigravity (`antigravity`), non-Gemini third-party models require Switch A waiver.
 */
export function isAntigravityThirdPartyModelForArena(driverKind: string, model: string): boolean {
  if (driverKind !== "antigravity") return false;
  const trimmed = model.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  if (trimmed.includes("gemini")) return false;
  return THIRD_PARTY_AGY_MODEL_PATTERN.test(trimmed);
}

/**
 * Generates a short 4-character lowercase alphanumeric token for Arena branch uniqueness.
 */
export function generateArenaBranchToken(): string {
  const timePart = Date.now().toString(36).slice(-2);
  const randPart = Math.random().toString(36).slice(2, 4).padEnd(2, "0");
  return `${timePart}${randPart}`.toLowerCase();
}

/** Formats a Git-safe short model slug for Arena branches (max 20 chars). */
export function formatArenaModelBranchSlug(modelOrDisplayName: string): string {
  const beforeBullet = modelOrDisplayName.split(/[·•|]/u)[0] ?? modelOrDisplayName;
  const afterSlash = beforeBullet.includes("/")
    ? (beforeBullet.split("/").pop() ?? beforeBullet)
    : beforeBullet;
  const cleaned = afterSlash
    .toLowerCase()
    .replace(/\b20\d{6}\b/g, "")
    .replace(/\b(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\b/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) return "model";
  const parts = cleaned.split("-").filter((part) => part.length > 0);
  let out = "";
  for (const part of parts) {
    const candidate = out ? `${out}-${part}` : part;
    if (candidate.length > 20) {
      if (!out) out = part.slice(0, 20);
      break;
    }
    out = candidate;
  }
  return out || "model";
}

export interface DeriveArenaBranchNamesInput {
  readonly leftModel: string;
  readonly rightModel: string;
  readonly token?: string | undefined;
}

/**
 * Derives two distinct, readable, collision-resistant Git branch names for an Arena duel:
 * - Distinct models: `arena/<leftSlug>-<4charId>` and `arena/<rightSlug>-<4charId>`
 * - Identical models: `arena/<slug>-<4charId>-1` and `arena/<slug>-<4charId>-2`
 */
export function deriveArenaBranchNames(input: DeriveArenaBranchNamesInput): {
  readonly leftBranch: string;
  readonly rightBranch: string;
} {
  const leftSlug = formatArenaModelBranchSlug(input.leftModel);
  const rightSlug = formatArenaModelBranchSlug(input.rightModel);
  const rawToken =
    input.token
      ?.trim()
      .replace(/[^a-z0-9]/gi, "")
      .toLowerCase()
      .slice(0, 4) || generateArenaBranchToken();
  const token = rawToken.padEnd(4, "0");

  if (leftSlug === rightSlug) {
    return {
      leftBranch: `arena/${leftSlug}-${token}-1`,
      rightBranch: `arena/${rightSlug}-${token}-2`,
    };
  }

  return {
    leftBranch: `arena/${leftSlug}-${token}`,
    rightBranch: `arena/${rightSlug}-${token}`,
  };
}

/**
 * Picks a sensible default A/B pair from available models:
 * - Left prefers `currentSelection` (or remembered last left if still available).
 * - Right prefers a different provider/instance than Left (or a different model slug).
 */
export function pickDefaultArenaPair(input: {
  readonly candidates: ReadonlyArray<ArenaCandidateModel>;
  readonly currentSelection?: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  } | null;
  readonly rememberedPair?: {
    readonly left: ArenaModelChoice;
    readonly right: ArenaModelChoice;
  } | null;
}): { readonly left: ArenaCandidateModel; readonly right: ArenaCandidateModel } | null {
  const { candidates, currentSelection, rememberedPair } = input;
  if (candidates.length === 0) return null;

  const findExact = (
    choice: { instanceId: ProviderInstanceId; model: string } | null | undefined,
  ) =>
    choice
      ? candidates.find(
          (candidate) =>
            candidate.instanceId === choice.instanceId && candidate.model === choice.model,
        )
      : undefined;

  const left = findExact(currentSelection) ?? findExact(rememberedPair?.left) ?? candidates[0]!;

  const rememberedRight = findExact(rememberedPair?.right);
  const rightFromRemembered =
    rememberedRight &&
    (rememberedRight.instanceId !== left.instanceId || rememberedRight.model !== left.model)
      ? rememberedRight
      : undefined;

  const rightDifferentDriver = candidates.find(
    (candidate) => candidate.driverKind !== left.driverKind,
  );
  const rightDifferentInstance = candidates.find(
    (candidate) => candidate.instanceId !== left.instanceId,
  );
  const rightDifferentModel = candidates.find((candidate) => candidate.model !== left.model);

  const right =
    rightFromRemembered ??
    rightDifferentDriver ??
    rightDifferentInstance ??
    rightDifferentModel ??
    left;

  return { left, right };
}

interface SplitArenaStoreState {
  readonly sessionsById: Readonly<Record<string, SplitArenaSession>>;
  readonly lastPair: {
    readonly left: ArenaModelChoice;
    readonly right: ArenaModelChoice;
  } | null;
  registerArena: (session: SplitArenaSession) => void;
  rememberPair: (left: ArenaModelChoice, right: ArenaModelChoice) => void;
  updateCompetitorWorktree: (
    arenaId: string,
    side: "left" | "right",
    worktreePath: string | null,
    branch?: string,
  ) => void;
  dismissArena: (arenaId: string) => void;
}

export const useSplitArenaStore = create<SplitArenaStoreState>()(
  persist(
    (set) => ({
      sessionsById: {},
      lastPair: null,
      registerArena: (session) =>
        set((state) => ({
          sessionsById: {
            ...state.sessionsById,
            [session.id]: session,
          },
          lastPair: {
            left: {
              driverKind: session.left.driverKind,
              instanceId: session.left.instanceId,
              model: session.left.model,
              displayName: session.left.displayName,
            },
            right: {
              driverKind: session.right.driverKind,
              instanceId: session.right.instanceId,
              model: session.right.model,
              displayName: session.right.displayName,
            },
          },
        })),
      rememberPair: (left, right) => set({ lastPair: { left, right } }),
      updateCompetitorWorktree: (arenaId, side, worktreePath, branch) =>
        set((state) => {
          const existing = state.sessionsById[arenaId];
          if (!existing) return state;
          const target = existing[side];
          return {
            sessionsById: {
              ...state.sessionsById,
              [arenaId]: {
                ...existing,
                [side]: {
                  ...target,
                  worktreePath,
                  ...(branch !== undefined ? { branch } : {}),
                },
              },
            },
          };
        }),
      dismissArena: (arenaId) =>
        set((state) => {
          if (!(arenaId in state.sessionsById)) return state;
          const next = { ...state.sessionsById };
          delete next[arenaId];
          return { sessionsById: next };
        }),
    }),
    {
      name: SPLIT_ARENA_STORAGE_KEY,
    },
  ),
);

/**
 * Finds the most recent active arena session whose left & right threads are both open
 * in the current split workspace (or whose pane IDs are both present).
 */
export function findActiveArenaForOpenThreads(
  sessionsById: Readonly<Record<string, SplitArenaSession>>,
  openThreadKeys: ReadonlySet<string>,
): SplitArenaSession | null {
  let matched: SplitArenaSession | null = null;
  for (const session of Object.values(sessionsById)) {
    const leftKey = `${session.left.threadRef.environmentId}:${session.left.threadRef.threadId}`;
    const rightKey = `${session.right.threadRef.environmentId}:${session.right.threadRef.threadId}`;
    if (openThreadKeys.has(leftKey) && openThreadKeys.has(rightKey)) {
      if (matched === null || session.createdAt > matched.createdAt) {
        matched = session;
      }
    }
  }
  return matched;
}
