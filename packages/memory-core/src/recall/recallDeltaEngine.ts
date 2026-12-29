import { isScopeAllowedForNamespace, type CallerScope, type MemoryEntry } from "@prismux/protocol";
import {
  clipRecallPreview,
  computeEntryContentHash,
  type FrozenMemoryItem,
  type MemoryRecallDelta,
} from "./recallFormatting.js";

/** 单条冻结记忆的增量游标状态。 */
export interface TrackedEntryRevision {
  status: "active" | "deleted" | "invalidated" | "expired";
  updatedAt: number | null;
  contentHash: string | null;
  title: string;
  /** 模型上次看到的精确可见文本（支持 `cut` 前缀比对）。 */
  visibleText: string;
  cut?: true;
}

export interface ComputeRecallDeltasParams {
  entries: readonly FrozenMemoryItem[];
  previousRevisions: Readonly<Record<string, TrackedEntryRevision>>;
  liveEntries: readonly MemoryEntry[];
  verifiedScope: CallerScope;
  contentPreviewChars: number;
  invalidatedMemoryIds: ReadonlySet<string>;
  expiredMemoryDeadlines: ReadonlyMap<string, number>;
  nowMs: number;
}

export interface ComputeRecallDeltasResult {
  deltas: MemoryRecallDelta[];
  nextRevisions: Record<string, TrackedEntryRevision>;
}

export function buildInitialRevisions(
  visibleEntries: readonly FrozenMemoryItem[],
): Record<string, TrackedEntryRevision> {
  const revisions: Record<string, TrackedEntryRevision> = {};
  for (const item of visibleEntries) {
    revisions[item.id] = {
      status: "active",
      updatedAt: item.updatedAt,
      contentHash: item.contentHash,
      title: item.title,
      visibleText: item.content,
      ...(item.cut ? { cut: true } : {}),
    };
  }
  return revisions;
}

export function cloneTrackedRevisions(
  revisions: Readonly<Record<string, TrackedEntryRevision>>,
): Record<string, TrackedEntryRevision> {
  const cloned: Record<string, TrackedEntryRevision> = {};
  for (const [id, rev] of Object.entries(revisions)) {
    cloned[id] = { ...rev };
  }
  return cloned;
}

/** 补齐旧快照缺失的游标字段，确保反序列化后的增量比对语义完整。 */
export function hydrateTrackedRevisions(
  entries: readonly FrozenMemoryItem[],
  rawRevisions: Readonly<Record<string, Partial<TrackedEntryRevision>>>,
): Record<string, TrackedEntryRevision> {
  const revisions: Record<string, TrackedEntryRevision> = {};
  for (const entry of entries) {
    const stored = rawRevisions[entry.id];
    revisions[entry.id] = {
      status: stored?.status ?? "active",
      updatedAt: stored?.updatedAt !== undefined ? stored.updatedAt : entry.updatedAt,
      contentHash: stored?.contentHash !== undefined ? stored.contentHash : entry.contentHash,
      title: stored?.title ?? entry.title,
      visibleText: stored?.visibleText ?? entry.content,
      ...((stored?.cut ?? entry.cut) ? { cut: true } : {}),
    };
  }
  return revisions;
}

/** 反序列化并校验持久化快照中的条目归属与游标状态；数据损坏或越权时返回 null。 */
export function parsePersistedSnapshotPayload(
  entriesJson: string,
  revisionsJson: string,
  verifiedScope: CallerScope,
): { entries: FrozenMemoryItem[]; revisions: Record<string, TrackedEntryRevision> } | null {
  try {
    const entries = JSON.parse(entriesJson) as FrozenMemoryItem[];
    const rawRevisions = JSON.parse(revisionsJson) as Record<string, Partial<TrackedEntryRevision>>;
    if (!Array.isArray(entries) || typeof rawRevisions !== "object" || rawRevisions === null) {
      return null;
    }
    if (!entries.every((item) => isScopeAllowedForNamespace(verifiedScope, item.namespace))) {
      return null;
    }
    return {
      entries,
      revisions: hydrateTrackedRevisions(entries, rawRevisions),
    };
  } catch {
    return null;
  }
}

/**
 * 纯函数增量 delta 计算引擎：比对冻结条目游标与当前库内实时记录，
 * 输出需追加的 `<memory-delta>` 列表与下一代游标快照（不原地修改入参）。
 */
export function computeRecallDeltas(params: ComputeRecallDeltasParams): ComputeRecallDeltasResult {
  const {
    entries,
    previousRevisions,
    liveEntries,
    verifiedScope,
    contentPreviewChars,
    invalidatedMemoryIds,
    expiredMemoryDeadlines,
    nowMs,
  } = params;

  const nextRevisions = cloneTrackedRevisions(previousRevisions);
  if (entries.length === 0) {
    return { deltas: [], nextRevisions };
  }

  const liveById = new Map<string, MemoryEntry>();
  for (const live of liveEntries) {
    if (isScopeAllowedForNamespace(verifiedScope, live.namespace)) {
      liveById.set(live.id, live);
    }
  }

  const deltas: MemoryRecallDelta[] = [];

  for (const frozen of entries) {
    const prevRev: TrackedEntryRevision = nextRevisions[frozen.id] ?? {
      status: "active",
      updatedAt: frozen.updatedAt,
      contentHash: frozen.contentHash,
      title: frozen.title,
      visibleText: frozen.content,
      ...(frozen.cut ? { cut: true } : {}),
    };

    const explicitlyInvalidated = invalidatedMemoryIds.has(frozen.id);
    const validUntil = expiredMemoryDeadlines.get(frozen.id);
    const expired = validUntil !== undefined && validUntil <= nowMs;
    const live = liveById.get(frozen.id);

    if (explicitlyInvalidated || expired || live === undefined) {
      const nextStatus: "deleted" | "invalidated" | "expired" = explicitlyInvalidated
        ? "invalidated"
        : expired
          ? "expired"
          : "deleted";
      if (prevRev.status !== nextStatus) {
        deltas.push({
          id: frozen.id,
          namespace: frozen.namespace,
          kind: frozen.kind,
          title: prevRev.title,
          changeType: nextStatus,
          previousUpdatedAt: prevRev.updatedAt ?? frozen.updatedAt,
          currentUpdatedAt: null,
          previousContentHash: prevRev.contentHash ?? frozen.contentHash,
          currentContentHash: null,
          previousContent: prevRev.visibleText,
        });

        let preservedUpdatedAt: number | null = null;
        let preservedContentHash: string | null = null;
        if (nextStatus !== "deleted") {
          if (live !== undefined) {
            const livePreviewAtTerm = clipRecallPreview(live.content, contentPreviewChars).content;
            preservedUpdatedAt = live.updatedAt;
            preservedContentHash = computeEntryContentHash({
              kind: live.kind,
              title: live.title,
              content: livePreviewAtTerm,
            });
          } else {
            preservedUpdatedAt = prevRev.updatedAt ?? frozen.updatedAt;
            preservedContentHash = prevRev.contentHash ?? frozen.contentHash;
          }
        }

        nextRevisions[frozen.id] = {
          status: nextStatus,
          updatedAt: preservedUpdatedAt,
          contentHash: preservedContentHash,
          title: prevRev.title,
          visibleText: prevRev.visibleText,
          ...(prevRev.cut ? { cut: true } : {}),
        };
      }
      continue;
    }

    const livePreview = clipRecallPreview(live.content, contentPreviewChars).content;
    const liveHash = computeEntryContentHash({
      kind: live.kind,
      title: live.title,
      content: livePreview,
    });

    // 进程重启会清空内存中的失效/过期集合：若快照已记为 invalidated/expired，
    // 且库内 live 记录的 updatedAt 与 contentHash 与上次记录完全一致，保持终态不误报复活。
    if (prevRev.status === "invalidated" || prevRev.status === "expired") {
      const recordedUpdatedAt = prevRev.updatedAt ?? frozen.updatedAt;
      const recordedContentHash = prevRev.contentHash ?? frozen.contentHash;
      const legacyCutMatches =
        prevRev.contentHash === null &&
        prevRev.cut === true &&
        computeEntryContentHash({
          kind: live.kind,
          title: live.title,
          content: livePreview.slice(0, prevRev.visibleText.length),
        }) === recordedContentHash;
      if (
        live.updatedAt === recordedUpdatedAt &&
        (liveHash === recordedContentHash || legacyCutMatches)
      ) {
        continue;
      }
    }

    // 对齐 oh-my-pi `state.ts`：预算截断条目仅在模型可见前缀或标题发生变化时发射 delta。
    const visibleContentUnchanged = prevRev.cut
      ? livePreview.startsWith(prevRev.visibleText)
      : livePreview === prevRev.visibleText;
    const titleUnchanged = live.title === prevRev.title;

    if (prevRev.status === "active" && visibleContentUnchanged && titleUnchanged) {
      continue;
    }

    deltas.push({
      id: frozen.id,
      namespace: frozen.namespace,
      kind: live.kind,
      title: prevRev.title,
      changeType: "updated",
      previousUpdatedAt: prevRev.updatedAt ?? frozen.updatedAt,
      currentUpdatedAt: live.updatedAt,
      previousContentHash: prevRev.contentHash ?? frozen.contentHash,
      currentContentHash: liveHash,
      previousContent: prevRev.visibleText,
      updatedTitle: live.title,
      updatedContent: livePreview,
    });
    nextRevisions[frozen.id] = {
      status: "active",
      updatedAt: live.updatedAt,
      contentHash: liveHash,
      title: live.title,
      visibleText: livePreview,
    };
  }

  return { deltas, nextRevisions };
}
