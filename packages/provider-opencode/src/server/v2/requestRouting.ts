import { type Permission, Session } from "@opencode/client/effect";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as Effect from "effect/Effect";
import { formQuestions, deliver } from "./permissionRules.ts";
import type { OpenCode2Requests } from "./requests.ts";
import type { ThreadState, NativeForm } from "./sessionModel.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Transport } from "./transport.ts";

export function makeOpenCode2RequestRouting(
  transport: OpenCode2Transport,
  requests: OpenCode2Requests,
  settlement: OpenCode2Settlement,
) {
  // OpenCode waits forever on unanswered requests; stop that run and keep its end from settling the next.
  const abandonRequest = Effect.fnUntraced(function* (state: ThreadState, reason: string) {
    yield* Effect.logWarning("Could not answer an OpenCode request; ending its turn.", {
      reason,
    });
    if (state.active === undefined) return;
    transport.markUnsettled(state);
    yield* settlement.finishTurn(state, {
      status: "failed",
      failure: makeProviderFailure({
        message: "OpenCode is waiting on a request Prismux couldn't answer.",
        class: "provider_error",
      }),
    });
    yield* transport.client.session
      .interrupt({ sessionID: Session.ID.make(state.sessionId) })
      .pipe(Effect.timeout("2 seconds"), Effect.ignore({ log: true }));
  });

  const onFormCreated = Effect.fnUntraced(function* (form: NativeForm) {
    const target = transport.requestTurn(form.sessionID);
    if (target === undefined) return;
    const { state } = target;
    const mapped = formQuestions(form);
    if ("questions" in mapped) {
      return yield* requests.showRequest(
        form.sessionID,
        { type: "form", id: form.id, form },
        { type: "user_input_request", questions: mapped.questions },
      );
    }
    // Cancel reports user Stop; record failure here and skip that execution end.
    yield* Effect.logWarning("Declined an OpenCode form Prismux cannot show.", {
      reason: mapped.unsupported,
    });
    const cancelled = yield* deliver(
      transport.client.session.form.cancel({ sessionID: form.sessionID, formID: form.id }),
    );
    // Cancel stops the asking child's session, not its parent; child sessions have no Stop end to skip.
    const asker = transport.threads.get(form.sessionID) ?? state;
    if (!cancelled) return yield* abandonRequest(asker, "form cancel failed");
    if (asker.subagent === undefined) transport.markUnsettled(asker);
    yield* settlement.finishTurn(asker, {
      status: "failed",
      failure: makeProviderFailure({
        message: `OpenCode asked for ${mapped.unsupported}, which Prismux can't show. The question was declined.`,
        class: "provider_error",
      }),
    });
  });

  const onAsked = Effect.fnUntraced(function* (
    asked:
      | { readonly type: "permission"; readonly request: Permission.Request }
      | { readonly type: "form"; readonly form: NativeForm },
  ) {
    const asking = asked.type === "permission" ? asked.request.sessionID : asked.form.sessionID;
    if (transport.strays.has(asking)) {
      return yield* requests.stopStaleRequest(
        asking,
        asked.type === "permission"
          ? { type: "permission", id: asked.request.id }
          : { type: "form", id: asked.form.id },
      );
    }
    const state = transport.ownerOf(asking);
    if (state === undefined) return;
    const target = transport.requestTurn(asking);
    if (target !== undefined && !target.turn.awaitingStart) {
      if (asked.type === "permission") return yield* requests.onPermissionAsked(asked.request);
      return yield* onFormCreated(asked.form);
    }
    if (state.unsettled || state.active?.awaitingStart === true) {
      yield* requests.stopStaleRequest(
        asking,
        asked.type === "permission"
          ? { type: "permission", id: asked.request.id }
          : { type: "form", id: asked.form.id },
      );
    }
  });
  return { abandonRequest, onAsked };
}
export type OpenCode2RequestRouting = ReturnType<typeof makeOpenCode2RequestRouting>;
