import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { cn } from "../../lib/utils";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightSummary({
  tasks,
  copy,
  draft,
  handleToggleMasterEnabled,
  circuitBreakerStatus,
  activeProviderOption,
  handleSelectWorkspaceViewMode,
  mailConfigured,
  setStrategyExpanded,
  strategyExpanded,
}: OvernightFactoryModel["summary"]) {
  const queuedScheduledTasksCount = tasks.filter(
    (t) => t.enabled && t.triggerMode === "scheduled",
  ).length;

  return (
    <div
      data-testid="overnight-kpi-strip"
      data-pmx-work-panel-card="1"
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-border/60 bg-foreground/[0.025] px-3.5 py-2.5 dark:bg-white/[0.03]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-foreground">
          <Switch
            aria-label={copy.enableScheduling}
            data-testid="overnight-enabled-switch"
            checked={draft.enabled}
            onCheckedChange={(checked) => void handleToggleMasterEnabled(checked)}
          />
          <span>{copy.autoSchedule}</span>
        </label>
        <Badge
          variant={draft.enabled ? "success" : "secondary"}
          data-testid="overnight-master-status-badge"
        >
          {draft.enabled ? copy.onDuty : copy.switchedOff}
        </Badge>
        {circuitBreakerStatus?.tripped || circuitBreakerStatus?.state.pausedUntil ? (
          <Badge variant="error">{copy.breakerPaused}</Badge>
        ) : null}

        <span aria-hidden="true" className="hidden h-3.5 w-px bg-border/65 sm:inline-block" />

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>
            {draft.windowMode === "always"
              ? copy.allDay
              : `${draft.windowStart}–${draft.windowEnd}`}
          </span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-foreground/90">
            {activeProviderOption?.label ?? draft.agentProvider}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {copy.queue}{" "}
            {queuedScheduledTasksCount > 0 ? `${queuedScheduledTasksCount}` : `${tasks.length}`}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="factory-goto-email-btn"
          onClick={() => handleSelectWorkspaceViewMode("email")}
          className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-border/60 bg-background/55 px-2.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground"
        >
          <span
            aria-hidden="true"
            data-testid="overnight-kpi-mail-badge"
            className={cn(
              "size-1.5 rounded-full",
              draft.emailEnabled
                ? "bg-success"
                : mailConfigured
                  ? "bg-warning"
                  : "bg-muted-foreground/40",
            )}
          />
          <span>{copy.emailChannel}</span>
        </button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-pmx-work-panel-control="1"
          onClick={() => setStrategyExpanded((prev) => !prev)}
        >
          {strategyExpanded ? copy.collapseStrategy : copy.strategySettings}
        </Button>
      </div>
    </div>
  );
}
