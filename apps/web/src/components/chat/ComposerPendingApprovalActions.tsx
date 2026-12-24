import {
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@prismux/core-contracts";
import { msg, useLocale, useMessages } from "gt-react";
import { memo } from "react";
import { ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface RespondToApprovalOptions {
  readonly approvedCommandPrefix?: string;
}

interface ComposerPendingApprovalActionsProps {
  presentation?: "composer" | "inline";
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  commandPrefix?: string | null | undefined;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
    options?: RespondToApprovalOptions,
  ) => Promise<unknown>;
}

const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "decline",
    label: msg("Decline", { $context: "verb, response to an approval request" }),
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg("Approve", { $context: "verb, response to an approval request" }),
  },
] satisfies ReadonlyArray<ProviderApprovalOption>;

const DECISION_ORDER: Readonly<Record<ProviderApprovalDecision, number>> = {
  decline: 0,
  acceptForSession: 1,
  acceptAlways: 2,
  accept: 3,
  cancel: 99,
};

function localizeProviderApprovalLabelZh(
  label: string,
  decision: ProviderApprovalDecision,
): string {
  const normalized = label.trim().toLowerCase();
  if (
    normalized === "allow once" ||
    normalized === "allow" ||
    normalized === "approve" ||
    normalized === "yes"
  ) {
    return "批准";
  }
  if (
    normalized === "allow for this session" ||
    normalized === "allow for session" ||
    normalized === "allow for this thread" ||
    normalized === "always allow this session" ||
    normalized === "allow in session" ||
    normalized === "yes, for this session"
  ) {
    return "本次会话始终允许";
  }
  if (
    normalized === "allow always" ||
    normalized === "always allow" ||
    normalized === "always" ||
    normalized === "yes, always"
  ) {
    return "始终允许";
  }
  if (
    normalized === "deny" ||
    normalized === "decline" ||
    normalized === "reject" ||
    normalized === "no"
  ) {
    return "拒绝";
  }
  if (normalized === "reject once" || normalized === "deny once") {
    return "本次拒绝";
  }
  if (
    normalized === "reject always" ||
    normalized === "deny always" ||
    normalized === "never allow"
  ) {
    return "始终拒绝";
  }
  if (decision === "accept" && /^allow\b/i.test(normalized)) {
    return `允许（${label.trim()}）`;
  }
  return label;
}

export const ComposerPendingApprovalActions = memo(function ComposerPendingApprovalActions({
  presentation = "composer",
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  options = DEFAULT_APPROVAL_OPTIONS,
  commandPrefix = null,
  onRespondToApproval,
}: ComposerPendingApprovalActionsProps) {
  const locale = useLocale();
  const m = useMessages();
  const isZhLocale = locale.toLowerCase().startsWith("zh");
  // Built-in defaults translate via gt-react; provider-authored English option labels localize cleanly in zh locales.
  const optionLabel = (option: ProviderApprovalOption) => {
    if (options === DEFAULT_APPROVAL_OPTIONS) {
      return m(option.label);
    }
    return isZhLocale
      ? localizeProviderApprovalLabelZh(option.label, option.decision)
      : option.label;
  };

  // Promote standing-grant actions (`acceptForSession` / `acceptAlways`) to standalone buttons,
  // and omit `cancel` + overflow ellipsis menu for instant, zero-friction approval.
  const seenDecisions = new Set<ProviderApprovalDecision>();
  const visibleOptions = options
    .filter((option) => {
      if (option.decision === "cancel") return false;
      if (seenDecisions.has(option.decision)) return false;
      seenDecisions.add(option.decision);
      return true;
    })
    .sort((left, right) => DECISION_ORDER[left.decision] - DECISION_ORDER[right.decision]);

  const showCommandPrefixAction =
    presentation === "composer" &&
    typeof commandPrefix === "string" &&
    commandPrefix.trim().length > 0;
  const trimmedPrefix = showCommandPrefixAction ? commandPrefix.trim() : null;

  return (
    <>
      {visibleOptions.map((option) => {
        const isStandingGrant =
          option.decision === "acceptForSession" || option.decision === "acceptAlways";
        const isAccept = option.decision === "accept";
        const isDecline = option.decision === "decline";
        const buttonProps = {
          disabled: disabled || isResponding || !canRespond,
          "aria-description": option.warning,
          "data-approval-decision": option.decision,
          onClick: () => {
            if (!disabled && !isResponding && canRespond) {
              void onRespondToApproval(requestId, option.decision);
            }
          },
        };
        const content = (
          <>
            {option.warning ? (
              <TriangleAlertIcon className="size-3 shrink-0 text-warning" aria-hidden="true" />
            ) : isStandingGrant && presentation === "composer" ? (
              <ShieldCheckIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
            ) : null}
            <span className={presentation === "inline" ? "whitespace-normal" : "max-w-44 truncate"}>
              {optionLabel(option)}
            </span>
          </>
        );
        const button =
          presentation === "inline" ? (
            <InlineButton
              key={option.decision}
              {...buttonProps}
              tone={isAccept || isStandingGrant ? "default" : "muted"}
            >
              {content}
            </InlineButton>
          ) : (
            <Button
              key={option.decision}
              {...buttonProps}
              size="xs"
              variant={isAccept ? "default" : "outline"}
              className={
                isStandingGrant
                  ? "border-primary/35 bg-primary/10 text-foreground hover:border-primary/55 hover:bg-primary/18 active:scale-[0.98]"
                  : isDecline
                    ? "hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive active:scale-[0.98]"
                    : "active:scale-[0.98]"
              }
            >
              {content}
            </Button>
          );
        const rendered = option.warning ? (
          <Tooltip key={option.decision}>
            <TooltipTrigger render={button} />
            <TooltipPopup side="top">{option.warning}</TooltipPopup>
          </Tooltip>
        ) : (
          button
        );
        if (isAccept && trimmedPrefix !== null) {
          const prefixLabel = isZhLocale
            ? `本会话允许「${trimmedPrefix} *」`
            : `Allow "${trimmedPrefix} *" this session`;
          const prefixTooltip = isZhLocale
            ? `仅在本会话内自动放行以「${trimmedPrefix}」开头的单条安全命令；复合命令、重定向与高危操作仍会拦截，会话结束自动失效。`
            : `Auto-allow single safe "${trimmedPrefix}" commands for this session only. Chained commands, redirections, and high-risk operations still prompt, and the grant clears when the session ends.`;
          return (
            <span key="accept-with-prefix" className="contents">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={disabled || isResponding || !canRespond}
                      data-approval-decision="acceptForSessionPrefix"
                      data-approval-command-prefix={trimmedPrefix}
                      onClick={() => {
                        if (!disabled && !isResponding && canRespond) {
                          void onRespondToApproval(requestId, "acceptForSession", undefined, {
                            approvedCommandPrefix: trimmedPrefix,
                          });
                        }
                      }}
                      className="border-primary/40 bg-primary/10 text-foreground hover:border-primary/60 hover:bg-primary/18 active:scale-[0.98]"
                    />
                  }
                >
                  <ShieldCheckIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
                  <span className="max-w-52 truncate font-mono text-[11px]">{prefixLabel}</span>
                </TooltipTrigger>
                <TooltipPopup side="top" className="max-w-72">
                  {prefixTooltip}
                </TooltipPopup>
              </Tooltip>
              {rendered}
            </span>
          );
        }
        return rendered;
      })}
    </>
  );
});
