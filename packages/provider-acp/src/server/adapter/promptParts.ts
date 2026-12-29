/** 生成本次提示词与附件，并保留每个原生会话的指令前缀和压缩标记。 */
import type { ChatAttachment } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@prismux/provider-core/server/attachmentPrompt";
import {
  resolvePrismuxAcpPromptPlan,
  type PrismuxAcpInstructionState,
  type PrismuxInstructionBlockId,
} from "@prismux/provider-core/server/orchestrationInstructions";
import {
  parseLeadingPlanCommand,
  stripLeadingPlanCommandForProvider,
} from "@prismux/provider-core/server/proposedPlanExtraction";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { buildRuntimeInstructions } from "@prismux/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import type { AcpConfiguration } from "./configureSession.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";

export function makeAcpPrompts(
  services: AcpServices,
  sessionState: AcpSessionState,
  configuration: AcpConfiguration,
) {
  const imageAttachmentBlocks = Effect.fnUntraced(function* (
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    const blocks: Array<EffectAcpSchema.ContentBlock> = [];
    for (const attachment of attachments.filter(isProviderNativeImageAttachment)) {
      const path = services.host.resolveAttachmentPath(attachment as ChatAttachment);
      if (path === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: services.driver,
          detail: `Invalid attachment id '${attachment.id}'`,
        });
      }
      const bytes = yield* services.fileSystem.readFile(path).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: services.driver,
              detail: `Failed to read attachment '${attachment.id}'`,
              reason: "attachment_unreadable",
              payload: cause,
            }),
        ),
      );
      blocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: attachment.mimeType,
      });
    }
    return blocks;
  });

  const promptAttachmentBlocks = Effect.fnUntraced(function* (
    messageText: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    if (!services.flavor.buildAttachmentPrompt) {
      // When the ACP agent does not negotiate inline image prompt support (e.g. DSH),
      // `providerMessageTextWithAttachmentPaths` has already embedded each attachment's
      // saved disk path into `messageText`. Degrade gracefully to path-only text instead
      // of rejecting the turn and poisoning subsequent turns on the thread.
      if (!configuration.supportsImagePrompts) {
        return [] as ReadonlyArray<EffectAcpSchema.ContentBlock>;
      }
      return yield* imageAttachmentBlocks(attachments);
    }
    const setup = yield* Ref.get(sessionState.activeSessionSetup);
    return yield* services.flavor
      .buildAttachmentPrompt({
        text: messageText,
        attachments,
        resolveAttachmentPath: services.host.resolveAttachmentPath,
        promptCapabilities: setup?.initializeResult.agentCapabilities?.promptCapabilities,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: services.driver,
              detail: "Failed to build ACP attachment prompt",
              payload: cause,
            }),
        ),
      );
  });

  const resolvePromptParts = Effect.fnUntraced(function* (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    sessionId: string,
  ) {
    const mcpSession = yield* services.mcpSessions.read(turnInput.threadId);
    const sessionSetup = yield* Ref.get(sessionState.activeSessionSetup);
    const isSubagent = turnInput.appThread.lineage.relationshipToParent === "subagent";
    const mcpCapabilities = sessionSetup?.initializeResult.agentCapabilities?.mcpCapabilities;
    const hasNativeMcp =
      mcpCapabilities?.acp === true ||
      (services.flavor.mcpOverHttp !== false && mcpCapabilities?.http === true);
    const instructionState = {
      interactionMode: turnInput.runtimePolicy.interactionMode,
      hasPrismuxMcp: mcpSession !== undefined,
      hasBrowserTools: mcpSession?.browserToolsAvailable ?? true,
      hasDeviceTools: mcpSession?.capabilities?.has("device") === true,
      isSubagent,
      hasNativeMcp,
      hasLinkedEnvironments: mcpSession?.hasLinkedEnvironments === true,
      hasOpenPreview: mcpSession?.hasOpenPreview === true,
      hasOpenDeviceSession: mcpSession?.hasOpenDeviceSession === true,
    } satisfies PrismuxAcpInstructionState;
    const rewrittenUserText =
      services.flavor.rewriteUserText === undefined
        ? turnInput.message.text
        : yield* services.flavor
            .rewriteUserText(turnInput.message.text, turnInput)
            .pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                services.childProcessSpawner,
              ),
            );
    const leadingPlan = parseLeadingPlanCommand(rewrittenUserText);
    const userText =
      turnInput.runtimePolicy.interactionMode === "plan" &&
      leadingPlan.matched &&
      services.flavor.preservesLeadingPlanSlashCommand !== true
        ? stripLeadingPlanCommandForProvider(rewrittenUserText)
        : rewrittenUserText;
    const messageText = yield* providerMessageTextWithAttachmentPaths({
      text: userText,
      attachments: turnInput.message.attachments,
      resolveAttachmentPath: services.host.resolveAttachmentPath,
      resolveExtractedTextPath: services.host.resolveExtractedTextPath,
    });
    const isNativeSlashCommand = userText.trimStart().startsWith("/");
    const attachmentBlocks = yield* promptAttachmentBlocks(
      messageText,
      turnInput.message.attachments,
    );
    // Read delivery state after the awaits above, so a compaction that lands
    // while the prompt is prepared still resends the notes in this prompt.
    const persistedNotesDelivered =
      turnInput.providerThread.nativeMetadata?.acpNotesDelivered === true;
    const persistedRuntimeInstructions =
      turnInput.providerThread.nativeMetadata?.acpFrozenRuntimeInstructions;
    const previousInstructionState: PrismuxAcpInstructionState | undefined =
      (yield* Ref.get(sessionState.promptInstructionStates)).get(sessionId) ??
      (persistedNotesDelivered
        ? {
            ...instructionState,
            deliveredBlocks: new Set<PrismuxInstructionBlockId>([
              ...(!isSubagent && instructionState.hasPrismuxMcp
                ? (["orchestration"] as const)
                : []),
              ...(!isSubagent && instructionState.hasPrismuxMcp && !hasNativeMcp
                ? (["acp-fallback"] as const)
                : []),
            ]),
          }
        : undefined);
    const compactionMarker = (yield* Ref.get(sessionState.compactionMarkers)).get(sessionId);
    const promptPlan = resolvePrismuxAcpPromptPlan({
      prompt: messageText,
      state: instructionState,
      ...(previousInstructionState === undefined || compactionMarker !== undefined
        ? {}
        : { previousState: previousInstructionState }),
    });
    const text = promptPlan.text;
    const prevRuntimeText =
      compactionMarker !== undefined
        ? undefined
        : ((yield* Ref.get(sessionState.promptRuntimeInstructions)).get(sessionId) ??
          persistedRuntimeInstructions);
    const sessionCarriesPrLinking =
      sessionSetup !== null &&
      services.flavor.sessionCarriesPullRequestLinking?.(sessionSetup.initializeResult) === true;
    const prLinkingAlreadySent =
      prevRuntimeText !== undefined && prevRuntimeText.includes("<pull_request_linking>");
    const runtimeInstructions =
      compactionMarker === undefined && persistedRuntimeInstructions !== undefined
        ? persistedRuntimeInstructions
        : buildRuntimeInstructions({
            harness: services.flavor.runtimeHarness ?? services.driver,
            model: turnInput.modelSelection.model,
            runtimePolicy: turnInput.runtimePolicy,
            prompt: messageText,
            isSubagent,
            pullRequestLinking: sessionCarriesPrLinking
              ? false
              : prLinkingAlreadySent
                ? true
                : undefined,
          });
    // The agent keeps its own history, so resend only after compaction or when the text changes.
    const sendRuntimeInstructions =
      !isNativeSlashCommand &&
      (compactionMarker !== undefined || prevRuntimeText !== runtimeInstructions);
    const promptText = services.flavor.buildAttachmentPrompt ? text.trim() : text;
    const prompt: Array<EffectAcpSchema.ContentBlock> =
      promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
    prompt.push(...attachmentBlocks);
    if (prompt.length === 0) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: services.driver,
        detail: "ACP turn requires non-empty text or attachments",
      });
    }
    if (sendRuntimeInstructions) {
      prompt.push({ type: "text", text: runtimeInstructions });
    }
    return {
      prompt,
      instructionState:
        !isNativeSlashCommand &&
        (promptPlan.injected ||
          previousInstructionState === undefined ||
          compactionMarker !== undefined)
          ? promptPlan.nextState
          : undefined,
      runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
      compactionMarker,
    };
  });
  return { imageAttachmentBlocks, promptAttachmentBlocks, resolvePromptParts };
}
export type AcpPrompts = ReturnType<typeof makeAcpPrompts>;
