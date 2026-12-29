import { Session } from "@opencode/client/effect";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@prismux/core-contracts";
import { backgroundWorkNotification } from "@prismux/provider-core/server/notification";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { stringField, reportOutcome, subagentOutput } from "./eventModel.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import type { OpenCode2Projection } from "./projection.ts";
import { INVENTORY_TIMEOUT } from "./recoveryPolicy.ts";
import type { OpenCode2Roster } from "./roster.ts";
import type { OpenCode2Services } from "./services.ts";
import type { Wake, ThreadState } from "./sessionModel.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Terminal } from "./shells.ts";
import type { OpenCode2Transport } from "./transport.ts";
import { INTERRUPT_TIMEOUT } from "./turnPolicy.ts";

export function makeOpenCode2Reports({
  services,
  transport,
  roster,
  projection,
  terminal,
  settlement,
}: {
  readonly services: OpenCode2Services;
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly projection: OpenCode2Projection;
  readonly terminal: OpenCode2Terminal;
  readonly settlement: OpenCode2Settlement;
}) {
  const offerWake = Effect.fnUntraced(function* (state: ThreadState, wake: Wake) {
    const route = state.providerThread.appThreadId;
    if (route === null || wake.messageId === undefined) return;
    const notification = backgroundWorkNotification(wake.reports);
    yield* services.continuationRequests.offer({
      threadId: route,
      providerThreadId: state.providerThread.id,
      driver: services.driver,
      detail: wake.detail,
      messageId: wake.messageId,
      ...(notification === null ? {} : { notification }),
      dispatchIfCurrent: (dispatch) =>
        wake.dropped ? Effect.succeedNone : Effect.asSome(dispatch),
    });
  });

  const takeReports = Effect.fnUntraced(function* (state: ThreadState) {
    const delivered = [...state.reports.values()];
    state.reports.clear();
    const stopped =
      delivered.length > 0 && delivered.every((entry) => state.stoppedChildren.has(entry.childId));
    for (const entry of delivered) state.stoppedChildren.delete(entry.childId);
    if (stopped) {
      transport.markUnsettled(state);
      yield* transport.client.session
        .interrupt({ sessionID: Session.ID.make(state.sessionId) })
        .pipe(Effect.timeout(INTERRUPT_TIMEOUT), Effect.ignore({ log: true }));
    }
    return { delivered, stopped };
  });

  const onWake = Effect.fnUntraced(function* (state: ThreadState) {
    const { delivered, stopped } = yield* takeReports(state);
    if (stopped) return;
    const route = state.providerThread.appThreadId;
    // History begins at whichever OpenCode queued first: a report or another client's prompt.
    // A prompt leads only this wake, so one dropped undelivered cannot move a later boundary.
    const leading = [...state.externalPrompts].find(([, prompt]) => prompt.leads)?.[0];
    for (const prompt of state.externalPrompts.values()) prompt.leads = false;
    const wake: Wake = {
      messageId:
        route === null
          ? undefined
          : yield* services.idAllocator.allocate.message({ threadId: route, ordinal: 0 }),
      events: [],
      running: true,
      reports: delivered.map((entry) => entry.report),
      detail: delivered.length === 0 ? null : delivered.map((entry) => entry.text).join("\n\n"),
      dropped: false,
      after: delivered.at(-1)?.inboxId,
      first: leading ?? delivered[0]?.inboxId,
      children: new Set(),
      awaited: new Set(),
      ended: new Map(),
    };
    state.wakes.push(wake);
    yield* Effect.logInfo("OpenCode started a turn on its own; asking for a continuation.", {
      providerThreadId: state.providerThread.id,
    });
    yield* offerWake(state, wake);
  });

  const imageReport = Effect.fn("OpenCode2Adapter.imageReport")(function* (
    state: ThreadState,
    payload: {
      readonly text: string;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    },
  ) {
    const jobID = stringField(payload.metadata, "jobID");
    const job = jobID === undefined ? undefined : state.imageJobs.get(jobID);
    const outcome = stringField(payload.metadata, "state");
    if (
      job === undefined ||
      (outcome !== "completed" && outcome !== "error" && outcome !== "cancelled")
    )
      return;
    // Native job inventory exposes the stem, while a completion notice names the saved file.
    const saved = /Saved image: (.+) \([^\n]+\)\./.exec(payload.text)?.[1];
    const previewPath = saved !== undefined && saved.startsWith(job.path + ".") ? saved : undefined;
    if (
      job.status !== "running" &&
      !(
        job.status === "completed" &&
        outcome === "completed" &&
        !job.previewed &&
        previewPath !== undefined
      )
    )
      return;
    const files: Array<{ uri: string; mime: string }> = [];
    yield* Effect.gen(function* () {
      if (outcome !== "completed" || previewPath === undefined) return;
      const image = yield* (
        transport.connection.external
          ? transport.connection.readImage(previewPath, state.directory)
          : Effect.gen(function* () {
              const mime = OpenCode2Client.imagePreviewMime(services.paths.extname(previewPath));
              const info = yield* services.fileSystem.stat(previewPath);
              if (mime === undefined || info.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                return yield* new OpenCode2Client.OpenCode2ImageError({
                  cause: "Unsupported image preview",
                });
              const bytes = yield* services.fileSystem.readFile(previewPath);
              if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
                return yield* new OpenCode2Client.OpenCode2ImageError({
                  cause: "Image exceeds preview limit",
                });
              return {
                uri: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
                mime,
              };
            })
      ).pipe(Effect.timeout(INVENTORY_TIMEOUT), Effect.option);
      if (Option.isSome(image)) files.push(image.value);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          // A known outcome must still settle its tool if preview I/O is interrupted.
          job.status = outcome;
          job.previewed ||= files.length > 0;
          job.turn.tools.set(job.toolId, job.tool);
          yield* projection.emitTool(
            state,
            job.turn,
            job.toolId,
            outcome === "completed" ? "completed" : outcome === "error" ? "failed" : "interrupted",
            { output: payload.text, metadata: undefined, files },
          );
          job.turn.tools.delete(job.toolId);
          yield* roster.syncRosterAncestors(state);
        }),
      ),
    );
  });

  const onReport = Effect.fnUntraced(function* (
    state: ThreadState,
    inboxId: string,
    payload: {
      readonly text: string;
      readonly description?: string | undefined;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    },
  ) {
    if (stringField(payload.metadata, "source") === "shell") {
      const id = stringField(payload.metadata, "shellID");
      const shell = id === undefined ? undefined : transport.shells.get(id);
      if (shell !== undefined && shell.state !== state) return;
      state.reports.set(inboxId, {
        inboxId,
        childId: id ?? inboxId,
        text: payload.text,
        report: {
          kind: "command",
          label: shell?.command ?? payload.description,
          outcome: reportOutcome(stringField(payload.metadata, "state")),
        },
      });
      if (id !== undefined && shell === undefined) {
        const outcome = reportOutcome(stringField(payload.metadata, "state"));
        const known = transport.shellInfo.get(id);
        const exit = known?.exit;
        // A known exit outranks the report, which says "completed" for a timeout.
        transport.heldLaunch(state, id)?.ended.set(id, {
          status:
            known !== undefined && known.status !== "running"
              ? known.status === "killed"
                ? "interrupted"
                : exit === 0
                  ? "completed"
                  : "failed"
              : outcome === "failed"
                ? "failed"
                : outcome === "cancelled"
                  ? "interrupted"
                  : "completed",
          ...(exit === undefined ? {} : { exit }),
        });
      }
      if (id !== undefined && shell?.stopping !== true) {
        if (shell?.running === true && shell.state === state) {
          yield* terminal.readShellOutput(id, true).pipe(Effect.ignore({ log: true }));
          shell.running = false;
          const outcome = reportOutcome(stringField(payload.metadata, "state"));
          yield* terminal.emitShell(
            id,
            outcome === "failed" ? "failed" : outcome === "cancelled" ? "interrupted" : "completed",
          );
        }
        transport.shells.delete(id);
        transport.shellInfo.delete(id);
      }
      return;
    }
    if (stringField(payload.metadata, "source") === "experimental_image_generate") {
      return yield* imageReport(state, payload);
    }
    const childId = stringField(payload.metadata, "childID");
    if (stringField(payload.metadata, "source") !== "subagent" || childId === undefined) return;
    transport.strays.delete(childId);
    const open = [...state.calls.values()].filter(
      (candidate) => candidate.child?.sessionId === childId,
    );
    const output = subagentOutput(payload.text);
    const started = open
      .flatMap((candidate) =>
        candidate.run === undefined ? [] : [{ call: candidate, run: candidate.run }],
      )
      .sort((a, b) => a.run - b.run);
    // The report names only the child, and reports arrive in order. So it belongs to the oldest
    // open run, unless that run ended with a different text: then its own report is lost.
    const next = started.find(
      (candidate) => candidate.call.answer === undefined || candidate.call.answer === output,
    );
    const written = next?.call.answer === output ? next.run : undefined;
    const call = written === undefined ? open[0] : next?.call;
    const calls =
      call?.run === undefined
        ? open.slice(0, 1)
        : open.filter((candidate) => candidate.run === call.run);
    const lost = started.flatMap((candidate) =>
      written !== undefined && candidate.run < written ? [candidate.call] : [],
    );
    const outcome = reportOutcome(stringField(payload.metadata, "state"));
    state.reports.set(inboxId, {
      inboxId,
      childId,
      text: payload.text,
      report: {
        kind: "subagent",
        label: call?.title ?? stringField(payload.metadata, "description"),
        childThreadId: call?.child?.subagent?.appThread.id,
        outcome,
      },
    });
    const status = state.stoppedChildren.has(childId)
      ? "interrupted"
      : outcome === "failed"
        ? "failed"
        : outcome === "cancelled"
          ? "cancelled"
          : "completed";
    for (const each of lost) yield* settlement.settleCall(each, "completed", each.answer);
    for (const each of calls) yield* settlement.settleCall(each, status, output);
  });
  return { takeReports, onWake, imageReport, onReport };
}
export type OpenCode2Reports = ReturnType<typeof makeOpenCode2Reports>;
