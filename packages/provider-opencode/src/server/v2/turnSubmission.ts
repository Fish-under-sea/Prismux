import { Session, Skill } from "@opencode/client/effect";
import { Mcp } from "@opencode/schema/mcp";
import {
  parseGoalCommand,
  type ChatAttachment,
  type OrchestrationV2ProviderTurn,
} from "@prismux/core-contracts";
import { compareSemverVersions } from "@prismux/core-shared/semver";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@prismux/provider-core/server/attachmentPrompt";
import { buildContextInjectionTurnItem } from "@prismux/provider-core/server/contextInjectionTracker";
import { prismuxOrchestrationSystemPrompt } from "@prismux/provider-core/server/orchestrationInstructions";
import {
  parseLeadingPlanCommand,
  PRISMUX_STRUCTURED_PLAN_INSTRUCTIONS,
  stripLeadingPlanCommandForProvider,
} from "@prismux/provider-core/server/proposedPlanExtraction";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { buildRuntimeInstructions } from "@prismux/provider-core/server/runtimeInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as NodeURL from "node:url";
import {
  ref,
  isContinuation,
  wakeTurnId,
  turnPromptId,
  commandOf,
  skillMentions,
} from "./eventModel.ts";
import type { OpenCode2Access } from "./modelAccess.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import type { OpenCode2Projection } from "./projection.ts";
import type { OpenCode2Recovery } from "./recovery.ts";
import { INVENTORY_TIMEOUT } from "./recoveryPolicy.ts";
import type { OpenCode2Services } from "./services.ts";
import type { ActiveTurn, ThreadState } from "./sessionModel.ts";
import type { OpenCode2Settlement } from "./settlement.ts";
import type { OpenCode2Transport } from "./transport.ts";
import { INSTRUCTIONS_KEY, MCP_TOOL_RELOAD_SETTLE, ACTIVE_CHECK_TIMEOUT } from "./turnPolicy.ts";

export const makeOpenCode2TurnSubmission = Effect.fnUntraced(function* ({
  services,
  transport,
  projection,
  access,
  settlement,
  recovery,
}: {
  readonly services: OpenCode2Services;
  readonly transport: OpenCode2Transport;
  readonly projection: OpenCode2Projection;
  readonly access: OpenCode2Access;
  readonly settlement: OpenCode2Settlement;
  readonly recovery: OpenCode2Recovery;
}) {
  const promptText = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    const rawText =
      turnInput.runtimePolicy.interactionMode === "plan" &&
      parseLeadingPlanCommand(turnInput.message.text).matched
        ? stripLeadingPlanCommandForProvider(turnInput.message.text)
        : turnInput.message.text;
    const resolved = (yield* providerMessageTextWithAttachmentPaths({
      text: rawText,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: services.host.resolveAttachmentPath,
      resolveExtractedTextPath: services.host.resolveExtractedTextPath,
    })).trim();
    if (turnInput.runtimePolicy.interactionMode === "plan") {
      return resolved.length > 0
        ? `${resolved}\n\n${PRISMUX_STRUCTURED_PLAN_INSTRUCTIONS}`
        : PRISMUX_STRUCTURED_PLAN_INSTRUCTIONS;
    }
    return resolved;
  });

  const promptFiles = Effect.fnUntraced(function* (attachments: ReadonlyArray<ChatAttachment>) {
    const files: Array<{ uri: string; name: string }> = [];
    // An external server may not share T3's attachment directory.
    if (transport.connection.external) return files;
    for (const attachment of attachments) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = services.host.resolveAttachmentPath(attachment);
      if (path === null) continue;
      // OpenCode rejects the whole prompt if an attached file is missing.
      const exists = yield* services.fileSystem
        .exists(path)
        .pipe(Effect.orElseSucceed(() => false));
      if (exists) files.push({ uri: NodeURL.pathToFileURL(path).href, name: attachment.name });
    }
    return files;
  });

  const removeMcp = (mcp: { readonly name: string; readonly directory: string }) =>
    Effect.suspend(() =>
      transport.client.mcp.remove({ server: mcp.name, location: { directory: mcp.directory } }),
    ).pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: true }));

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      transport.sessionCommandPrefixes.clearAll();
    }).pipe(
      Effect.andThen(
        Effect.forEach(
          [...transport.threads.values()].flatMap((state) =>
            state.mcp === undefined ? [] : [state.mcp],
          ),
          removeMcp,
          { concurrency: 8, discard: true },
        ),
      ),
    ),
  );

  const prepareTurn = Effect.fnUntraced(function* (
    sessionId: string,
    state: ThreadState,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) {
    transport.sessionCommandPrefixes.syncRuntimeMode(
      sessionId,
      turnInput.runtimePolicy.runtimeMode,
    );
    const mcpSession = yield* services.mcpSessions.read(turnInput.threadId);
    const directory = turnInput.runtimePolicy.cwd ?? services.host.paths.cwd;
    const name = yield* services.mcpServerNameFor(turnInput.threadId);
    // An external server may not reach T3's MCP endpoint, as with 1.x.
    const wanted =
      mcpSession === undefined || transport.connection.external
        ? undefined
        : { name, directory, credential: mcpSession.authorizationHeader };
    if (
      state.mcp !== undefined &&
      (wanted === undefined ||
        state.mcp.directory !== wanted.directory ||
        state.mcp.credential !== wanted.credential)
    ) {
      yield* removeMcp(state.mcp);
      state.mcp = undefined;
    }
    // Idle Location eviction drops runtime MCP servers without clearing T3's cache.
    // Re-adding an unchanged config keeps its existing connection.
    let mcpAvailable = false;
    if (wanted !== undefined) {
      const fresh = state.mcp === undefined;
      mcpAvailable = yield* transport.client.mcp
        .add({
          server: name,
          location: { directory },
          config: new Mcp.RemoteConfig({
            type: "remote",
            url: mcpSession!.endpoint,
            headers: {
              Authorization: wanted.credential,
              "prismux-tool-exposure": "gateway",
            },
            oauth: false,
          }),
        })
        .pipe(
          Effect.timeout(INVENTORY_TIMEOUT),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not add Prismux's MCP server to OpenCode.", cause).pipe(
              Effect.as(false),
            ),
          ),
        );
      if (mcpAvailable) state.mcp = wanted;
      // Before 2.2.6, OpenCode loads a new server's tools 100 ms after it connects, and a prompt sent sooner lacks them.
      if (
        mcpAvailable &&
        fresh &&
        compareSemverVersions(transport.connection.version, "2.2.6") < 0
      ) {
        yield* Effect.sleep(MCP_TOOL_RELOAD_SETTLE);
      }
    }
    const isSubagent = turnInput.appThread.lineage.relationshipToParent === "subagent";
    const persistedInstructions =
      state.providerThread.nativeMetadata?.openCodeFrozenInstructions ??
      turnInput.providerThread.nativeMetadata?.openCodeFrozenInstructions;
    // Freeze Turn-1 instructions per native session so Turn 2+ keyword changes never
    // rewrite the OpenCode instruction entry and invalidate upstream prompt caches.
    const instructions =
      state.instructions ??
      persistedInstructions ??
      [
        buildRuntimeInstructions({
          harness: "OpenCode",
          model: turnInput.modelSelection.model,
          runtimePolicy: turnInput.runtimePolicy,
          prompt: turnInput.message.text,
          isSubagent,
        }),
        prismuxOrchestrationSystemPrompt(
          mcpAvailable,
          mcpSession?.capabilities?.has("device") === true,
          {
            prompt: turnInput.message.text,
            isSubagent,
            hasOpenDeviceSession: mcpSession?.hasOpenDeviceSession === true,
            hasOpenPreview: mcpSession?.hasOpenPreview === true,
            hasLinkedEnvironments: mcpSession?.hasLinkedEnvironments === true,
          },
        ),
        mcpAvailable && !isSubagent
          ? "To wait for a background shell you started (tests, a build), call `prismux_background_wait` with its shell ID before you end your turn. Do not mark work you leave running, or PRs."
          : undefined,
      ]
        .filter((part) => part !== undefined && part.length > 0)
        .join("\n\n");
    if (state.instructions === undefined) {
      yield* transport.client.session.instructions.entry.put({
        sessionID: Session.ID.make(sessionId),
        key: INSTRUCTIONS_KEY,
        value: instructions,
      });
      state.instructions = instructions;
    }
    if (persistedInstructions === undefined) {
      state.providerThread = {
        ...state.providerThread,
        nativeMetadata: {
          ...state.providerThread.nativeMetadata,
          openCodeFrozenInstructions: instructions,
        },
        updatedAt: yield* DateTime.now,
      };
      yield* transport.emitProviderThread(state);
    }
  });

  const markBefore = (sessionId: string, before: string | null) =>
    Effect.sync(() => {
      const turn = transport.threads.get(sessionId)?.active;
      if (turn !== undefined) turn.before = before;
    });

  const beginTurn = Effect.fn("OpenCode2Adapter.beginTurn")(function* (
    state: ThreadState,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    awaitingStart: boolean,
  ) {
    const startedAt = yield* DateTime.now;
    const nativeTurnId = `${state.sessionId}:attempt:${turnInput.attemptId}`;
    const providerTurn: OrchestrationV2ProviderTurn = {
      id: services.idAllocator.derive.providerTurn({ driver: services.driver, nativeTurnId }),
      providerThreadId: turnInput.providerThread.id,
      nodeId: turnInput.rootNodeId,
      runAttemptId: turnInput.attemptId,
      nativeTurnRef: ref(
        isContinuation(turnInput)
          ? wakeTurnId(state.sessionId, turnInput.attemptId)
          : turnPromptId(state.sessionId, turnInput.attemptId),
        "weak",
      ),
      ordinal: turnInput.providerTurnOrdinal,
      status: "running",
      startedAt,
      completedAt: null,
    };
    const turn = projection.makeTurn(turnInput, providerTurn, { scope: "", awaitingStart });
    if (recovery.streamFailure !== undefined) {
      return yield* new ProviderAdapter.ProviderAdapterEventStreamError({
        driver: services.driver,
        providerSessionId: transport.input.providerSessionId,
        cause: recovery.streamFailure,
      });
    }
    state.active = turn;
    state.sessionScopedBackground = false;
    yield* projection.emitProviderTurn(state, turn, providerTurn);
    if (
      !isContinuation(turnInput) &&
      !turnInput.resume &&
      turnInput.restartContinuationOfRunId === undefined
    ) {
      // Observe stable runtime instructions without prompt-keyword-dependent sections so
      // changing message wording across turns never churns `runtime-context` into "已更新".
      const stableRuntimeInstructions = buildRuntimeInstructions({
        harness: "OpenCode",
        model: turnInput.modelSelection.model,
        runtimePolicy: turnInput.runtimePolicy,
        pullRequestLinking: false,
        isSubagent: turnInput.appThread.lineage.relationshipToParent === "subagent",
      });
      const observedInjections = services.contextInjectionTracker.observeTurn({
        providerThreadId: String(turnInput.providerThread.id),
        agent: "opencode",
        cwd: turnInput.runtimePolicy.cwd ?? state.directory,
        homeDir: services.hostHomeDir,
        env: services.hostEnvironment,
        platform: services.hostPlatform,
        branch: turnInput.appThread.branch,
        runtimeMode: turnInput.runtimePolicy.runtimeMode,
        interactionMode: turnInput.runtimePolicy.interactionMode,
        model: turnInput.modelSelection.model,
        alreadyHasTurns:
          turnInput.providerTurnOrdinal > 1 || turnInput.nativeThreadHasTurns === true,
        ...(stableRuntimeInstructions ? { prismuxInstructions: stableRuntimeInstructions } : {}),
      });
      for (const injection of observedInjections) {
        const nativeId = `context-injection:${providerTurn.id}:${injection.sourceKey}:${injection.digest.slice(0, 12)}`;
        const base = projection.itemBase(
          state,
          turn,
          nativeId,
          "completed",
          startedAt,
          startedAt,
          startedAt,
        );
        yield* transport.emit({
          type: "turn_item.updated",
          driver: services.driver,
          turnItem: buildContextInjectionTurnItem({
            id: base.id,
            threadId: base.threadId,
            runId: base.runId,
            nodeId: turnInput.rootNodeId,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: ref(nativeId, "weak"),
            ordinal: base.ordinal,
            occurredAt: startedAt,
            payload: injection,
          }),
        });
      }
    }
    state.providerThread = {
      ...state.providerThread,
      status: "active",
      firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
      lastRunOrdinal: turnInput.runOrdinal,
      updatedAt: startedAt,
    };
    yield* transport.emitProviderThread(state);
    yield* transport.setSessionStatus("running", null);
    return turn;
  });

  const listSkills = (location: { readonly directory: string }) =>
    transport.client.skill.list({ location }).pipe(
      Effect.timeout(INVENTORY_TIMEOUT),
      Effect.map((list) => new Set<string>(list.data.map((skill) => skill.id))),
      Effect.orElseSucceed(() => new Set<string>()),
    );

  // A directory OpenCode is still scanning lists none or some of its skills.
  // OpenCode 2.2.5 answers its model list only once the scan has ended (observed, not documented).
  const skillsMentioned = Effect.fnUntraced(function* (
    location: { readonly directory: string },
    mentions: ReadonlyArray<string>,
  ) {
    const known = yield* listSkills(location);
    if (mentions.some((name) => !known.has(name))) {
      yield* access.readModels(location.directory);
      for (const name of yield* listSkills(location)) known.add(name);
    }
    return mentions.filter((name) => known.has(name));
  });

  const submit = Effect.fnUntraced(function* (
    sessionId: string,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    state: ThreadState,
    turn: ActiveTurn,
  ) {
    const sessionID = Session.ID.make(sessionId);
    const sending = () => {
      if (state.active !== turn || turn.interrupted) return false;
      turn.unsent = false;
      return true;
    };
    const finishControl = transport.lock.withPermit(
      Effect.suspend(() =>
        state.active === turn ? settlement.finishTurn(state, { status: "completed" }) : Effect.void,
      ),
    );
    const text = turnInput.message.text.trim();
    const bare = turnInput.message.attachments.length === 0;
    const id = turnPromptId(sessionId, turnInput.attemptId);
    const goalCommand = transport.supportsNativeGoals()
      ? parseGoalCommand(turnInput.message)
      : null;
    if (goalCommand?.type === "show") {
      if (!sending()) return;
      yield* transport.readGoal(state);
      return yield* finishControl;
    }
    if (bare && text.toLowerCase() === "/compact") {
      if (!sending()) return;
      return yield* transport.client.session.compact({ sessionID, id }).pipe(Effect.asVoid);
    }
    const location = { directory: turnInput.runtimePolicy.cwd ?? services.host.paths.cwd };
    const isLeadingPlan =
      turnInput.runtimePolicy.interactionMode === "plan" && parseLeadingPlanCommand(text).matched;
    const command = bare && !isLeadingPlan ? commandOf(text) : undefined;
    if (command !== undefined) {
      const commands = yield* transport.client.command.list({ location }).pipe(
        Effect.timeout(INVENTORY_TIMEOUT),
        Effect.map((list) => list.data),
        Effect.orElseSucceed(() => []),
      );
      const matched = commands.find(
        (entry) => entry.name.toLowerCase() === command.name.toLowerCase(),
      );
      if (matched !== undefined) {
        const canonicalCommand = { ...command, name: matched.name };
        // session.command neither accepts nor returns our ID; record the preceding history boundary.
        const newest = yield* transport.client.message.list({ sessionID, order: "desc", limit: 1 });
        const before = newest.data[0]?.id ?? null;
        yield* markBefore(sessionId, before);
        if (!sending()) return;
        if (goalCommand?.type === "pause" || goalCommand?.type === "clear") {
          // OpenCode rejects pausing or clearing a missing goal; Codex treats that as a no-op.
          yield* transport.client.session.command({ sessionID, ...canonicalCommand }).pipe(
            Effect.catchIf(
              (error) =>
                error._tag === "CommandExecutionError" && error.message === "No goal is set.",
              () => Effect.void,
            ),
          );
          return yield* finishControl;
        }
        yield* transport.client.session.command({ sessionID, ...canonicalCommand });
        // A command that never prompts the model starts no execution, so no event ends its turn.
        const idle = () => state.active === turn && !transport.busy.has(sessionId);
        if (!idle()) return;
        const active = yield* transport.client.session
          .active()
          .pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
        if (active._tag === "None") {
          return yield* Effect.logWarning("Could not check whether an OpenCode command started.");
        }
        if (sessionId in active.value) return;
        // An execution that already ended left history behind; its events may still trail this reply.
        const ran = yield* OpenCode2Client.paginate(
          { sessionID, order: "desc" as const, limit: 1 },
          transport.client.message.list,
        ).pipe(
          Stream.takeWhile((message) => message.id !== before),
          Stream.filter(
            (message) =>
              message.type === "user" || message.type === "assistant" || message.type === "idle",
          ),
          Stream.runHead,
          Effect.timeout(ACTIVE_CHECK_TIMEOUT),
          Effect.option,
        );
        if (ran._tag === "None") {
          return yield* Effect.logWarning("Could not check whether an OpenCode command ran.");
        }
        if (ran.value._tag === "Some") return;
        return yield* transport.lock.withPermit(
          Effect.suspend(() =>
            idle()
              ? settlement.endExecution(state, turn, {
                  status: turn.interrupted ? "interrupted" : "completed",
                })
              : Effect.void,
          ),
        );
      }
    }
    const mentions = skillMentions(text);
    const skills = mentions.length === 0 ? [] : yield* skillsMentioned(location, mentions);
    const files = yield* promptFiles(turnInput.message.attachments);
    const messageText = turnInput.resume ? "" : yield* promptText(turnInput);
    if (!sending()) return;
    return yield* transport.client.session
      .prompt({
        sessionID,
        id,
        text: messageText,
        ...(files.length === 0 ? {} : { files }),
        ...(skills.length === 0 ? {} : { skills: skills.map((id) => ({ id: Skill.ID.make(id) })) }),
      })
      .pipe(Effect.asVoid);
  });
  return { promptFiles, removeMcp, prepareTurn, beginTurn, submit };
});
export type OpenCode2TurnSubmission = Effect.Success<
  ReturnType<typeof makeOpenCode2TurnSubmission>
>;
