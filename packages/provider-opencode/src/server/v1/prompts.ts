import { getModelSelectionStringOptionValue } from "@prismux/core-shared/model";
import { providerMessageTextWithAttachmentPaths } from "@prismux/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { buildRuntimeInstructions } from "@prismux/provider-core/server/runtimeInstructions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as OpenCodeRuntime from "../OpenCodeRuntime.js";
import { protocolError } from "./sdk.js";
import type { OpenCodeV1Services } from "./services.js";
import type { OpenCodeV1Settlement } from "./settlement.js";
import type { ActiveOpenCodeTurn, OpenCodeThreadState } from "./state.js";
import type { OpenCodeV1Transport } from "./transport.js";

export function makeOpenCodeV1Prompts(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
  settlement: OpenCodeV1Settlement,
) {
  const resolvePromptParts = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    if (turnInput.resume) return [];
    const text = (yield* providerMessageTextWithAttachmentPaths({
      text: turnInput.message.text,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: services.host.resolveAttachmentPath,
      resolveExtractedTextPath: services.host.resolveExtractedTextPath,
    })).trim();
    const files = OpenCodeRuntime.toOpenCodeFileParts({
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: services.host.resolveAttachmentPath,
    });
    if (text.length === 0 && files.length === 0) {
      throw protocolError("OpenCode turns require text or at least one valid attachment");
    }
    return [...(text.length === 0 ? [] : [{ type: "text" as const, text }]), ...files];
  });

  // OpenCode runs each step with the agent and system prompt of the latest
  // user message, so every prompt in a turn, steers included, repeats them.
  const turnPromptOptions = (turn: ActiveOpenCodeTurn) => {
    const agent =
      getModelSelectionStringOptionValue(turn.modelSelection, "agent") ??
      (turn.runtimePolicy.interactionMode === "plan" ? "plan" : undefined);
    const variant = OpenCodeRuntime.openCodeVariant(turn.modelSelection);
    return {
      ...(agent === undefined ? {} : { agent }),
      ...(variant === undefined ? {} : { variant }),
      system: [
        transport.orchestrationSystemPrompt,
        buildRuntimeInstructions({
          harness: "OpenCode",
          model: turn.modelSelection.model,
          runtimePolicy: turn.runtimePolicy,
        }),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  };

  // Native commands await generation; user-message receipts admit their background requests.
  const submitPrompt = Effect.fn("OpenCode.submitPrompt")(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    inputPayload: Parameters<typeof transport.client.session.promptAsync>[0] & {
      messageID: string;
      sessionID: string;
    },
    abortController: AbortController,
    messageText: string,
  ) {
    const { variant, ...payloadWithoutVariant } = inputPayload;
    const selectedVariant = yield* OpenCodeRuntime.resolveOpenCodeVariant(
      transport.client,
      inputPayload.model,
      variant,
      abortController.signal,
      transport.variantCache,
    );
    const payload = {
      ...payloadWithoutVariant,
      ...(selectedVariant === undefined ? {} : { variant: selectedVariant }),
    };
    const isSlashCandidate = messageText.trim().startsWith("/");
    const matchedCommand = isSlashCandidate
      ? OpenCodeRuntime.matchOpenCodeSlashCommand(
          messageText,
          yield* OpenCodeRuntime.loadOpenCodeCommands(transport.client).pipe(
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => []),
          ),
        )
      : null;
    if (!matchedCommand) {
      return yield* transport
        .sdkCall("session.promptAsync", payload, (signal) =>
          transport.client.session.promptAsync(payload, {
            signal: AbortSignal.any([signal, abortController.signal]),
          }),
        )
        .pipe(Effect.asVoid);
    }
    const receipt = Deferred.makeUnsafe<void>();
    transport.commandReceipts.set(payload.messageID, receipt);
    const controllers =
      transport.commandControllers.get(payload.sessionID) ?? new Set<AbortController>();
    controllers.add(abortController);
    transport.commandControllers.set(payload.sessionID, controllers);
    const generation = turn.admissionGeneration;
    const commandPayload = {
      sessionID: payload.sessionID,
      messageID: payload.messageID,
      command: matchedCommand.name,
      arguments: matchedCommand.arguments,
      ...(payload.model ? { model: `${payload.model.providerID}/${payload.model.modelID}` } : {}),
      ...(payload.agent ? { agent: payload.agent } : {}),
      ...(payload.variant ? { variant: payload.variant } : {}),
      parts: payload.parts?.filter((part) => part.type === "file") ?? [],
    };
    const request = yield* transport
      .sdkCall("session.command", commandPayload, (signal) =>
        transport.client.session.command(commandPayload, {
          signal: AbortSignal.any([signal, abortController.signal]),
        }),
      )
      .pipe(
        Effect.asVoid,
        // OpenCode answers only when generation ends; once admitted, the event stream owns the outcome.
        Effect.tapError((cause) =>
          Deferred.isDoneUnsafe(receipt) ||
          abortController.signal.aborted ||
          turn.finalized ||
          turn.admissionGeneration !== generation
            ? Effect.void
            : settlement.finalizeTurn(state, turn, "failed", {
                failure: makeProviderFailure({ cause, class: "provider_error" }),
              }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            transport.commandReceipts.delete(payload.messageID);
            controllers.delete(abortController);
            if (controllers.size === 0) transport.commandControllers.delete(payload.sessionID);
          }),
        ),
        Effect.forkIn(transport.scope),
      );
    yield* Effect.raceFirst(Fiber.join(request), Deferred.await(receipt)).pipe(
      Effect.timeout("10 seconds"),
      Effect.catchTags({
        TimeoutError: (cause) => {
          const error = new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "session.command",
            detail: "OpenCode command admission did not complete within 10 seconds.",
            cause,
          });
          abortController.abort();
          return settlement
            .finalizeTurn(state, turn, "failed", {
              failure: makeProviderFailure({ cause: error, class: "provider_error" }),
            })
            .pipe(Effect.andThen(Effect.fail(error)));
        },
      }),
    );
  });
  return { resolvePromptParts, turnPromptOptions, submitPrompt };
}
export type OpenCodeV1Prompts = ReturnType<typeof makeOpenCodeV1Prompts>;
