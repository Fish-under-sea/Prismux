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
export const SPLIT_ARENA_MIN_COMPETITORS = 2;
export const SPLIT_ARENA_MAX_COMPETITORS = 4;

export type ArenaSlotLabel = "A" | "B" | "C" | "D";
export const ARENA_SLOT_LABELS: readonly ArenaSlotLabel[] = ["A", "B", "C", "D"];

export function getArenaSlotLabel(index: number): ArenaSlotLabel {
  return ARENA_SLOT_LABELS[index] ?? "D";
}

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
  readonly slotIndex: number;
  readonly slotLabel: ArenaSlotLabel;
  /** Legacy 2-way alias retained for backward compatibility with v1 persisted sessions. */
  readonly side?: "left" | "right" | undefined;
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
  readonly competitors: ReadonlyArray<ArenaCompetitorState>;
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

/**
 * Extracts the readable suffix from an Arena branch name so adopt buttons stay unambiguous
 * even during same-model duels (e.g. `arena/qwen4-max-tfth` -> `qwen4-max-tfth`,
 * `arena/qwen4-max-tfth-1` -> `qwen4-max-tfth-1`).
 */
export function formatArenaBranchSuffix(branch: string): string {
  const trimmed = branch.trim();
  if (trimmed.length === 0) return "arena";
  const withoutPrefix = trimmed.replace(/^(?:arena|prismux)\//i, "");
  return withoutPrefix.length > 0 ? withoutPrefix : trimmed;
}

/**
 * Derives 2–4 distinct, readable, collision-resistant Git branch names for an Arena duel:
 * - Distinct models: `arena/<slug>-<4charId>`
 * - Repeated models (e.g. same-model 2–4 way duel): `arena/<slug>-<4charId>-1`, `-2`, `-3`, `-4`
 */
export function deriveArenaBranches(
  models: ReadonlyArray<string>,
  tokenInput?: string,
): ReadonlyArray<string> {
  const rawToken =
    tokenInput
      ?.trim()
      .replace(/[^a-z0-9]/gi, "")
      .toLowerCase()
      .slice(0, 4) || generateArenaBranchToken();
  const token = rawToken.padEnd(4, "0");

  const slugs = models.map((model) => formatArenaModelBranchSlug(model));
  const counts = new Map<string, number>();
  for (const slug of slugs) {
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return slugs.map((slug) => {
    const total = counts.get(slug) ?? 1;
    if (total <= 1) {
      return `arena/${slug}-${token}`;
    }
    const nextOrdinal = (seen.get(slug) ?? 0) + 1;
    seen.set(slug, nextOrdinal);
    return `arena/${slug}-${token}-${nextOrdinal}`;
  });
}

export interface DeriveArenaBranchNamesInput {
  readonly leftModel: string;
  readonly rightModel: string;
  readonly token?: string | undefined;
}

/**
 * Backward-compatible 2-way wrapper over `deriveArenaBranches`.
 */
export function deriveArenaBranchNames(input: DeriveArenaBranchNamesInput): {
  readonly leftBranch: string;
  readonly rightBranch: string;
} {
  const [leftBranch, rightBranch] = deriveArenaBranches(
    [input.leftModel, input.rightModel],
    input.token,
  );
  return {
    leftBranch: leftBranch ?? "arena/model-0000-1",
    rightBranch: rightBranch ?? "arena/model-0000-2",
  };
}

/**
 * Picks the next distinct competitor candidate when adding a new Arena slot (up to 4).
 * Prefers unused driverKind -> unused instanceId -> unused model -> fallback first candidate.
 */
export function pickNextArenaCompetitor(
  candidates: ReadonlyArray<ArenaCandidateModel>,
  existing: ReadonlyArray<Pick<ArenaCandidateModel, "driverKind" | "instanceId" | "model">>,
): ArenaCandidateModel | null {
  if (candidates.length === 0) return null;
  const usedDrivers = new Set(existing.map((item) => item.driverKind));
  const usedInstances = new Set(existing.map((item) => item.instanceId));
  const usedKeys = new Set(existing.map((item) => `${item.instanceId}::${item.model}`));
  const usedModels = new Set(existing.map((item) => item.model));

  return (
    candidates.find((c) => !usedDrivers.has(c.driverKind)) ??
    candidates.find((c) => !usedInstances.has(c.instanceId)) ??
    candidates.find(
      (c) => !usedKeys.has(`${c.instanceId}::${c.model}`) && !usedModels.has(c.model),
    ) ??
    candidates.find((c) => !usedKeys.has(`${c.instanceId}::${c.model}`)) ??
    candidates[0]!
  );
}

/**
 * Picks a sensible default A/B pair from available models:
 * - Left prefers `currentSelection` (or remembered last left if still available).
 * - Right prefers a different provider/instance than Left (or a different model slug).
 */
export function pickDefaultArenaPair(input: {
  readonly candidates: ReadonlyArray<ArenaCandidateModel>;
  readonly currentSelection?:
    | {
        readonly instanceId: ProviderInstanceId;
        readonly model: string;
      }
    | null
    | undefined;
  readonly rememberedPair?:
    | {
        readonly left: ArenaModelChoice;
        readonly right: ArenaModelChoice;
      }
    | null
    | undefined;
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

  const right = rightFromRemembered ?? pickNextArenaCompetitor(candidates, [left]) ?? left;

  return { left, right };
}

/**
 * Picks 2–4 default Arena competitors, honoring remembered multi-way selections when still available.
 */
export function pickDefaultArenaCompetitors(input: {
  readonly candidates: ReadonlyArray<ArenaCandidateModel>;
  readonly currentSelection?: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
  } | null;
  readonly rememberedCompetitors?: ReadonlyArray<ArenaModelChoice> | null;
  readonly rememberedPair?: {
    readonly left: ArenaModelChoice;
    readonly right: ArenaModelChoice;
  } | null;
}): ReadonlyArray<ArenaCandidateModel> {
  const { candidates, currentSelection, rememberedCompetitors, rememberedPair } = input;
  if (candidates.length === 0) return [];

  const findExact = (
    choice: { instanceId: ProviderInstanceId; model: string } | null | undefined,
  ) =>
    choice
      ? candidates.find(
          (candidate) =>
            candidate.instanceId === choice.instanceId && candidate.model === choice.model,
        )
      : undefined;

  if (rememberedCompetitors && rememberedCompetitors.length >= SPLIT_ARENA_MIN_COMPETITORS) {
    const resolved: ArenaCandidateModel[] = [];
    const capped = rememberedCompetitors.slice(0, SPLIT_ARENA_MAX_COMPETITORS);
    for (let i = 0; i < capped.length; i += 1) {
      const exact =
        (i === 0 ? findExact(currentSelection) : undefined) ??
        findExact(capped[i]) ??
        pickNextArenaCompetitor(candidates, resolved);
      if (exact) resolved.push(exact);
    }
    if (resolved.length >= SPLIT_ARENA_MIN_COMPETITORS) {
      return resolved;
    }
  }

  const pair = pickDefaultArenaPair({ candidates, currentSelection, rememberedPair });
  return pair ? [pair.left, pair.right] : [];
}

/**
 * Normalizes both v1 (`{ left, right }`) and v2 (`{ competitors: [...] }`) persisted Arena sessions.
 */
export function normalizePersistedArenaSession(raw: unknown): SplitArenaSession | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;

  let rawCompetitors: unknown[] | null = null;
  if (Array.isArray(record.competitors) && record.competitors.length >= 2) {
    rawCompetitors = record.competitors;
  } else if (record.left && record.right) {
    rawCompetitors = [record.left, record.right];
  }
  if (!rawCompetitors || rawCompetitors.length < 2) return null;

  const competitors: ArenaCompetitorState[] = [];
  for (let i = 0; i < Math.min(rawCompetitors.length, SPLIT_ARENA_MAX_COMPETITORS); i += 1) {
    const entry = rawCompetitors[i];
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Partial<ArenaCompetitorState>;
    if (!item.threadRef || typeof item.paneId !== "string" || typeof item.branch !== "string") {
      return null;
    }
    competitors.push({
      ...(item as ArenaCompetitorState),
      slotIndex: i,
      slotLabel: getArenaSlotLabel(i),
      side: i === 0 ? "left" : i === 1 ? "right" : undefined,
      worktreePath: item.worktreePath ?? null,
    });
  }

  if (competitors.length < 2) return null;
  return {
    id: record.id,
    environmentId: record.environmentId as EnvironmentId,
    projectId: record.projectId as ProjectId,
    projectCwd: typeof record.projectCwd === "string" ? record.projectCwd : "",
    baseBranch: typeof record.baseBranch === "string" ? record.baseBranch : "main",
    promptPreview: typeof record.promptPreview === "string" ? record.promptPreview : "",
    createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
    competitors,
  };
}

export function getArenaCompetitors(
  session: SplitArenaSession,
): ReadonlyArray<ArenaCompetitorState> {
  if (Array.isArray(session.competitors) && session.competitors.length > 0) {
    return session.competitors;
  }
  const normalized = normalizePersistedArenaSession(session);
  return normalized?.competitors ?? [];
}

export function arenaThreadKey(ref: ScopedThreadRef): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

interface SplitArenaStoreState {
  readonly sessionsById: Readonly<Record<string, SplitArenaSession>>;
  readonly lastPair: {
    readonly left: ArenaModelChoice;
    readonly right: ArenaModelChoice;
  } | null;
  readonly lastCompetitors: ReadonlyArray<ArenaModelChoice> | null;
  registerArena: (session: SplitArenaSession) => void;
  rememberPair: (left: ArenaModelChoice, right: ArenaModelChoice) => void;
  rememberCompetitors: (competitors: ReadonlyArray<ArenaModelChoice>) => void;
  updateCompetitorWorktree: (
    arenaId: string,
    target: number | "left" | "right" | ScopedThreadRef,
    worktreePath: string | null,
    branch?: string,
  ) => void;
  dismissArena: (arenaId: string) => void;
}

function toArenaModelChoice(competitor: ArenaCompetitorState): ArenaModelChoice {
  return {
    driverKind: competitor.driverKind,
    instanceId: competitor.instanceId,
    model: competitor.model,
    displayName: competitor.displayName,
    providerDisplayName: competitor.providerDisplayName,
    accentColor: competitor.accentColor,
    acpRegistryAgentId: competitor.acpRegistryAgentId,
    acpRegistryIconUrl: competitor.acpRegistryIconUrl,
    acpCommandPath: competitor.acpCommandPath,
  };
}

export const useSplitArenaStore = create<SplitArenaStoreState>()(
  persist(
    (set) => ({
      sessionsById: {},
      lastPair: null,
      lastCompetitors: null,
      registerArena: (session) =>
        set((state) => {
          const competitors = getArenaCompetitors(session);
          const rememberedChoices = competitors.map(toArenaModelChoice);
          const nextPair =
            rememberedChoices[0] && rememberedChoices[1]
              ? { left: rememberedChoices[0], right: rememberedChoices[1] }
              : state.lastPair;
          return {
            sessionsById: {
              ...state.sessionsById,
              [session.id]: { ...session, competitors },
            },
            lastPair: nextPair,
            lastCompetitors:
              rememberedChoices.length >= 2 ? rememberedChoices : state.lastCompetitors,
          };
        }),
      rememberPair: (left, right) =>
        set({
          lastPair: { left, right },
          lastCompetitors: [left, right],
        }),
      rememberCompetitors: (competitors) =>
        set((state) => ({
          lastCompetitors: competitors.length >= 2 ? [...competitors] : state.lastCompetitors,
          lastPair:
            competitors[0] && competitors[1]
              ? { left: competitors[0], right: competitors[1] }
              : state.lastPair,
        })),
      updateCompetitorWorktree: (arenaId, target, worktreePath, branch) =>
        set((state) => {
          const existing = state.sessionsById[arenaId];
          if (!existing) return state;
          const competitors = getArenaCompetitors(existing);
          const matchIndex =
            typeof target === "number"
              ? target
              : target === "left"
                ? 0
                : target === "right"
                  ? 1
                  : competitors.findIndex(
                      (c) =>
                        c.threadRef.environmentId === target.environmentId &&
                        c.threadRef.threadId === target.threadId,
                    );
          if (matchIndex < 0 || matchIndex >= competitors.length) return state;
          const nextCompetitors = competitors.map((item, idx) =>
            idx === matchIndex
              ? {
                  ...item,
                  worktreePath,
                  ...(branch !== undefined ? { branch } : {}),
                }
              : item,
          );
          return {
            sessionsById: {
              ...state.sessionsById,
              [arenaId]: {
                ...existing,
                competitors: nextCompetitors,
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
      merge: (persistedState, currentState) => {
        const persisted = (persistedState ?? {}) as Partial<SplitArenaStoreState>;
        const normalizedSessions: Record<string, SplitArenaSession> = {};
        if (persisted.sessionsById && typeof persisted.sessionsById === "object") {
          for (const [id, rawSession] of Object.entries(persisted.sessionsById)) {
            const normalized = normalizePersistedArenaSession(rawSession);
            if (normalized) {
              normalizedSessions[id] = normalized;
            }
          }
        }
        return {
          ...currentState,
          ...persisted,
          sessionsById: normalizedSessions,
        };
      },
    },
  ),
);

/**
 * Finds the most recent active arena session that has at least 2 of its competitor threads
 * currently open in the split workspace.
 */
export function findActiveArenaForOpenThreads(
  sessionsById: Readonly<Record<string, SplitArenaSession>>,
  openThreadKeys: ReadonlySet<string>,
): SplitArenaSession | null {
  let matched: SplitArenaSession | null = null;
  for (const session of Object.values(sessionsById)) {
    const competitors = getArenaCompetitors(session);
    let openCount = 0;
    for (const competitor of competitors) {
      if (openThreadKeys.has(arenaThreadKey(competitor.threadRef))) {
        openCount += 1;
      }
    }
    if (openCount >= 2) {
      if (matched === null || session.createdAt > matched.createdAt) {
        matched = session;
      }
    }
  }
  return matched;
}

/**
 * Finds the most recent active arena session (and matching competitor) that owns `threadRef`.
 */
export function findActiveArenaForThread(
  sessionsById: Readonly<Record<string, SplitArenaSession>>,
  threadRef: ScopedThreadRef | null | undefined,
): { readonly arena: SplitArenaSession; readonly competitor: ArenaCompetitorState } | null {
  if (!threadRef) return null;
  const targetKey = arenaThreadKey(threadRef);
  let matched: {
    readonly arena: SplitArenaSession;
    readonly competitor: ArenaCompetitorState;
  } | null = null;
  for (const session of Object.values(sessionsById)) {
    const competitors = getArenaCompetitors(session);
    const competitor = competitors.find((c) => arenaThreadKey(c.threadRef) === targetKey);
    if (!competitor) continue;
    if (matched === null || session.createdAt > matched.arena.createdAt) {
      matched = { arena: session, competitor };
    }
  }
  return matched;
}

/**
 * Returns true if the given paneId or threadRef belongs to any active Split Arena session.
 */
export function isPaneOrThreadInActiveArena(
  sessionsById: Readonly<Record<string, SplitArenaSession>>,
  paneId: string | null | undefined,
  threadRef: ScopedThreadRef | null | undefined,
): boolean {
  if (threadRef && findActiveArenaForThread(sessionsById, threadRef) !== null) {
    return true;
  }
  if (!paneId) return false;
  for (const session of Object.values(sessionsById)) {
    const competitors = getArenaCompetitors(session);
    if (competitors.some((competitor) => competitor.paneId === paneId)) {
      return true;
    }
  }
  return false;
}
