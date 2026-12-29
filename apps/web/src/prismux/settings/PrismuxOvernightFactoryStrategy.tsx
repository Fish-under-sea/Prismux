import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Clock3Icon,
  ExternalLinkIcon,
  FolderGit2Icon,
  SaveIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { TimePicker } from "../../components/ui/time-picker";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { cn } from "../../lib/utils";
import { AgentBrandLogo } from "../agentBrand";
import { OVERNIGHT_DEFAULT_MODEL_SENTINEL } from "./overnightFactory.logic";
import { OvernightSectionCard } from "./PrismuxOvernightFactorySection";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightStrategy({
  draft,
  modelOptions,
  standalone,
  copy,
  strategyExpanded,
  setStrategyExpanded,
  activeProviderOption,
  circuitBreakerStatus,
  setDraft,
  workspaceOptions,
  liveConfiguredProviders,
  providerOptions,
  handleOpenProvidersSettings,
  agyCompliance,
  firstCompliantProvider,
  handleOpenWaiverSettings,
  resettingCircuitBreaker,
  handleResetCircuitBreaker,
  savingStrategy,
  handleSaveStrategy,
}: OvernightFactoryModel["strategy"]) {
  const trimmedAgentModel = draft.agentModel.trim();
  const activeModelOption = modelOptions.find((m) => m.slug === trimmedAgentModel);
  const selectedModelSelectValue =
    trimmedAgentModel.length > 0 ? trimmedAgentModel : OVERNIGHT_DEFAULT_MODEL_SENTINEL;

  return (
    <OvernightSectionCard
      standalone={standalone}
      id="overnight-strategy"
      title={copy.safetyStrategy}
      icon={<ShieldCheckIcon className="size-4 text-primary" />}
      headerAction={
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="overnight-strategy-toggle-btn"
          data-pmx-work-panel-control="1"
          aria-expanded={strategyExpanded}
          onClick={() => setStrategyExpanded((prev) => !prev)}
        >
          {strategyExpanded ? (
            <>
              <ChevronDownIcon className="size-3.5" />
              {copy.collapseStrategy}
            </>
          ) : (
            <>
              <ChevronRightIcon className="size-3.5" />
              {copy.expandStrategy}
            </>
          )}
        </Button>
      }
    >
      <div data-testid="overnight-strategy-section" className="space-y-4 p-3.5">
        {!strategyExpanded ? (
          <div
            data-pmx-work-panel-card="1"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-xs text-muted-foreground"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="tabular-nums">
                {copy.allowedWindow}
                <span className="font-medium text-foreground">
                  {draft.windowMode === "always"
                    ? copy.allDayRun
                    : `${draft.windowStart}–${draft.windowEnd}`}
                </span>
              </span>
              <span>·</span>
              <span>
                {copy.engine}
                <span className="font-medium text-foreground">
                  {activeProviderOption?.label ?? draft.agentProvider}
                </span>
              </span>
              <span>·</span>
              <span>
                {copy.safeguards}
                <span className="font-medium text-foreground">
                  {draft.localWorktreeOnlyNoPush ? copy.localBranch : copy.unrestricted}
                </span>
              </span>
              <span>·</span>
              <span className="tabular-nums">
                {copy.dailyCap}
                <span className="font-medium text-foreground">
                  {circuitBreakerStatus
                    ? `${circuitBreakerStatus.state.dailyRuns}/${circuitBreakerStatus.effectiveDailyCapForAgy}`
                    : copy.runCount(draft.cbDailyTaskCap || "3")}
                </span>
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-pmx-work-panel-control="1"
              onClick={() => setStrategyExpanded(true)}
            >
              {copy.editStrategy}
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div
              data-pmx-work-panel-card="1"
              className="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-border/75 bg-muted/20 p-3.5"
            >
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Clock3Icon className="size-3.5 text-primary" />
                  {copy.windowGuide}
                </div>
                <ToggleGroup
                  variant="segmented"
                  aria-label={copy.windowSelect}
                  value={[draft.windowMode]}
                  onValueChange={(next) => {
                    const val = next[0];
                    if (val === "scheduled" || val === "always") {
                      setDraft((prev) => ({ ...prev, windowMode: val }));
                    }
                  }}
                >
                  <Toggle value="scheduled">{copy.scheduledWindow}</Toggle>
                  <Toggle value="always">{copy.allDayRun}</Toggle>
                </ToggleGroup>
              </div>

              {draft.windowMode === "scheduled" ? (
                <div className="flex flex-wrap items-end gap-2.5">
                  <div className="space-y-1">
                    <span className="block text-xs text-muted-foreground">{copy.startTime}</span>
                    <TimePicker
                      data-pmx-work-panel-control="1"
                      ariaLabel={copy.startTime}
                      value={draft.windowStart}
                      presets={["22:00", "23:00", "00:00", "01:00"]}
                      onValueChange={(next) => setDraft((prev) => ({ ...prev, windowStart: next }))}
                    />
                  </div>
                  <span className="pb-2 text-xs text-muted-foreground">-</span>
                  <div className="space-y-1">
                    <span className="block text-xs text-muted-foreground">{copy.endTime}</span>
                    <TimePicker
                      data-pmx-work-panel-control="1"
                      ariaLabel={copy.endTime}
                      value={draft.windowEnd}
                      presets={["06:00", "07:00", "08:00", "09:00"]}
                      onValueChange={(next) => setDraft((prev) => ({ ...prev, windowEnd: next }))}
                    />
                  </div>
                </div>
              ) : null}
            </div>

            <div className="space-y-2">
              <label className="space-y-1">
                <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <FolderGit2Icon className="size-3.5 text-primary" />
                  {copy.projectDirectory}
                </span>
                <Input
                  size="sm"
                  data-pmx-work-panel-control="1"
                  data-testid="overnight-workspace-input"
                  value={draft.targetWorkspaceDir}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, targetWorkspaceDir: e.target.value }))
                  }
                  placeholder={copy.targetExample}
                />
              </label>
              {workspaceOptions.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">{copy.selectProject}</span>
                  {workspaceOptions.slice(0, 5).map((proj) => (
                    <button
                      key={proj.cwd}
                      type="button"
                      data-pmx-work-panel-control="1"
                      onClick={() =>
                        setDraft((prev) => ({ ...prev, targetWorkspaceDir: proj.cwd }))
                      }
                      className="cursor-pointer rounded-md border border-border/75 bg-card/80 px-2 py-0.5 text-xs text-foreground/90 transition-all motion-reduce:transition-none hover:border-primary/50 hover:bg-accent/60 hover:text-foreground active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      {proj.title}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="grid gap-3 lg:grid-cols-2">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {copy.enabledProviders}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {copy.enabled} {liveConfiguredProviders.length} {copy.itemUnit}
                  </span>
                </div>
                <div
                  data-testid="overnight-live-provider-list"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {providerOptions.map((prov) => {
                    const active = draft.agentProvider === prov.id;
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        data-testid={`overnight-provider-${prov.id}`}
                        data-pmx-work-panel-control={active ? undefined : "1"}
                        aria-pressed={active}
                        onClick={() =>
                          setDraft((prev) => {
                            const keepsModel =
                              prev.agentModel.trim().length > 0 &&
                              prov.models.some((m) => m.slug === prev.agentModel.trim());
                            return {
                              ...prev,
                              agentProvider: prov.id,
                              agentModel: keepsModel ? prev.agentModel : "",
                            };
                          })
                        }
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all motion-reduce:transition-none active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          active
                            ? "border-primary/70 bg-primary/15 font-semibold text-foreground shadow-sm ring-1 ring-primary/30"
                            : "border-border/80 bg-card/80 text-foreground/90 hover:border-primary/45 hover:bg-accent/55 hover:text-foreground",
                        )}
                      >
                        {prov.isChief ? (
                          <BotIcon className="size-3.5 shrink-0" aria-hidden="true" />
                        ) : (
                          <AgentBrandLogo
                            provider={prov.brandProvider}
                            size={14}
                            className="shrink-0"
                          />
                        )}
                        <span>{prov.label}</span>
                        {prov.isAntigravity ? (
                          <span
                            data-testid="overnight-provider-antigravity-exempt-badge"
                            className="rounded bg-success/15 px-1.5 py-0.5 text-3xs font-medium text-success-foreground"
                          >
                            {copy.geminiWaiver}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>

                {liveConfiguredProviders.length === 0 ? (
                  <div
                    data-testid="overnight-no-live-providers-hint"
                    data-pmx-work-panel-card="1"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
                  >
                    <span>{copy.noProviders}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="overnight-open-providers-settings-btn"
                      data-pmx-work-panel-control="1"
                      onClick={handleOpenProvidersSettings}
                    >
                      {copy.configureAgent}
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  {copy.modelChoice}
                </span>
                <Select
                  modal={false}
                  value={selectedModelSelectValue}
                  onValueChange={(nextValue) => {
                    if (typeof nextValue !== "string") return;
                    setDraft((prev) => ({
                      ...prev,
                      agentModel: nextValue === OVERNIGHT_DEFAULT_MODEL_SENTINEL ? "" : nextValue,
                    }));
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    data-testid="overnight-agent-model-select"
                    data-pmx-work-panel-control="1"
                    className="w-full"
                  >
                    <SelectValue>
                      <span className="truncate">
                        {trimmedAgentModel.length === 0
                          ? activeProviderOption?.isChief
                            ? copy.chiefDefaultModel
                            : copy.providerDefault
                          : (activeModelOption?.label ?? copy.savedModel(trimmedAgentModel))}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false} className="max-h-72">
                    <SelectItem value={OVERNIGHT_DEFAULT_MODEL_SENTINEL}>
                      <div className="flex flex-col">
                        <span className="font-medium">
                          {activeProviderOption?.isChief
                            ? copy.chiefDefaultModel
                            : copy.providerDefault}
                        </span>
                        <span className="text-2xs text-muted-foreground">
                          {activeProviderOption?.isChief
                            ? copy.inheritChief
                            : copy.defaultModel(
                                activeProviderOption?.label ?? copy.selectedProvider,
                              )}
                        </span>
                      </div>
                    </SelectItem>
                    {modelOptions.map((model) => (
                      <SelectItem key={model.slug} value={model.slug}>
                        <div className="flex flex-col">
                          <span className="font-medium">{model.label}</span>
                          {model.subtitle ? (
                            <span className="text-2xs text-muted-foreground">{model.subtitle}</span>
                          ) : null}
                        </div>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {activeProviderOption?.isChief
                    ? copy.inheritChiefDetails
                    : activeProviderOption && activeProviderOption.models.length > 0
                      ? copy.syncedModels(
                          activeProviderOption.label,
                          activeProviderOption.models.length,
                        )
                      : copy.noModels}
                </p>
              </div>
            </div>

            {agyCompliance.blocked ? (
              <div
                role="alert"
                data-testid="overnight-agy-compliance-warning"
                data-pmx-work-panel-card="1"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive bg-destructive/10 px-3.5 py-3 text-xs text-foreground"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <ShieldAlertIcon
                    className="mt-0.5 size-4 shrink-0 text-destructive"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-destructive">
                      {agyCompliance.warningTitle}
                    </div>
                    <p className="leading-relaxed text-foreground/90">
                      {agyCompliance.warningMessage}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {firstCompliantProvider ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="overnight-agy-switch-compliant-btn"
                      data-pmx-work-panel-control="1"
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          agentProvider: firstCompliantProvider.id,
                          agentModel: "",
                        }))
                      }
                    >
                      {copy.switchTo} {firstCompliantProvider.label}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-outline"
                    data-testid="overnight-agy-waiver-jump-btn"
                    onClick={handleOpenWaiverSettings}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    {copy.signWaiver}
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="grid gap-2.5 lg:grid-cols-2">
              <label
                data-pmx-work-panel-card="1"
                className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border/75 bg-card/75 px-3.5 py-2.5 transition-colors motion-reduce:transition-none hover:border-border"
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <BotIcon className="size-3.5 text-primary" />
                    {copy.oracleReview}
                  </div>
                  <div className="text-xs leading-relaxed text-muted-foreground">
                    {copy.oracleReviewDetails}
                  </div>
                </div>
                <Switch
                  checked={draft.oracleReviewEnabled}
                  onCheckedChange={(checked) =>
                    setDraft((prev) => ({ ...prev, oracleReviewEnabled: checked }))
                  }
                />
              </label>

              <label
                data-pmx-work-panel-card="1"
                className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border/75 bg-card/75 px-3.5 py-2.5 transition-colors motion-reduce:transition-none hover:border-border"
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <ShieldCheckIcon className="size-3.5 text-success-foreground" />
                    {copy.localOnly}
                  </div>
                  <div className="text-xs leading-relaxed text-muted-foreground">
                    {copy.localOnlyDetails}
                  </div>
                </div>
                <Switch
                  checked={draft.localWorktreeOnlyNoPush}
                  onCheckedChange={(checked) =>
                    setDraft((prev) => ({ ...prev, localWorktreeOnlyNoPush: checked }))
                  }
                />
              </label>
            </div>

            {/* 4-Layer Anti-Loop Circuit Breaker Guardrails */}
            <div
              data-testid="overnight-circuit-breaker-card"
              data-pmx-work-panel-card="1"
              className="space-y-3 rounded-xl border border-border/75 bg-card/75 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-foreground">
                    <ShieldCheckIcon className="size-3.5 text-primary" />
                    <span>{copy.circuitBreaker}</span>
                    {circuitBreakerStatus ? (
                      <Badge
                        variant={
                          circuitBreakerStatus.tripped ||
                          circuitBreakerStatus.pauseRemainingMs > 0 ||
                          Boolean(circuitBreakerStatus.state.lastTripReason)
                            ? "warning"
                            : "success"
                        }
                        size="sm"
                        data-testid="overnight-circuit-breaker-status-badge"
                      >
                        {copy.today} {circuitBreakerStatus.state.dailyRuns}/
                        {circuitBreakerStatus.config.dailyTaskCap} {copy.consecutiveFailures}{" "}
                        {circuitBreakerStatus.state.consecutiveFailures}/
                        {circuitBreakerStatus.config.consecutiveFailureThreshold}
                        {circuitBreakerStatus.pauseRemainingMs > 0
                          ? copy.pauseRemaining(
                              Math.ceil(circuitBreakerStatus.pauseRemainingMs / 60000),
                            )
                          : ""}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    {copy.circuitBreakerDetails}
                  </p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="overnight-reset-circuit-breaker-btn"
                  data-pmx-work-panel-control="1"
                  disabled={resettingCircuitBreaker}
                  onClick={() => void handleResetCircuitBreaker()}
                >
                  {resettingCircuitBreaker ? copy.resetting : copy.resetBreaker}
                </Button>
              </div>
              {circuitBreakerStatus?.state.lastTripReason ? (
                <p
                  role="alert"
                  data-testid="overnight-circuit-breaker-tripped-reason"
                  className="rounded-lg border border-warning/45 bg-warning/10 px-2.5 py-1.5 text-xs text-warning-foreground"
                >
                  {circuitBreakerStatus.state.lastTripReason}
                </p>
              ) : null}
              <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                <label className="space-y-1">
                  <span className="block text-2xs font-medium text-muted-foreground">
                    {copy.taskTimeout}
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={60}
                    data-testid="overnight-cb-timeout-input"
                    data-pmx-work-panel-control="1"
                    value={draft.cbTaskTimeoutMinutes}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, cbTaskTimeoutMinutes: e.target.value }))
                    }
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-2xs font-medium text-muted-foreground">
                    {copy.taskRetries}
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={0}
                    max={5}
                    data-testid="overnight-cb-retries-input"
                    data-pmx-work-panel-control="1"
                    value={draft.cbMaxRetries}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, cbMaxRetries: e.target.value }))
                    }
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-2xs font-medium text-muted-foreground">
                    {copy.cooldown}
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={0}
                    max={3600}
                    data-testid="overnight-cb-cooldown-input"
                    data-pmx-work-panel-control="1"
                    value={draft.cbCooldownSeconds}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, cbCooldownSeconds: e.target.value }))
                    }
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-2xs font-medium text-muted-foreground">
                    {copy.failureThreshold}
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={10}
                    data-testid="overnight-cb-fail-threshold-input"
                    data-pmx-work-panel-control="1"
                    value={draft.cbConsecutiveFailureThreshold}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        cbConsecutiveFailureThreshold: e.target.value,
                      }))
                    }
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-2xs font-medium text-muted-foreground">
                    {copy.tripPause}
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={5}
                    max={240}
                    data-testid="overnight-cb-pause-minutes-input"
                    data-pmx-work-panel-control="1"
                    value={draft.cbTripPauseMinutes}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, cbTripPauseMinutes: e.target.value }))
                    }
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-2xs font-medium text-muted-foreground">
                    {copy.dailyLimit}
                  </span>
                  <Input
                    size="sm"
                    type="number"
                    min={1}
                    max={50}
                    data-testid="overnight-cb-daily-cap-input"
                    data-pmx-work-panel-control="1"
                    value={draft.cbDailyTaskCap}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, cbDailyTaskCap: e.target.value }))
                    }
                  />
                </label>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="default"
                data-testid="overnight-save-strategy-btn"
                disabled={
                  savingStrategy || agyCompliance.blocked || agyCompliance.hasWildcardSenders
                }
                aria-busy={savingStrategy}
                onClick={() => void handleSaveStrategy()}
              >
                <SaveIcon className="size-3.5" />
                {savingStrategy ? copy.saving : copy.saveStrategy}
              </Button>
              {agyCompliance.blocked ? (
                <span className="text-xs text-destructive">{copy.lockedThirdParty}</span>
              ) : agyCompliance.hasWildcardSenders ? (
                <span className="text-xs text-destructive">{copy.wildcardForbidden}</span>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </OvernightSectionCard>
  );
}
