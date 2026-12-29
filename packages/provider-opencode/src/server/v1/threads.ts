import type { Part as OpenCodePart, Session as OpenCodeSession } from "@opencode-ai/sdk/v2";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
} from "@prismux/core-contracts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { OPENCODE_PROVIDER } from "../protocol.ts";
import {
  openCodePermissionRules,
  permissionRuleEquals,
  openCodeChildPermissionRules,
} from "./permissions.ts";
import { nativeThreadId, dateTimeFromEpoch, providerRef, unwrapData } from "./sdk.ts";
import type { OpenCodeV1Services } from "./services.ts";
import type { OpenCodeThreadState } from "./state.ts";
import type { OpenCodeV1Transport } from "./transport.ts";

export function makeOpenCodeV1Threads(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
) {
  const registerThread = (
    nativeSession: OpenCodeSession,
    providerThread: OrchestrationV2ProviderThread,
    appThread: OrchestrationV2AppThread | null,
  ): OpenCodeThreadState => {
    const existing = transport.threads.get(nativeSession.id);
    if (existing !== undefined) {
      existing.providerThread = providerThread;
      if (appThread !== null) existing.appThread = appThread;
      if (nativeSession.permission !== undefined) existing.permission = nativeSession.permission;
      return existing;
    }
    const parentSubagent = transport.subagentsByChildSessionId.get(nativeSession.id) ?? null;
    const state: OpenCodeThreadState = {
      nativeSessionId: nativeSession.id,
      providerThread,
      appThread,
      activeTurn: null,
      providerTurns: new Map(),
      runtimeRequests: new Map(),
      messageRoles: new Map(),
      userMessageIds: [],
      parentSubagent,
      nextChildTurnOrdinal: 1,
      nextAdmissionGeneration: 1,
      wake: null,
      lifecyclePermit: Semaphore.makeUnsafe(1),
      permission: nativeSession.permission ?? [],
      inheritedPermission: parentSubagent?.parentState.permission ?? [],
    };
    transport.threads.set(nativeSession.id, state);
    return state;
  };

  // OpenCode copies parent rules into a child only at creation, so children are updated here too.
  const applyPermissionRules = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) {
    const parentRules = openCodePermissionRules(policy);
    const pending = [state];
    for (let target = pending.pop(); target !== undefined; target = pending.pop()) {
      const previous = target.permission;
      const permission =
        target.parentSubagent === null
          ? parentRules
          : openCodeChildPermissionRules(policy, previous, target.inheritedPermission);
      if (
        permission.length !== previous.length ||
        !permission.every((rule, index) => permissionRuleEquals(rule, previous[index]!))
      ) {
        const sessionID = target.nativeSessionId;
        yield* transport.sdkCall("session.update", { sessionID, permission }, () =>
          transport.client.session.update({ sessionID, permission }),
        );
        target.permission = permission;
      }
      if (target.parentSubagent !== null) target.inheritedPermission = parentRules;
      for (const child of transport.threads.values()) {
        if (child.parentSubagent?.parentState === target) pending.push(child);
      }
    }
  });

  const readSnapshot = Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
    const sessionId = nativeThreadId(providerThread);
    const sessionResponse = yield* transport.sdkCall("session.get", { sessionID: sessionId }, () =>
      transport.client.session.get({ sessionID: sessionId }),
    );
    const nativeSession = unwrapData("session.get", sessionResponse);
    const response = yield* transport.sdkCall("session.messages", { sessionID: sessionId }, () =>
      transport.client.session.messages({ sessionID: sessionId }),
    );
    const nativeMessages = [];
    for (const entry of unwrapData("session.messages", response)) {
      // Reverted records remain in messages; stop at the revert marker to avoid resurrecting work.
      if (entry.info.id === nativeSession.revert?.messageID) break;
      nativeMessages.push(entry);
    }
    const state = transport.threads.get(sessionId);
    const snapshotNow = yield* DateTime.now;
    const messages: Array<OrchestrationV2ConversationMessage> = nativeMessages.flatMap(
      ({ info, parts }) => {
        const text = parts
          .filter((part): part is Extract<OpenCodePart, { type: "text" }> => part.type === "text")
          .filter((part) => part.ignored !== true && part.synthetic !== true)
          .map((part) => part.text)
          .join("\n");
        if (text.length === 0) return [];
        const createdAt = dateTimeFromEpoch(info.time.created, snapshotNow);
        return [
          {
            createdBy: info.role === "user" ? "user" : "agent",
            creationSource: "provider",
            id: services.idAllocator.derive.messageFromProviderItem({
              driver: OPENCODE_PROVIDER,
              nativeItemId: info.id,
            }),
            threadId: providerThread.appThreadId ?? transport.input.threadId,
            runId: null,
            nodeId: null,
            role: info.role,
            text,
            attachments: [],
            streaming: false,
            createdAt,
            updatedAt:
              info.role === "assistant"
                ? dateTimeFromEpoch(info.time.completed, createdAt)
                : createdAt,
          },
        ];
      },
    );
    const lastUser = nativeMessages.findLast(({ info }) => info.role === "user")?.info.id;
    return {
      providerThread: {
        ...providerThread,
        providerSessionId: transport.input.providerSessionId,
        nativeConversationHeadRef: lastUser === undefined ? null : providerRef(lastUser, "weak"),
        status: "idle" as const,
        updatedAt: snapshotNow,
      },
      providerTurns: state === undefined ? [] : [...state.providerTurns.values()],
      messages,
      runtimeRequests: state === undefined ? [] : [...state.runtimeRequests.values()],
      providerPayload: nativeMessages,
    };
  });
  return { registerThread, applyPermissionRules, readSnapshot };
}
export type OpenCodeV1Threads = ReturnType<typeof makeOpenCodeV1Threads>;
