import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
import {
  computeStableMessagesTimelineRows,
  handoffRunsSignature,
  type MessagesTimelineRowsInput,
  sameRowsInput,
  deriveMessagesTimelineRowsWithState,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { type HandoffTimelineRun } from "./V2LifecycleRow";

const EMPTY_TIMELINE_RUNS: ReadonlyArray<HandoffTimelineRun> = [];

export function useStableHandoffRuns(
  runs: ReadonlyArray<HandoffTimelineRun>,
): ReadonlyArray<HandoffTimelineRun> {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<HandoffTimelineRun> | null;
    readonly signature: string;
    readonly value: ReadonlyArray<HandoffTimelineRun>;
  }>({ source: null, signature: "", value: EMPTY_TIMELINE_RUNS });
  if (state.source === runs) return state.value;
  const signature = handoffRunsSignature(runs);
  const value =
    signature === state.signature
      ? state.value
      : runs.map((run) => ({
          id: run.id,
          ordinal: run.ordinal,
          providerInstanceId: run.providerInstanceId,
          modelSelection: run.modelSelection,
          ...(run.status !== undefined ? { status: run.status } : {}),
          ...(run.sourcePlanRef !== undefined ? { sourcePlanRef: run.sourcePlanRef } : {}),
        }));
  setState({ source: runs, signature, value });
  return value;
}

/**
 * Rows derived from the previous projection of the same list, so a streamed
 * text update patches its message rows instead of deriving every row again.
 */
export function useIncrementalTimelineRows(
  identity: string,
  input: MessagesTimelineRowsInput,
): MessagesTimelineRow[] {
  // Keyed on the locale: without a GTProvider, useMessages() returns a new function every render.
  const locale = useLocale();
  const resolve = useMessages();
  const [state, setState] = useState(() => ({
    identity,
    input,
    locale,
    projection: deriveMessagesTimelineRowsWithState(input, null, resolve),
  }));
  const reusable = state.identity === identity && state.locale === locale;
  if (reusable && sameRowsInput(state.input, input)) {
    return state.projection.rows;
  }
  const projection = deriveMessagesTimelineRowsWithState(
    input,
    reusable ? state.projection : null,
    resolve,
  );
  setState({ identity, input, locale, projection });
  return projection.rows;
}

// 只用最近几轮估算首屏容量，真实行高仍由 LegendList 测量。表格和代码的换行数比字数更能反映高度。
function estimateTimelineItemSize(rows: readonly MessagesTimelineRow[]): number {
  const sample = Math.min(rows.length, 12);
  if (sample <= 4) return 90;
  let height = 0;
  for (let index = rows.length - sample; index < rows.length; index++) {
    const row = rows[index];
    if (row?.kind !== "message") {
      height += 90;
      continue;
    }
    const text = row.message.text;
    let lines = 1;
    if (text.length < 4096) {
      for (let i = text.indexOf("\n"); i !== -1 && lines < 64; i = text.indexOf("\n", i + 1)) {
        lines++;
      }
    }
    height += Math.max(90, 40 + 22 * Math.min(64, Math.max(lines, Math.ceil(text.length / 64))));
  }
  return Math.min(720, Math.round(height / sample));
}

export function useStableRows(rows: MessagesTimelineRow[], identity: string) {
  const [state, setState] = useState<{
    readonly identity: string;
    readonly source: MessagesTimelineRow[] | null;
    readonly estimatedItemSize: number;
    readonly stable: StableMessagesTimelineRowsState;
  }>({ identity, source: null, estimatedItemSize: 90, stable: { byId: new Map(), result: [] } });
  if (state.identity === identity && state.source === rows) {
    return { rows: state.stable.result, estimatedItemSize: state.estimatedItemSize };
  }
  const stable = computeStableMessagesTimelineRows(
    rows,
    state.identity === identity ? state.stable : { byId: new Map(), result: [] },
  );
  // 流式续写只更新消息本身，不改变同一次打开时的预估高度。
  const estimatedItemSize =
    state.identity === identity && state.source?.length
      ? state.estimatedItemSize
      : estimateTimelineItemSize(rows);
  setState({ identity, source: rows, stable, estimatedItemSize });
  return { rows: stable.result, estimatedItemSize };
}
