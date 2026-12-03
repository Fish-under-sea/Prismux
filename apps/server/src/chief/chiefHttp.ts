import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  MessageId,
  type ModelSelection,
  ProjectId,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  type RuntimeMode,
  RuntimeRequestId,
  type ServerProvider,
  ThreadId,
} from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { authenticateRawRouteWithScope } from "../http.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import * as ChiefCompletionBridge from "./ChiefCompletionBridge.ts";
import {
  formatChiefMainThreadTitle,
  formatChiefWorkspaceTitle,
  isChiefWorkspacePath,
  resolveChiefWorkspaceRoot,
} from "./chiefWorkspace.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
const MAX_FAST_ACK_WAIT_MS = 30_000;
const DEFAULT_FAST_ACK_WAIT_MS = 12_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const val = record[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function formatChiefError(error: unknown): string {
  if (error instanceof Error) {
    const rawCause = (error as { readonly cause?: unknown }).cause;
    if (rawCause !== undefined && rawCause !== null) {
      const causeText =
        rawCause instanceof Error
          ? rawCause.message
          : typeof rawCause === "string"
            ? rawCause
            : JSON.stringify(rawCause);
      if (causeText && !error.message.includes(causeText)) {
        return `${error.message} (cause: ${causeText})`;
      }
    }
    return error.message;
  }
  return String(error);
}

const CHIEF_PROVIDER_TO_INSTANCE_CANDIDATES: Readonly<Record<string, ReadonlyArray<string>>> = {
  antigravity: ["antigravity", "agy"],
  agy: ["antigravity", "agy"],
  "claude-code": ["claudeAgent", "claude-code", "claude"],
  claudeagent: ["claudeAgent", "claude-code"],
  codex: ["codex"],
  gemini: ["gemini", "acpRegistry:gemini"],
  opencode: ["opencode"],
  cursor: ["cursor"],
  dsh: ["acpRegistry:dsh", "dsh"],
  pi: ["pi"],
  acp: ["acp"],
};

export function resolveChiefModelSelection(input: {
  readonly requestedProvider?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly requestedEffort?: string | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly fallbackSelection: ModelSelection | null;
}): ModelSelection {
  const normalizedProvider = input.requestedProvider?.trim().toLowerCase() ?? "";
  const candidateKeys =
    normalizedProvider.length > 0
      ? [
          ...(CHIEF_PROVIDER_TO_INSTANCE_CANDIDATES[normalizedProvider] ?? []),
          normalizedProvider,
        ]
      : [];

  let matchedProvider: ServerProvider | undefined;
  for (const key of candidateKeys) {
    matchedProvider = input.providers.find(
      (p) =>
        p.instanceId.toLowerCase() === key.toLowerCase() ||
        p.driver.toLowerCase() === key.toLowerCase() ||
        (p.displayName?.toLowerCase() ?? "") === key.toLowerCase(),
    );
    if (matchedProvider !== undefined) break;
  }

  if (matchedProvider === undefined && input.fallbackSelection !== null) {
    matchedProvider = input.providers.find(
      (p) => p.instanceId === input.fallbackSelection!.instanceId,
    );
  }
  if (matchedProvider === undefined) {
    matchedProvider =
      input.providers.find((p) => p.enabled && p.installed && p.status === "ready") ??
      input.providers.find((p) => p.enabled && p.installed) ??
      input.providers[0];
  }

  const instanceId =
    matchedProvider?.instanceId ??
    input.fallbackSelection?.instanceId ??
    ProviderInstanceId.make(
      candidateKeys[0] ?? (normalizedProvider.length > 0 ? normalizedProvider : "antigravity"),
    );

  const requestedModel = input.requestedModel?.trim();
  const providerModels = matchedProvider?.models ?? [];
  const resolvedModel =
    requestedModel && requestedModel.length > 0 && requestedModel !== "default"
      ? requestedModel
      : input.fallbackSelection && input.fallbackSelection.instanceId === instanceId
        ? input.fallbackSelection.model
        : providerModels.find((m) => m.isDefault)?.slug ??
          providerModels[0]?.slug ??
          (instanceId === "antigravity" ? "gemini-3-flash" : "default");

  const REASONING_OPTION_IDS = new Set([
    "reasoningEffort",
    "reasoning_effort",
    "thought_level",
    "thinking_level",
  ]);
  const matchedModelObj = providerModels.find((m) => m.slug === resolvedModel);
  const descriptorPool = [
    ...(matchedModelObj?.capabilities?.optionDescriptors ?? []),
    ...providerModels.flatMap((m) => m.capabilities?.optionDescriptors ?? []),
  ];
  const reasoningDescriptor =
    descriptorPool.find((d) => d.type === "select" && d.role === "reasoning") ??
    descriptorPool.find((d) => d.type === "select" && REASONING_OPTION_IDS.has(d.id));
  const fallbackReasoningId =
    matchedProvider?.driver === "antigravity" ||
    String(instanceId).toLowerCase() === "antigravity"
      ? "thought_level"
      : "reasoningEffort";
  const reasoningOptionId = reasoningDescriptor?.id ?? fallbackReasoningId;

  const preservedFallbackOptions =
    input.fallbackSelection?.instanceId === instanceId
      ? (input.fallbackSelection.options ?? []).filter(
          (opt) => opt.id !== reasoningOptionId && !REASONING_OPTION_IDS.has(opt.id),
        )
      : [];

  let options: ModelSelection["options"];
  if (input.requestedEffort !== undefined) {
    const effort = input.requestedEffort.trim();
    if (effort.length === 0 || effort.toLowerCase() === "default") {
      options = preservedFallbackOptions.length > 0 ? preservedFallbackOptions : undefined;
    } else {
      let resolvedEffortValue = effort;
      if (reasoningDescriptor?.type === "select") {
        const lower = effort.toLowerCase();
        const exact = reasoningDescriptor.options.find((opt) => opt.id === effort);
        const caseInsensitive =
          exact ??
          reasoningDescriptor.options.find(
            (opt) =>
              (typeof opt.id === "string" && opt.id.trim().toLowerCase() === lower) ||
              (typeof opt.label === "string" && opt.label.trim().toLowerCase() === lower),
          );
        if (caseInsensitive !== undefined) {
          resolvedEffortValue = caseInsensitive.id;
        }
      }
      options = [...preservedFallbackOptions, { id: reasoningOptionId, value: resolvedEffortValue }];
    }
  } else {
    options =
      input.fallbackSelection?.instanceId === instanceId
        ? input.fallbackSelection.options
        : undefined;
  }

  return {
    instanceId,
    model: resolvedModel,
    ...(options !== undefined ? { options } : {}),
  };
}

function formatChannelTaggedMessage(input: {
  readonly text: string;
  readonly source: string;
  readonly senderLabel?: string | undefined;
}): string {
  const cleanText = input.text.trim();
  if (input.source === "desktop" || input.source === "chief_direct") {
    return cleanText;
  }
  const sourceLabel =
    input.source === "qq_private"
      ? "QQ私聊"
      : input.source === "email"
        ? "邮件"
        : input.source === "overnight_factory"
          ? "夜间工场"
          : input.source;
  const sender = input.senderLabel?.trim();
  const tag = sender ? `[${sourceLabel} · ${sender}]` : `[${sourceLabel}]`;
  return `${tag} ${cleanText}`;
}

const ensureChiefWorkspace = Effect.fn("ChiefHttp.ensureChiefWorkspace")(function* (input: {
  readonly secretaryName?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly preferredThreadId?: string | undefined;
  readonly forceNewThread?: boolean | undefined;
  readonly initialNote?: string | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const environmentId = yield* environment.getEnvironmentId;
  const workspaceRoot = input.workspaceRoot?.trim() || resolveChiefWorkspaceRoot();
  yield* fileSystem
    .makeDirectory(workspaceRoot, { recursive: true })
    .pipe(Effect.orElseSucceed(() => undefined));

  const providers = yield* providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []));
  const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
  const workspaceTitle = formatChiefWorkspaceTitle(input.secretaryName);

  const existingProjectOpt = yield* projectService
    .getByWorkspaceRoot(workspaceRoot)
    .pipe(Effect.orElseSucceed(() => Option.none()));

  const modelSelection = resolveChiefModelSelection({
    requestedProvider: input.provider,
    requestedModel: input.model,
    requestedEffort: input.reasoningEffort,
    providers,
    fallbackSelection:
      Option.getOrUndefined(existingProjectOpt)?.defaultModelSelection ??
      settings?.defaultModelSelection ??
      null,
  });

  let project = Option.getOrUndefined(existingProjectOpt);
  let createdProject = false;
  if (project === undefined) {
    const commandId = CommandId.make(`chief:ensure-project:${yield* random.uuidV4()}`);
    const projectId = ProjectId.make(`chief-ws-${(yield* random.uuidV4()).slice(0, 12)}`);
    const bootstrapped = yield* projectService.bootstrap({
      commandId,
      projectId,
      title: workspaceTitle,
      workspaceRoot,
      defaultModelSelection: modelSelection,
    });
    project = bootstrapped.project;
    createdProject = bootstrapped.created;
  } else if (
    project.title !== workspaceTitle ||
    input.provider !== undefined ||
    input.model !== undefined ||
    input.reasoningEffort !== undefined
  ) {
    const commandId = CommandId.make(`chief:rename-project:${yield* random.uuidV4()}`);
    project = yield* projectService
      .update({
        commandId,
        projectId: project.id,
        title: workspaceTitle,
        ...(input.provider !== undefined ||
        input.model !== undefined ||
        input.reasoningEffort !== undefined
          ? { defaultModelSelection: modelSelection }
          : {}),
      })
      .pipe(Effect.orElseSucceed(() => project!));
  }

  let threadId: ThreadId | null = null;
  let existingRuntimeMode: RuntimeMode | null = null;
  let existingModelSelection: ModelSelection | null = null;
  let createdThread = false;

  if (!input.forceNewThread) {
    if (input.preferredThreadId) {
      const preferred = yield* threadManagement
        .getThreadShell(ThreadId.make(input.preferredThreadId))
        .pipe(Effect.orElseSucceed(() => null));
      if (
        preferred !== null &&
        preferred.projectId === project.id &&
        preferred.archivedAt === null &&
        preferred.deletedAt === null &&
        preferred.lineage.parentThreadId === null
      ) {
        threadId = preferred.id;
        existingRuntimeMode = preferred.runtimeMode;
        existingModelSelection = preferred.modelSelection;
      }
    }

    if (threadId === null) {
      const existingThreads = yield* threadManagement
        .listProjectThreads({ projectId: project.id, includeSubagents: false })
        .pipe(Effect.orElseSucceed(() => []));
      const activeMain = existingThreads.find((entry) => entry.lineage.parentThreadId === null);
      if (activeMain !== undefined) {
        threadId = activeMain.id;
        const shell = yield* threadManagement
          .getThreadShell(activeMain.id)
          .pipe(Effect.orElseSucceed(() => null));
        existingRuntimeMode = shell?.runtimeMode ?? null;
        existingModelSelection = shell?.modelSelection ?? null;
      }
    }
  }

  if (threadId === null) {
    const newThreadId = ThreadId.make(`chief-main-${(yield* random.uuidV4()).slice(0, 12)}`);
    const commandId = CommandId.make(`chief:create-thread:${yield* random.uuidV4()}`);
    const mainTitle = formatChiefMainThreadTitle(input.secretaryName);
    yield* threadManagement.dispatch({
      type: "thread.create",
      commandId,
      threadId: newThreadId,
      projectId: project.id,
      title: mainTitle,
      titleRenamed: true,
      modelSelection,
      // Chief Dedicated Mode: full-access open (paired with ChiefExtremeRiskGuard for catastrophic actions only)
      // instead of "auto", which downgraded to "approval-required" on Antigravity.
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
    });
    threadId = newThreadId;
    createdThread = true;
  } else if (existingRuntimeMode !== "full-access") {
    // Enforce Chief Dedicated Bounded Full-Access Mode on existing Chief Main Threads.
    yield* threadManagement
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`chief:upgrade-runtime-mode:${yield* random.uuidV4()}`),
        threadId,
        runtimeMode: "full-access",
      })
      .pipe(Effect.ignore);
  }

  // Preserve the existing live Chief thread's exact `modelSelection` (including native option IDs
  // like `thought_level` vs `reasoningEffort`) whenever the caller didn't explicitly switch to a
  // different provider/model, avoiding redundant `configureSession` RPCs that bust Prompt Cache
  // when alternating between Desktop and QQ/Email!
  const effectiveModelSelection =
    existingModelSelection !== null &&
    existingModelSelection.instanceId === modelSelection.instanceId &&
    (input.model === undefined ||
      input.model.trim().length === 0 ||
      input.model.trim() === "default" ||
      existingModelSelection.model === modelSelection.model)
      ? existingModelSelection
      : modelSelection;

  return {
    environmentId,
    project,
    threadId,
    modelSelection: effectiveModelSelection,
    createdProject,
    createdThread,
  };
});

const ensureRoute = HttpRouter.add(
  "POST",
  "/api/internal/chief/ensure",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = isRecord(rawBody) ? rawBody : {};
    const ensured = yield* ensureChiefWorkspace({
      secretaryName: readOptionalString(body, "secretaryName"),
      provider: readOptionalString(body, "provider"),
      model: readOptionalString(body, "model"),
      reasoningEffort: readOptionalString(body, "reasoningEffort"),
      workspaceRoot: readOptionalString(body, "workspaceRoot"),
      preferredThreadId: readOptionalString(body, "preferredThreadId"),
    });
    return HttpServerResponse.jsonUnsafe(
      {
        ok: true,
        environmentId: ensured.environmentId,
        projectId: ensured.project.id,
        threadId: ensured.threadId,
        workspaceRoot: ensured.project.workspaceRoot,
        title: ensured.project.title,
        providerInstanceId: ensured.modelSelection.instanceId,
        model: ensured.modelSelection.model,
        createdProject: ensured.createdProject,
        createdThread: ensured.createdThread,
      },
      { status: 200, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

const configureRoute = HttpRouter.add(
  "POST",
  "/api/internal/chief/configure",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const random = yield* SecureRandom.SecureRandom;
    const projectService = yield* ProjectService.ProjectService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = isRecord(rawBody) ? rawBody : {};
    const secretaryName = readOptionalString(body, "secretaryName");
    const provider = readOptionalString(body, "provider");
    const model = readOptionalString(body, "model");
    const hasExplicitEffort = "reasoningEffort" in body;
    const reasoningEffort = hasExplicitEffort
      ? typeof body["reasoningEffort"] === "string"
        ? body["reasoningEffort"].trim()
        : ""
      : undefined;

    const ensured = yield* ensureChiefWorkspace({
      secretaryName,
      provider,
      model,
      reasoningEffort,
      workspaceRoot: readOptionalString(body, "workspaceRoot"),
      preferredThreadId: readOptionalString(body, "preferredThreadId"),
    });

    const nextTitle = formatChiefWorkspaceTitle(secretaryName);
    if (
      ensured.project.title !== nextTitle ||
      provider !== undefined ||
      model !== undefined ||
      hasExplicitEffort
    ) {
      yield* projectService
        .update({
          commandId: CommandId.make(`chief:configure-project:${yield* random.uuidV4()}`),
          projectId: ensured.project.id,
          title: nextTitle,
          defaultModelSelection: ensured.modelSelection,
        })
        .pipe(Effect.ignore);
    }

    if (provider !== undefined || model !== undefined || hasExplicitEffort) {
      yield* threadManagement
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`chief:configure-model:${yield* random.uuidV4()}`),
          threadId: ensured.threadId,
          modelSelection: ensured.modelSelection,
        })
        .pipe(Effect.ignore);
    }

    if (secretaryName !== undefined) {
      yield* threadManagement
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`chief:configure-title:${yield* random.uuidV4()}`),
          threadId: ensured.threadId,
          title: formatChiefMainThreadTitle(secretaryName),
        })
        .pipe(Effect.ignore);
    }

    return HttpServerResponse.jsonUnsafe(
      {
        ok: true,
        environmentId: ensured.environmentId,
        projectId: ensured.project.id,
        threadId: ensured.threadId,
        title: nextTitle,
        providerInstanceId: ensured.modelSelection.instanceId,
        model: ensured.modelSelection.model,
      },
      { status: 200, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

const dispatchTurnRoute = HttpRouter.add(
  "POST",
  "/api/internal/chief/dispatch-turn",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const random = yield* SecureRandom.SecureRandom;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const completionBridge = yield* ChiefCompletionBridge.ChiefCompletionBridge;

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = isRecord(rawBody) ? rawBody : {};
    const rawText = readOptionalString(body, "text");
    if (!rawText) {
      return HttpServerResponse.jsonUnsafe(
        { ok: false, error: 'Field "text" is required.' },
        { status: 400, headers: NO_STORE },
      );
    }

    const source = readOptionalString(body, "source") ?? "qq_private";
    const senderLabel = readOptionalString(body, "senderLabel");
    const correlationId =
      readOptionalString(body, "correlationId") ?? `chief-${yield* random.uuidV4()}`;
    const waitTimeoutMsRaw = readOptionalNumber(body, "waitTimeoutMs");
    const waitTimeoutMs =
      waitTimeoutMsRaw === undefined
        ? DEFAULT_FAST_ACK_WAIT_MS
        : Math.max(0, Math.min(MAX_FAST_ACK_WAIT_MS, Math.floor(waitTimeoutMsRaw)));
    const sendModeRaw = readOptionalString(body, "mode");
    const sendMode: ThreadManagementService.ThreadManagementSendMode =
      sendModeRaw === "queue" || sendModeRaw === "steer" || sendModeRaw === "restart"
        ? sendModeRaw
        : "auto";

    const ensured = yield* ensureChiefWorkspace({
      secretaryName: readOptionalString(body, "secretaryName"),
      provider: readOptionalString(body, "provider"),
      model: readOptionalString(body, "model"),
      reasoningEffort: readOptionalString(body, "reasoningEffort"),
      workspaceRoot: readOptionalString(body, "workspaceRoot"),
      preferredThreadId: readOptionalString(body, "preferredThreadId"),
    });

    const taggedText = formatChannelTaggedMessage({
      text: rawText,
      source,
      senderLabel,
    });

    const sent = yield* threadManagement.sendToThread({
      projectId: ensured.project.id,
      commandId: CommandId.make(`chief:dispatch:${correlationId}`),
      threadId: ensured.threadId,
      messageId: MessageId.make(`chief:msg:${correlationId}`),
      text: taggedText,
      attachments: [],
      modelSelection: ensured.modelSelection,
      mode: sendMode,
      createdBy: "user",
      creationSource: "server",
    });

    const rawReplyTarget = isRecord(body["replyTarget"]) ? body["replyTarget"] : null;
    const replyTarget: ChiefCompletionBridge.ChiefAsyncTurnReplyTarget | null =
      rawReplyTarget !== null
        ? {
            kind:
              rawReplyTarget["kind"] === "email" ||
              rawReplyTarget["kind"] === "overnight_factory" ||
              rawReplyTarget["kind"] === "desktop"
                ? rawReplyTarget["kind"]
                : "qq_private",
            targetId: readOptionalString(rawReplyTarget, "targetId"),
            recipient: readOptionalString(rawReplyTarget, "recipient"),
            subject: readOptionalString(rawReplyTarget, "subject"),
            inReplyTo: readOptionalString(rawReplyTarget, "inReplyTo"),
          }
        : null;

    if (waitTimeoutMs === 0) {
      if (replyTarget !== null) {
        yield* completionBridge.registerAsyncTurn({
          runId: sent.run.id,
          threadId: ensured.threadId,
          correlationId,
          source,
          replyTarget,
        });
      }
      return HttpServerResponse.jsonUnsafe(
        {
          ok: true,
          settled: false,
          fastAck: true,
          environmentId: ensured.environmentId,
          projectId: ensured.project.id,
          threadId: ensured.threadId,
          runId: sent.run.id,
          delivery: sent.delivery,
          correlationId,
          status: sent.run.status,
        },
        { status: 202, headers: NO_STORE },
      );
    }

    // Wait BEFORE registering async completion callback so a turn settling synchronously
    // inside the fast-ack window can NEVER race with ChiefCompletionBridge and double-send!
    const waited = yield* threadManagement
      .waitForThread({
        projectId: ensured.project.id,
        threadId: ensured.threadId,
        runId: sent.run.id,
        timeoutMs: waitTimeoutMs,
      })
      .pipe(
        Effect.orElseSucceed(() => ({
          threadId: ensured.threadId,
          run: sent.run,
          timedOut: true,
        })),
      );

    if (waited.timedOut) {
      if (replyTarget !== null) {
        yield* completionBridge.registerAsyncTurn({
          runId: sent.run.id,
          threadId: ensured.threadId,
          correlationId,
          source,
          replyTarget,
        });
      }
      // Race-free re-check: if the run reached a terminal status in the tiny gap between
      // waitForThread timing out and registerAsyncTurn, claim it synchronously so neither
      // silent drops nor duplicate async callbacks can occur.
      const postTimeoutRecords = yield* threadManagement
        .getThreadRecords(ensured.threadId, ["messages", "runs"])
        .pipe(Effect.orElseSucceed(() => null));
      const postRun = postTimeoutRecords?.runs.find((r) => r.id === sent.run.id);
      const isAlreadyTerminal =
        postRun !== undefined &&
        (postRun.status === "completed" ||
          postRun.status === "failed" ||
          postRun.status === "cancelled" ||
          postRun.status === "interrupted");
      if (isAlreadyTerminal && postTimeoutRecords !== null) {
        const claimed = yield* completionBridge.consumeAsyncTurn(sent.run.id);
        if (claimed !== null || replyTarget === null) {
          const replyText = ChiefCompletionBridge.extractLatestAssistantReplyForRun(
            postTimeoutRecords.messages,
            sent.run.id,
          );
          return HttpServerResponse.jsonUnsafe(
            {
              ok: postRun.status !== "failed",
              settled: true,
              fastAck: false,
              environmentId: ensured.environmentId,
              projectId: ensured.project.id,
              threadId: ensured.threadId,
              runId: sent.run.id,
              delivery: sent.delivery,
              correlationId,
              status: postRun.status,
              replyText,
              ...(postRun.status === "failed" ? { error: "主秘书回合执行失败。" } : {}),
            },
            { status: 200, headers: NO_STORE },
          );
        }
      }

      return HttpServerResponse.jsonUnsafe(
        {
          ok: true,
          settled: false,
          fastAck: true,
          environmentId: ensured.environmentId,
          projectId: ensured.project.id,
          threadId: ensured.threadId,
          runId: sent.run.id,
          delivery: sent.delivery,
          correlationId,
          status: waited.run?.status ?? "running",
        },
        { status: 202, headers: NO_STORE },
      );
    }

    const records = yield* threadManagement
      .getThreadRecords(ensured.threadId, ["messages", "runs"])
      .pipe(Effect.orElseSucceed(() => null));
    const replyText =
      records === null
        ? ""
        : ChiefCompletionBridge.extractLatestAssistantReplyForRun(records.messages, sent.run.id);
    const finalStatus = waited.run?.status ?? "completed";

    return HttpServerResponse.jsonUnsafe(
      {
        ok: finalStatus !== "failed",
        settled: true,
        fastAck: false,
        environmentId: ensured.environmentId,
        projectId: ensured.project.id,
        threadId: ensured.threadId,
        runId: sent.run.id,
        delivery: sent.delivery,
        correlationId,
        status: finalStatus,
        replyText,
        ...(finalStatus === "failed" ? { error: "主秘书回合执行失败。" } : {}),
      },
      { status: 200, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

const rotateRoute = HttpRouter.add(
  "POST",
  "/api/internal/chief/rotate",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const random = yield* SecureRandom.SecureRandom;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = isRecord(rawBody) ? rawBody : {};

    const current = yield* ensureChiefWorkspace({
      secretaryName: readOptionalString(body, "secretaryName"),
      provider: readOptionalString(body, "provider"),
      model: readOptionalString(body, "model"),
      reasoningEffort: readOptionalString(body, "reasoningEffort"),
      workspaceRoot: readOptionalString(body, "workspaceRoot"),
      preferredThreadId: readOptionalString(body, "preferredThreadId"),
    });

    yield* threadManagement
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`chief:rotate-archive:${yield* random.uuidV4()}`),
        threadId: current.threadId,
      })
      .pipe(Effect.ignore);

    const fresh = yield* ensureChiefWorkspace({
      secretaryName: readOptionalString(body, "secretaryName"),
      provider: readOptionalString(body, "provider"),
      model: readOptionalString(body, "model"),
      reasoningEffort: readOptionalString(body, "reasoningEffort"),
      workspaceRoot: current.project.workspaceRoot,
      forceNewThread: true,
    });

    return HttpServerResponse.jsonUnsafe(
      {
        ok: true,
        environmentId: fresh.environmentId,
        projectId: fresh.project.id,
        archivedThreadId: current.threadId,
        threadId: fresh.threadId,
      },
      { status: 200, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

const statusRoute = HttpRouter.add(
  "GET",
  "/api/internal/chief/status",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const projectService = yield* ProjectService.ProjectService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const completionBridge = yield* ChiefCompletionBridge.ChiefCompletionBridge;

    const environmentId = yield* environment.getEnvironmentId;
    const workspaceRoot = resolveChiefWorkspaceRoot();
    const projectOpt = yield* projectService
      .getByWorkspaceRoot(workspaceRoot)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const publicStatuses = yield* completionBridge.listPublicStatuses();

    if (Option.isNone(projectOpt)) {
      return HttpServerResponse.jsonUnsafe(
        {
          ok: true,
          environmentId,
          workspaceRoot,
          projectId: null,
          threadId: null,
          mainThreadRunning: false,
          activeSubagents: [],
          publicStatuses,
        },
        { status: 200, headers: NO_STORE },
      );
    }

    const project = projectOpt.value;
    const nowMs = yield* Clock.currentTimeMillis;
    const threads = yield* threadManagement
      .listProjectThreads({ projectId: project.id, includeSubagents: true })
      .pipe(Effect.orElseSucceed(() => []));

    const mainEntry = threads.find((entry) => entry.lineage.parentThreadId === null);

    const allActiveEntries = yield* threadManagement
      .listProjectThreads({ includeSubagents: true })
      .pipe(Effect.orElseSucceed(() => []));

    const subagentEntries = allActiveEntries.filter((entry) => {
      const isChildOfChief =
        mainEntry !== undefined && entry.lineage.parentThreadId === mainEntry.id;
      const isChiefProjectSubagent =
        entry.projectId === project.id && entry.lineage.parentThreadId !== null;
      return isChildOfChief || isChiefProjectSubagent;
    });

    const activeSubagents = yield* Effect.forEach(subagentEntries, (entry) =>
      Effect.gen(function* () {
        const shell = yield* threadManagement
          .getThreadShell(entry.id)
          .pipe(Effect.orElseSucceed(() => null));
        return {
          threadId: entry.id,
          projectId: entry.projectId,
          title: entry.title,
          status: shell?.activityRunStatus ?? shell?.status ?? "idle",
          provider: shell?.modelSelection.instanceId ?? "antigravity",
          model: shell?.modelSelection.model ?? "default",
          ...(shell?.branch ? { branch: shell.branch } : {}),
          updatedAt: DateTime.toEpochMillis(entry.updatedAt) || nowMs,
        };
      }),
    );

    const mainShell =
      mainEntry !== undefined
        ? yield* threadManagement
            .getThreadShell(mainEntry.id)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const mainRunStatus = mainShell?.activityRunStatus ?? null;
    const mainThreadRunning =
      mainShell?.activeRunId !== null &&
      mainShell?.activeRunId !== undefined ||
      mainRunStatus === "preparing" ||
      mainRunStatus === "starting" ||
      mainRunStatus === "running" ||
      mainRunStatus === "waiting";

    return HttpServerResponse.jsonUnsafe(
      {
        ok: true,
        environmentId,
        workspaceRoot: project.workspaceRoot,
        projectId: project.id,
        projectTitle: project.title,
        threadId: mainEntry?.id ?? null,
        mainThreadRunning,
        activeSubagents,
        publicStatuses,
      },
      { status: 200, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

const launchWorktreeTaskRoute = HttpRouter.add(
  "POST",
  "/api/internal/chief/launch-worktree-task",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const random = yield* SecureRandom.SecureRandom;
    const projectService = yield* ProjectService.ProjectService;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const vcsDriverOpt = yield* Effect.serviceOption(VcsDriver.VcsDriver);

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = isRecord(rawBody) ? rawBody : {};
    const prompt = readOptionalString(body, "prompt");
    if (!prompt) {
      return HttpServerResponse.jsonUnsafe(
        { ok: false, error: 'Field "prompt" is required.' },
        { status: 400, headers: NO_STORE },
      );
    }

    const requestedProjectId = readOptionalString(body, "projectId");
    const requestedWorkspaceRoot = readOptionalString(body, "workspaceRoot");
    const title = readOptionalString(body, "title") ?? "夜间工场任务";
    const baseRef = readOptionalString(body, "baseRef") ?? "HEAD";
    const branch = readOptionalString(body, "branch");
    const parentThreadId = readOptionalString(body, "parentThreadId");

    let targetProject =
      requestedProjectId !== undefined
        ? Option.getOrUndefined(
            yield* projectService
              .getById(ProjectId.make(requestedProjectId))
              .pipe(Effect.orElseSucceed(() => Option.none())),
          )
        : undefined;

    if (targetProject === undefined && requestedWorkspaceRoot !== undefined) {
      targetProject = Option.getOrUndefined(
        yield* projectService
          .getByWorkspaceRoot(requestedWorkspaceRoot)
          .pipe(Effect.orElseSucceed(() => Option.none())),
      );
      if (targetProject === undefined) {
        const bootstrapped = yield* projectService.bootstrap({
          commandId: CommandId.make(`chief:wt-project:${yield* random.uuidV4()}`),
          projectId: ProjectId.make(`proj-${(yield* random.uuidV4()).slice(0, 12)}`),
          title:
            requestedWorkspaceRoot.split(/[/\\]+/).filter(Boolean).pop() ?? "Prismux Workspace",
          workspaceRoot: requestedWorkspaceRoot,
        });
        targetProject = bootstrapped.project;
      }
    }

    if (targetProject === undefined) {
      const ensured = yield* ensureChiefWorkspace({});
      targetProject = ensured.project;
    }

    const providers = yield* providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []));
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const modelSelection = resolveChiefModelSelection({
      requestedProvider: readOptionalString(body, "provider"),
      requestedModel: readOptionalString(body, "model"),
      requestedEffort: readOptionalString(body, "reasoningEffort"),
      providers,
      fallbackSelection:
        targetProject.defaultModelSelection ?? settings?.defaultModelSelection ?? null,
    });

    const isGitRepo =
      !isChiefWorkspacePath(targetProject.workspaceRoot) &&
      Option.isSome(vcsDriverOpt) &&
      (yield* vcsDriverOpt.value
        .isInsideWorkTree(targetProject.workspaceRoot)
        .pipe(Effect.orElseSucceed(() => false)));

    const workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy = isGitRepo
      ? {
          type: "worktree",
          baseRef,
          ...(branch !== undefined ? { branch } : {}),
        }
      : { type: "root" };

    const launched = yield* threadLaunch.launch({
      commandId: CommandId.make(`chief:launch-wt:${yield* random.uuidV4()}`),
      projectId: targetProject.id,
      title,
      titleRenamed: true,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy,
      initialMessage: {
        messageId: MessageId.make(`chief:wt-msg:${yield* random.uuidV4()}`),
        text: prompt,
        attachments: [],
        ...(parentThreadId !== undefined
          ? { senderThreadId: ThreadId.make(parentThreadId) }
          : {}),
      },
      createdBy: "agent",
      creationSource: "server",
    });

    return HttpServerResponse.jsonUnsafe(
      {
        ok: true,
        projectId: targetProject.id,
        workspaceRoot: targetProject.workspaceRoot,
        threadId: launched.threadId,
        worktreeMode: workspaceStrategy.type,
        providerInstanceId: modelSelection.instanceId,
        model: modelSelection.model,
      },
      { status: 201, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

const VALID_APPROVAL_DECISIONS = new Set<ProviderApprovalDecision>([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);

const approvalRespondRoute = HttpRouter.add(
  "POST",
  "/api/internal/chief/approval-respond",
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const random = yield* SecureRandom.SecureRandom;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = isRecord(rawBody) ? rawBody : {};
    const threadId = readOptionalString(body, "threadId");
    const requestId = readOptionalString(body, "requestId");
    const decisionRaw = readOptionalString(body, "decision") as ProviderApprovalDecision | undefined;
    const feedback = readOptionalString(body, "feedback");

    if (!threadId || !requestId || !decisionRaw || !VALID_APPROVAL_DECISIONS.has(decisionRaw)) {
      return HttpServerResponse.jsonUnsafe(
        {
          ok: false,
          error: 'Fields "threadId", "requestId", and valid "decision" are required.',
        },
        { status: 400, headers: NO_STORE },
      );
    }

    yield* threadManagement.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`chief:approval-respond:${yield* random.uuidV4()}`),
      threadId: ThreadId.make(threadId),
      requestId: RuntimeRequestId.make(requestId),
      decision: decisionRaw,
      ...(feedback !== undefined ? { feedback } : {}),
    });

    return HttpServerResponse.jsonUnsafe(
      {
        ok: true,
        threadId,
        requestId,
        decision: decisionRaw,
      },
      { status: 200, headers: NO_STORE },
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            ok: false,
            error: formatChiefError(error),
          },
          { status: 500, headers: NO_STORE },
        ),
      ),
    ),
  ),
);

export const layer = Layer.mergeAll(
  ensureRoute,
  configureRoute,
  dispatchTurnRoute,
  rotateRoute,
  statusRoute,
  launchWorktreeTaskRoute,
  approvalRespondRoute,
);
