import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderGit2Icon,
  ListTodoIcon,
  PlayIcon,
  PlusIcon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import { formatOvernightRunStatusBadge } from "./overnightFactory.logic";
import { OvernightSectionCard } from "./PrismuxOvernightFactorySection";
import type { OvernightFactoryModel } from "./PrismuxOvernightFactoryModel";

export function OvernightTasks({
  standalone,
  copy,
  tasks,
  hasActiveRuns,
  setTaskComposerOpen,
  taskComposerOpen,
  workspaceOptions,
  setTaskWorkspaceDir,
  taskWorkspaceDir,
  draft,
  taskPrompt,
  setTaskPrompt,
  setTaskAdvancedOpen,
  taskAdvancedOpen,
  taskTitle,
  setTaskTitle,
  taskProviderOverride,
  setTaskProviderOverride,
  activeProviderOption,
  providerOptions,
  taskVerifyCommand,
  setTaskVerifyCommand,
  taskSendReport,
  setTaskSendReport,
  taskAllowNoFileChanges,
  setTaskAllowNoFileChanges,
  taskAgyCompliance,
  handleOpenWaiverSettings,
  creatingTask,
  daemon,
  handleCreateTask,
  runningNow,
  handleRunNow,
  busyTaskId,
  handleRunSavedTask,
  handleDeleteSavedTask,
}: OvernightFactoryModel["tasks"]) {
  return (
    <OvernightSectionCard
      standalone={standalone}
      id="overnight-tasks"
      title={copy.taskQueue}
      description={copy.isolatedWorktree}
      icon={<ListTodoIcon className="size-4 text-primary" />}
      className="flex h-full flex-col"
      headerAction={
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={tasks.length > 0 ? "info" : "secondary"}>
            {tasks.length} {copy.itemUnit}
          </Badge>
          {hasActiveRuns ? <Badge variant="warning">{copy.running}</Badge> : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="overnight-toggle-composer-btn"
            data-pmx-work-panel-control="1"
            onClick={() => setTaskComposerOpen((prev) => !prev)}
          >
            {taskComposerOpen ? (
              <>
                <ChevronDownIcon className="size-3.5" />
                {copy.collapse}
              </>
            ) : (
              <>
                <PlusIcon className="size-3.5" />
                {copy.newTask}
              </>
            )}
          </Button>
        </div>
      }
    >
      <div data-testid="overnight-task-workbench" className="space-y-3 p-3.5">
        {taskComposerOpen ? (
          <div
            data-pmx-work-panel-card="1"
            className="space-y-2.5 rounded-lg border border-border/50 bg-background/50 p-3"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <FolderGit2Icon className="size-3.5 text-primary" />
                  {copy.targetRepository}
                </span>
                {workspaceOptions.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1">
                    {workspaceOptions.slice(0, 4).map((proj) => (
                      <button
                        key={proj.cwd}
                        type="button"
                        data-pmx-work-panel-control="1"
                        onClick={() => setTaskWorkspaceDir(proj.cwd)}
                        className={cn(
                          "cursor-pointer rounded-md border px-2 py-0.5 text-2xs transition-colors",
                          taskWorkspaceDir === proj.cwd
                            ? "border-primary/50 bg-primary/12 font-medium text-foreground"
                            : "border-border/65 bg-card/70 text-muted-foreground hover:border-border hover:text-foreground",
                        )}
                      >
                        {proj.title}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <Input
                size="sm"
                data-pmx-work-panel-control="1"
                data-testid="overnight-task-workspace-input"
                value={taskWorkspaceDir}
                onChange={(e) => setTaskWorkspaceDir(e.target.value)}
                placeholder={draft.targetWorkspaceDir || copy.targetExample}
              />
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-foreground">{copy.taskContent}</span>
              <Textarea
                size="sm"
                data-pmx-work-panel-control="1"
                data-testid="overnight-task-prompt-input"
                rows={3}
                value={taskPrompt}
                onChange={(e) => setTaskPrompt(e.target.value)}
                placeholder={copy.taskExample}
              />
            </label>

            <div>
              <button
                type="button"
                data-testid="overnight-task-advanced-toggle"
                onClick={() => setTaskAdvancedOpen((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {taskAdvancedOpen ? (
                  <ChevronDownIcon className="size-3" />
                ) : (
                  <ChevronRightIcon className="size-3" />
                )}
                <span>{copy.advancedOptions}</span>
              </button>

              {taskAdvancedOpen ? (
                <div className="mt-2.5 space-y-2.5 border-t border-border/45 pt-2.5">
                  <div className="grid gap-2.5 md:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-2xs font-medium text-muted-foreground">
                        {copy.taskName}
                      </span>
                      <Input
                        size="sm"
                        data-pmx-work-panel-control="1"
                        data-testid="overnight-task-title-input"
                        value={taskTitle}
                        onChange={(e) => setTaskTitle(e.target.value)}
                        placeholder={copy.defaultTaskName}
                      />
                    </label>

                    <div className="space-y-1">
                      <span className="block text-2xs font-medium text-muted-foreground">
                        {copy.executionAgent}
                      </span>
                      <Select
                        modal={false}
                        value={taskProviderOverride}
                        onValueChange={(nextValue) => {
                          if (typeof nextValue === "string") {
                            setTaskProviderOverride(nextValue);
                          }
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          data-testid="overnight-task-provider-select"
                          data-pmx-work-panel-control="1"
                          className="w-full"
                        >
                          <SelectValue>
                            <span className="truncate">
                              {taskProviderOverride === "__default__"
                                ? copy.defaultAgent(
                                    activeProviderOption?.label ?? draft.agentProvider,
                                  )
                                : (providerOptions.find((p) => p.id === taskProviderOverride)
                                    ?.label ?? taskProviderOverride)}
                            </span>
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup alignItemWithTrigger={false} className="max-h-72">
                          <SelectItem value="__default__">
                            {copy.defaultPrefix}
                            {activeProviderOption?.label ?? draft.agentProvider}）
                          </SelectItem>
                          {providerOptions.map((prov) => (
                            <SelectItem key={prov.id} value={prov.id}>
                              {prov.isAntigravity ? copy.geminiExempt(prov.label) : prov.label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>

                  <div className="grid gap-2.5 md:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-2xs font-medium text-muted-foreground">
                        {copy.verifyCommand}
                      </span>
                      <Input
                        size="sm"
                        data-pmx-work-panel-control="1"
                        data-testid="overnight-task-verify-input"
                        value={taskVerifyCommand}
                        onChange={(e) => setTaskVerifyCommand(e.target.value)}
                        placeholder={copy.verifyExample}
                      />
                    </label>
                    <div className="flex flex-col justify-end gap-1.5 pb-0.5">
                      <label className="flex cursor-pointer items-center gap-2 text-2xs text-foreground">
                        <Switch checked={taskSendReport} onCheckedChange={setTaskSendReport} />
                        <span>{copy.emailReport}</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-2 text-2xs text-muted-foreground">
                        <Switch
                          checked={taskAllowNoFileChanges}
                          onCheckedChange={setTaskAllowNoFileChanges}
                        />
                        <span>{copy.allowNoChanges}</span>
                      </label>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            {taskAgyCompliance.blocked ? (
              <div
                role="alert"
                data-testid="overnight-task-agy-guard"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-foreground"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <ShieldAlertIcon className="size-4 shrink-0 text-destructive" />
                  <span className="truncate">{taskAgyCompliance.warningTitle}</span>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive-outline"
                  onClick={handleOpenWaiverSettings}
                >
                  {copy.viewSafeguards}
                </Button>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                type="button"
                size="sm"
                variant="default"
                data-testid="overnight-create-task-btn"
                disabled={creatingTask || taskAgyCompliance.blocked || !daemon.createOvernightTask}
                aria-busy={creatingTask}
                onClick={() => void handleCreateTask()}
              >
                <PlusIcon className="size-3.5" />
                {creatingTask ? copy.saving : copy.enqueue}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="overnight-run-now-btn"
                data-pmx-work-panel-control="1"
                disabled={runningNow || taskAgyCompliance.blocked || !daemon.runOvernightNow}
                aria-busy={runningNow}
                onClick={() => void handleRunNow()}
              >
                <PlayIcon className="size-3.5" />
                {runningNow ? copy.starting : copy.testRun}
              </Button>
            </div>
          </div>
        ) : null}

        {tasks.length > 0 ? (
          <div data-testid="overnight-task-list" className="space-y-2">
            <div className="text-xs font-semibold text-foreground">{copy.queuedTasks}</div>
            {tasks.map((task) => {
              const isBusy = busyTaskId === task.id;
              const lastBadge = task.lastRunStatus
                ? formatOvernightRunStatusBadge(task.lastRunStatus)
                : null;
              return (
                <div
                  key={task.id}
                  data-testid="overnight-task-row"
                  data-pmx-work-panel-card="1"
                  className="flex flex-wrap items-start justify-between gap-2.5 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold text-foreground">{task.title}</span>
                      <Badge variant="outline">{task.provider || copy.defaultProvider}</Badge>
                      <Badge variant="secondary">
                        {task.source === "chief_email"
                          ? copy.chiefMailDispatch
                          : task.source === "chief_chat"
                            ? copy.chiefChatDispatch
                            : task.triggerMode === "scheduled"
                              ? copy.scheduledQueue
                              : copy.manualQueue}
                      </Badge>
                      {task.triggerMode === "scheduled" ? (
                        <Badge variant={task.enabled ? "info" : "outline"}>
                          {task.scheduleKind === "recurring"
                            ? task.enabled
                              ? copy.recurring
                              : copy.paused
                            : task.enabled
                              ? copy.pendingOnce
                              : copy.executed}
                        </Badge>
                      ) : null}
                      {lastBadge ? (
                        <Badge variant={lastBadge.variant}>{lastBadge.label}</Badge>
                      ) : null}
                    </div>
                    <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                      {task.prompt}
                    </p>
                    <div className="truncate font-mono text-2xs text-muted-foreground">
                      {task.workspaceDir}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="overnight-task-run-btn"
                      data-pmx-work-panel-control="1"
                      disabled={isBusy || !daemon.runOvernightTask}
                      onClick={() => void handleRunSavedTask(task)}
                    >
                      <PlayIcon className="size-3" />
                      {copy.runNow}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="overnight-task-delete-btn"
                      data-pmx-work-panel-control="1"
                      disabled={isBusy || !daemon.deleteOvernightTask}
                      onClick={() => void handleDeleteSavedTask(task)}
                      aria-label={copy.deleteTask(task.title)}
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </OvernightSectionCard>
  );
}
