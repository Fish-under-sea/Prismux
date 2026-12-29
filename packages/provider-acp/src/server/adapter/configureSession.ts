import {
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type ThreadId,
  isRuntimeModeAbove,
} from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import { findModelConfigOption } from "../runtimeModel.ts";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
  isAcpThoughtLevelOption,
} from "../sessionConfig.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import {
  AcpModelSelectionError,
  acpSupportsImagePrompts,
  canSwitchModelInSession,
  negotiatedCapabilities,
} from "./capabilities.ts";
import type { AcpSessionContext } from "./identities.ts";
import { acpMcpActivation } from "./mcpContext.ts";
import { ACP_DEFERRED_FINALIZE_DEBOUNCE, ACP_OPEN_REPLY_QUIET_LIMIT } from "./promptPolicy.ts";
import type { AcpRuntimeLifecycle } from "./runtimeLifecycle.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpTerminal } from "./terminalEnvironment.ts";
import { isAcpPlanModeId } from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { AcpTurnCompletion } from "./turnCompletion.ts";

export const makeAcpConfiguration = Effect.fnUntraced(function* ({
  services,
  sessionContext,
  terminal,
  sessionState,
  transport,
  runtimeState,
  backgroundSettlement,
  turnCompletion,
  runtimeLifecycle,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly runtimeState: AcpRuntimeState;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly turnCompletion: AcpTurnCompletion;
  readonly runtimeLifecycle: AcpRuntimeLifecycle;
}) {
  // Read before the session exists: its own config updates replace what the client showed.
  const unsetOptionDefaults = yield* services.flavor.unsetOptionDefaults ?? Effect.succeed([]);
  const initialStart = yield* Effect.result(
    runtimeLifecycle.startAcpRuntime(
      sessionContext.input.threadId,
      sessionContext.input.initialNativeThreadId,
    ),
  );
  const started = Result.isSuccess(initialStart)
    ? initialStart.success
    : yield* Effect.gen(function* () {
        const failedMethod =
          "method" in initialStart.failure ? initialStart.failure.method : undefined;
        if (
          sessionContext.input.initialNativeThreadId === undefined ||
          (failedMethod !== "session/load" && failedMethod !== "session/resume")
        ) {
          return yield* initialStart.failure;
        }
        yield* Ref.set(sessionState.initialSessionActivationFailure, {
          sessionId: sessionContext.input.initialNativeThreadId,
          error: initialStart.failure,
        });
        sessionContext.itemIdentityVersion = 2;
        yield* Ref.set(transport.runtimeRestartRequired, false);
        terminal.prepareClaimableTerminalEnvironment(
          yield* services.readMcpContext(sessionContext.input.threadId),
        );
        return yield* runtimeLifecycle.startAcpRuntime(sessionContext.input.threadId);
      });
  yield* Ref.set(sessionState.activeSessionId, started.sessionId);
  yield* Ref.set(sessionState.loadingSessionId, null);
  yield* sessionState.setActiveSessionSetup(started);
  terminal.rememberTerminalEnvironment(
    started.sessionId,
    yield* services.readMcpContext(sessionContext.input.threadId),
  );
  yield* runtimeState.runtime.drainEvents;
  const steersWithPrompt = services.flavor.steersWithPrompt?.(started.initializeResult) === true;
  const steersNatively = services.flavor.steering?.supported?.(started.initializeResult) === true;
  const capabilities = negotiatedCapabilities(
    yield* services.readCapabilities,
    started,
    services.flavor.modelOptionArrivesLate === true,
    services.flavor.forkFromTurn?.supported(started.initializeResult) === true,
    steersWithPrompt || steersNatively,
  );
  const canLoadSession = started.initializeResult.agentCapabilities?.loadSession === true;
  const canResumeSession =
    started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null;
  const supportsImagePrompts = acpSupportsImagePrompts({
    flavorSupportsImagePrompts: services.flavor.supportsImagePrompts,
    negotiatedImage: started.initializeResult.agentCapabilities?.promptCapabilities?.image === true,
  });

  const activateSession = Effect.fnUntraced(function* (
    sessionId: string,
    threadId: ThreadId | null,
  ) {
    const initialFailure = yield* Ref.modify(
      sessionState.initialSessionActivationFailure,
      (failure) =>
        failure?.sessionId === sessionId ? [failure.error, null] : [undefined, failure],
    );
    if (initialFailure !== undefined) {
      return yield* initialFailure;
    }
    const mcpContext = yield* services.readMcpContext(threadId);
    const activationOptions = acpMcpActivation(mcpContext);
    terminal.prepareTerminalEnvironment(mcpContext, sessionId);
    yield* Ref.set(sessionState.loadingSessionId, sessionId);
    const activated = yield* Effect.gen(function* () {
      return canLoadSession
        ? yield* runtimeState.runtime.loadSession(sessionId, activationOptions)
        : canResumeSession
          ? yield* runtimeState.runtime.resumeSession(sessionId, activationOptions)
          : yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: services.driver,
              detail: `ACP driver cannot load or resume session ${sessionId}`,
            });
    }).pipe(Effect.onError(() => Ref.set(sessionState.loadingSessionId, null)));
    terminal.rememberTerminalEnvironment(
      activated.sessionId,
      yield* services.readMcpContext(threadId),
    );
    return activated;
  });

  const validateModelSelection = Effect.fn("AcpAdapterV2.validateModelSelection")(function* (
    modelSelection: ModelSelection,
  ) {
    const model = services.flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
    if (
      services.flavor.applyModelSelection !== undefined ||
      model.length === 0 ||
      model === "default" ||
      model === "auto" ||
      services.flavor.customModels?.includes(model) === true
    )
      return;
    const option = findModelConfigOption(yield* runtimeState.runtime.getConfigOptions);
    const models = (yield* Ref.get(sessionState.activeSessionSetup))?.sessionSetupResult.models;
    const available =
      option?.type === "select"
        ? flattenSelectChoices(option.options).some((choice) => choice.value === model)
        : models?.availableModels.some((choice) => choice.modelId === model);
    if (available === false) {
      return yield* new AcpModelSelectionError({
        model: modelSelection.model,
        cause: EffectAcpErrors.AcpRequestError.invalidParams(
          "The requested model is not available in this session.",
        ),
      });
    }
  });

  const configureSession = Effect.fnUntraced(function* (
    startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    modelSelection: ModelSelection,
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    unsetOptionDefaults: NonNullable<ModelSelection["options"]> = [],
  ) {
    yield* Ref.set(sessionState.activeSelection, null);
    yield* validateModelSelection(modelSelection);
    const requestedModel = services.flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
    // Invalid params is the agent refusing the value, and the runtime
    // raises the same code when the session's model option does not offer
    // it. Other failures, such as sign-in or a lost connection, keep their
    // own error.
    const rejectedModel = (error: EffectAcpErrors.AcpError) =>
      error._tag === "AcpRequestError" && error.code === -32602
        ? new AcpModelSelectionError({ model: modelSelection.model, cause: error })
        : error;
    let appliedModel: string | undefined;
    if (services.flavor.applyModelSelection !== undefined) {
      appliedModel = yield* services.flavor
        .applyModelSelection({
          runtime: runtimeState.runtime,
          startResult,
          modelSelection,
        })
        .pipe(Effect.mapError(rejectedModel));
    } else if (requestedModel.length > 0) {
      // Stored catalog choices can expire; explicitly configured custom IDs
      // are validated by the agent instead.
      const isCustomModel = services.flavor.customModels?.includes(requestedModel) === true;
      const modelOption = findModelConfigOption(yield* runtimeState.runtime.getConfigOptions);
      const modelState = startResult.sessionSetupResult.models;
      if (modelOption?.type === "select") {
        if (
          isCustomModel ||
          flattenSelectChoices(modelOption.options).some(
            (choice) => choice.value === requestedModel,
          )
        ) {
          if (
            services.flavor.alwaysSetModel === true ||
            modelOption.currentValue !== requestedModel
          ) {
            yield* runtimeState.runtime
              .setConfigOption(modelOption.id, requestedModel, {
                resendCurrentValue: services.flavor.alwaysSetModel === true,
              })
              .pipe(Effect.mapError(rejectedModel));
          }
          appliedModel = requestedModel;
        }
      } else if (
        modelState != null &&
        (isCustomModel ||
          modelState.availableModels.some((model) => model.modelId === requestedModel))
      ) {
        if (modelState.currentModelId !== requestedModel) {
          yield* runtimeState.runtime
            .setSessionModel(requestedModel)
            .pipe(Effect.mapError(rejectedModel));
        }
        appliedModel = requestedModel;
      }
    }
    if (appliedModel !== undefined) {
      const applied = appliedModel;
      yield* Ref.update(sessionState.activeSessionSetup, (setup) => {
        if (setup === null) {
          return setup;
        }
        const models = setup.sessionSetupResult.models;
        if (models == null || models.currentModelId === applied) {
          return setup;
        }
        return {
          ...setup,
          sessionSetupResult: {
            ...setup.sessionSetupResult,
            models: { ...models, currentModelId: applied },
          },
        };
      });
    }
    const configOptions = yield* runtimeState.runtime.getConfigOptions;
    // A picked mode applies only when the flavor places it within the bound; an unknown mode
    // could be the agent's own skip-approval mode. Modes known to be permission levels are
    // also bounded by the thread's runtime mode, so model options cannot widen it.
    const ceiling =
      services.flavor.runtimeModeForSessionMode === undefined ||
      (runtimePolicy.maxRuntimeMode !== undefined &&
        isRuntimeModeAbove(runtimePolicy.runtimeMode, runtimePolicy.maxRuntimeMode))
        ? runtimePolicy.maxRuntimeMode
        : runtimePolicy.runtimeMode;
    const isModeChoice = (id: string) =>
      id === ACP_SESSION_MODE_OPTION_ID ||
      configOptions.some(
        (option) =>
          option.id === id &&
          (option.category === "mode" || option.category === "collaboration_mode"),
      );
    const withinCeiling = (selection: { readonly id: string; readonly value: unknown }) => {
      if (ceiling === undefined || ceiling === "full-access" || !isModeChoice(selection.id)) {
        return true;
      }
      const granted =
        typeof selection.value === "string"
          ? services.flavor.runtimeModeForSessionMode?.(selection.value)
          : undefined;
      return granted !== undefined && !isRuntimeModeAbove(granted, ceiling);
    };
    const explicitSelections = modelSelection.options ?? [];
    const implicitSelections = unsetOptionDefaults.filter(
      (implicit) => !explicitSelections.some((selection) => selection.id === implicit.id),
    );
    const optionSelections = [...explicitSelections, ...implicitSelections].flatMap((selection) => {
      if (services.flavor.ownedModelOptionIds?.includes(selection.id) === true) return [];
      if (!withinCeiling(selection)) return [];
      return [selection.value === ACP_EMPTY_OPTION_VALUE ? { ...selection, value: "" } : selection];
    });
    const availableConfigIds = new Set(configOptions.map((option) => option.id));
    const thoughtLevelOption = configOptions.find(isAcpThoughtLevelOption);
    const THOUGHT_OPTION_ALIAS_IDS = new Set([
      "reasoningEffort",
      "reasoning_effort",
      "effort",
      "reasoning",
      "variant",
      "thought_level",
      "thoughtLevel",
      "thinking_level",
      "thinkingLevel",
      "thinking",
    ]);
    const hasNativeConfigWithSyntheticModeId = availableConfigIds.has(ACP_SESSION_MODE_OPTION_ID);
    const modeSelection = hasNativeConfigWithSyntheticModeId
      ? undefined
      : optionSelections.find((selection) => selection.id === ACP_SESSION_MODE_OPTION_ID);
    const rawConfigSelections = hasNativeConfigWithSyntheticModeId
      ? optionSelections
      : optionSelections.filter((selection) => selection.id !== ACP_SESSION_MODE_OPTION_ID);
    // Map generic reasoning option aliases (e.g. `reasoningEffort` from Chief config) onto
    // the live ACP session's advertised thought-level option id (e.g. `thought_level`).
    const configSelections = rawConfigSelections.map((selection) => {
      if (
        !availableConfigIds.has(selection.id) &&
        thoughtLevelOption !== undefined &&
        THOUGHT_OPTION_ALIAS_IDS.has(selection.id)
      ) {
        return { ...selection, id: thoughtLevelOption.id };
      }
      return selection;
    });
    // Probe descriptors union models; skip options absent from the live session and use agent defaults.
    const unsupportedConfigIds = configSelections
      .map((selection) => selection.id)
      .filter((id) => !availableConfigIds.has(id));
    if (unsupportedConfigIds.length > 0) {
      yield* Effect.logWarning("ACP session does not expose requested configuration option(s)", {
        driver: services.driver,
        sessionId: startResult.sessionId,
        optionIds: unsupportedConfigIds,
      });
    }
    for (const selection of configSelections) {
      if (!availableConfigIds.has(selection.id)) continue;
      // Advertised values union models; skip per-model rejections instead of failing session open.
      const option = configOptions.find((candidate) => candidate.id === selection.id);
      let valueToApply = selection.value;
      if (option !== undefined && option.type === "select" && typeof valueToApply === "string") {
        const advertisedValues = option.options.flatMap((entry) =>
          "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
        );
        if (!advertisedValues.includes(valueToApply)) {
          const lower = valueToApply.trim().toLowerCase();
          const matchedCaseInsensitive = advertisedValues.find(
            (candidate) => candidate.trim().toLowerCase() === lower,
          );
          if (matchedCaseInsensitive !== undefined) {
            valueToApply = matchedCaseInsensitive;
          } else {
            continue;
          }
        }
      }
      if (
        option !== undefined &&
        option.type === "select" &&
        option.currentValue === valueToApply
      ) {
        continue;
      }
      yield* runtimeState.runtime.setConfigOption(selection.id, valueToApply).pipe(
        Effect.catchTags({
          AcpRequestError: (error) =>
            error.code === -32602
              ? Effect.logWarning("ACP session rejected a configuration option value", {
                  optionId: selection.id,
                  value: valueToApply,
                  detail: error.message,
                })
              : Effect.fail(error),
        }),
      );
    }
    for (const selection of services.flavor.sessionConfigForPolicy?.(runtimePolicy) ?? []) {
      const option = (yield* runtimeState.runtime.getConfigOptions).find(
        (candidate) => candidate.id === selection.id,
      );
      if (option?.type !== "select" || option.currentValue === selection.value) continue;
      const advertisedValues = option.options.flatMap((entry) =>
        "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
      );
      if (!advertisedValues.includes(selection.value)) continue;
      yield* runtimeState.runtime.setConfigOption(selection.id, selection.value);
    }
    const policyMode = services.flavor.sessionModeForPolicy?.(runtimePolicy);
    const modeLocked = services.flavor.lockSessionModeToPolicy && policyMode !== undefined;
    if (policyMode !== undefined) {
      yield* runtimeState.runtime.setMode(policyMode);
    }
    const modeState = yield* runtimeState.runtime.getModeState;
    if (
      !modeLocked &&
      modeSelection !== undefined &&
      typeof modeSelection.value === "string" &&
      modeState?.availableModes.some((mode) => mode.id === modeSelection.value) === true &&
      modeState.currentModeId !== modeSelection.value
    ) {
      yield* runtimeState.runtime.setMode(modeSelection.value);
    }
    const effectiveModeState = yield* runtimeState.runtime.getModeState;
    const effectiveConfigOptions = yield* runtimeState.runtime.getConfigOptions;
    const planSensitiveOptions = effectiveConfigOptions.filter(
      (
        option,
      ): option is Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }> =>
        option.type === "select" &&
        (option.category === "mode" || option.category === "collaboration_mode"),
    );
    if (runtimePolicy.interactionMode === "plan") {
      if (!sessionState.nativeBuildConfigurationBySessionId.has(startResult.sessionId)) {
        sessionState.nativeBuildConfigurationBySessionId.set(startResult.sessionId, {
          ...(effectiveModeState === undefined ? {} : { modeId: effectiveModeState.currentModeId }),
          configOptions: planSensitiveOptions.map((option) => ({
            id: option.id,
            value: option.currentValue,
          })),
        });
      }
      const planMode = effectiveModeState?.availableModes.find((mode) => isAcpPlanModeId(mode.id));
      if (planMode !== undefined && effectiveModeState?.currentModeId !== planMode.id) {
        yield* runtimeState.runtime.setMode(planMode.id);
      }
      for (const option of planSensitiveOptions) {
        const choices = option.options.flatMap((entry) =>
          "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
        );
        const requested = choices.find(isAcpPlanModeId);
        if (requested !== undefined && option.currentValue !== requested) {
          yield* runtimeState.runtime.setConfigOption(option.id, requested);
        }
      }
    } else {
      const nativeBuild = sessionState.nativeBuildConfigurationBySessionId.get(
        startResult.sessionId,
      );
      if (nativeBuild !== undefined) {
        if (
          policyMode === undefined &&
          nativeBuild.modeId !== undefined &&
          effectiveModeState?.currentModeId !== nativeBuild.modeId &&
          effectiveModeState?.availableModes.some((mode) => mode.id === nativeBuild.modeId) === true
        ) {
          yield* runtimeState.runtime.setMode(nativeBuild.modeId);
        }
        for (const saved of nativeBuild.configOptions) {
          const option = effectiveConfigOptions.find(
            (candidate) => candidate.type === "select" && candidate.id === saved.id,
          );
          if (
            option === undefined ||
            option.type !== "select" ||
            (policyMode !== undefined && option.category === "mode")
          )
            continue;
          const choices = option.options.flatMap((entry) =>
            "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
          );
          if (option.currentValue !== saved.value && choices.includes(saved.value)) {
            yield* runtimeState.runtime.setConfigOption(option.id, saved.value);
          }
        }
        sessionState.nativeBuildConfigurationBySessionId.delete(startResult.sessionId);
      }
    }
    yield* validateModelSelection(modelSelection);
    yield* Ref.set(sessionState.configuredModes, yield* runtimeState.readModes);
    yield* Ref.set(sessionState.configuredRuntimeMode, runtimePolicy.runtimeMode);
    sessionState.sessionCommandPrefixes.syncRuntimeMode(
      startResult.sessionId,
      runtimePolicy.runtimeMode,
    );
    yield* (
      services.flavor.onSessionConfigurationUpdate?.(
        yield* runtimeState.runtime.getConfigOptions,
        yield* runtimeState.runtime.getModeState,
        (yield* Ref.get(sessionState.activeSessionSetup))?.sessionSetupResult.models,
      ) ?? Effect.void
    );
  });

  yield* configureSession(
    started,
    sessionContext.input.modelSelection,
    sessionContext.input.runtimePolicy,
    started.sessionId !== sessionContext.input.initialNativeThreadId ? unsetOptionDefaults : [],
  );
  yield* Ref.set(sessionState.activeSelection, sessionContext.input.modelSelection);
  yield* Ref.set(
    sessionState.activeInteractionMode,
    sessionContext.input.runtimePolicy.interactionMode,
  );
  const createdAt = yield* DateTime.now;
  let providerSession: OrchestrationV2ProviderSession = {
    id: sessionContext.input.providerSessionId,
    driver: services.driver,
    providerInstanceId: services.options.instanceId,
    status: "ready",
    cwd: sessionContext.input.runtimePolicy.cwd ?? process.cwd(),
    model: sessionContext.input.modelSelection.model,
    capabilities: {
      ...capabilities,
      sessions: {
        ...capabilities.sessions,
        supportsModelSwitchInSession:
          capabilities.sessions.supportsModelSwitchInSession ||
          canSwitchModelInSession(
            yield* runtimeState.runtime.getConfigOptions,
            (yield* Ref.get(sessionState.activeSessionSetup))?.sessionSetupResult.models,
          ),
      },
    },
    createdAt,
    updatedAt: createdAt,
    lastError: null,
  };
  // Config options can first offer a model after setup, e.g. when a
  // session/load response arrives after replay idle. Upgrade-only: a
  // later partial config update must not revoke the switch mid-session.
  runtimeState.refreshModelSwitchCapability = Effect.gen(function* () {
    const { capabilities } = providerSession;
    if (capabilities.sessions.supportsModelSwitchInSession) {
      return;
    }
    const supportsModelSwitchInSession = canSwitchModelInSession(
      yield* runtimeState.runtime.getConfigOptions,
      (yield* Ref.get(sessionState.activeSessionSetup))?.sessionSetupResult.models,
    );
    if (!supportsModelSwitchInSession) {
      return;
    }
    providerSession = {
      ...providerSession,
      capabilities: {
        ...capabilities,
        sessions: { ...capabilities.sessions, supportsModelSwitchInSession },
      },
      updatedAt: yield* DateTime.now,
    };
    yield* sessionState.emitProviderEvent({
      type: "provider_session.updated",
      driver: services.driver,
      providerSession,
    });
  });
  runtimeState.lateSessionSetup.openSessionConfigured = true;
  const pendingLateSessionSetup = runtimeState.lateSessionSetup.pending;
  runtimeState.lateSessionSetup.pending = null;
  if (pendingLateSessionSetup !== null) {
    yield* pendingLateSessionSetup;
  }

  runtimeState.scheduleDeferredFinalize = Effect.fn("scheduleDeferredFinalize")(
    function* (context) {
      if (!sessionState.defersFinalizeForBackgroundWork) return;
      if (!context.promptSettled || context.finalized || context.interrupted) return;
      if (backgroundSettlement.hasDeferredBackgroundWork(context)) return;
      context.backgroundFinalizeGeneration += 1;
      const generation = context.backgroundFinalizeGeneration;
      const replyOpen = context.replyOpen;
      const debounce = replyOpen ? ACP_OPEN_REPLY_QUIET_LIMIT : ACP_DEFERRED_FINALIZE_DEBOUNCE;
      yield* Effect.gen(function* () {
        yield* Effect.sleep(debounce);
        const stillCurrent = () =>
          !context.finalized &&
          !context.interrupted &&
          context.backgroundFinalizeGeneration === generation &&
          !backgroundSettlement.hasDeferredBackgroundWork(context);
        if (!stillCurrent()) return;
        const pendingReply =
          !replyOpen && services.flavor.hasPendingReply !== undefined
            ? yield* services.flavor.hasPendingReply(context.nativeThreadId)
            : false;
        if (!stillCurrent()) return;
        if (pendingReply) {
          context.replyOpen = true;
          yield* runtimeState.scheduleDeferredFinalize(context);
          return;
        }
        const status = context.promptSettledStatus ?? "completed";
        yield* turnCompletion.finalizeTurn(context, status);
      }).pipe(Effect.forkIn(sessionContext.sessionScope), Effect.asVoid);
      yield* services.options.testHooks?.onDeferredFinalizeScheduled?.(debounce) ?? Effect.void;
    },
  );
  return {
    started,
    steersWithPrompt,
    capabilities,
    canLoadSession,
    canResumeSession,
    supportsImagePrompts,
    activateSession,
    validateModelSelection,
    configureSession,
    get providerSession() {
      return providerSession;
    },
  };
});
export type AcpConfiguration = Effect.Success<ReturnType<typeof makeAcpConfiguration>>;
