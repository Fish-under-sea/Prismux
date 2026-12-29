import {
  AlertTriangleIcon,
  ArrowRightLeftIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleIcon,
  CopyIcon,
  ExternalLinkIcon,
  MailCheckIcon,
  RefreshCwIcon,
  Unlink2Icon,
} from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { cn } from "../../lib/utils";
import {
  GMAIL_OAUTH_QUICK_LINKS,
  GMAIL_OAUTH_SCOPES_TEXT,
  GMAIL_OAUTH_TUTORIAL_STEPS,
  applyOvernightMailPreset,
  evaluateGmailOAuthReadiness,
  formatOvernightTimestamp,
  resolveGmailOAuthRedirectUri,
  toggleTutorialStepCompletion,
  type GmailOAuthTutorialStepNumber,
} from "./overnightFactory.logic";
import { PMX_ACCENT_ICON_STYLE } from "./PrismuxOvernightFactorySection";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightGmail({
  daemonBaseUrl,
  draft,
  activeTutorialStep,
  completedTutorialSteps,
  copy,
  setDraft,
  disconnectingGmail,
  handleDisconnectGmail,
  handleOpenHttpsUrl,
  oauthTutorialOpen,
  setOauthTutorialOpen,
  setActiveTutorialStep,
  handleCopyText,
  copiedKey,
  startingOAuth,
  handleStartGmailOAuth,
  setCompletedTutorialSteps,
  oauthPendingUrl,
  loadAll,
}: OvernightFactoryModel["gmail"]) {
  const defaultRedirectUri = resolveGmailOAuthRedirectUri({ daemonBaseUrl });
  const effectiveRedirectUri = resolveGmailOAuthRedirectUri({
    draftRedirectUri: draft.gmailRedirectUri,
    daemonBaseUrl,
  });
  const oauthReadiness = evaluateGmailOAuthReadiness(draft);
  const currentTutorialStepSpec =
    GMAIL_OAUTH_TUTORIAL_STEPS.find((item) => item.step === activeTutorialStep) ??
    GMAIL_OAUTH_TUTORIAL_STEPS[0]!;
  const completedStepCount = completedTutorialSteps.length;
  const isCurrentStepCompleted = completedTutorialSteps.includes(activeTutorialStep);

  return (
    <div
      data-testid="overnight-gmail-form"
      data-pmx-work-panel-card="1"
      className="space-y-4 rounded-xl border border-border/75 bg-muted/20 p-3.5"
    >
      <div
        data-testid="overnight-gmail-oauth-switch-banner"
        data-pmx-work-panel-card="1"
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-primary/35 bg-primary/10 px-3.5 py-2.5 text-xs text-foreground"
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="font-semibold text-foreground">{copy.gmailSimplerSetup}</div>
          <p className="text-foreground/85">{copy.gmailSimplerGuide}</p>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="overnight-switch-to-gmail-imap-btn"
          data-pmx-work-panel-control="1"
          onClick={() =>
            setDraft((prev) => applyOvernightMailPreset({ ...prev, mode: "imap" }, "gmail"))
          }
          className="shrink-0"
        >
          <ArrowRightLeftIcon className="size-3.5" />
          {copy.useAppPassword}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <MailCheckIcon className="size-4 text-primary" />
          <span className="text-xs font-semibold text-foreground">{copy.oauthStatus}</span>
          <Badge variant={draft.gmailConnected ? "success" : "secondary"}>
            {draft.gmailConnected ? copy.bound : copy.notBound}
          </Badge>
          <Badge variant={draft.hasGmailRefreshToken ? "success" : "outline"}>
            {draft.hasGmailRefreshToken ? copy.refreshTokenSealed : copy.tokenMissing}
          </Badge>
        </div>
        {draft.gmailConnected ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-pmx-work-panel-control="1"
            disabled={disconnectingGmail}
            aria-busy={disconnectingGmail}
            onClick={() => void handleDisconnectGmail()}
          >
            <Unlink2Icon className="size-3.5" />
            {copy.disconnect}
          </Button>
        ) : null}
      </div>

      {draft.gmailConnected && draft.gmailBoundEmail ? (
        <div className="rounded-lg border border-success/35 bg-success/10 px-3 py-2 text-xs text-foreground">
          {copy.boundMailbox}
          <strong className="font-mono font-semibold">{draft.gmailBoundEmail}</strong>
          {draft.gmailConnectedAt ? (
            <span className="ml-2 text-xs text-muted-foreground tabular-nums">
              {copy.boundSince} {formatOvernightTimestamp(draft.gmailConnectedAt)}）
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        data-testid="overnight-gmail-oauth-quick-links"
        data-pmx-work-panel-card="1"
        className="space-y-2 rounded-xl border border-border/70 bg-card/65 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">{copy.cloudConsole}</span>
          <span className="text-xs text-muted-foreground">{copy.cloudConsoleSteps}</span>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {GMAIL_OAUTH_QUICK_LINKS.map((item) => (
            <Button
              key={item.id}
              type="button"
              size="xs"
              variant="outline"
              data-testid={`overnight-oauth-quick-${item.id}`}
              data-pmx-work-panel-control="1"
              onClick={() => handleOpenHttpsUrl(item.url)}
              className="justify-between"
            >
              <span className="truncate">{item.label}</span>
              <ExternalLinkIcon className="size-3.5 shrink-0 opacity-75" />
            </Button>
          ))}
        </div>
      </div>

      <div
        data-testid="overnight-gmail-oauth-tutorial"
        data-pmx-work-panel-card="1"
        className="overflow-hidden rounded-xl border border-border/75 bg-card/75"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <BookOpenIcon className="size-4 text-primary" aria-hidden="true" />
            <span className="text-xs font-semibold text-foreground">{copy.oauthTutorial}</span>
            <Badge
              data-testid="overnight-oauth-tutorial-progress-badge"
              variant={completedStepCount === 5 ? "success" : "secondary"}
            >
              {copy.completed} {completedStepCount} {copy.ofFiveSteps}
            </Badge>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="overnight-oauth-tutorial-toggle"
            data-pmx-work-panel-control="1"
            aria-expanded={oauthTutorialOpen}
            onClick={() => setOauthTutorialOpen((prev) => !prev)}
          >
            {oauthTutorialOpen ? (
              <>
                <ChevronDownIcon className="size-3.5" />
                {copy.collapseTutorial}
              </>
            ) : (
              <>
                <ChevronRightIcon className="size-3.5" />
                {copy.expandTutorial}
              </>
            )}
          </Button>
        </div>

        {oauthTutorialOpen ? (
          <div data-testid="overnight-oauth-tutorial-body" className="space-y-3 p-3.5">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{copy.tutorialNavigation}</span>
                <span className="font-mono font-medium text-foreground tabular-nums">
                  {Math.round((completedStepCount / 5) * 100)}%
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={copy.tutorialProgress}
                aria-valuemin={0}
                aria-valuemax={5}
                aria-valuenow={completedStepCount}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all duration-200 motion-reduce:transition-none"
                  style={{ width: `${(completedStepCount / 5) * 100}%` }}
                />
              </div>
            </div>

            {/* 5 Clickable Step Pills */}
            <div
              role="tablist"
              aria-label={copy.tutorialSteps}
              className="grid grid-cols-2 gap-1.5 sm:grid-cols-5"
            >
              {GMAIL_OAUTH_TUTORIAL_STEPS.map((item) => {
                const isActive = activeTutorialStep === item.step;
                const isDone = completedTutorialSteps.includes(item.step);
                return (
                  <button
                    key={item.step}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-current={isActive ? "step" : undefined}
                    data-testid={`overnight-oauth-step-pill-${item.step}`}
                    data-pmx-work-panel-control={isActive ? undefined : "1"}
                    onClick={() => setActiveTutorialStep(item.step)}
                    className={cn(
                      "flex cursor-pointer items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-xs font-medium transition-all motion-reduce:transition-none active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isActive
                        ? "border-primary/70 bg-primary/15 font-semibold text-foreground shadow-sm ring-1 ring-primary/30"
                        : isDone
                          ? "border-success/45 bg-success/12 text-foreground hover:bg-success/20"
                          : "border-border/75 bg-card/80 text-foreground/90 hover:border-primary/45 hover:bg-accent/55 hover:text-foreground",
                    )}
                  >
                    {isDone ? (
                      <CheckIcon
                        className={cn("size-3 shrink-0", !isActive && "text-success-foreground")}
                        style={isActive ? PMX_ACCENT_ICON_STYLE : undefined}
                      />
                    ) : null}
                    <span className="truncate">{item.shortLabel}</span>
                  </button>
                );
              })}
            </div>

            <div
              data-testid={`overnight-oauth-step-panel-${currentTutorialStepSpec.step}`}
              data-pmx-work-panel-card="1"
              className="space-y-3 rounded-xl border border-border/70 bg-muted/25 p-3.5 text-xs"
            >
              <div className="space-y-1">
                <div className="text-sm font-semibold text-foreground">
                  {currentTutorialStepSpec.title}
                </div>
                <p className="leading-relaxed text-foreground/90">
                  {currentTutorialStepSpec.description}
                </p>
              </div>

              {currentTutorialStepSpec.pitfall ? (
                <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-foreground">
                  <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                  <span className="leading-relaxed">{currentTutorialStepSpec.pitfall}</span>
                </div>
              ) : null}

              {currentTutorialStepSpec.step === 3 ? (
                <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/80 p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{copy.gmailScopes}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="overnight-copy-oauth-scopes-btn"
                      data-pmx-work-panel-control="1"
                      onClick={() =>
                        void handleCopyText(
                          "oauth-scopes",
                          GMAIL_OAUTH_SCOPES_TEXT,
                          "Gmail OAuth Scope",
                        )
                      }
                    >
                      {copiedKey === "oauth-scopes" ? (
                        <>
                          <CheckIcon className="size-3.5 text-success-foreground" />
                          {copy.scopesCopied}
                        </>
                      ) : (
                        <>
                          <CopyIcon className="size-3.5" />
                          {copy.copyScopes}
                        </>
                      )}
                    </Button>
                  </div>
                  <code className="block break-all rounded-md bg-muted/75 px-2.5 py-1.5 font-mono text-2xs text-foreground">
                    {GMAIL_OAUTH_SCOPES_TEXT}
                  </code>
                </div>
              ) : null}

              {currentTutorialStepSpec.step === 4 ? (
                <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/80 p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {copy.authorizedRedirectUri}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="overnight-tutorial-copy-redirect-btn"
                      data-pmx-work-panel-control="1"
                      onClick={() =>
                        void handleCopyText(
                          "tutorial-redirect",
                          effectiveRedirectUri,
                          copy.callbackUri,
                        )
                      }
                    >
                      {copiedKey === "tutorial-redirect" ? (
                        <>
                          <CheckIcon className="size-3.5 text-success-foreground" />
                          {copy.copiedCallbackUri}
                        </>
                      ) : (
                        <>
                          <CopyIcon className="size-3.5" />
                          {copy.copyCallbackUri}
                        </>
                      )}
                    </Button>
                  </div>
                  <code
                    data-testid="overnight-tutorial-redirect-uri-code"
                    className="block break-all rounded-md bg-muted/75 px-2.5 py-1.5 font-mono text-2xs text-foreground"
                  >
                    {effectiveRedirectUri}
                  </code>
                </div>
              ) : null}

              {currentTutorialStepSpec.step === 5 ? (
                <div
                  data-testid="overnight-oauth-step5-readiness"
                  className="space-y-2.5 rounded-lg border border-border/70 bg-card/80 p-3"
                >
                  <div className="font-medium text-foreground">{copy.liveReadiness}</div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
                      {oauthReadiness.clientIdReady ? (
                        <CheckCircle2Icon className="size-4 shrink-0 text-success-foreground" />
                      ) : (
                        <CircleIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="text-xs text-foreground">
                        {copy.clientId}
                        {oauthReadiness.clientIdReady ? copy.filled : copy.empty}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
                      {oauthReadiness.clientSecretReady ? (
                        <CheckCircle2Icon className="size-4 shrink-0 text-success-foreground" />
                      ) : (
                        <CircleIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="text-xs text-foreground">
                        {copy.clientSecret}
                        {oauthReadiness.clientSecretReady
                          ? draft.gmailClientSecretInput.trim()
                            ? copy.pendingSeal
                            : copy.sealed
                          : copy.empty}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      data-testid="overnight-tutorial-start-oauth-btn"
                      disabled={!oauthReadiness.canStartOAuth || startingOAuth}
                      aria-busy={startingOAuth}
                      onClick={() => void handleStartGmailOAuth()}
                    >
                      <ExternalLinkIcon className="size-3.5" />
                      {startingOAuth ? copy.launchingAuth : copy.saveAndAuthorize}
                    </Button>
                    {!oauthReadiness.canStartOAuth ? (
                      <span className="text-xs text-muted-foreground">{copy.fillCredentials}</span>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  {currentTutorialStepSpec.actionLabel && currentTutorialStepSpec.actionUrl ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      data-testid={`overnight-oauth-step-action-${currentTutorialStepSpec.step}`}
                      onClick={() => handleOpenHttpsUrl(currentTutorialStepSpec.actionUrl!)}
                    >
                      <ExternalLinkIcon className="size-3.5" />
                      {currentTutorialStepSpec.actionLabel}
                    </Button>
                  ) : null}

                  <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/75 bg-card/80 px-2.5 py-1 text-xs font-medium text-foreground select-none hover:border-primary/45">
                    <Checkbox
                      data-testid={`overnight-oauth-step-complete-${currentTutorialStepSpec.step}`}
                      checked={isCurrentStepCompleted}
                      onCheckedChange={() =>
                        setCompletedTutorialSteps((prev) =>
                          toggleTutorialStepCompletion(prev, activeTutorialStep),
                        )
                      }
                    />
                    <span>{copy.markComplete}</span>
                  </label>
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="overnight-oauth-step-prev"
                    data-pmx-work-panel-control="1"
                    disabled={activeTutorialStep <= 1}
                    onClick={() =>
                      setActiveTutorialStep(
                        (prev) => Math.max(1, prev - 1) as GmailOAuthTutorialStepNumber,
                      )
                    }
                  >
                    <ChevronLeftIcon className="size-3.5" />
                    {copy.previousStep}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="overnight-oauth-step-next"
                    data-pmx-work-panel-control="1"
                    disabled={activeTutorialStep >= 5}
                    onClick={() =>
                      setActiveTutorialStep(
                        (prev) => Math.min(5, prev + 1) as GmailOAuthTutorialStepNumber,
                      )
                    }
                  >
                    {copy.nextStep}
                    <ChevronRightIcon className="size-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">{copy.oauthClientId}</span>
          <Input
            size="sm"
            data-pmx-work-panel-control="1"
            data-testid="overnight-gmail-client-id-input"
            value={draft.gmailClientId}
            onChange={(e) => setDraft((prev) => ({ ...prev, gmailClientId: e.target.value }))}
            placeholder="xxxx.apps.googleusercontent.com"
          />
        </label>

        <label className="space-y-1">
          <span className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
            <span>{copy.oauthClientSecret}</span>
            <Badge variant={draft.hasGmailClientSecret ? "success" : "secondary"}>
              {draft.hasGmailClientSecret ? copy.sealed : copy.notConfigured}
            </Badge>
          </span>
          <Input
            size="sm"
            data-pmx-work-panel-control="1"
            data-testid="overnight-gmail-client-secret-input"
            type="password"
            autoComplete="new-password"
            value={draft.gmailClientSecretInput}
            onChange={(e) =>
              setDraft((prev) => ({
                ...prev,
                gmailClientSecretInput: e.target.value,
              }))
            }
            placeholder={
              draft.hasGmailClientSecret ? copy.keepSavedSecret : copy.googleSecretPrompt
            }
          />
        </label>

        <div className="space-y-1 md:col-span-2">
          <label
            htmlFor="overnight-gmail-redirect-uri-input"
            className="block text-xs font-medium text-foreground"
          >
            {copy.redirectUri}
          </label>
          <div className="flex items-center gap-2">
            <Input
              id="overnight-gmail-redirect-uri-input"
              size="sm"
              data-pmx-work-panel-control="1"
              data-testid="overnight-gmail-redirect-uri-input"
              value={draft.gmailRedirectUri}
              onChange={(e) => setDraft((prev) => ({ ...prev, gmailRedirectUri: e.target.value }))}
              placeholder={defaultRedirectUri}
              className="min-w-0 flex-1"
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="overnight-copy-redirect-uri-btn"
              data-pmx-work-panel-control="1"
              onClick={() =>
                void handleCopyText("field-redirect", effectiveRedirectUri, copy.callbackUri)
              }
              className="shrink-0"
            >
              {copiedKey === "field-redirect" ? (
                <>
                  <CheckIcon className="size-3.5 text-success-foreground" />
                  {copy.copied}
                </>
              ) : (
                <>
                  <CopyIcon className="size-3.5" />
                  {copy.copyCallbackUri}
                </>
              )}
            </Button>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          variant="default"
          data-testid="overnight-gmail-login-btn"
          disabled={startingOAuth}
          aria-busy={startingOAuth}
          onClick={() => void handleStartGmailOAuth()}
        >
          <ExternalLinkIcon className="size-3.5" />
          {startingOAuth ? copy.generatingAuthUrl : copy.bindGmail}
        </Button>
        {oauthPendingUrl ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-pmx-work-panel-control="1"
            onClick={() => void loadAll()}
          >
            <RefreshCwIcon className="size-3.5" />
            {copy.syncAuth}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
