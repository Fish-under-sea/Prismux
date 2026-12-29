import {
  Clock3Icon,
  ExternalLinkIcon,
  GitBranchIcon,
  MoonStarIcon,
  RotateCcwIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import {
  formatOvernightExecutionStageLabel,
  formatOvernightRunStatusBadge,
  formatOvernightTimestamp,
} from "./overnightFactory.logic";
import { PMX_ACCENT_ICON_STYLE, OvernightSectionCard } from "./PrismuxOvernightFactorySection";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightHistory({
  runs,
  standalone,
  copy,
  busyRunId,
  expandedRunLogs,
  daemon,
  handleCancelRun,
  handleRetryRun,
  primaryEnvironmentId,
  navigate,
  onOpenExternalUrl,
  handleDeleteRun,
  setExpandedRunLogs,
}: OvernightFactoryModel["history"]) {
  const factoryRuns = runs.filter((item) => !item.jobId.startsWith("chief-mail-"));
  return (
    <OvernightSectionCard
      standalone={standalone}
      id="overnight-runs"
      title={copy.runHistory}
      icon={<Clock3Icon className="size-4 text-primary" />}
      className="flex h-full flex-col"
      headerAction={
        <Badge variant={factoryRuns.length > 0 ? "info" : "secondary"}>
          {factoryRuns.length} {copy.records}
        </Badge>
      }
    >
      <div data-testid="overnight-runs-section" className="flex flex-1 flex-col gap-3 p-3.5">
        {factoryRuns.length === 0 ? (
          <div
            data-pmx-work-panel-card="1"
            className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 py-10 text-center"
          >
            <span className="inline-flex size-10 items-center justify-center rounded-xl border border-border/70 bg-card/75 text-muted-foreground">
              <MoonStarIcon className="size-5" aria-hidden="true" />
            </span>
            <div className="mt-2.5 text-xs font-semibold text-foreground">{copy.emptyHistory}</div>
            <div className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
              {copy.emptyHistoryGuide}
            </div>
          </div>
        ) : (
          <div
            className={cn(
              "space-y-2.5",
              standalone
                ? "xl:max-h-[calc(100dvh-18rem)] xl:overflow-y-auto xl:pr-1"
                : "xl:max-h-[40rem] xl:overflow-y-auto xl:pr-1",
            )}
          >
            {factoryRuns.map((run) => {
              const badge = formatOvernightRunStatusBadge(run.status);
              const isRunning = run.status === "queued" || run.status === "running";
              const isRunBusy = busyRunId === run.id;
              const logs = run.logs ?? [];
              const logsOpen = expandedRunLogs[run.id] ?? isRunning;
              const sourceLabel =
                run.source === "manual"
                  ? run.taskId
                    ? copy.queuedTask
                    : copy.manualRun
                  : run.source === "scheduled"
                    ? copy.scheduledRun
                    : copy.mailRun;
              return (
                <div
                  key={run.id}
                  data-testid="overnight-run-row"
                  data-pmx-work-panel-card="1"
                  className="space-y-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5 transition-colors motion-reduce:transition-none hover:border-border"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {run.subject}
                        </span>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {run.stage && isRunning ? (
                          <Badge data-testid="overnight-run-stage-badge" variant="outline">
                            {formatOvernightExecutionStageLabel(run.stage)}
                          </Badge>
                        ) : null}
                        {run.source ? <Badge variant="secondary">{sourceLabel}</Badge> : null}
                        {run.provider ? <Badge variant="outline">{run.provider}</Badge> : null}
                        {run.reportSent ? <Badge variant="outline">{copy.reportSent}</Badge> : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span>
                          {copy.source}
                          {run.sender}
                        </span>
                        <span>·</span>
                        <span className="tabular-nums">
                          {formatOvernightTimestamp(run.createdAt)}
                        </span>
                        {run.branchName ? (
                          <>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-muted/70 px-1.5 py-0.5 font-mono text-2xs text-foreground">
                              <GitBranchIcon className="size-3" />
                              {run.branchName}
                            </span>
                          </>
                        ) : null}
                        {run.changedFilesCount > 0 ? (
                          <span className="tabular-nums">
                            · {run.changedFilesCount} {copy.filesChanged}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {isRunning && daemon.cancelOvernightRun ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive-outline"
                          data-testid="overnight-run-cancel-btn"
                          disabled={isRunBusy}
                          onClick={() => void handleCancelRun(run.id)}
                        >
                          <SquareIcon className="size-3" />
                          {copy.cancelRun}
                        </Button>
                      ) : null}
                      {!isRunning && run.prompt && daemon.retryOvernightRun ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid="overnight-run-retry-btn"
                          data-pmx-work-panel-control="1"
                          disabled={isRunBusy}
                          onClick={() => void handleRetryRun(run.id)}
                        >
                          <RotateCcwIcon className="size-3" />
                          {copy.retry}
                        </Button>
                      ) : null}
                      {run.serverThreadId ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-testid="overnight-run-open-thread-btn"
                          data-pmx-work-panel-control="1"
                          onClick={() => {
                            const envId =
                              run.serverEnvironmentId ?? primaryEnvironmentId ?? "primary";
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: {
                                environmentId: envId,
                                threadId: run.serverThreadId!,
                              },
                            });
                          }}
                        >
                          <ExternalLinkIcon className="size-3" />
                          {copy.openThread}
                        </Button>
                      ) : null}
                      {run.deepLink ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          data-pmx-work-panel-control="1"
                          onClick={() => onOpenExternalUrl(run.deepLink!)}
                        >
                          <ExternalLinkIcon className="size-3" />
                          {copy.inspectBranch}
                        </Button>
                      ) : null}
                      {!isRunning && daemon.deleteOvernightRun ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          data-testid="overnight-run-delete-btn"
                          disabled={isRunBusy}
                          aria-label={copy.deleteRun(run.subject)}
                          onClick={() => void handleDeleteRun(run.id)}
                        >
                          <Trash2Icon className="size-3" />
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {run.errorMessage &&
                  (run.status === "failed" ||
                    run.status === "blocked_policy" ||
                    run.status === "cancelled") ? (
                    <div className="rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                      {run.errorMessage}
                    </div>
                  ) : null}

                  {run.oracleSummary ? (
                    <div className="rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/90">
                      <span className="mr-1.5 font-medium" style={PMX_ACCENT_ICON_STYLE}>
                        {copy.oracleRecap}
                      </span>
                      {run.oracleSummary}
                    </div>
                  ) : null}

                  {run.changedFiles && run.changedFiles.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {run.changedFiles.slice(0, 6).map((file) => (
                        <code
                          key={file.path}
                          className="rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                        >
                          {file.path} (+{file.additions}/-{file.deletions})
                        </code>
                      ))}
                      {run.changedFiles.length > 6 ? (
                        <span className="text-2xs text-muted-foreground">
                          +{run.changedFiles.length - 6} {copy.files}
                        </span>
                      ) : null}
                    </div>
                  ) : null}

                  {logs.length > 0 ? (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        data-testid="overnight-run-logs-toggle"
                        onClick={() =>
                          setExpandedRunLogs((prev) => ({ ...prev, [run.id]: !logsOpen }))
                        }
                        className="inline-flex cursor-pointer items-center gap-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
                      >
                        <TerminalIcon className="size-3" />
                        {logsOpen ? copy.collapseLog(logs.length) : copy.expandLog(logs.length)}
                      </button>
                      {logsOpen ? (
                        <div
                          data-testid="overnight-run-logs"
                          className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border/65 bg-muted/40 p-2 font-mono text-2xs"
                        >
                          {logs.map((entry) => (
                            <div
                              key={`${run.id}-${entry.timestamp}-${entry.stage}-${entry.message}`}
                              className={cn(
                                "flex items-start gap-2 leading-snug",
                                entry.level === "error"
                                  ? "text-destructive"
                                  : entry.level === "warn"
                                    ? "text-warning"
                                    : "text-foreground/85",
                              )}
                            >
                              <span className="shrink-0 text-muted-foreground tabular-nums">
                                [{formatOvernightExecutionStageLabel(entry.stage)}]
                              </span>
                              <span className="min-w-0 flex-1 break-all">{entry.message}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </OvernightSectionCard>
  );
}
