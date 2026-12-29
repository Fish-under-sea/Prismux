import { Session } from "@opencode/client/effect";
import * as Effect from "effect/Effect";
import type { Wake, ThreadState } from "./sessionModel.js";
import type { OpenCode2Transport } from "./transport.js";
import { INTERRUPT_TIMEOUT } from "./turnPolicy.js";

export function makeOpenCode2Cleanup(transport: OpenCode2Transport) {
  const discardWakes = (caller: ThreadState, wakes: ReadonlyArray<Wake>) => {
    const retired = new Set<string>();
    const retire = (childId: string) => {
      const info = transport.announced.get(childId);
      if (info === undefined) return;
      transport.announced.delete(childId);
      transport.childOwners.delete(childId);
      transport.strays.set(childId, caller);
      retired.add(childId);
      transport.threads.get(info.parentID ?? "")?.stoppedChildren.add(childId);
    };
    for (const wake of wakes) {
      wake.dropped = true;
      for (const childId of wake.children) retire(childId);
    }
    for (let grew = retired.size > 0; grew;) {
      grew = false;
      for (const [childId, info] of transport.announced) {
        if (info.parentID === undefined || !retired.has(info.parentID)) continue;
        retire(childId);
        grew = true;
      }
    }
  };

  // Stop strays serially outside lock; an unresponsive child must not block all events.
  const stopStrays = (thread: ThreadState) =>
    Effect.forEach(
      [...transport.strays].flatMap(([childId, caller]) =>
        transport.rootOf(caller) === thread ? [childId] : [],
      ),
      (childId) =>
        transport.client.session.interrupt({ sessionID: Session.ID.make(childId) }).pipe(
          Effect.asVoid,
          Effect.catchTags({ SessionNotFoundError: () => Effect.void }),
          Effect.timeout(INTERRUPT_TIMEOUT),
          Effect.tap(() => Effect.sync(() => transport.strays.delete(childId))),
          Effect.ignore({ log: true }),
        ),
      { discard: true },
    );
  return { discardWakes, stopStrays };
}
export type OpenCode2Cleanup = ReturnType<typeof makeOpenCode2Cleanup>;
