import type { OrchestrationV2Command, OrchestrationV2DomainEvent } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2 } from "../../../EffectOutbox.ts";
import type { CommandEvents } from "../commandEvents.ts";
import type { CommandReads } from "../commandReads.ts";
import type { ProviderAccess } from "../providerAccess.ts";
import type { Interrupts } from "../runs/interrupts.ts";
import type { QueueRecovery } from "../runs/queueRecovery.ts";
import { makeMessageHandoff } from "./handoff.ts";
import { makeMessageReader } from "./incoming.ts";
import { makeMessagePlanner } from "./planning.ts";
import { makeMessageQueue } from "./queue.ts";
import { makeMessageStarter } from "./start.ts";
import type { Steering } from "./steering.ts";

/** 消息入口统一控制分流与短路。各阶段共用本次命令的事件缓冲区和待提交副作用。 */
export function makeMessageDispatch({
  reads,
  writes,
  providers,
  queueRecovery,
  interrupts,
  steering,
}: {
  readonly reads: CommandReads;
  readonly writes: CommandEvents;
  readonly providers: ProviderAccess;
  readonly queueRecovery: QueueRecovery;
  readonly interrupts: Interrupts;
  readonly steering: Steering;
}) {
  const messageReader = makeMessageReader(reads, writes, queueRecovery);
  const messagePlanner = makeMessagePlanner(reads, writes, providers, steering);
  const messageQueue = makeMessageQueue(reads, writes, providers, interrupts);
  const messageStart = makeMessageStarter(reads, writes, providers);
  const messageHandoff = makeMessageHandoff(reads, writes, providers);

  const { readIncomingMessage } = messageReader;
  const { planMessage, planMessageStart } = messagePlanner;
  const { queueMessage } = messageQueue;
  const { startMessage } = messageStart;
  const { startMessageWithHandoff } = messageHandoff;

  const dispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const incoming = yield* readIncomingMessage(command, events, effects);
    if (incoming === undefined) return;
    const plan = yield* planMessage(incoming);
    if (plan === undefined) return;
    if (plan.type === "queue") return yield* queueMessage(plan);
    const start = yield* planMessageStart(plan.message);
    const { pendingForkTransfer, pendingMergeBackTransfer, isProviderSwitch } = start;
    const { freshContext } = plan.message;
    if (
      pendingForkTransfer === undefined &&
      pendingMergeBackTransfer === undefined &&
      (!isProviderSwitch || freshContext)
    ) {
      yield* startMessage(start);
      return;
    }
    yield* startMessageWithHandoff(start);
  });

  return { dispatchMessage };
}

export type MessageDispatch = ReturnType<typeof makeMessageDispatch>;
