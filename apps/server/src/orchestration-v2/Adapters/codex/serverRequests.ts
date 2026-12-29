import { shouldAutoApproveInFullAccess } from "@prismux/core-shared/permissionPolicy";
import type { ProviderUserInputAnswers } from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
  describeMcpElicitation,
  toMcpElicitationResponse,
} from "../../../provider/CodexMcpElicitation.ts";
import type { CodexApprovalResolution } from "./turnContext.ts";
import type { CodexConnection } from "./connection.ts";
import type { CodexRuntimeRequests } from "./runtimeRequests.ts";
import type { CodexSessionState } from "./sessionState.ts";
import type { CodexTurnRegistration } from "./turnRegistration.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import {
  encodeApprovalDetails,
  codexFileChangeApprovalPrompt,
  providerRequestKindFromPermissions,
  permissionsResponseFromDecision,
  approvalDecisionToLegacyReviewDecision,
  toCodexUserInputAnswers,
} from "./approvalPolicy.ts";
import { toProtocolError } from "./protocol.ts";

export const registerCodexServerRequests = Effect.fnUntraced(function* (
  { client }: CodexConnection,
  {
    sessionAllowance,
    sessionCommandPrefixes,
    pendingRuntimeRequests,
    emitProviderEvent,
  }: CodexSessionState,
  { awaitActiveTurn, awaitRegisteredTurn, findActiveTurnByNativeThreadId }: CodexTurnRegistration,
  { buildApprovalRequestArtifacts, buildUserInputRequestArtifacts }: CodexRuntimeRequests,
) {
  yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for approval turn ${payload.turnId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.threadId, context);
      if (allowance.has("command")) {
        return {
          decision: "acceptForSession",
        } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
      }
      if (
        shouldAutoApproveInFullAccess({
          runtimeMode: context.input.runtimePolicy.runtimeMode,
          interactionMode: context.input.runtimePolicy.interactionMode,
          approvalPolicy: context.input.runtimePolicy.approvalPolicy,
          sandboxPolicy: context.input.runtimePolicy.sandboxPolicy,
          cwd: context.input.runtimePolicy.cwd,
          operation: {
            title: payload.command ?? null,
            kind: "command",
            rawInput: {
              kind: payload.kind,
              command: payload.command,
              networkApprovalContext: payload.networkApprovalContext,
              cwd: payload.cwd,
            },
          },
        })
      ) {
        return {
          decision: "accept",
        } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
      }
      const isPlainCommand =
        payload.kind !== "writeStdin" && payload.networkApprovalContext == null;
      if (
        isPlainCommand &&
        sessionCommandPrefixes.matches(
          payload.threadId,
          payload.command,
          context.input.runtimePolicy.runtimeMode,
        )
      ) {
        return {
          decision: "accept",
        } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
      }

      const nativeRequestId = payload.approvalId ?? payload.itemId;
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId,
        requestKind: "command",
        // 写入现有终端或开放网络访问不能按普通命令做单次审批。
        prompt:
          payload.kind === "writeStdin" || payload.networkApprovalContext != null
            ? encodeApprovalDetails({
                kind: payload.kind,
                command: payload.command,
                networkApprovalContext: payload.networkApprovalContext,
                cwd: payload.cwd,
              })
            : (payload.command ?? null),
        ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      });
      const decision = yield* Deferred.make<CodexApprovalResolution, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "approval",
          requestKind: "command",
          decision,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(decision).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      const hasPrefixInput = resolved.approvedCommandPrefix !== undefined;
      if (hasPrefixInput && resolved.decision === "acceptForSession") {
        if (isPlainCommand) {
          sessionCommandPrefixes.allow(
            payload.threadId,
            resolved.approvedCommandPrefix,
            context.input.runtimePolicy.runtimeMode,
          );
        }
        return {
          decision: "accept",
        } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
      }
      if (
        !hasPrefixInput &&
        (resolved.decision === "acceptForSession" || resolved.decision === "acceptAlways")
      ) {
        allowance.add("command");
      }
      return {
        decision: resolved.decision === "acceptAlways" ? "acceptForSession" : resolved.decision,
      } satisfies CodexSchema.CommandExecutionRequestApprovalResponse;
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerRequest("item/fileChange/requestApproval", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for file change approval turn ${payload.turnId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.threadId, context);
      if (allowance.has("file-change")) {
        return {
          decision: "acceptForSession",
        } satisfies CodexSchema.FileChangeRequestApprovalResponse;
      }
      if (
        shouldAutoApproveInFullAccess({
          runtimeMode: context.input.runtimePolicy.runtimeMode,
          interactionMode: context.input.runtimePolicy.interactionMode,
          approvalPolicy: context.input.runtimePolicy.approvalPolicy,
          sandboxPolicy: context.input.runtimePolicy.sandboxPolicy,
          cwd: context.input.runtimePolicy.cwd,
          operation: {
            title: payload.grantRoot ?? payload.reason ?? null,
            kind: "file-change",
            rawInput: payload,
          },
        })
      ) {
        return {
          decision: "accept",
        } satisfies CodexSchema.FileChangeRequestApprovalResponse;
      }

      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId: payload.itemId,
        requestKind: "file-change",
        prompt:
          codexFileChangeApprovalPrompt({
            ...payload,
            fileChanges: context.fileChangeKindsByItem.get(payload.itemId) ?? {},
          }) ?? null,
        reason: payload.reason ?? null,
      });
      const decision = yield* Deferred.make<CodexApprovalResolution, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "approval",
          requestKind: "file-change",
          decision,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(decision).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      if (resolved.decision === "acceptForSession" || resolved.decision === "acceptAlways") {
        allowance.add("file-change");
      }
      return {
        decision: resolved.decision === "acceptAlways" ? "acceptForSession" : resolved.decision,
      } satisfies CodexSchema.FileChangeRequestApprovalResponse;
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerRequest("item/permissions/requestApproval", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for permissions approval turn ${payload.turnId}.`,
          payload,
        );
      }

      const requestKind = providerRequestKindFromPermissions(payload.permissions);
      const allowance = sessionAllowance(payload.threadId, context);
      if (allowance.has(requestKind)) {
        return permissionsResponseFromDecision({
          decision: "acceptForSession",
          permissions: payload.permissions,
        });
      }
      if (
        shouldAutoApproveInFullAccess({
          runtimeMode: context.input.runtimePolicy.runtimeMode,
          interactionMode: context.input.runtimePolicy.interactionMode,
          approvalPolicy: context.input.runtimePolicy.approvalPolicy,
          sandboxPolicy: context.input.runtimePolicy.sandboxPolicy,
          cwd: context.input.runtimePolicy.cwd,
          operation: {
            title: payload.reason ?? null,
            kind: requestKind,
            rawInput: payload.permissions,
          },
        })
      ) {
        return permissionsResponseFromDecision({
          decision: "accept",
          permissions: payload.permissions,
        });
      }
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId: payload.itemId,
        requestKind,
        prompt: encodeApprovalDetails({ permissions: payload.permissions }),
        reason: payload.reason ?? null,
      });
      const decision = yield* Deferred.make<CodexApprovalResolution, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "approval",
          requestKind,
          decision,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(decision).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      if (resolved.decision === "acceptForSession" || resolved.decision === "acceptAlways") {
        allowance.add(requestKind);
      }
      return permissionsResponseFromDecision({
        decision: resolved.decision,
        permissions: payload.permissions,
      });
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerRequest("mcpServer/elicitation/request", (payload) =>
    Effect.gen(function* () {
      const acceptance = toMcpElicitationResponse(payload, "accept");
      if (acceptance.action !== "accept") {
        yield* Effect.logWarning("Cancelled an unsupported MCP elicitation.", {
          serverName: payload.serverName,
          mode: payload.mode,
        });
        return {
          action: "cancel",
        } satisfies CodexSchema.McpServerElicitationRequestResponse;
      }
      const context =
        payload.turnId === undefined || payload.turnId === null
          ? yield* awaitRegisteredTurn(findActiveTurnByNativeThreadId(payload.threadId))
          : yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        yield* Effect.logWarning(
          "Cancelled an MCP elicitation without an active Codex turn context.",
          { serverName: payload.serverName },
        );
        return {
          action: "cancel",
        } satisfies CodexSchema.McpServerElicitationRequestResponse;
      }

      if (context.input.runtimePolicy.runtimeMode === "full-access") {
        return acceptance;
      }

      const nativeRequestId =
        payload.mode === "url" ? payload.elicitationId : `mcp-elicitation:${payload.serverName}`;
      const described = describeMcpElicitation(payload);
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: nativeRequestId,
        nativeRequestId,
        requestKind: "mcp-elicitation",
        prompt: payload.message,
        appName: described.appName,
        options: described.options,
      });
      const decision = yield* Deferred.make<CodexApprovalResolution, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "approval",
          requestKind: "mcp-elicitation",
          decision,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(decision).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      return toMcpElicitationResponse(payload, resolved.decision);
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerRequest("execCommandApproval", (payload) =>
    Effect.gen(function* () {
      const context = yield* findActiveTurnByNativeThreadId(payload.conversationId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for exec approval thread ${payload.conversationId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.conversationId, context);
      if (allowance.has("command")) {
        return {
          decision: "approved_for_session",
        } satisfies CodexSchema.ExecCommandApprovalResponse;
      }
      const legacyCommandText = payload.command.join(" ");
      if (
        shouldAutoApproveInFullAccess({
          runtimeMode: context.input.runtimePolicy.runtimeMode,
          interactionMode: context.input.runtimePolicy.interactionMode,
          approvalPolicy: context.input.runtimePolicy.approvalPolicy,
          sandboxPolicy: context.input.runtimePolicy.sandboxPolicy,
          cwd: context.input.runtimePolicy.cwd,
          operation: {
            title: legacyCommandText,
            kind: "command",
            rawInput: payload,
          },
        })
      ) {
        return {
          decision: "approved",
        } satisfies CodexSchema.ExecCommandApprovalResponse;
      }
      if (
        sessionCommandPrefixes.matches(
          payload.conversationId,
          legacyCommandText,
          context.input.runtimePolicy.runtimeMode,
        )
      ) {
        return {
          decision: "approved",
        } satisfies CodexSchema.ExecCommandApprovalResponse;
      }

      const nativeRequestId = payload.approvalId ?? payload.callId;
      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.callId,
        nativeRequestId,
        requestKind: "command",
        prompt: payload.command.join(" "),
        ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      });
      const decision = yield* Deferred.make<CodexApprovalResolution, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "approval",
          requestKind: "command",
          decision,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(decision).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      const hasPrefixInput = resolved.approvedCommandPrefix !== undefined;
      if (hasPrefixInput && resolved.decision === "acceptForSession") {
        sessionCommandPrefixes.allow(
          payload.conversationId,
          resolved.approvedCommandPrefix,
          context.input.runtimePolicy.runtimeMode,
        );
        return {
          decision: "approved",
        } satisfies CodexSchema.ExecCommandApprovalResponse;
      }
      if (
        !hasPrefixInput &&
        (resolved.decision === "acceptForSession" || resolved.decision === "acceptAlways")
      ) {
        allowance.add("command");
      }
      return {
        decision: approvalDecisionToLegacyReviewDecision(resolved.decision),
      } satisfies CodexSchema.ExecCommandApprovalResponse;
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerRequest("applyPatchApproval", (payload) =>
    Effect.gen(function* () {
      const context = yield* findActiveTurnByNativeThreadId(payload.conversationId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for apply patch approval thread ${payload.conversationId}.`,
          payload,
        );
      }
      const allowance = sessionAllowance(payload.conversationId, context);
      if (allowance.has("file-change")) {
        return {
          decision: "approved_for_session",
        } satisfies CodexSchema.ApplyPatchApprovalResponse;
      }
      if (
        shouldAutoApproveInFullAccess({
          runtimeMode: context.input.runtimePolicy.runtimeMode,
          interactionMode: context.input.runtimePolicy.interactionMode,
          approvalPolicy: context.input.runtimePolicy.approvalPolicy,
          sandboxPolicy: context.input.runtimePolicy.sandboxPolicy,
          cwd: context.input.runtimePolicy.cwd,
          operation: {
            title: payload.reason ?? null,
            kind: "file-change",
            rawInput: payload,
          },
        })
      ) {
        return {
          decision: "approved",
        } satisfies CodexSchema.ApplyPatchApprovalResponse;
      }

      const artifacts = yield* buildApprovalRequestArtifacts({
        context,
        nativeItemId: payload.callId,
        nativeRequestId: payload.callId,
        requestKind: "file-change",
        prompt: codexFileChangeApprovalPrompt(payload) ?? null,
        reason: payload.reason ?? null,
      });
      const decision = yield* Deferred.make<CodexApprovalResolution, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "approval",
          requestKind: "file-change",
          decision,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(decision).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      if (resolved.decision === "acceptForSession" || resolved.decision === "acceptAlways") {
        allowance.add("file-change");
      }
      return {
        decision: approvalDecisionToLegacyReviewDecision(resolved.decision),
      } satisfies CodexSchema.ApplyPatchApprovalResponse;
    }).pipe(Effect.orDie),
  );

  yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
    Effect.gen(function* () {
      const context = yield* awaitActiveTurn(payload.turnId);
      if (context === undefined) {
        return yield* toProtocolError(
          `No active Codex turn context for user input request turn ${payload.turnId}.`,
          payload,
        );
      }

      const artifacts = yield* buildUserInputRequestArtifacts({
        context,
        nativeItemId: payload.itemId,
        nativeRequestId: payload.itemId,
        questions: payload.questions,
      });
      const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
      yield* Ref.update(pendingRuntimeRequests, (current) => {
        const updated = new Map(current);
        updated.set(String(artifacts.request.id), {
          type: "user_input",
          answers,
        });
        return updated;
      });
      yield* emitProviderEvent({
        type: "node.updated",
        driver: CODEX_PROVIDER,
        node: artifacts.node,
      });
      yield* emitProviderEvent({
        type: "turn_item.updated",
        driver: CODEX_PROVIDER,
        turnItem: artifacts.turnItem,
      });
      yield* emitProviderEvent({
        type: "runtime_request.updated",
        driver: CODEX_PROVIDER,
        threadId: artifacts.node.threadId,
        runtimeRequest: artifacts.request,
      });

      const resolved = yield* Deferred.await(answers).pipe(
        Effect.ensuring(
          Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.delete(String(artifacts.request.id));
            return updated;
          }),
        ),
      );
      return {
        answers: toCodexUserInputAnswers(resolved, artifacts.nativeQuestionIds),
      } satisfies CodexSchema.ToolRequestUserInputResponse;
    }).pipe(Effect.orDie),
  );
});
