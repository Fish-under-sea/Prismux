import type {
  MessageId,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@prismux/core-contracts";
import type { createOrchestrationV2TurnItemVisibility } from "@prismux/core-shared/orchestrationV2Timeline";
import type * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import type { ProjectionRecords } from "../ProjectionContracts.ts";

/** LRU 时间线索引与上下文摘要缓存容量上限。 */
export const TIMELINE_INDEX_CACHE_LIMIT = 8;

export type TimelineIndexItem = Pick<
  OrchestrationV2TurnItem,
  "id" | "threadId" | "runId" | "nodeId" | "parentItemId" | "type" | "status" | "ordinal"
> & {
  readonly inputIntent?: Extract<OrchestrationV2TurnItem, { type: "user_message" }>["inputIntent"];
  readonly createdBy?: "user" | "agent" | "system";
  readonly messageId?: MessageId;
  readonly runStatus?: string | undefined;
  readonly attemptId?: string | null;
  readonly attemptStatus?: string | null;
  readonly persistentOutput?: boolean;
  readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
};

export type TimelineIndexRow = {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: TimelineIndexItem;
  readonly synthetic?: OrchestrationV2TurnItem;
};

export type TimelineIndex = {
  readonly records: ProjectionRecords<"runs" | "attempts">;
  /** 该索引读取过的本线程与全部 Fork 祖先线程 ID。 */
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly local: ReadonlyArray<TimelineIndexRow>;
  readonly visible: ReadonlyArray<TimelineIndexRow>;
};

export type IndexedTimelineRow = TimelineIndexRow & {
  readonly position: number;
  readonly canonicalPosition: number;
};

export type HiddenTimelineRow = {
  readonly turn_item_id: string;
  readonly run_id: string;
  readonly node_id: string | null;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly ordinal: number;
  readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
};

export type LocalTimeline = {
  readonly records: ProjectionRecords<never>;
  readonly isVisible: ReturnType<typeof createOrchestrationV2TurnItemVisibility>;
  readonly hidden: ReadonlyArray<HiddenTimelineRow>;
  readonly visibleBefore: (ordinal: number, itemId?: string) => Effect.Effect<number, SqlError>;
  readonly read: (
    where: Statement.Fragment,
    limit?: Statement.Fragment,
  ) => Effect.Effect<Array<TimelineIndexItem>, SqlError>;
};

export const localTimelineRow = (item: TimelineIndexItem): TimelineIndexRow => ({
  sourceThreadId: item.threadId,
  sourceItemId: item.id,
  visibility: "local",
  item,
});
