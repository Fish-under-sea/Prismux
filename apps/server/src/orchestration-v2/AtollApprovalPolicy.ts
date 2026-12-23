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
        privateOrAmbiguous.test(cwd) ||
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
  /[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|\b(?:AskUserQuestion|ExitPlanMode|EnterPlanMode|password|passwd|authorization|cookie|bearer)\b|(?:secret|private[_-]?key|api[_-]?key|[_-]token)\b|(?:^|[\s\\/])(?:\.env\b|\.ssh\b|id_rsa\b)|(?:…|\.\.\.)\s*$|^\s*\+\d+\s+more\s*$|(?:BEGIN .*PRIVATE KEY|diff --git|@@ -\d)/im;

// Never bridge opaque placeholder command labels to Atoll without the actual command body.
const opaqueCommandPlaceholder = /^(?:ran|run|running)\s+command\??$|^tool$|^terminal$/i;

export function approvalPurpose(item: Approval) {
  const { prompt, reason, title, appName, options, requestKind } = item;
  if (
    !prompt?.trim() ||
    (requestKind === "command" && opaqueCommandPlaceholder.test(prompt.trim())) ||
    requestKind === "mcp-elicitation" ||
    item.fullAccessOverride ||
    (options &&
      (!options.some((o) => o.decision === "accept" && !o.warning) ||
        !options.some((o) => o.decision === "decline" && !o.warning)))
  )
    return;
  const source = [title, appName, prompt, reason].filter(Boolean).join("\n");
  if (
    source.length > 1000 ||
    privateOrAmbiguous.test(source) ||
    sanitizeSensitiveText(source) !== source
  )
    return;
  const detail = detailOf(prompt);
  if (!detail || privateOrAmbiguous.test(detail) || sanitizeSensitiveText(detail) !== detail)
    return;
  const guide = explainApprovalOperation({
    requestKind,
    detail,
    reason,
    appName: appName ?? title,
  });
  if (guide.isExtremeHighRisk || guide.level === "danger") return;
  const purpose = [
    "仅限本次 · " + guide.titleZh,
    title && title !== prompt ? title : undefined,
    appName && appName !== title ? appName : undefined,
    prompt,
    reason && reason !== prompt ? "理由：" + reason : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return [...purpose].length <= 500 ? purpose : undefined;
}
