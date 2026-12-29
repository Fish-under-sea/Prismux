import { useLocation } from "@tanstack/react-router";
import {
  LockIcon,
  MailCheckIcon,
  MailIcon,
  RefreshCwIcon,
  SaveIcon,
  SearchCheckIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { getAnchorHighlightProps, useAnchorHighlight } from "./useAnchorHighlight";
import { cn } from "../../lib/utils";
import type { DaemonEmailInboxRecordDto } from "../daemonClient";
import {
  OVERNIGHT_MAIL_PRESETS,
  formatOvernightRunStatusBadge,
  formatOvernightTimestamp,
  parseAllowedSendersInput,
} from "./overnightFactory.logic";
import { OvernightSectionCard } from "./PrismuxOvernightFactorySection";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightEmail({
  draft,
  emailInbox,
  runs,
  isAgentMailSelected,
  activeAgentMailEmail,
  copy,
  handleToggleEmailEnabled,
  pollingNow,
  daemonReady,
  handlePollNow,
  detectingEnv,
  loadAll,
  loading,
  mailConfigured,
  lastPollAt,
  standalone,
  workspaceViewMode,
  savingEmailPolicy,
  handleSaveEmailPolicy,
  setDraft,
  agyCompliance,
  primaryEnvironmentId,
  navigate,
  daemon,
  busyInboxId,
  handleDeleteEmailInboxRecord,
  children,
}: OvernightFactoryModel["email"] & { readonly children: ReactNode }) {
  const routeHash = useLocation({ select: (loc) => loc.hash });
  const highlightedAnchor = useAnchorHighlight(routeHash, [
    "email-routing",
    "email-routing-policy",
  ]);
  const parsedWhitelistCount = parseAllowedSendersInput(draft.allowedSendersText).length;
  const activePresetSpec =
    OVERNIGHT_MAIL_PRESETS.find((item) => item.id === draft.preset) ?? OVERNIGHT_MAIL_PRESETS[0]!;

  const emailInboundRecords: readonly DaemonEmailInboxRecordDto[] =
    emailInbox.length > 0
      ? emailInbox
      : runs
          .filter((item) => item.source === "email")
          .map((item) => ({
            id: item.id,
            messageId: item.messageId,
            threadId: item.threadId,
            serverProjectId: item.serverProjectId ?? null,
            serverThreadId: item.serverThreadId ?? null,
            subject: item.subject,
            sender: item.sender,
            status:
              item.status === "blocked_whitelist"
                ? "blocked_whitelist"
                : item.status === "completed"
                  ? "completed"
                  : item.status === "running" || item.status === "queued"
                    ? "running"
                    : "failed",
            prompt: item.prompt ?? "",
            summary: item.oracleSummary ?? "",
            deepLink: item.deepLink,
            replied: item.reportSent,
            recipient: item.reportRecipient ?? item.sender,
            createdAt: item.createdAt,
            completedAt: item.completedAt,
            errorMessage: item.errorMessage,
          }));

  const emailDisplayAddress =
    draft.mode === "gmail-oauth2"
      ? draft.gmailBoundEmail || copy.gmailOAuth
      : isAgentMailSelected
        ? activeAgentMailEmail || copy.agentMailCli
        : draft.email.trim() || copy.missingAddress(activePresetSpec.label);

  const emailKpiStrip = (
    <div
      data-testid="email-kpi-strip"
      className="rounded-xl border border-border/60 bg-foreground/[0.025] p-3.5 dark:bg-white/[0.03]"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <MailCheckIcon className="size-4 text-primary" aria-hidden="true" />
            <span className="text-xs font-semibold text-foreground">{copy.emailReceiving}</span>
            <Badge variant={draft.emailEnabled ? "success" : "secondary"}>
              {draft.emailEnabled ? copy.receiving : copy.switchedOff}
            </Badge>
            <Badge variant="outline">
              <LockIcon className="size-3" />
              {copy.sealedCredentials}
            </Badge>
          </div>
          <p className="text-2xs leading-relaxed text-muted-foreground">
            {copy.emailRoutingOverview}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-1 text-xs font-medium text-foreground">
            <span>{copy.enableInbox}</span>
            <Switch
              aria-label={copy.enableBackgroundPolling}
              data-testid="email-enabled-switch"
              checked={draft.emailEnabled}
              onCheckedChange={(checked) => void handleToggleEmailEnabled(checked)}
            />
          </label>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="email-poll-now-btn"
            disabled={pollingNow || !daemonReady}
            aria-busy={pollingNow}
            onClick={() => void handlePollNow()}
          >
            <RefreshCwIcon className={cn("size-3.5", pollingNow && "animate-spin")} />
            {copy.fetchNow}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={detectingEnv}
            aria-busy={detectingEnv}
            onClick={() => void loadAll("detect")}
          >
            <SearchCheckIcon className={cn("size-3.5", detectingEnv && "animate-pulse")} />
            {copy.detectEnvironment}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loading}
            aria-busy={loading}
            onClick={() => void loadAll()}
          >
            <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            {copy.refresh}
          </Button>
        </div>
      </div>

      <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
        <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-2xs">
            <span className="text-muted-foreground">{copy.activeMailbox}</span>
            <Badge variant={mailConfigured ? "success" : "secondary"}>
              {mailConfigured ? copy.ready : copy.pendingSetup}
            </Badge>
          </div>
          <div className="mt-1 truncate font-mono text-xs font-semibold text-foreground">
            {emailDisplayAddress}
          </div>
          <div className="mt-0.5 truncate text-2xs text-muted-foreground">
            {draft.mode === "gmail-oauth2"
              ? copy.gmailOAuth
              : isAgentMailSelected
                ? copy.tencentAgent
                : copy.imapSmtpPreset(activePresetSpec.label)}
          </div>
        </div>

        <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-2xs">
            <span className="text-muted-foreground">{copy.allowedSenders}</span>
            <Badge variant={parsedWhitelistCount > 0 ? "success" : "warning"}>
              {parsedWhitelistCount > 0
                ? copy.senderCount(parsedWhitelistCount)
                : copy.notConfigured}
            </Badge>
          </div>
          <div className="mt-1 truncate text-xs font-semibold text-foreground">
            {parsedWhitelistCount > 0 ? copy.senderAllowlistActive : copy.blockAllSenders}
          </div>
          <div className="mt-0.5 truncate text-2xs text-muted-foreground">{copy.senderFilter}</div>
        </div>

        <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-2xs">
            <span className="text-muted-foreground">{copy.pollingProtection}</span>
            <span className="font-mono text-2xs font-medium tabular-nums text-foreground">
              {copy.every} {draft.pollIntervalMinutes || "5"} {copy.minutes}
            </span>
          </div>
          <div className="mt-1 truncate text-xs font-semibold tabular-nums text-foreground">
            {copy.lastPoll}
            {formatOvernightTimestamp(lastPollAt)}
          </div>
          <div className="mt-0.5 truncate text-2xs text-muted-foreground">
            {copy.duplicateProtection}
          </div>
        </div>
      </div>
    </div>
  );

  const emailRoutingAnchorProps = getAnchorHighlightProps(highlightedAnchor, "email-routing");
  const emailRoutingSection = (
    <div
      {...emailRoutingAnchorProps}
      data-testid="overnight-anchor-email-routing"
      className="h-full rounded-xl transition-[border-color,box-shadow] duration-200"
    >
      <OvernightSectionCard
        standalone={standalone}
        embeddedInSettingsCard={!standalone && workspaceViewMode === "email"}
        id="email-routing-policy"
        title={copy.routingSettings}
        icon={<ShieldCheckIcon className="size-4 text-primary" />}
        className="flex h-full flex-col"
        headerAction={
          <Button
            type="button"
            size="xs"
            variant="default"
            data-testid="email-save-policy-btn"
            disabled={savingEmailPolicy || !daemonReady}
            aria-busy={savingEmailPolicy}
            onClick={() => void handleSaveEmailPolicy()}
          >
            <SaveIcon className="size-3.5" />
            {savingEmailPolicy ? copy.saving : copy.savePolicy}
          </Button>
        }
      >
        <div data-testid="email-routing-section" className="space-y-4 p-4">
          <p className="text-xs leading-relaxed text-muted-foreground">{copy.independentPolicy}</p>

          <div className="grid gap-3 md:grid-cols-2">
            <div
              data-pmx-work-panel-card="1"
              className="flex flex-col justify-between gap-1 rounded-xl border border-border/65 bg-background/55 px-3 py-2.5"
            >
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <MailCheckIcon className="size-3.5 text-primary" />
                <span>{copy.chiefRouting}</span>
              </div>
              <p className="text-2xs leading-relaxed text-muted-foreground">
                {copy.chiefRoutingDetails}
              </p>
            </div>

            <label className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">{copy.pollInterval}</span>
              <Input
                size="sm"
                type="number"
                min={1}
                max={1440}
                data-testid="email-poll-interval-input"
                data-pmx-work-panel-control="1"
                value={draft.pollIntervalMinutes}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, pollIntervalMinutes: e.target.value }))
                }
              />
              <p className="text-2xs text-muted-foreground">{copy.pollRecommendation}</p>
            </label>
          </div>

          <label className="block space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <ShieldAlertIcon className="size-3.5 text-warning" />
                {copy.allowedSenderInput}
              </span>
              <Badge variant={parsedWhitelistCount > 0 ? "success" : "warning"} size="sm">
                {copy.configured} {parsedWhitelistCount} {copy.countUnit}
              </Badge>
            </div>
            <Textarea
              size="sm"
              rows={4}
              data-testid="email-whitelist-textarea"
              data-pmx-work-panel-control="1"
              value={draft.allowedSendersText}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, allowedSendersText: e.target.value }))
              }
              placeholder={copy.senderExample}
            />
            {agyCompliance.senderWhitelistWarning ? (
              <p
                role="alert"
                data-testid="overnight-agy-wildcard-sender-warning"
                className="text-xs leading-relaxed text-destructive"
              >
                {agyCompliance.senderWhitelistWarning}
              </p>
            ) : (
              <p className="text-2xs text-muted-foreground">{copy.senderSafeguards}</p>
            )}
          </label>
        </div>
      </OvernightSectionCard>
    </div>
  );

  const emailInboxSection = (
    <OvernightSectionCard
      standalone={standalone}
      embeddedInSettingsCard={!standalone && workspaceViewMode === "email"}
      id="email-inbox-history"
      title={copy.recentInbox}
      description={copy.inboxDeletionNote}
      icon={<MailIcon className="size-4 text-primary" />}
      className="flex h-full flex-col"
      headerAction={
        <Badge variant={emailInboundRecords.length > 0 ? "info" : "secondary"}>
          {emailInboundRecords.length} {copy.inboxUnit}
        </Badge>
      }
    >
      <div data-testid="email-inbox-section" className="space-y-3 p-4">
        {emailInboundRecords.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-muted/15 px-4 py-8 text-center text-xs text-muted-foreground">
            <MailIcon className="size-5 opacity-60" aria-hidden="true" />
            <div className="font-medium text-foreground/85">{copy.emptyInbox}</div>
            <p className="max-w-xs leading-relaxed">{copy.emptyInboxGuide}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {emailInboundRecords.slice(0, 12).map((record) => {
              const badge = formatOvernightRunStatusBadge(record.status);
              return (
                <div
                  key={record.id}
                  data-pmx-work-panel-card="1"
                  className="space-y-1.5 rounded-xl border border-border/65 bg-background/55 px-3 py-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-foreground">{record.subject}</div>
                      <div className="truncate text-2xs text-muted-foreground">
                        {copy.from} {record.sender} · {formatOvernightTimestamp(record.createdAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {record.routedTaskId ? (
                        <Badge variant="info" size="sm">
                          {copy.forwardedToQueue}
                        </Badge>
                      ) : null}
                      <Badge variant={badge.variant} size="sm">
                        {badge.label}
                      </Badge>
                    </div>
                  </div>
                  {record.summary ? (
                    <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {record.summary}
                    </p>
                  ) : null}
                  {record.errorMessage ? (
                    <p className="text-2xs text-destructive">{record.errorMessage}</p>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-2xs text-muted-foreground">
                    <span>{record.replied ? copy.replied : copy.waitingForReply}</span>
                    <div className="flex items-center gap-2">
                      {record.serverThreadId && primaryEnvironmentId ? (
                        <button
                          type="button"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: {
                                environmentId: primaryEnvironmentId,
                                threadId: record.serverThreadId!,
                              },
                            })
                          }
                          className="cursor-pointer font-medium text-primary hover:underline"
                        >
                          {copy.openInboxThread}
                        </button>
                      ) : null}
                      {daemon.deleteEmailInboxRecord ? (
                        <button
                          type="button"
                          disabled={busyInboxId === record.id}
                          onClick={() => void handleDeleteEmailInboxRecord(record.id)}
                          className="cursor-pointer text-muted-foreground hover:text-destructive"
                          aria-label={copy.deleteInbox(record.subject)}
                        >
                          <Trash2Icon className="size-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </OvernightSectionCard>
  );

  return (
    <>
      {emailKpiStrip}
      <div data-testid="overnight-mail-band" className="w-full min-w-0">
        {children}
      </div>
      <div className="grid w-full min-w-0 grid-cols-1 items-stretch gap-4 xl:grid-cols-12">
        <div className="flex min-w-0 flex-col xl:col-span-7">{emailRoutingSection}</div>
        <div className="flex min-w-0 flex-col xl:col-span-5">{emailInboxSection}</div>
      </div>
    </>
  );
}
