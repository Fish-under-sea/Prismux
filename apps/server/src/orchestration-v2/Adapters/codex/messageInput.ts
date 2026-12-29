import * as DocumentText from "../../../provider/DocumentText.ts";
import {
  parseLeadingPlanCommand,
  stripLeadingPlanCommandForProvider,
} from "@prismux/provider-core/server/proposedPlanExtraction";
import type { ChatAttachment } from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { resolveAttachmentPath } from "../../../attachmentStore.ts";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@prismux/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { codexSkillMentionText } from "./toolItems.ts";
import { toProtocolError } from "./protocol.ts";

export function makeCodexMessageInput({ serverConfig, fileSystem }: CodexAdapterEnvironment) {
  const resolveCodexAttachment = Effect.fn("CodexAdapterV2.resolveCodexAttachment")(function* (
    attachment: ChatAttachment,
  ) {
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (attachmentPath === null) {
      return yield* toProtocolError(`Invalid attachment id '${attachment.id}'`);
    }
    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CODEX_PROVIDER,
            detail: `Failed to read attachment '${attachment.id}'.`,
            reason: "attachment_unreadable",
            payload: cause,
          }),
      ),
    );
    return {
      type: "image" as const,
      url: `data:${attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    } satisfies CodexSchema.V2TurnStartParams__UserInput;
  });

  const toCodexInput = Effect.fn("CodexAdapterV2.toCodexInput")(function* (
    turnInput: Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput | ProviderAdapter.ProviderAdapterV2SteerInput,
      "message"
    > & {
      readonly runtimePolicy?: Pick<
        ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        "interactionMode"
      >;
    },
  ) {
    const inputItems: Array<CodexSchema.V2TurnStartParams__UserInput> = [];
    const effectiveText =
      turnInput.runtimePolicy?.interactionMode === "plan" &&
      parseLeadingPlanCommand(turnInput.message.text).matched
        ? stripLeadingPlanCommandForProvider(turnInput.message.text)
        : turnInput.message.text;
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: codexSkillMentionText(effectiveText),
      attachments: turnInput.message.attachments,
      resolveExtractedTextPath: (path) =>
        DocumentText.resolveExtractedTextPath(path).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: serverConfig.attachmentsDir, attachment }),
    });
    if (text.length > 0) {
      inputItems.push({
        type: "text",
        text,
      });
    }
    const attachmentItems = yield* Effect.forEach(
      turnInput.message.attachments.filter(isProviderNativeImageAttachment),
      resolveCodexAttachment,
      { concurrency: 1 },
    );
    inputItems.push(...attachmentItems);
    if (inputItems.length === 0) {
      return yield* toProtocolError("Turn requires non-empty text or attachments.");
    }
    return inputItems;
  });
  return { toCodexInput } as const;
}

export type CodexMessageInput = ReturnType<typeof makeCodexMessageInput>;
