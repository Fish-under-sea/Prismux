import {
  normalizeKnownCanonicalHarnessId,
  resolveCanonicalHarnessIdFromDriver,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@prismux/core-contracts";
import { explainApprovalOperation } from "@prismux/core-shared/approvalGuide";
import { sanitizeSensitiveText } from "@prismux/core-shared/observability";
import * as Predicate from "effect/Predicate";

const agents = {
  "claude-code": "claude",
  codex: "codex",
  antigravity: "agy",
  opencode: "opencode",
  dsh: "dsh",
  zcode: "zcode",
  pi: "pi",
} as const;

// 只使用驱动和注册表明确配置的身份。模型名、显示名和工作目录都不能标识会话。
export function sessionIdentity(
  threadId: ThreadId,
  provider: OrchestrationV2ProviderThread,
  registeredAgent?: string,
) {
  const ref = provider.nativeThreadRef;
  if (
    provider.appThreadId !== threadId ||
    provider.ownerNodeId !== null ||
    provider.providerSessionId === null ||
    (provider.status !== "active" && provider.status !== "idle") ||
    ref?.strength !== "strong" ||
    !ref.nativeId ||
    ref.driver !== provider.driver
  )
    return;
  const harness =
    provider.driver === "acpRegistry"
      ? normalizeKnownCanonicalHarnessId(registeredAgent ?? provider.providerInstanceId)
      : resolveCanonicalHarnessIdFromDriver(provider.driver);
  if (!harness || !Object.hasOwn(agents, harness)) return;
  const agent =
    harness === "pi" &&
    /^(?:omp(?:-acp)?|oh-my-pi|@oh-my-pi\/pi-coding-agent)$/i.test(
      registeredAgent ?? provider.providerInstanceId,
    )
      ? "omp"
      : agents[harness as keyof typeof agents];
  return {
    agent,
    nativeId: agent === "pi" || agent === "omp" ? ref.nativeId.replaceAll("\\", "/") : ref.nativeId,
  };
}

type Approval = Extract<OrchestrationV2TurnItem, { type: "approval_request" }>;
type UserInputRequest = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;

const MAX_RAW_INSPECT_CHARS = 32_000;
const DEFAULT_MAX_PURPOSE_CHARS = 500;
const EXTENDED_MAX_PURPOSE_CHARS = 2_000;
const CLIP_NOTICE = "\n…（内容较长，完整内容见 Prismux）";

function normalizeAtollText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\t/g, " ");
}

function clipAtollPurpose(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  const noticeChars = [...CLIP_NOTICE];
  const budget = Math.max(24, maxChars - noticeChars.length);
  return chars.slice(0, budget).join("").trimEnd() + CLIP_NOTICE;
}

export function atollSupportsStructuredQuestions(capabilities?: ReadonlyArray<string>): boolean {
  return (
    Array.isArray(capabilities) &&
    (capabilities.includes("interactions-v1") || capabilities.includes("ask-questions-v1"))
  );
}

export function atollMaxPurposeChars(capabilities?: ReadonlyArray<string>): number {
  return atollSupportsStructuredQuestions(capabilities)
    ? EXTENDED_MAX_PURPOSE_CHARS
    : DEFAULT_MAX_PURPOSE_CHARS;
}

// Pi 原生确认框通过 JSON.stringify 传入参数。只接受能逐项核对的单个命令或路径，拒绝重复键和嵌套载荷。
function detailOf(prompt: string) {
  const text = prompt.trim();
  if (!/^[[{]/.test(text)) return /^[^:\n]{1,120}:\s*[[{]/.test(text) ? undefined : prompt;
  try {
    const input: unknown = JSON.parse(text);
    if (
      !Predicate.isObject(input) ||
      Object.keys(input).some((key) => !["command", "path", "timeout", "cwd"].includes(key)) ||
      Object.hasOwn(input, "command") === Object.hasOwn(input, "path") ||
      (text !== JSON.stringify(input) && text !== JSON.stringify(input, null, 2))
    )
      return;
    const { cwd, timeout } = input;
    if (
      cwd !== undefined &&
      (typeof cwd !== "string" ||
        !cwd.trim() ||
        privateOrAmbiguous.test(normalizeAtollText(cwd)) ||
        sanitizeSensitiveText(cwd) !== cwd)
    )
      return;
    if (
      timeout !== undefined &&
      (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)
    )
      return;
    const detail = input.command ?? input.path;
    if (typeof detail === "string" && detail.trim()) return detail;
  } catch {
    return;
  }
}

const privateOrAmbiguous =
  /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|\b(?:AskUserQuestion|ExitPlanMode|EnterPlanMode|password|passwd|authorization|cookie|bearer)\b|(?:secret|private[_-]?key|api[_-]?key|[_-]token)\b|(?:^|[\s\\/])(?:\.env\b|\.ssh\b|id_rsa\b)|(?:…|\.\.\.)\s*$|^\s*\+\d+\s+more\s*$|(?:BEGIN .*PRIVATE KEY|@@ -\d)/im;

// Never bridge opaque placeholder command labels to Atoll without the actual command body.
const opaqueCommandPlaceholder = /^(?:ran|run|running)\s+command\??$|^tool$|^terminal$/i;

export function approvalPurpose(
  item: Approval,
  options?: { readonly capabilities?: ReadonlyArray<string> },
) {
  const { prompt, reason, title, appName, options: itemOptions, requestKind } = item;
  if (
    !prompt?.trim() ||
    (requestKind === "command" && opaqueCommandPlaceholder.test(prompt.trim())) ||
    item.fullAccessOverride ||
    (itemOptions &&
      (!itemOptions.some((o) => o.decision === "accept" && !o.warning) ||
        !itemOptions.some((o) => o.decision === "decline" && !o.warning)))
  )
    return;
  const normalizedTitle = title ? normalizeAtollText(title) : undefined;
  const normalizedAppName = appName ? normalizeAtollText(appName) : undefined;
  const normalizedPrompt = normalizeAtollText(prompt);
  const normalizedReason = reason ? normalizeAtollText(reason) : undefined;
  const source = [normalizedTitle, normalizedAppName, normalizedPrompt, normalizedReason]
    .filter(Boolean)
    .join("\n");
  if (
    source.length > MAX_RAW_INSPECT_CHARS ||
    privateOrAmbiguous.test(source) ||
    sanitizeSensitiveText(source) !== source
  )
    return;
  const rawDetail = detailOf(prompt);
  const detail = rawDetail ? normalizeAtollText(rawDetail) : undefined;
  if (!detail || privateOrAmbiguous.test(detail) || sanitizeSensitiveText(detail) !== detail)
    return;
  const guide = explainApprovalOperation({
    requestKind,
    detail,
    reason: normalizedReason,
    appName: normalizedAppName ?? normalizedTitle,
  });
  if (guide.isExtremeHighRisk || guide.level === "danger") return;
  const purpose = [
    "仅限本次 · " + guide.titleZh,
    normalizedTitle && normalizedTitle !== normalizedPrompt ? normalizedTitle : undefined,
    normalizedAppName && normalizedAppName !== normalizedTitle ? normalizedAppName : undefined,
    normalizedPrompt,
    normalizedReason && normalizedReason !== normalizedPrompt
      ? "理由：" + normalizedReason
      : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  const maxChars = atollMaxPurposeChars(options?.capabilities);
  return clipAtollPurpose(purpose, maxChars);
}

export interface AtollStructuredQuestionPayload {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly allowCustom: boolean;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description: string;
    readonly value?: string;
  }>;
}

export type AtollUserInputPlan =
  | {
      readonly mode: "structured-question";
      readonly fingerprint: string;
      readonly questions: ReadonlyArray<AtollStructuredQuestionPayload>;
    }
  | {
      readonly mode: "binary-ask";
      readonly fingerprint: string;
      readonly purpose: string;
      readonly questionId: string;
      readonly acceptAnswer: string;
      readonly declineAnswer: string;
    };

const userInputUnsafe =
  /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|\b(?:password|passwd|authorization|cookie|bearer)\b|(?:secret|private[_-]?key|api[_-]?key|[_-]token)\b|(?:BEGIN .*PRIVATE KEY)/im;

export function userInputBridgePlan(
  item: UserInputRequest,
  capabilities?: ReadonlyArray<string>,
): AtollUserInputPlan | undefined {
  if (item.questions.length === 0 || item.questions.length > 8) return;
  const structuredQuestions: Array<AtollStructuredQuestionPayload> = [];
  for (const q of item.questions) {
    const id = q.id.trim();
    const header = normalizeAtollText(q.header).trim();
    const question = normalizeAtollText(q.question).trim();
    if (!id || !question) return;
    const textParts = [id, header, question];
    const options: Array<{ label: string; description: string; value?: string }> = [];
    for (const opt of q.options) {
      const label = normalizeAtollText(opt.label).trim();
      const description = normalizeAtollText(opt.description).trim();
      if (!label) return;
      textParts.push(label, description);
      options.push({
        label,
        description,
        ...(opt.value === undefined ? {} : { value: opt.value }),
      });
    }
    const combined = textParts.join("\n");
    if (
      combined.length > 4_000 ||
      userInputUnsafe.test(combined) ||
      sanitizeSensitiveText(combined) !== combined
    )
      return;
    structuredQuestions.push({
      id,
      header: header || "询问",
      question,
      multiSelect: q.multiSelect === true,
      allowCustom: q.allowCustomAnswer !== false,
      options,
    });
  }

  const fingerprint = JSON.stringify(structuredQuestions);
  if (atollSupportsStructuredQuestions(capabilities)) {
    return {
      mode: "structured-question",
      fingerprint,
      questions: structuredQuestions,
    };
  }

  // 未开放结构化问答接口时，仅单题二选一通过 /ask 上岛；多选题或 3+ 选项留驻本地。
  if (structuredQuestions.length !== 1) return;
  const single = structuredQuestions[0]!;
  if (single.multiSelect || single.options.length !== 2) return;
  const first = single.options[0]!;
  const second = single.options[1]!;
  if (first.label === second.label) return;
  const rawPurpose = [
    `询问确认 · ${single.header}`,
    single.question,
    `允许：${first.label}${first.description && first.description !== first.label ? `（${first.description}）` : ""}`,
    `拒绝：${second.label}${second.description && second.description !== second.label ? `（${second.description}）` : ""}`,
  ].join("\n");
  return {
    mode: "binary-ask",
    fingerprint,
    purpose: clipAtollPurpose(rawPurpose, DEFAULT_MAX_PURPOSE_CHARS),
    questionId: single.id,
    acceptAnswer: first.value ?? first.label,
    declineAnswer: second.value ?? second.label,
  };
}
