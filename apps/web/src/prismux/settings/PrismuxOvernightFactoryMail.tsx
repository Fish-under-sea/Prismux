import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  MailIcon,
  SaveIcon,
  SearchCheckIcon,
  SendIcon,
  WifiIcon,
  XCircleIcon,
} from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { cn } from "../../lib/utils";
import type { DaemonOvernightInboundMode } from "../daemonClient";
import {
  GMAIL_APP_PASSWORD_LINKS,
  NETEASE_DOMAIN_PRESETS,
  OVERNIGHT_MAIL_PRESETS,
  applyNeteaseDomain,
  applyOvernightEmailInput,
  applyOvernightMailPreset,
  buildOvernightConnectionChecklist,
  resolveFallbackTestRecipient,
  resolveMailSectionViewMode,
  shouldAutoCollapseAgentMailSetup,
  toggleMailSectionState,
  type OvernightNeteaseDomain,
} from "./overnightFactory.logic";
import { PMX_ACCENT_ICON_STYLE, OvernightSectionCard } from "./PrismuxOvernightFactorySection";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";
import { OvernightGmail } from "./PrismuxOvernightFactoryGmail";
import { OvernightAgentMail } from "./PrismuxOvernightFactoryAgentMail";

export function OvernightMail({
  draft,
  userExpandedSetup,
  mailExpanded,
  setMailExpanded,
  setUserExpandedSetup,
  testResult,
  savingMail,
  handleSaveMail,
  copy,
  testingMail,
  handleTestMail,
  sendingReport,
  handleSendTestReport,
  testRecipientInput,
  handleTestRecipientChange,
  handleTestRecipientBlur,
  standalone,
  workspaceViewMode,
  mailConfigured,
  isAgentMailSelected,
  activeAgentMailEmail,
  detectingEnv,
  loadAll,
  handleCopyText,
  copiedKey,
  credentialsFile,
  setDraft,
  handleOpenHttpsUrl,
  agent,
  gmail,
}: OvernightFactoryModel["mail"] & Pick<OvernightFactoryModel, "gmail" | "agent">) {
  const agentMailAutoCollapsed = shouldAutoCollapseAgentMailSetup({
    draft,
    userExpandedSetup,
  });
  const mailViewMode = resolveMailSectionViewMode({
    draft,
    mailExpanded,
    userExpandedSetup,
  });
  const handleToggleMailSection = () => {
    const next = toggleMailSectionState({
      draft,
      mailExpanded,
      userExpandedSetup,
    });
    setMailExpanded(next.mailExpanded);
    setUserExpandedSetup(next.userExpandedSetup);
  };
  const connectionChecklist = buildOvernightConnectionChecklist(draft, testResult);
  const fallbackTestRecipient = resolveFallbackTestRecipient(draft);
  const activeNeteaseSpec = NETEASE_DOMAIN_PRESETS[draft.neteaseDomain];
  const renderMailTestRow = (options: { readonly includeSaveButton: boolean }) => (
    <div
      data-testid="overnight-mail-test-row"
      className={cn(
        "flex flex-wrap items-center gap-2.5",
        options.includeSaveButton && "border-t border-border/60 pt-3",
      )}
    >
      {options.includeSaveButton ? (
        <Button
          type="button"
          size="sm"
          variant="default"
          data-testid="overnight-save-mail-btn"
          disabled={savingMail}
          aria-busy={savingMail}
          onClick={() => void handleSaveMail()}
        >
          <SaveIcon className="size-3.5" />
          {savingMail ? copy.saving : copy.saveMail}
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="overnight-test-mail-btn"
        data-pmx-work-panel-control="1"
        disabled={testingMail}
        aria-busy={testingMail}
        onClick={() => void handleTestMail()}
      >
        <WifiIcon className="size-3.5" />
        {testingMail ? copy.testingConnection : copy.testConnection}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="overnight-send-report-btn"
        data-pmx-work-panel-control="1"
        disabled={sendingReport}
        aria-busy={sendingReport}
        onClick={() => void handleSendTestReport()}
      >
        <SendIcon className="size-3.5" />
        {sendingReport ? copy.sending : copy.sendReport}
      </Button>

      <span
        aria-hidden="true"
        className={cn(
          "hidden h-4 w-px shrink-0 bg-border/75",
          options.includeSaveButton ? "lg:inline-block" : "md:inline-block",
        )}
      />

      <div
        data-testid="overnight-test-recipient-group"
        className="flex min-w-60 flex-1 items-center gap-2 sm:max-w-sm"
      >
        <label
          htmlFor="overnight-test-recipient-input"
          className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground"
        >
          {copy.testRecipient}
        </label>
        <Input
          id="overnight-test-recipient-input"
          size="sm"
          type="email"
          data-testid="overnight-test-recipient-input"
          data-pmx-work-panel-control="1"
          value={testRecipientInput}
          onChange={(e) => handleTestRecipientChange(e.target.value)}
          onBlur={handleTestRecipientBlur}
          placeholder={fallbackTestRecipient || copy.defaultRecipient}
          className="min-w-0 flex-1"
        />
      </div>
    </div>
  );

  const mailTestResultBlock = testResult ? (
    <div
      data-testid="overnight-mail-test-result"
      data-pmx-work-panel-card="1"
      className={cn(
        "space-y-2 rounded-xl border px-3.5 py-2.5 text-xs",
        testResult.ok
          ? "border-success/35 bg-success/10 text-foreground"
          : "border-destructive/40 bg-destructive/10 text-foreground",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium">
          {testResult.ok ? (
            <CheckCircle2Icon className="size-4 text-success-foreground" />
          ) : (
            <XCircleIcon className="size-4 text-destructive" />
          )}
          <span>{testResult.message}</span>
        </div>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {copy.totalDuration} {testResult.durationMs} {copy.milliseconds}
        </span>
      </div>
      <div className="grid gap-2 text-xs sm:grid-cols-2">
        <div
          data-pmx-work-panel-card="1"
          className={cn(
            "rounded-lg border bg-card/75 px-2.5 py-1.5",
            testResult.inbound.ok ? "border-success/30" : "border-destructive/40",
          )}
        >
          <div className="flex items-center justify-between font-medium">
            <span className="flex items-center gap-1">
              {testResult.inbound.ok ? (
                <CheckCircle2Icon className="size-3.5 text-success-foreground" />
              ) : (
                <XCircleIcon className="size-3.5 text-destructive" />
              )}
              {copy.inbound}
            </span>
            <span className="font-mono text-muted-foreground tabular-nums">
              {testResult.inbound.latencyMs} {copy.milliseconds}
            </span>
          </div>
          <div className="mt-0.5 text-muted-foreground">{testResult.inbound.message}</div>
          {testResult.inbound.hint ? (
            <div
              data-testid="overnight-inbound-hint"
              className="mt-1.5 rounded-md border border-warning/35 bg-warning/10 px-2 py-1 text-2xs leading-relaxed text-foreground"
            >
              {copy.repairAdvice}
              {testResult.inbound.hint}
            </div>
          ) : null}
        </div>
        <div
          data-pmx-work-panel-card="1"
          className={cn(
            "rounded-lg border bg-card/75 px-2.5 py-1.5",
            testResult.outbound.ok ? "border-success/30" : "border-destructive/40",
          )}
        >
          <div className="flex items-center justify-between font-medium">
            <span className="flex items-center gap-1">
              {testResult.outbound.ok ? (
                <CheckCircle2Icon className="size-3.5 text-success-foreground" />
              ) : (
                <XCircleIcon className="size-3.5 text-destructive" />
              )}
              {copy.outbound}
            </span>
            <span className="font-mono text-muted-foreground tabular-nums">
              {testResult.outbound.latencyMs} {copy.milliseconds}
            </span>
          </div>
          <div className="mt-0.5 text-muted-foreground">{testResult.outbound.message}</div>
          {testResult.outbound.hint ? (
            <div
              data-testid="overnight-outbound-hint"
              className="mt-1.5 rounded-md border border-warning/35 bg-warning/10 px-2 py-1 text-2xs leading-relaxed text-foreground"
            >
              {copy.repairAdvice}
              {testResult.outbound.hint}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <OvernightSectionCard
      standalone={standalone}
      embeddedInSettingsCard={!standalone && workspaceViewMode === "email"}
      id="overnight-mail-binding"
      title={copy.mailBinding}
      icon={<MailIcon className="size-4 text-primary" />}
      headerAction={
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            data-testid="overnight-mail-section-badge"
            variant={mailConfigured ? "success" : "secondary"}
          >
            {mailConfigured
              ? draft.mode === "gmail-oauth2"
                ? copy.gmailConfigured(draft.gmailBoundEmail ? ` · ${draft.gmailBoundEmail}` : "")
                : isAgentMailSelected
                  ? copy.agentMailConfigured(
                      activeAgentMailEmail ? ` · ${activeAgentMailEmail}` : "",
                    )
                  : copy.imapConfigured(draft.email ? ` · ${draft.email}` : "")
              : mailViewMode === "expanded_setup"
                ? copy.configureMail
                : copy.collapsedUnconfigured}
          </Badge>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="overnight-redetect-env-btn"
            data-pmx-work-panel-control="1"
            disabled={detectingEnv}
            aria-busy={detectingEnv}
            onClick={() => void loadAll("detect")}
          >
            <SearchCheckIcon
              className={cn("size-3.5", detectingEnv && "animate-pulse motion-reduce:animate-none")}
            />
            {detectingEnv ? copy.probing : copy.probeAgain}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="overnight-mail-toggle-btn"
            data-pmx-work-panel-control="1"
            aria-expanded={mailViewMode === "expanded_setup"}
            onClick={handleToggleMailSection}
          >
            {mailViewMode === "expanded_setup" ? (
              <>
                <ChevronDownIcon className="size-3.5" />
                {copy.collapseSetup}
              </>
            ) : agentMailAutoCollapsed ? (
              <>
                <ChevronRightIcon className="size-3.5" />
                {copy.switchMailbox}
              </>
            ) : (
              <>
                <ChevronRightIcon className="size-3.5" />
                {copy.expandSetup}
              </>
            )}
          </Button>
        </div>
      }
    >
      <div
        data-testid="overnight-mail-section"
        data-mail-view-mode={mailViewMode}
        className="space-y-3.5 p-4"
      >
        {mailViewMode === "agent_mail_verified_compact" ? (
          <>
            <div
              data-testid="overnight-agent-mail-verified-summary"
              data-pmx-work-panel-card="1"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border/75 bg-muted/20 px-3.5 py-2.5 text-xs"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <CheckCircle2Icon
                  className="size-4 shrink-0 text-success-foreground"
                  aria-hidden="true"
                />
                <span className="font-medium text-foreground">{copy.agentVerified}</span>
                <code
                  data-testid="overnight-agent-mail-verified-address"
                  className="rounded-md border border-border/70 bg-card/85 px-2 py-0.5 font-mono text-xs font-semibold text-foreground"
                >
                  {activeAgentMailEmail}
                </code>
                <Badge data-testid="overnight-agent-mail-cli-badge" variant="secondary">
                  {copy.cliInstalled(draft.agentMailVersion ? ` v${draft.agentMailVersion}` : "")}
                </Badge>
                {draft.agentMailDailySendQuota !== null ? (
                  <Badge variant="outline">
                    {copy.dailyQuota} {draft.agentMailDailySendQuota}
                  </Badge>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="overnight-agent-mail-copy-address-btn"
                  data-pmx-work-panel-control="1"
                  onClick={() =>
                    void handleCopyText(
                      "agent-mail-address",
                      activeAgentMailEmail,
                      copy.agentAddress,
                    )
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
            </div>

            {renderMailTestRow({ includeSaveButton: false })}
            {mailTestResultBlock}
          </>
        ) : mailViewMode === "collapsed_summary" ? (
          <div
            data-pmx-work-panel-card="1"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border/65 bg-muted/20 px-3.5 py-2.5 text-xs text-muted-foreground"
          >
            <div className="flex flex-wrap items-center gap-2">
              <MailIcon className="size-4 shrink-0" style={PMX_ACCENT_ICON_STYLE} />
              <span>
                {copy.connectionMode}
                <strong className="font-medium text-foreground">
                  {draft.mode === "gmail-oauth2"
                    ? copy.gmailOAuth
                    : isAgentMailSelected
                      ? copy.agentChannel
                      : copy.imapChannel}
                </strong>
                {copy.credentialsPath}
                <code className="rounded bg-muted/75 px-1.5 py-0.5 font-mono text-xs text-foreground">
                  {credentialsFile}
                </code>
              </span>
            </div>
            <Button type="button" size="xs" variant="default" onClick={() => setMailExpanded(true)}>
              {copy.setupMailbox}
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed text-muted-foreground">{copy.supportedPresets}</p>

            {/* 4-Step Visual Connection Status Checklist (expanded setup view) */}
            <div
              data-testid="overnight-connection-checklist"
              className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
            >
              {connectionChecklist.map((step, index) => (
                <div
                  key={step.id}
                  data-testid={`overnight-checklist-${step.id}`}
                  data-status={step.status}
                  data-pmx-work-panel-card="1"
                  className={cn(
                    "flex min-w-0 items-start gap-2 rounded-lg border px-2.5 py-2 text-xs",
                    step.status === "passed"
                      ? "border-success/35 bg-success/10 text-foreground"
                      : step.status === "error"
                        ? "border-destructive/45 bg-destructive/10 text-foreground"
                        : step.status === "warning"
                          ? "border-warning/40 bg-warning/10 text-foreground"
                          : "border-border/65 bg-muted/20 text-muted-foreground",
                  )}
                >
                  <span className="mt-0.5 shrink-0">
                    {step.status === "passed" ? (
                      <CheckCircle2Icon
                        className="size-3.5 text-success-foreground"
                        aria-hidden="true"
                      />
                    ) : step.status === "error" ? (
                      <XCircleIcon className="size-3.5 text-destructive" aria-hidden="true" />
                    ) : step.status === "warning" ? (
                      <AlertTriangleIcon className="size-3.5 text-warning" aria-hidden="true" />
                    ) : (
                      <CircleIcon
                        className="size-3.5 text-muted-foreground/70"
                        aria-hidden="true"
                      />
                    )}
                  </span>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="truncate font-semibold text-foreground">
                      {index + 1}. {step.label}
                    </div>
                    <div className="line-clamp-2 text-2xs leading-snug text-muted-foreground">
                      {step.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-medium text-foreground">{copy.accessMethod}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {copy.credentialsStorage} {credentialsFile}
                  {copy.credentialsEncryption}
                </div>
              </div>
              <ToggleGroup
                variant="segmented"
                aria-label={copy.mailboxMode}
                data-testid="overnight-mail-mode-switcher"
                value={[draft.mode]}
                onValueChange={(next) => {
                  const selected = next[0];
                  if (selected === "gmail-oauth2" || selected === "imap") {
                    setDraft((prev) => ({
                      ...prev,
                      mode: selected as DaemonOvernightInboundMode,
                      emailProvider:
                        selected === "gmail-oauth2"
                          ? "gmail_oauth2"
                          : prev.preset === "agent_mail"
                            ? "agent_mail"
                            : "imap_smtp",
                    }));
                  }
                }}
              >
                <Toggle value="imap" data-testid="overnight-mode-imap">
                  {copy.imapChannel}
                </Toggle>
                <Toggle value="gmail-oauth2" data-testid="overnight-mode-gmail">
                  {copy.gmailOAuth}
                </Toggle>
              </ToggleGroup>
            </div>

            {draft.mode === "imap" ? (
              <div
                data-testid="overnight-imap-form"
                data-pmx-work-panel-card="1"
                className="space-y-3.5 rounded-xl border border-border/75 bg-muted/20 p-3.5"
              >
                <div className="space-y-2">
                  <div className="text-xs font-medium text-foreground">{copy.quickPreset}</div>
                  <div
                    data-testid="overnight-mailbox-presets-grid"
                    className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
                  >
                    {OVERNIGHT_MAIL_PRESETS.map((preset) => {
                      const active = draft.preset === preset.id;
                      const subtitleText =
                        preset.id === "netease" && active ? activeNeteaseSpec.note : preset.note;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`overnight-preset-${preset.id}`}
                          data-pmx-work-panel-control={active ? undefined : "1"}
                          aria-pressed={active}
                          onClick={() =>
                            setDraft((prev) => applyOvernightMailPreset(prev, preset.id))
                          }
                          className={cn(
                            "cursor-pointer rounded-lg border px-3 py-2 text-left text-xs transition-all motion-reduce:transition-none active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            active
                              ? "border-primary/70 bg-primary/15 font-semibold text-foreground shadow-sm ring-1 ring-primary/30"
                              : "border-border/80 bg-card/80 text-foreground/90 hover:border-primary/45 hover:bg-accent/55 hover:text-foreground",
                          )}
                        >
                          <div className="truncate">{preset.label}</div>
                          <div
                            className={cn(
                              "mt-0.5 truncate text-2xs font-normal",
                              active ? "text-foreground/75" : "text-muted-foreground",
                            )}
                          >
                            {subtitleText}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {isAgentMailSelected ? (
                  <OvernightAgentMail {...agent} />
                ) : (
                  <>
                    {draft.preset === "netease" ? (
                      <div
                        data-testid="overnight-netease-domain-bar"
                        data-pmx-work-panel-card="1"
                        className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-xs text-foreground"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="font-semibold text-foreground">{copy.neteaseSwitch}</div>
                          <div className="text-2xs text-muted-foreground">
                            {copy.currentServer}
                            {activeNeteaseSpec.note} {copy.autoSwitchServer}
                          </div>
                        </div>
                        <ToggleGroup
                          variant="segmented"
                          aria-label={copy.neteaseDomain}
                          data-testid="overnight-netease-domain-switch"
                          value={[draft.neteaseDomain]}
                          onValueChange={(next) => {
                            const selected = next[0];
                            if (selected === "163.com" || selected === "126.com") {
                              setDraft((prev) =>
                                applyNeteaseDomain(prev, selected as OvernightNeteaseDomain),
                              );
                            }
                          }}
                        >
                          <Toggle value="163.com" data-testid="overnight-netease-domain-163">
                            {copy.netease163}
                          </Toggle>
                          <Toggle value="126.com" data-testid="overnight-netease-domain-126">
                            {copy.netease126}
                          </Toggle>
                        </ToggleGroup>
                      </div>
                    ) : null}

                    {draft.preset === "gmail" ? (
                      <div
                        data-testid="overnight-gmail-imap-hint"
                        data-pmx-work-panel-card="1"
                        className="space-y-2.5 rounded-xl border border-primary/35 bg-primary/10 px-3.5 py-3 text-xs text-foreground"
                      >
                        <div className="flex items-start gap-2">
                          <KeyRoundIcon
                            className="mt-0.5 size-4 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                          <div className="min-w-0 space-y-1">
                            <div className="font-semibold text-foreground">
                              {copy.appPasswordGuide}
                            </div>
                            <p className="leading-relaxed text-foreground/90">
                              {copy.appPasswordGuideSteps}
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pl-6">
                          {GMAIL_APP_PASSWORD_LINKS.map((link) => (
                            <Button
                              key={link.id}
                              type="button"
                              size="xs"
                              variant={link.id === "apppasswords" ? "default" : "outline"}
                              data-testid={`overnight-gmail-imap-${link.id}-btn`}
                              data-pmx-work-panel-control={
                                link.id === "apppasswords" ? undefined : "1"
                              }
                              onClick={() => handleOpenHttpsUrl(link.url)}
                            >
                              <ExternalLinkIcon className="size-3.5" />
                              {link.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    <div className="grid gap-3 md:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {copy.mailboxAddress}
                        </span>
                        <Input
                          size="sm"
                          data-pmx-work-panel-control="1"
                          type="email"
                          data-testid="overnight-imap-email-input"
                          value={draft.email}
                          onChange={(e) =>
                            setDraft((prev) => applyOvernightEmailInput(prev, e.target.value))
                          }
                          placeholder={
                            draft.preset === "gmail"
                              ? copy.gmailExample
                              : draft.preset === "netease"
                                ? copy.neteaseExample
                                : copy.mailboxExample
                          }
                        />
                      </label>

                      <label className="space-y-1">
                        <span className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
                          <span>{copy.mailboxPassword}</span>
                          <Badge
                            data-testid="overnight-imap-secret-badge"
                            variant={draft.hasImapPassword ? "success" : "secondary"}
                          >
                            {draft.hasImapPassword ? copy.sealed : copy.notConfigured}
                          </Badge>
                        </span>
                        <Input
                          size="sm"
                          data-pmx-work-panel-control="1"
                          type="password"
                          autoComplete="new-password"
                          data-testid="overnight-imap-password-input"
                          value={draft.imapPasswordInput}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, imapPasswordInput: e.target.value }))
                          }
                          placeholder={
                            draft.hasImapPassword
                              ? copy.keepSavedPassword
                              : draft.preset === "gmail"
                                ? copy.googlePasswordPrompt
                                : copy.mailPasswordPrompt
                          }
                        />
                      </label>
                    </div>

                    <div className="grid gap-3 md:grid-cols-2">
                      <div
                        data-pmx-work-panel-card="1"
                        className="space-y-2 rounded-lg border border-border/70 bg-card/65 p-3"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-foreground">
                            {copy.imapServer}
                          </span>
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                            <span>{copy.secureTransport}</span>
                            <Switch
                              checked={draft.imapSecure}
                              onCheckedChange={(checked) =>
                                setDraft((prev) => ({ ...prev, imapSecure: checked }))
                              }
                            />
                          </label>
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          <Input
                            size="sm"
                            data-pmx-work-panel-control="1"
                            data-testid="overnight-imap-host-input"
                            value={draft.imapHost}
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, imapHost: e.target.value }))
                            }
                            placeholder="imap.qq.com"
                            className="col-span-2"
                          />
                          <Input
                            size="sm"
                            data-pmx-work-panel-control="1"
                            data-testid="overnight-imap-port-input"
                            value={draft.imapPort}
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, imapPort: e.target.value }))
                            }
                            placeholder="993"
                          />
                        </div>
                      </div>

                      <div
                        data-pmx-work-panel-card="1"
                        className="space-y-2 rounded-lg border border-border/70 bg-card/65 p-3"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-foreground">
                            {copy.smtpServer}
                          </span>
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                            <span>{copy.secureTransport}</span>
                            <Switch
                              checked={draft.smtpSecure}
                              onCheckedChange={(checked) =>
                                setDraft((prev) => ({ ...prev, smtpSecure: checked }))
                              }
                            />
                          </label>
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          <Input
                            size="sm"
                            data-pmx-work-panel-control="1"
                            data-testid="overnight-smtp-host-input"
                            value={draft.smtpHost}
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, smtpHost: e.target.value }))
                            }
                            placeholder="smtp.qq.com"
                            className="col-span-2"
                          />
                          <Input
                            size="sm"
                            data-pmx-work-panel-control="1"
                            data-testid="overnight-smtp-port-input"
                            value={draft.smtpPort}
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, smtpPort: e.target.value }))
                            }
                            placeholder="465"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                        <Switch
                          checked={draft.useSeparateSmtpPassword}
                          onCheckedChange={(checked) =>
                            setDraft((prev) => ({ ...prev, useSeparateSmtpPassword: checked }))
                          }
                        />
                        <span>{copy.separateSmtpPassword}</span>
                      </label>
                      {draft.useSeparateSmtpPassword ? (
                        <Input
                          size="sm"
                          data-pmx-work-panel-control="1"
                          type="password"
                          autoComplete="new-password"
                          value={draft.smtpPasswordInput}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, smtpPasswordInput: e.target.value }))
                          }
                          placeholder={copy.smtpPasswordPrompt}
                          className="max-w-md"
                        />
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            ) : (
              <OvernightGmail {...gmail} />
            )}

            {renderMailTestRow({ includeSaveButton: true })}

            {mailTestResultBlock}
          </div>
        )}
      </div>
    </OvernightSectionCard>
  );
}
