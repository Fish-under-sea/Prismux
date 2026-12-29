import {
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import {
  AGENT_MAIL_DOC_URL,
  AGENT_MAIL_INSTALL_CMD,
  AGENT_MAIL_OFFICIAL_PROMPT,
  AGENT_MAIL_PORTAL_URL,
} from "./overnightFactory.logic";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightAgentMail({
  copy,
  draft,
  activeAgentMailEmail,
  handleOpenHttpsUrl,
  handleCopyText,
  copiedKey,
  installingAgentMail,
  handleInstallAgentMail,
  loggingInAgentMail,
  handleStartAgentMailLogin,
  checkingAgentMail,
  handleCheckAgentMailStatus,
  agentMailActionDetail,
  agentMailPromptOpen,
  setAgentMailPromptOpen,
}: OvernightFactoryModel["agent"]) {
  return (
    <div
      data-testid="overnight-agent-mail-card"
      data-pmx-work-panel-card="1"
      className="space-y-3.5 rounded-xl border border-primary/30 bg-card/75 p-4 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border/60 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <BotIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="font-semibold text-foreground">{copy.agentChannel}</span>
          <Badge
            data-testid="overnight-agent-mail-cli-badge"
            variant={draft.agentMailCliInstalled ? "success" : "secondary"}
          >
            {draft.agentMailCliInstalled
              ? copy.cliInstalled(draft.agentMailVersion ? ` v${draft.agentMailVersion}` : "")
              : copy.cliMissing}
          </Badge>
          <Badge
            data-testid="overnight-agent-mail-auth-badge"
            variant={
              activeAgentMailEmail
                ? "success"
                : draft.agentMailAuthInProgress
                  ? "warning"
                  : "outline"
            }
          >
            {activeAgentMailEmail
              ? copy.authorized
              : draft.agentMailAuthInProgress
                ? copy.waitingForBrowser
                : copy.unauthorized}
          </Badge>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="overnight-agent-mail-portal-btn"
          data-pmx-work-panel-control="1"
          onClick={() => handleOpenHttpsUrl(AGENT_MAIL_PORTAL_URL)}
        >
          <ExternalLinkIcon className="size-3.5" />
          {copy.openAgentSite}
        </Button>
      </div>

      {activeAgentMailEmail ? (
        <div
          data-testid="overnight-agent-mail-address"
          className="space-y-1.5 rounded-lg border border-border/75 bg-muted/25 px-3 py-2 text-xs text-foreground"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2Icon className="size-4 shrink-0 text-success-foreground" />
              <span>{copy.boundAgentAddress}</span>
              <code className="rounded bg-card/80 px-1.5 py-0.5 font-mono font-semibold text-foreground">
                {activeAgentMailEmail}
              </code>
              {draft.agentMailDailySendQuota !== null ? (
                <Badge variant="outline">
                  {copy.dailyQuota} {draft.agentMailDailySendQuota}
                </Badge>
              ) : null}
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-pmx-work-panel-control="1"
              onClick={() =>
                void handleCopyText("agent-mail-address", activeAgentMailEmail, copy.agentAddress)
              }
            >
              {copiedKey === "agent-mail-address" ? (
                <>
                  <CheckIcon className="size-3.5 text-success-foreground" />
                  {copy.copied}
                </>
              ) : (
                <>
                  <CopyIcon className="size-3.5" />
                  {copy.copyAddress}
                </>
              )}
            </Button>
          </div>
          {draft.agentMailCliPath || draft.agentMailScopes.length > 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-6 text-2xs text-muted-foreground">
              {draft.agentMailCliPath ? (
                <span className="truncate font-mono">
                  {copy.cliVersion} {draft.agentMailCliPath}
                </span>
              ) : null}
              {draft.agentMailScopes.length > 0 ? (
                <span>
                  {copy.permissions}
                  {draft.agentMailScopes.join(", ")}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="leading-relaxed text-muted-foreground">{copy.agentOverview}</p>
      )}

      {/* 3-Step Guided Action Bar */}
      <div className="grid gap-2.5 md:grid-cols-3">
        <div
          data-pmx-work-panel-card="1"
          className="flex flex-col justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 p-3"
        >
          <div className="space-y-1">
            <div className="font-semibold text-foreground">{copy.installStep}</div>
            <code className="block truncate rounded bg-card/80 px-2 py-1 font-mono text-2xs text-muted-foreground">
              {AGENT_MAIL_INSTALL_CMD}
            </code>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="default"
              data-testid="overnight-agent-mail-install-btn"
              disabled={installingAgentMail}
              aria-busy={installingAgentMail}
              onClick={() => void handleInstallAgentMail()}
            >
              <DownloadIcon className="size-3.5" />
              {installingAgentMail ? copy.installing : copy.installCli}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="overnight-agent-mail-copy-install-btn"
              data-pmx-work-panel-control="1"
              onClick={() =>
                void handleCopyText(
                  "agent-mail-install-cmd",
                  AGENT_MAIL_INSTALL_CMD,
                  copy.installCommand,
                )
              }
            >
              {copiedKey === "agent-mail-install-cmd" ? (
                <CheckIcon className="size-3.5 text-success-foreground" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
              {copy.copyCommand}
            </Button>
          </div>
        </div>

        <div
          data-pmx-work-panel-card="1"
          className="flex flex-col justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 p-3"
        >
          <div className="space-y-1">
            <div className="font-semibold text-foreground">{copy.authorizeStep}</div>
            <div className="text-2xs leading-relaxed text-muted-foreground">
              {copy.launchInBackground}{" "}
              <code className="font-mono text-foreground">{copy.loginCommand}</code>
              {copy.autoFillAfterLogin}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="default"
              data-testid="overnight-agent-mail-login-btn"
              disabled={loggingInAgentMail}
              aria-busy={loggingInAgentMail}
              onClick={() => void handleStartAgentMailLogin()}
            >
              <KeyRoundIcon className="size-3.5" />
              {loggingInAgentMail ? copy.fetchingOAuthLink : copy.authorize}
            </Button>
          </div>
        </div>

        <div
          data-pmx-work-panel-card="1"
          className="flex flex-col justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 p-3"
        >
          <div className="space-y-1">
            <div className="font-semibold text-foreground">{copy.probeStep}</div>
            <div className="text-2xs leading-relaxed text-muted-foreground">
              {copy.execute} <code className="font-mono text-foreground">{copy.probeCommand}</code>{" "}
              {copy.verifyBoundAddress}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="overnight-agent-mail-status-btn"
              data-pmx-work-panel-control="1"
              disabled={checkingAgentMail}
              aria-busy={checkingAgentMail}
              onClick={() => void handleCheckAgentMailStatus()}
            >
              <RefreshCwIcon
                className={cn(
                  "size-3.5",
                  checkingAgentMail && "animate-spin motion-reduce:animate-none",
                )}
              />
              {checkingAgentMail ? copy.probing : copy.probeAgentIdentity}
            </Button>
          </div>
        </div>
      </div>

      {draft.agentMailPendingAuthUrl ? (
        <div
          data-testid="overnight-agent-mail-oauth-box"
          className="space-y-2 rounded-lg border border-primary/40 bg-primary/10 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">{copy.followAuthLink}</span>
            {draft.agentMailAuthInProgress ? (
              <Badge variant="warning">{copy.pollingForAuth}</Badge>
            ) : null}
          </div>
          <pre
            data-testid="overnight-agent-mail-oauth-url"
            className="overflow-x-auto rounded-md border border-border/75 bg-card/90 px-3 py-2 font-mono text-2xs break-all whitespace-pre-wrap text-foreground select-all"
          >
            <code>{draft.agentMailPendingAuthUrl}</code>
          </pre>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="default"
              data-testid="overnight-agent-mail-open-auth-btn"
              onClick={() => handleOpenHttpsUrl(draft.agentMailPendingAuthUrl!)}
            >
              <ExternalLinkIcon className="size-3.5" />
              {copy.openAuthLink}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="overnight-agent-mail-copy-auth-btn"
              data-pmx-work-panel-control="1"
              onClick={() =>
                void handleCopyText(
                  "agent-mail-oauth-url",
                  draft.agentMailPendingAuthUrl!,
                  copy.authLink,
                )
              }
            >
              {copiedKey === "agent-mail-oauth-url" ? (
                <>
                  <CheckIcon className="size-3.5 text-success-foreground" />
                  {copy.authLinkCopied}
                </>
              ) : (
                <>
                  <CopyIcon className="size-3.5" />
                  {copy.copyAuthLink}
                </>
              )}
            </Button>
          </div>
        </div>
      ) : null}

      {agentMailActionDetail ? (
        <pre className="max-h-32 overflow-auto rounded-lg border border-border/70 bg-muted/40 px-3 py-2 font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
          {agentMailActionDetail}
        </pre>
      ) : null}

      <div className="overflow-hidden rounded-lg border border-border/70 bg-muted/20">
        <button
          type="button"
          data-testid="overnight-agent-mail-prompt-toggle"
          aria-expanded={agentMailPromptOpen}
          onClick={() => setAgentMailPromptOpen((prev) => !prev)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex items-center gap-1.5">
            <TerminalIcon className="size-3.5 text-primary" aria-hidden="true" />
            <span>{copy.agentSetupGuide}</span>
          </span>
          {agentMailPromptOpen ? (
            <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 text-muted-foreground" />
          )}
        </button>
        {agentMailPromptOpen ? (
          <div
            data-testid="overnight-agent-mail-prompt-body"
            className="space-y-2 border-t border-border/60 bg-card/75 px-3 py-2.5"
          >
            <code className="block rounded-md bg-muted/75 px-2.5 py-1.5 font-mono text-2xs break-all text-foreground select-all">
              {AGENT_MAIL_OFFICIAL_PROMPT}
            </code>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="overnight-agent-mail-copy-prompt-btn"
                data-pmx-work-panel-control="1"
                onClick={() =>
                  void handleCopyText(
                    "agent-mail-official-prompt",
                    AGENT_MAIL_OFFICIAL_PROMPT,
                    copy.officialSetupPrompt,
                  )
                }
              >
                {copiedKey === "agent-mail-official-prompt" ? (
                  <>
                    <CheckIcon className="size-3.5 text-success-foreground" />
                    {copy.setupPromptCopied}
                  </>
                ) : (
                  <>
                    <CopyIcon className="size-3.5" />
                    {copy.copySetupPrompt}
                  </>
                )}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-pmx-work-panel-control="1"
                onClick={() => handleOpenHttpsUrl(AGENT_MAIL_DOC_URL)}
              >
                <ExternalLinkIcon className="size-3.5" />
                {copy.viewSetupDoc}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
