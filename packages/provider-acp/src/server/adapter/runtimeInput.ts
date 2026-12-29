import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { AcpBackground } from "./background.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import type { AcpAdapterV2RuntimeInput } from "./flavor.ts";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpMcpContext } from "./mcpContext.ts";
import type { AcpChildSessions } from "./nativeChildren.ts";
import type { AcpApprovals } from "./requests.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpTerminal } from "./terminalEnvironment.ts";
import type { AcpTools } from "./toolEvents.ts";
import { toolStatus } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { AcpTurnCompletion } from "./turnCompletion.ts";
import { acpSubagentStatusIsTerminal } from "./turnState.ts";

export function makeAcpRuntimeInput({
  services,
  sessionContext,
  terminal,
  sessionState,
  transport,
  background,
  runtimeState,
  childSessions,
  backgroundSettlement,
  tools,
  turnCompletion,
  approvals,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly childSessions: AcpChildSessions;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly tools: AcpTools;
  readonly turnCompletion: AcpTurnCompletion;
  readonly approvals: AcpApprovals;
}) {
  const handleRuntimeTerminationAtGeneration = (runtimeGeneration: number) =>
    transport
      .runRuntimeCallbackAtGeneration(
        runtimeGeneration,
        Effect.gen(function* () {
          yield* Ref.set(transport.runtimeRestartRequired, true);
          if (!sessionState.followsAgentWorkState) {
            // An open prompt fails with its transport. A turn held open for a running tool
            // has no prompt, so nothing else ends it.
            const held = yield* Ref.get(sessionState.activeTurn);
            if (
              services.flavor.toolOutlivesPrompt === undefined ||
              held === null ||
              !held.promptSettled ||
              held.finalized ||
              !backgroundSettlement.hasDeferredBackgroundWork(held)
            )
              return;
            for (const tool of held.tools.values()) {
              const status = toolStatus(tool.status);
              if (status === "pending" || status === "running" || status === "waiting") {
                yield* tools.emitTool(held, tool, "failed");
              }
            }
            yield* turnCompletion.finalizeTurn(
              held,
              "failed",
              makeProviderFailure({ class: "transport_error" }),
            );
            return;
          }
          sessionState.agentWork = {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "error",
          };
          for (const child of sessionState.nativeChildren.values()) {
            if (child.status !== "running") continue;
            child.status = "failed";
            child.result = null;
          }
          for (const child of sessionState.nativeChildren.values()) {
            if (
              child.subagent === undefined ||
              acpSubagentStatusIsTerminal(child.subagent.task.status)
            )
              continue;
            child.result = null;
            yield* childSessions.publishNativeChildStatus(child, "failed");
          }
          sessionState.agentRequests.clear();
          yield* Ref.set(background.wakeBuffer, []);
          yield* Ref.set(background.continuationRequested, false);
          yield* approvals.cancelPendingRuntimeRequests();
          const context = yield* Ref.get(sessionState.activeTurn);
          if (context !== null) {
            if (!context.finalized && !context.interrupted) {
              yield* turnCompletion.terminalizeOpenForegroundTools(context, "failed");
            }
            yield* turnCompletion.finalizeTurn(
              context,
              "failed",
              makeProviderFailure({ class: "transport_error" }),
            );
          }
        }),
      )
      .pipe(Effect.asVoid);
  const makeRuntimeInput = (
    runtimeGeneration: number,
    agentRequests: Set<string>,
    mcpContext: AcpMcpContext,
    resumeSessionId?: string,
    onTermination: AcpAdapterV2RuntimeInput["onTermination"] = () =>
      handleRuntimeTerminationAtGeneration(runtimeGeneration),
  ): AcpAdapterV2RuntimeInput => {
    return {
      cwd: sessionContext.input.runtimePolicy.cwd ?? process.cwd(),
      runtimePolicy: sessionContext.input.runtimePolicy,
      ...(sessionContext.input.runtimePolicy.workspace === undefined
        ? {}
        : { extraRoots: sessionContext.input.runtimePolicy.workspace.extraRoots }),
      mcpServers: mcpContext.servers,
      acpMcpServers: mcpContext.acpServers,
      httpMcpServers: mcpContext.httpServers,
      ...(mcpContext.processEnvironment === undefined
        ? {}
        : { processEnvironment: mcpContext.processEnvironment }),
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      interruptPromptOnCancel: services.flavor.interruptPromptOnCancel ?? false,
      clientCapabilities: {
        fs: {
          readTextFile: services.flavor.clientFileSystem !== undefined,
          writeTextFile: services.flavor.clientFileSystem?.writeTextFile !== undefined,
        },
        terminal: terminal.clientTerminals !== undefined,
        elicitation: { form: {}, ...(services.flavor.onUrlElicitation ? { url: {} } : {}) },
        ...(services.flavor.clientCapabilitiesMeta
          ? { _meta: services.flavor.clientCapabilitiesMeta }
          : {}),
      },
      clientInfo: { name: "prismux", version: "0.0.0" },
      onTermination: (error) =>
        Effect.sync(() => agentRequests.clear()).pipe(Effect.andThen(onTermination(error))),
      ...(runtimeState.promptInactivityTimeoutMillis === undefined
        ? {}
        : {
            onIncomingRequest: (requestId: string) =>
              Effect.sync(() => {
                agentRequests.add(requestId);
              }),
          }),
      onOutgoingResponseFailure: (requestId, error) =>
        Ref.modify(transport.nativeResponseAcknowledgements, (current) => {
          const entry = current.get(requestId);
          if (entry === undefined || entry.generation !== runtimeGeneration) {
            return [
              transport.emitNativeResponseLifecycle({
                type: "late_noop",
                generation: runtimeGeneration,
                requestId,
              }),
              current,
            ] as const;
          }
          const updated = new Map(current);
          updated.delete(requestId);
          return [
            Deferred.fail(entry.acknowledgement, error).pipe(
              Effect.andThen(
                transport.emitNativeResponseLifecycle({
                  type: "removed",
                  generation: runtimeGeneration,
                  requestId,
                }),
              ),
              Effect.asVoid,
            ),
            updated,
          ] as const;
        }).pipe(
          Effect.flatten,
          Effect.andThen(runtimeState.closeAgentRequest(agentRequests, requestId)),
        ),
      onOutgoingResponse: (requestId) =>
        Ref.modify(transport.nativeResponseAcknowledgements, (current) => {
          const entry = current.get(requestId);
          if (entry === undefined || entry.generation !== runtimeGeneration) {
            return [
              transport.emitNativeResponseLifecycle({
                type: "late_noop",
                generation: runtimeGeneration,
                requestId,
              }),
              current,
            ] as const;
          }
          const updated = new Map(current);
          updated.delete(requestId);
          return [
            Deferred.succeed(entry.acknowledgement, undefined).pipe(
              Effect.andThen(
                transport.emitNativeResponseLifecycle({
                  type: "removed",
                  generation: runtimeGeneration,
                  requestId,
                }),
              ),
              Effect.asVoid,
            ),
            updated,
          ] as const;
        }).pipe(
          Effect.flatten,
          Effect.andThen(runtimeState.closeAgentRequest(agentRequests, requestId)),
        ),
      ...(runtimeState.nativeLogging?.requestLogger === undefined
        ? {}
        : { requestLogger: runtimeState.nativeLogging.requestLogger }),
      protocolLogging: runtimeState.nativeLogging?.protocolLogging ?? {
        logIncoming: false,
        logOutgoing: false,
        logger: () => Effect.void,
      },
    };
  };
  return { handleRuntimeTerminationAtGeneration, makeRuntimeInput };
}
export type AcpRuntimeInput = ReturnType<typeof makeAcpRuntimeInput>;
