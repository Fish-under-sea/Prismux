import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ProviderThread,
} from "@prismux/core-contracts";
import { getModelSelectionStringOptionValue } from "@prismux/core-shared/model";
import { providerMessageTextWithAttachmentPaths } from "@prismux/provider-core/server/attachmentPrompt";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import {
  PI_PRISMUX_INTERACTION_MODE_COMMAND,
  PI_PRISMUX_SERVICE_TIER_COMMAND,
} from "../mcpExtensionSource.js";
import { buildPiRpcLaunch } from "../mcpInjection.js";
import { PI_STANDARD_SERVICE_TIER } from "../modelCapabilities.js";
import {
  findReportedPiModel,
  makePiRpcConnection,
  resolvePiModelSlug,
  piRecordField as recordField,
  piRecordString as recordString,
} from "../rpc.js";
import { PI_SESSION_TIMEOUT_MS } from "./limits.js";
import type { PiRequests } from "./requests.js";
import { PI_PROVIDER, PI_INHERIT_MODEL_SLUG, type PiServices } from "./services.js";
import type { PiSession } from "./session.js";
import {
  decodeSessionLine,
  type PiSessionEntry,
  readPiSessionEntry,
  piUserEntryInWindow,
  piTurnEntryId,
  walkPiBranch,
  type PiForkBoundary,
  piForkEntry,
} from "./sessionTree.js";
import type { PiUpdates } from "./sessionUpdates.js";
import type { PiMetrics } from "./tokenUsage.js";
import { providerRef } from "./turnState.js";

export function makePiThreads({
  services,
  session,
  updates,
  requests,
  metrics,
}: {
  readonly services: PiServices;
  readonly session: PiSession;
  readonly updates: PiUpdates;
  readonly requests: PiRequests;
  readonly metrics: PiMetrics;
}) {
  const discoverModels = Effect.fnUntraced(function* () {
    const modelsData = yield* requests
      .request({ type: "get_available_models" })
      .pipe(Effect.orElseSucceed(() => undefined));
    const models = recordField(modelsData, "models");
    if (Array.isArray(models)) {
      for (const model of models) metrics.rememberModelContextWindow(model);
      session.discoveredModels = models;
    }
  });

  // CLI --fork uses Pi's own session format and sets the destination cwd. RPC
  // switch_session/clone alone would retain the source cwd.
  const forkSessionIntoCwd = Effect.fnUntraced(function* (
    sourceFile: string,
    boundary: PiForkBoundary,
    providerThreadCreatedAt: DateTime.Utc,
  ) {
    const forkLaunch = buildPiRpcLaunch({
      launchArgs: session.resolvedLaunchArgs.args,
      environment: services.options.environment,
      mcpSession: undefined,
      extensionPath: undefined,
      shortLived: true,
      disableExtensions: true,
      disableTools: true,
    });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const forkConnection = yield* makePiRpcConnection({
          command: services.options.settings.binaryPath || "pi",
          args: [...forkLaunch.args, "--fork", sourceFile],
          cwd: session.cwd,
          env: forkLaunch.env,
        });
        yield* Stream.fromQueue(forkConnection.events).pipe(
          Stream.runDrain,
          Effect.ignore,
          Effect.forkScoped,
        );
        const beforeEntry =
          boundary.type === "nothing"
            ? null
            : yield* piForkEntry(
                boundary,
                providerThreadCreatedAt,
                forkConnection.request({ type: "get_entries" }),
              );
        if (beforeEntry !== null) {
          const result = yield* forkConnection.request({
            type: "fork",
            entryId: beforeEntry,
          });
          if (recordField(result, "cancelled") === true) {
            return yield* services.protocolError("A Pi extension cancelled the session fork");
          }
        }
        const state = yield* forkConnection.request({ type: "get_state" });
        const file = recordString(state, "sessionFile");
        if (file === undefined || file === sourceFile) {
          return yield* services.protocolError("Pi fork did not create a distinct session file");
        }
        return file;
      }),
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner));
  });

  // Old records hold entry IDs without a session file. Recover only when both
  // timestamped user entries are on the same branch in a sibling session.
  const findHistoricalForkSession = Effect.fnUntraced(function* (
    currentFile: string,
    boundary: Extract<PiForkBoundary, { type: "entry" }>,
  ) {
    const targetId = piTurnEntryId(boundary.target);
    const startedAt = boundary.target?.startedAt;
    const completedAt = boundary.target?.completedAt;
    const boundaryEnd = boundary.turn.completedAt;
    if (
      targetId === undefined ||
      startedAt == null ||
      completedAt == null ||
      boundaryEnd === null
    ) {
      return undefined;
    }
    const from = DateTime.toEpochMillis(startedAt);
    const between = DateTime.toEpochMillis(completedAt);
    const to = DateTime.toEpochMillis(boundaryEnd);
    const dir = services.path.dirname(currentFile);
    const siblings = yield* services.fileSystem
      .readDirectoryEntries(dir)
      .pipe(Effect.orElseSucceed(() => []));
    const files = siblings
      .filter((entry) => entry.type === "File" && entry.name.endsWith(".jsonl"))
      .map((entry) => services.path.join(dir, entry.name))
      .sort()
      .reverse();
    for (const file of files) {
      if (file === currentFile) continue;
      const entries = new Map<string, PiSessionEntry>();
      let leafId: string | null = null;
      const readable = yield* services.fileSystem.stream(file).pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          Effect.sync(() => {
            const entry = readPiSessionEntry(Option.getOrUndefined(decodeSessionLine(line)));
            if (entry === null) return;
            const [id, value] = entry;
            entries.set(id, value);
            leafId = id;
          }),
        ),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (
        readable &&
        piUserEntryInWindow(entries.get(targetId), from, between) &&
        piUserEntryInWindow(entries.get(boundary.entryId), between, to) &&
        walkPiBranch(entries, leafId, boundary.entryId)?.reachedStop === true &&
        walkPiBranch(entries, boundary.entryId, targetId)?.reachedStop === true
      ) {
        return file;
      }
    }
    return undefined;
  });

  const sessionFileInCwd = Effect.fnUntraced(function* (
    sessionFile: string,
    providerThreadCreatedAt: DateTime.Utc,
  ) {
    if (yield* session.sessionHeaderNamesCwd(sessionFile)) return sessionFile;
    return yield* forkSessionIntoCwd(sessionFile, { type: "nothing" }, providerThreadCreatedAt);
  });

  const registerThread = Effect.fnUntraced(
    function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput, publish = true) {
      if (session.rollbackBarrier !== null)
        return yield* services.protocolError("Cannot register a Pi thread during rollback");
      if (session.threadState !== null && session.threadState.activeTurn !== null) {
        return yield* services.protocolError("Cannot register a Pi thread while a turn is active");
      }
      if (session.pendingWake !== null) {
        const state = session.threadState;
        if (
          state !== null &&
          state === session.pendingWake.state &&
          state.providerThread.appThreadId === threadInput.threadId &&
          (threadInput.existingProviderThread === undefined ||
            threadInput.existingProviderThread.nativeThreadRef?.nativeId ===
              state.providerThread.nativeThreadRef?.nativeId)
        )
          return state.providerThread;
        return yield* services.protocolError(
          "Cannot switch Pi threads while native work is awaiting a turn",
        );
      }
      const existing = threadInput.existingProviderThread;
      const resumeId = existing?.nativeThreadRef?.nativeId;
      const needsNewSession = resumeId == null && session.registrationAttempted;
      session.registrationAttempted = true;
      // This probe replaces switch_session as a resume's first request, so it keeps the lifecycle deadline.
      // It also recovers a failed spawn session before lifecycleRequest offers to its dead queue.
      let stateData =
        resumeId != null || session.initialActivationPending
          ? yield* requests.request({ type: "get_state" }, PI_SESSION_TIMEOUT_MS)
          : undefined;
      const liveSessionFile = recordString(stateData, "sessionFile");
      // Switching replaces the session and reloads extensions, so keep an already attached file.
      const alreadyOnResumeFile =
        resumeId != null &&
        liveSessionFile !== undefined &&
        services.path.resolve(session.cwd, liveSessionFile) ===
          services.path.resolve(session.cwd, resumeId);
      if (!alreadyOnResumeFile && (resumeId != null || needsNewSession)) {
        if (session.pendingWake !== null) {
          return yield* services.protocolError(
            "Cannot switch Pi threads while native work is awaiting a turn",
          );
        }
        session.lastNativeThreadId = resumeId ?? session.lastNativeThreadId;
        // Failed lifecycle operations can still change native sessions; invalidate bindings and defaults.
        session.threadState = null;
        session.appliedModel = null;
        session.appliedThinking = null;
        session.appliedSessionName = null;
        session.baselineModel = null;
        session.baselineThinking = null;
        session.contextWindow = null;
        const result = yield* requests.lifecycleRequest(
          resumeId != null && existing !== undefined
            ? {
                type: "switch_session",
                sessionPath: yield* sessionFileInCwd(resumeId, existing.createdAt),
              }
            : { type: "new_session" },
        );
        if (recordField(result, "cancelled") === true) {
          return yield* services.protocolError("A Pi extension cancelled the session switch");
        }
        stateData = undefined;
      }
      stateData ??= yield* requests.request({ type: "get_state" });
      session.contextWindow = metrics.rememberModelContextWindow(recordField(stateData, "model"));
      // Capture each baseline before applying selections so our own choices cannot become Pi defaults.
      if (session.baselineModel === null && session.appliedModel === null) {
        const stateModel = recordField(stateData, "model");
        const provider = recordString(stateModel, "provider");
        const modelId = recordString(stateModel, "id");
        if (provider !== undefined && modelId !== undefined) {
          session.baselineModel = { provider, modelId };
        }
      }
      if (session.baselineThinking === null && session.appliedThinking === null) {
        session.baselineThinking = recordString(stateData, "thinkingLevel") ?? null;
        session.appliedThinking = session.baselineThinking;
      }
      // switch_session accepts a file path, not Pi's display session UUID.
      const nativeId = recordString(stateData, "sessionFile");
      if (nativeId === undefined) {
        return yield* services.protocolError(
          "get_state returned no persisted sessionFile",
          stateData,
        );
      }
      if (needsNewSession && nativeId === session.lastNativeThreadId) {
        return yield* services.protocolError("Pi did not create a distinct session file");
      }
      session.lastNativeThreadId = nativeId;
      const createdAt = yield* DateTime.now;
      const providerThread: OrchestrationV2ProviderThread =
        existing !== undefined
          ? {
              ...existing,
              providerSessionId: session.input.providerSessionId,
              nativeThreadRef: providerRef(nativeId),
              ...(needsNewSession ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
              status: "idle",
              updatedAt: createdAt,
            }
          : {
              id: services.idAllocator.derive.providerThread({
                driver: PI_PROVIDER,
                nativeThreadId: nativeId,
              }),
              driver: PI_PROVIDER,
              providerInstanceId: services.options.instanceId,
              providerSessionId: session.input.providerSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: providerRef(nativeId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              createdAt,
              updatedAt: createdAt,
            };
      if (
        session.threadState !== null &&
        session.threadState.providerThread.id === providerThread.id &&
        session.threadState.providerThread.appThreadId === threadInput.threadId &&
        session.threadState.providerThread.nativeThreadRef?.nativeId === resumeId
      ) {
        // A wake arriving during the reads still owns this same-session binding.
        session.threadState.providerThread = providerThread;
      } else {
        if (session.pendingWake !== null) {
          return yield* services.protocolError(
            "Cannot switch Pi threads while native work is awaiting a turn",
          );
        }
        session.threadState = {
          providerThread,
          activeTurn: null,
          supersededSessionFiles: new Set(),
        };
      }
      const [, baselineEntries] = yield* Effect.all(
        [
          session.discoveredModels === null ? discoverModels() : Effect.void,
          requests.request({ type: "get_entries" }).pipe(Effect.orElseSucceed(() => undefined)),
        ],
        { concurrency: "unbounded" },
      );
      session.lastKnownLeaf = recordString(baselineEntries, "leafId") ?? null;
      session.leafCursorStale = baselineEntries === undefined;
      if (publish)
        yield* updates.emit({
          type: "provider_thread.updated",
          driver: PI_PROVIDER,
          providerThread,
        });
      return providerThread;
    },
    (effect) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (session.registrationInProgress)
            return services.protocolError("Cannot register a Pi thread during registration");
          session.registrationInProgress = true;
          return Effect.void;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            session.registrationInProgress = false;
          }),
      ),
  );

  const applySelection = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
    const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
    // pi.setModel and /preset can change the model without an RPC event.
    // Confirm cached selections against Pi before skipping them.
    const modelCached =
      modelSelection.model !== PI_INHERIT_MODEL_SLUG &&
      modelSelection.model === session.appliedModel;
    let modelDrifted = false;
    if (modelCached || (thinking !== undefined && thinking === session.appliedThinking)) {
      const state = yield* requests.request({ type: "get_state" });
      const stateModel = recordField(state, "model");
      const piModel = `${recordString(stateModel, "provider")}/${recordString(stateModel, "id")}`;
      modelDrifted = modelCached && piModel !== session.appliedModel;
      session.appliedThinking = recordString(state, "thinkingLevel") ?? null;
    }
    if (modelSelection.model === PI_INHERIT_MODEL_SLUG) {
      if (session.appliedModel !== null && session.baselineModel !== null) {
        const restoredModel = yield* requests.request({
          type: "set_model",
          ...session.baselineModel,
        });
        session.appliedThinking = null;
        session.contextWindow = metrics.rememberModelContextWindow(restoredModel);
        session.appliedModel = null;
        const updatedAt = yield* DateTime.now;
        session.sessionEntity = {
          ...session.sessionEntity,
          model: PI_INHERIT_MODEL_SLUG,
          updatedAt,
        };
        yield* updates.emit({
          type: "provider_session.updated",
          driver: PI_PROVIDER,
          providerSession: session.sessionEntity,
        });
      }
      if (
        thinking === undefined &&
        session.baselineThinking !== null &&
        session.appliedThinking !== session.baselineThinking
      ) {
        yield* requests.request({ type: "set_thinking_level", level: session.baselineThinking });
        session.appliedThinking = session.baselineThinking;
      }
    } else if (modelDrifted || modelSelection.model !== session.appliedModel) {
      // Extensions and models.json edits can add providers after the first discovery.
      if (findReportedPiModel(modelSelection.model, session.discoveredModels) === undefined) {
        yield* discoverModels();
      }
      const parsed = resolvePiModelSlug(modelSelection.model, session.discoveredModels);
      if (parsed === null) {
        return yield* services.protocolError(
          `Pi model '${modelSelection.model}' must use provider/model format`,
        );
      }
      const selectedModel = yield* requests.request({
        type: "set_model",
        provider: parsed.provider,
        modelId: parsed.modelId,
      });
      // Pi resets thinking to the target model's configured default on set_model.
      session.appliedThinking = null;
      session.contextWindow = metrics.rememberModelContextWindow(selectedModel);
      session.appliedModel = modelSelection.model;
      const updatedAt = yield* DateTime.now;
      session.sessionEntity = { ...session.sessionEntity, model: modelSelection.model, updatedAt };
      yield* updates.emit({
        type: "provider_session.updated",
        driver: PI_PROVIDER,
        providerSession: session.sessionEntity,
      });
    }
    if (
      thinking !== undefined &&
      thinking.trim().length > 0 &&
      thinking !== session.appliedThinking
    ) {
      yield* requests.request({ type: "set_thinking_level", level: thinking });
      session.appliedThinking = thinking;
    }
    const requestedTier = getModelSelectionStringOptionValue(modelSelection, "serviceTier");
    const serviceTier =
      requestedTier === undefined || requestedTier === PI_STANDARD_SERVICE_TIER
        ? null
        : requestedTier;
    if (serviceTier !== null || session.serviceTierMayBeSet) {
      session.serviceTierMayBeSet = true;
      const result = yield* requests.request({
        type: "prompt",
        message: `/${PI_PRISMUX_SERVICE_TIER_COMMAND} ${serviceTier ?? ""}`.trimEnd(),
      });
      // Pi before 0.99 acknowledges a handled extension command without a disposition.
      const disposition = recordString(result, "disposition");
      if (disposition !== undefined && disposition !== "handled") {
        return yield* services.protocolError(
          "Prismux's Pi extension did not apply the service tier",
        );
      }
      session.serviceTierMayBeSet = serviceTier !== null;
    }
  });

  const applyInteractionMode = Effect.fnUntraced(function* (
    interactionMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["interactionMode"],
  ) {
    const wantPlan = interactionMode === "plan";
    if (!wantPlan && !session.interactionModeMayBePlan) return;
    session.interactionModeMayBePlan = true;
    const result = yield* requests.request({
      type: "prompt",
      message: `/${PI_PRISMUX_INTERACTION_MODE_COMMAND} ${wantPlan ? "plan" : "default"}`,
    });
    const disposition = recordString(result, "disposition");
    if (disposition !== undefined && disposition !== "handled") {
      return yield* services.protocolError(
        "Prismux's Pi extension did not apply the interaction mode",
      );
    }
    session.interactionModeMayBePlan = wantPlan;
  });

  const resolvePromptPayload = Effect.fnUntraced(function* (
    text: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    const message = yield* providerMessageTextWithAttachmentPaths({
      text,
      attachments,
      resolveAttachmentPath: services.host.resolveAttachmentPath,
      resolveExtractedTextPath: services.host.resolveExtractedTextPath,
    });
    for (const attachment of attachments) {
      const path = services.host.resolveAttachmentPath(attachment);
      if (path === null) continue;
      if (attachment.mimeType.startsWith("image/")) {
        const bytes = yield* services.fileSystem.readFile(path);
        images.push({
          type: "image",
          data: Buffer.from(bytes).toString("base64"),
          mimeType: attachment.mimeType,
        });
      }
    }
    return { message, images };
  });
  return {
    forkSessionIntoCwd,
    findHistoricalForkSession,
    registerThread,
    applySelection,
    applyInteractionMode,
    resolvePromptPayload,
  };
}
export type PiThreads = ReturnType<typeof makePiThreads>;
