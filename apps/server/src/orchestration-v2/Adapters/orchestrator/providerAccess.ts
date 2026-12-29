import {
  type OrchestrationV2ServerCommand,
  type ProviderInstanceId,
  type ChatAttachment,
  parseGoalCommand,
  type ThreadId,
  type OrchestrationV2ThreadProjection,
  type RuntimeMode,
  type ProviderInteractionMode,
  type OrchestrationV2DomainEvent,
} from "@prismux/core-contracts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ServerSettings from "../../../serverSettings.ts";
import { CheckpointServiceV2 } from "../../CheckpointService.ts";
import { CommandPolicyV2 } from "../../CommandPolicy.ts";
import { ContextHandoffServiceV2 } from "../../ContextHandoffService.ts";
import {
  type RuntimeModeCeiling,
  narrowToCeiling,
  DispatchModeLimit,
  exceededDispatchModeLimit,
  threadsStartingWork,
  runtimeModeCeilingRefusal,
} from "../../DispatchModeLimit.ts";
import { ProviderAdapterRegistryV2 } from "../../ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "../../ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "../../ProviderSwitchService.ts";
import { RuntimePolicyV2 } from "../../RuntimePolicy.ts";
import type { CommandEvents } from "./commandEvents.ts";
import type { CommandReads } from "./commandReads.ts";
import {
  mapDispatchError,
  OrchestratorDispatchError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorRuntimeModeAboveCeilingError,
} from "./contracts.ts";

/** 集中处理运行权限上限、原生目标能力与后台会话保活检查。 */
export const makeProviderAccess = Effect.fnUntraced(function* (
  reads: CommandReads,
  writes: CommandEvents,
) {
  const { findThread } = reads;
  const { idAllocator } = writes;

  const checkpointService = yield* CheckpointServiceV2;

  const commandPolicy = yield* CommandPolicyV2;

  const contextHandoffService = yield* ContextHandoffServiceV2;

  const providerAdapters = yield* ProviderAdapterRegistryV2;

  const providerSessions = yield* ProviderSessionManagerV2;

  const providerSwitchService = yield* ProviderSwitchServiceV2;

  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const runtimePolicy = yield* RuntimePolicyV2;

  // 策略在服务器生命周期内固定，只需读取一次并传给调度逻辑。
  const { managedPolicy } = serverSettings;

  const runtimeModeCeiling: RuntimeModeCeiling | undefined =
    managedPolicy?.limits?.maxRuntimeMode === undefined
      ? undefined
      : {
          organization: managedPolicy.organization,
          maxRuntimeMode: managedPolicy.limits.maxRuntimeMode,
        };

  /** 提供方原生执行 /goal 时返回对应驱动，否则为 undefined。 */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "opencode" || driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** 不支持的目标控制指令可能被原生提供方误作新目标。 */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        });
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      });
    },
  );

  const providerSessionIdFor = (input: {
    readonly adapter: ProviderAdapter.ProviderAdapterV2["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    input.adapter.getCapabilities().pipe(
      Effect.flatMap((capabilities) =>
        capabilities.sessions.supportsMultipleProviderThreadsPerSession
          ? Effect.succeed(
              idAllocator.derive.providerSession({
                providerInstanceId: input.providerInstanceId,
              }),
            )
          : idAllocator.allocate.providerSession({
              providerInstanceId: input.providerInstanceId,
              threadId: input.threadId,
            }),
      ),
    );

  // 解除绑定会终止提供方进程内的后台工作。即使任务列表为空也需探测，因为 Claude 原生子代理不
  // 会进入 pendingBackgroundTasks。多个线程共享会话时须逐线程探测。
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    for (const probe of probes) {
      // 探测失败不能证明工作已结束；仅放行外部取消中断。
      if (
        yield* probe.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(true),
          ),
        )
      )
        return true;
    }
    return false;
  });

  const refuseAboveDispatchModeLimit = Effect.fn("orchestrationV2.dispatch.refuseAboveModeLimit")(
    function* (
      command: OrchestrationV2ServerCommand,
      threadId: ThreadId,
      modes: {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
    ) {
      const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
      const exceeded = limit === undefined ? undefined : exceededDispatchModeLimit(limit, modes);
      if (limit === undefined || exceeded === undefined) return;
      const refusal = {
        threadId,
        mode: exceeded,
        runtimeMode: modes.runtimeMode,
        interactionMode: modes.interactionMode,
      };
      if (limit.refused !== undefined) yield* Ref.set(limit.refused, refusal);
      return yield* new OrchestratorThreadAboveModeLimitError({
        commandId: command.commandId,
        ...refusal,
      });
    },
  );

  const refuseAboveRuntimeModeCeiling = Effect.fn(
    "orchestrationV2.dispatch.refuseAboveRuntimeModeCeiling",
  )(function* (
    command: OrchestrationV2ServerCommand,
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) {
    if (runtimeModeCeiling === undefined) return;
    const runtimeModes = new Map<ThreadId, RuntimeMode>();
    for (const threadId of threadsStartingWork(events)) {
      const thread = yield* findThread(threadId);
      if (thread !== null) runtimeModes.set(threadId, thread.runtimeMode);
    }
    const refusal = runtimeModeCeilingRefusal(
      runtimeModeCeiling.maxRuntimeMode,
      events,
      runtimeModes,
    );
    if (refusal === undefined) return;
    return yield* new OrchestratorRuntimeModeAboveCeilingError({
      commandId: command.commandId,
      ...refusal,
      ...runtimeModeCeiling,
    });
  });

  return {
    runtimeModeCeiling,
    serverSettings,
    ensureGoalCommandSupported,
    providerAdapters,
    providerSwitchService,
    sessionHasBackgroundWork,
    commandPolicy,
    contextHandoffService,
    runtimePolicy,
    checkpointService,
    providerSessionIdFor,
    providerSessions,
    goalDriverFor,
    refuseAboveDispatchModeLimit,
    refuseAboveRuntimeModeCeiling,
  };
});

export type ProviderAccess = Effect.Success<ReturnType<typeof makeProviderAccess>>;
