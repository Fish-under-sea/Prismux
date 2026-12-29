import { Session } from "@opencode/client/effect";
import { causeErrorTag } from "@prismux/core-shared/observability";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { sessionRules, sameRules, agentPaths } from "./permissionRules.js";
import type { OpenCode2Services } from "./services.js";
import type { ThreadState, Rule, RulesPolicy } from "./sessionModel.js";
import type { OpenCode2Transport } from "./transport.js";

export function makeOpenCode2Access(services: OpenCode2Services, transport: OpenCode2Transport) {
  const readModels = (directory: string) =>
    Effect.suspend(() => {
      const windows = transport.contextWindows.get(directory) ?? new Map<string, number>();
      transport.contextWindows.set(directory, windows);
      const variants =
        transport.modelVariants.get(directory) ?? new Map<string, ReadonlySet<string>>();
      transport.modelVariants.set(directory, variants);
      return transport.client.model.list({ location: { directory } }).pipe(
        Effect.timeout("5 seconds"),
        Effect.tap((models) =>
          Effect.sync(() => {
            for (const model of models.data) {
              const slug = `${model.providerID}/${model.id}`;
              windows.set(slug, model.limit.input ?? model.limit.context);
              variants.set(slug, new Set(model.variants.map((variant) => variant.id)));
            }
          }),
        ),
        Effect.ignore({ log: true }),
      );
    });
  const readModelsOnce = (cwd: string | null | undefined) =>
    transport.contextWindows.has(transport.directoryOf(cwd))
      ? Effect.void
      : readModels(transport.directoryOf(cwd));

  const agentRules = new Map<string, ReadonlyMap<string, ReadonlyArray<Rule>>>();
  const pathsFor = Effect.fnUntraced(function* (directory: string, agents: ReadonlyArray<string>) {
    let known = agentRules.get(directory);
    if (known === undefined) {
      // A fresh server lists no agents for its first moments, like its models.
      const listed = yield* transport.client.agent.list({ location: { directory } }).pipe(
        Effect.repeat({
          until: (list) => list.data.length > 0,
          schedule: Schedule.spaced("250 millis"),
        }),
        Effect.timeout("5 seconds"),
        Effect.tapCause((cause) =>
          Effect.logWarning(
            "Could not list OpenCode agents; their path rules are skipped.",
            cause,
          ).pipe(Effect.annotateLogs({ errorTag: causeErrorTag(cause) })),
        ),
        Effect.option,
      );
      if (listed._tag === "None") return [];
      known = new Map(listed.value.data.map((agent) => [agent.id, agentPaths(agent.permissions)]));
      agentRules.set(directory, known);
    }
    const paths = new Map<string, Rule>();
    for (const agent of agents) {
      for (const entry of known.get(agent) ?? []) {
        paths.set(`${entry.action}\u0000${entry.resource}`, entry);
      }
    }
    return [...paths.values()];
  });

  const rulesFor = Effect.fnUntraced(function* (
    thread: Pick<ThreadState, "directory" | "agent" | "grants">,
    policy: RulesPolicy,
    appThreadId: string | null,
  ) {
    const plan = policy.interactionMode === "plan";
    const paths =
      policy.runtimeMode === "full-access" && !plan
        ? []
        : yield* pathsFor(thread.directory, plan ? [thread.agent, "plan"] : [thread.agent]);
    return sessionRules(
      policy,
      paths,
      policy.runtimeMode === "full-access" ? [] : thread.grants,
      appThreadId === null ? null : yield* services.mcpServerNameFor(appThreadId),
    );
  });

  const writeRules = Effect.fnUntraced(function* (state: ThreadState, policy: RulesPolicy) {
    const rules = yield* rulesFor(
      state,
      policy,
      transport.rootOf(state).providerThread.appThreadId,
    );
    if (!sameRules(state.rules, rules)) {
      yield* transport.client.session.update({
        sessionID: Session.ID.make(state.sessionId),
        permissions: rules,
      });
      state.rules = rules;
    }
    state.policy = policy;
  });

  const writeTitle = Effect.fnUntraced(function* (state: ThreadState, title: string) {
    const next = title.trim();
    // An empty title asks OpenCode to generate one.
    if (next === "" || next === state.title) return;
    yield* transport.client.session.update({
      sessionID: Session.ID.make(state.sessionId),
      title: next,
    });
    state.title = next;
  });
  return { readModels, readModelsOnce, rulesFor, writeRules, writeTitle };
}
export type OpenCode2Access = ReturnType<typeof makeOpenCode2Access>;
