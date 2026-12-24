import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey, scopeProjectRef } from "@prismux/client-runtime/environment";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
  isScratchProject,
  resolveWorkspaceIdForThread,
} from "@prismux/client-runtime/state/projects";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@prismux/client-runtime/state/project-grouping";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  primaryWorkspaceId,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type WorkspaceId,
} from "@prismux/core-contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  LayersIcon,
  LockIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import { memo, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useClientSettings } from "~/hooks/useSettings";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import { cn, newProjectId } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useProjects, useProjectWorkspaces, useQuietThreadShell } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useVcsInitAction } from "~/state/sourceControlActions";
import { useAtomCommand } from "~/state/use-atom-command";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "~/state/vcs";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { useOrcaProjectsCopy } from "../sidebar/orcaProjects/orcaProjectsCopy";
import { requestOpenCreateWorkspace } from "../sidebar/prismuxSidebarQuickNav.logic";
import { isChiefWorkspaceProject } from "../sidebar/sidebarWorkspaceGrouping";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  abbreviateWorkspacePath,
  resolveComposerBranchChipDisplay,
  resolveComposerHostDisplay,
  resolveComposerProjectDisplay,
  resolveComposerWorkspaceDisplay,
  type ComposerBranchOption,
  type ComposerLocationProjectInput,
  type ComposerLocationWorkspaceInput,
  type ResolvedComposerBranchChipDisplay,
  type ResolvedComposerHostDisplay,
  type ResolvedComposerProjectDisplay,
  type ResolvedComposerWorkspaceDisplay,
} from "./composerWorkspaceLocation.logic";

export type ComposerLocationBarVariant = "top-tray" | "below";

const FOOTER_META_BUTTON_CLASS =
  // oxlint-disable-next-line shadcn/no-arbitrary-values -- wallpaper/glass legibility text-shadow has no theme token
  "inline-flex h-6 min-w-0 max-w-44 shrink cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-normal text-foreground/82 transition-colors outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-foreground/25 dark:text-foreground/78 dark:hover:bg-white/10 dark:hover:text-foreground [[data-pmx-wallpaper='1']_&]:[text-shadow:0_1px_2px_rgba(0,0,0,0.28)] [[data-pmx-wallpaper-visible='1']_&]:[text-shadow:0_1px_2px_rgba(0,0,0,0.28)] [[data-pmx-glass='1']_&]:[text-shadow:0_1px_2px_rgba(0,0,0,0.22)]";

const TOP_TRAY_PILL_BUTTON_CLASS =
  "inline-flex h-6 min-w-0 max-w-52 shrink cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-foreground/86 transition-colors outline-none hover:bg-foreground/[0.06] hover:text-foreground data-popup-open:bg-foreground/[0.08] data-popup-open:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-foreground/25 dark:text-foreground/84 dark:hover:bg-white/10 dark:data-popup-open:bg-white/12 dark:hover:text-foreground";

export interface ComposerWorkspaceLocationBarViewProps {
  readonly variant?: ComposerLocationBarVariant | undefined;
  readonly host: ResolvedComposerHostDisplay;
  readonly project: ResolvedComposerProjectDisplay;
  readonly workspace: ResolvedComposerWorkspaceDisplay;
  readonly workspaces?: readonly ComposerLocationWorkspaceInput[] | undefined;
  readonly canCreateWorkspace?: boolean | undefined;
  readonly isChiefWorkspace?: boolean | undefined;
  readonly branch?: ResolvedComposerBranchChipDisplay | null | undefined;
  readonly branchOptions?: readonly ComposerBranchOption[] | undefined;
  readonly isLoadingBranches?: boolean | undefined;
  readonly canSwitchBranch?: boolean | undefined;
  readonly showNonGitBadge?: boolean | undefined;
  readonly isInitializingGit?: boolean | undefined;
  readonly onInitializeGit?: (() => void) | undefined;
  readonly projects: readonly ComposerLocationProjectInput[];
  readonly scratchAvailable: boolean;
  readonly canPickLocalFolder: boolean;
  readonly isPickingFolder?: boolean;
  readonly className?: string | undefined;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly onManageEnvironments: () => void;
  readonly onSelectProject: (project: ComposerLocationProjectInput) => void;
  readonly onSelectScratch: () => void;
  readonly onSelectWorkspace?: ((workspace: ComposerLocationWorkspaceInput) => void) | undefined;
  readonly onCreateWorkspace?: (() => void) | undefined;
  readonly onBranchMenuOpenChange?: ((open: boolean) => void) | undefined;
  readonly onSelectBranch?: ((branchName: string) => void) | undefined;
  readonly onCopyBranchName?: (() => void) | undefined;
  readonly onPickLocalFolder: () => void;
  readonly onOpenAddProject: () => void;
  readonly onCopyWorkspacePath?: (() => void) | undefined;
}

function WorkspaceKindIcon(props: {
  readonly kind: ResolvedComposerWorkspaceDisplay["kind"] | ComposerLocationWorkspaceInput["kind"];
  readonly className?: string;
}) {
  if (props.kind === "worktree" || props.kind === "new-worktree" || props.kind === "task_folder") {
    return <FolderGit2Icon aria-hidden="true" className={props.className} />;
  }
  if (props.kind === "logical") {
    return <LayersIcon aria-hidden="true" className={props.className} />;
  }
  return <FolderIcon aria-hidden="true" className={props.className} />;
}

export function ComposerWorkspaceLocationBarView(props: ComposerWorkspaceLocationBarViewProps) {
  const gt = useGT();
  const {
    variant = "top-tray",
    host,
    project,
    workspace,
    workspaces = [],
    canCreateWorkspace = true,
    isChiefWorkspace = false,
    branch = null,
    branchOptions = [],
    isLoadingBranches = false,
    canSwitchBranch = false,
    showNonGitBadge = false,
    isInitializingGit = false,
    onInitializeGit,
    projects,
    scratchAvailable,
    canPickLocalFolder,
    isPickingFolder = false,
    className,
    onSelectEnvironment,
    onManageEnvironments,
    onSelectProject,
    onSelectScratch,
    onSelectWorkspace,
    onCreateWorkspace,
    onBranchMenuOpenChange,
    onSelectBranch,
    onCopyBranchName,
    onPickLocalFolder,
    onOpenAddProject,
    onCopyWorkspacePath,
  } = props;

  const orcaCopy = useOrcaProjectsCopy();
  const isTopTray = variant === "top-tray";
  const buttonClassName = isTopTray ? TOP_TRAY_PILL_BUTTON_CLASS : FOOTER_META_BUTTON_CLASS;

  const hostLabelById = new Map(host.options.map((env) => [env.environmentId, env.label] as const));
  const multiEnvironment = host.options.length > 1;
  const primaryWorkspaceLabel = gt("Primary workspace");

  // 1. 机器环境 (Host / Machine Environment)
  const hostMenuNode = (
    <Menu key="host">
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  data-composer-work-location="true"
                  data-environment-id={host.environmentId ?? ""}
                  data-environment-machine={host.machine}
                  aria-label={gt("Run on") + `: ${host.displayLabel}`}
                  className={cn(buttonClassName, isTopTray ? "max-w-md" : "max-w-80")}
                />
              }
            />
          }
        >
          <EnvironmentMachineIcon
            kind={host.machine}
            aria-hidden="true"
            className="size-3.5 shrink-0 opacity-85"
          />
          <span className="min-w-0 truncate">{host.displayLabel}</span>
          {isTopTray ? (
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-55" />
          ) : null}
        </TooltipTrigger>
        <TooltipPopup data-pmx-glass-zone="overlays" side="top" align="start">
          {host.tooltip}
        </TooltipPopup>
      </Tooltip>
      <MenuPopup
        data-pmx-glass-zone="overlays"
        data-composer-location-menu="true"
        side="top"
        align="start"
        sideOffset={6}
        className="min-w-60 max-w-md"
      >
        <MenuGroup>
          <MenuGroupLabel>
            <T>Run on</T>
          </MenuGroupLabel>
          {host.options.length > 0 ? (
            <MenuRadioGroup
              value={host.environmentId ?? ""}
              onValueChange={(value) => {
                if (value && value !== host.environmentId) {
                  onSelectEnvironment(value as EnvironmentId);
                }
              }}
            >
              {host.options.map((env) => (
                <MenuRadioItem
                  key={env.environmentId}
                  value={env.environmentId}
                  closeOnClick
                  data-location-env-option={env.environmentId}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <EnvironmentMachineIcon kind={env.machine} className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{env.label}</span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        env.connected ? "bg-success" : "bg-muted-foreground/40",
                      )}
                    />
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          ) : (
            <MenuItem disabled>
              <EnvironmentMachineIcon
                kind={host.machine}
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span className="truncate">{host.displayLabel}</span>
            </MenuItem>
          )}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem data-location-manage-environments="true" onClick={onManageEnvironments}>
          <SettingsIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{gt("Environments")}</span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );

  // 2. 项目 (Project with ProjectFavicon)
  const projectMenuNode = (
    <Menu key="project">
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  data-composer-project-picker="true"
                  data-project-id={project.projectId ?? ""}
                  data-project-scratch={project.isHomeOrScratch ? "true" : "false"}
                  aria-label={gt("Project") + `: ${project.displayLabel}`}
                  className={buttonClassName}
                />
              }
            />
          }
        >
          {project.project !== null ? (
            <ProjectFavicon project={project.project} className="size-3.5 shrink-0" />
          ) : (
            <MessageSquareDashedIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          )}
          <span className="min-w-0 truncate">{project.displayLabel}</span>
          {isTopTray ? (
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-55" />
          ) : null}
        </TooltipTrigger>
        <TooltipPopup
          data-pmx-glass-zone="overlays"
          side="top"
          align="start"
          className="max-w-80 break-all"
        >
          {project.isHomeOrScratch
            ? `${orcaCopy.playgroundTitle} · ${orcaCopy.playgroundSandboxTooltip}`
            : project.fullPath}
        </TooltipPopup>
      </Tooltip>
      <MenuPopup
        data-pmx-glass-zone="overlays"
        data-composer-project-menu="true"
        side="top"
        align="start"
        sideOffset={6}
        className="min-w-60 max-w-80"
      >
        <MenuGroup>
          <MenuGroupLabel>
            <T>Projects</T>
          </MenuGroupLabel>
          <div className="max-h-56 overflow-y-auto">
            {projects.map((candidate) => {
              const isActive =
                !project.isHomeOrScratch &&
                project.projectId === candidate.id &&
                project.environmentId === candidate.environmentId;
              const envSuffix = multiEnvironment
                ? hostLabelById.get(candidate.environmentId)
                : null;
              return (
                <MenuItem
                  key={`${candidate.environmentId}:${candidate.id}`}
                  data-workspace-project-option={candidate.id}
                  onClick={() => onSelectProject(candidate)}
                >
                  <ProjectFavicon project={candidate} className="size-3.5 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-xs font-medium text-foreground">
                      {candidate.title}
                    </span>
                    <span className="truncate text-2xs text-muted-foreground">
                      {envSuffix
                        ? `${envSuffix} · ${abbreviateWorkspacePath(candidate.workspaceRoot)}`
                        : abbreviateWorkspacePath(candidate.workspaceRoot)}
                    </span>
                  </span>
                  {isActive ? (
                    <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                  ) : null}
                </MenuItem>
              );
            })}

            {scratchAvailable ? (
              <MenuItem data-workspace-scratch-option="true" onClick={onSelectScratch}>
                <MessageSquareDashedIcon
                  className="size-3.5 shrink-0 opacity-80"
                  aria-hidden="true"
                />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate">{orcaCopy.playgroundTitle}</span>
                  <span className="rounded border border-border/65 bg-muted/40 px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
                    {orcaCopy.playgroundNonGitBadge}
                  </span>
                </span>
                {project.isHomeOrScratch ? (
                  <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                ) : null}
              </MenuItem>
            ) : null}
          </div>
        </MenuGroup>

        <MenuSeparator />

        {canPickLocalFolder ? (
          <MenuItem
            data-workspace-pick-folder="true"
            disabled={isPickingFolder}
            onClick={onPickLocalFolder}
          >
            <FolderOpenIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{gt("Local folder")}</span>
          </MenuItem>
        ) : null}

        <MenuItem data-workspace-add-project="true" onClick={onOpenAddProject}>
          <FolderPlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{gt("Add project")}</span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );

  // 3. 工作区 (Workspace within the selected project)
  const workspaceMenuNode = workspace.visible ? (
    <Menu key="workspace">
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  data-composer-workspace-picker="true"
                  data-workspace-kind={workspace.kind}
                  data-workspace-id={workspace.workspaceId ?? ""}
                  aria-label={gt("Workspace") + `: ${workspace.displayLabel}`}
                  className={buttonClassName}
                />
              }
            />
          }
        >
          <WorkspaceKindIcon kind={workspace.kind} className="size-3.5 shrink-0 opacity-75" />
          <span className="min-w-0 truncate">{workspace.displayLabel}</span>
          {isTopTray ? (
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-55" />
          ) : null}
        </TooltipTrigger>
        <TooltipPopup
          data-pmx-glass-zone="overlays"
          side="top"
          align="start"
          className="max-w-80 break-all"
        >
          {workspace.fullPath}
        </TooltipPopup>
      </Tooltip>
      <MenuPopup
        data-pmx-glass-zone="overlays"
        data-composer-workspace-menu="true"
        side="top"
        align="start"
        sideOffset={6}
        className="min-w-60 max-w-80"
      >
        <MenuGroup>
          <MenuGroupLabel>
            <T>Workspaces</T>
          </MenuGroupLabel>
          <div className="max-h-56 overflow-y-auto">
            {workspaces.length > 0 ? (
              workspaces.map((candidate) => {
                const isActive =
                  workspace.workspaceId !== null && workspace.workspaceId === candidate.id;
                const label =
                  candidate.kind === "primary" && !candidate.hasCustomTitle
                    ? primaryWorkspaceLabel
                    : candidate.title;
                const subtitle =
                  candidate.branch ??
                  (candidate.worktreePath
                    ? abbreviateWorkspacePath(candidate.worktreePath)
                    : candidate.kind === "logical"
                      ? gt("Shared project directory")
                      : null);
                return (
                  <MenuItem
                    key={candidate.id}
                    data-composer-workspace-option={candidate.id}
                    onClick={() => onSelectWorkspace?.(candidate)}
                  >
                    <WorkspaceKindIcon
                      kind={candidate.kind}
                      className="size-3.5 shrink-0 opacity-80"
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-xs font-medium text-foreground">{label}</span>
                      {subtitle ? (
                        <span className="truncate text-2xs font-mono text-muted-foreground">
                          {subtitle}
                        </span>
                      ) : null}
                    </span>
                    {isActive ? (
                      <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                    ) : null}
                  </MenuItem>
                );
              })
            ) : (
              <MenuItem disabled>
                <WorkspaceKindIcon kind={workspace.kind} className="size-3.5 shrink-0 opacity-80" />
                <span className="min-w-0 flex-1 truncate">{workspace.displayLabel}</span>
                <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
              </MenuItem>
            )}
          </div>
        </MenuGroup>

        {(canCreateWorkspace && onCreateWorkspace) ||
        (onCopyWorkspacePath && workspace.fullPath && workspace.fullPath !== "~") ? (
          <MenuSeparator />
        ) : null}

        {canCreateWorkspace && onCreateWorkspace ? (
          <MenuItem data-workspace-create-new="true" onClick={onCreateWorkspace}>
            <PlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{gt("New workspace")}</span>
          </MenuItem>
        ) : null}

        {onCopyWorkspacePath && workspace.fullPath && workspace.fullPath !== "~" ? (
          <MenuItem data-workspace-copy-path="true" onClick={onCopyWorkspacePath}>
            <CopyIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{gt("Copy workspace path")}</span>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  ) : null;

  // 4. Git 分支 (Git Branch)
  const branchMenuNode =
    isTopTray && branch?.visible ? (
      <Menu key="branch" onOpenChange={onBranchMenuOpenChange}>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <button
                    type="button"
                    data-composer-branch-picker="true"
                    data-branch-name={branch.branchName ?? ""}
                    data-checkout-mode={branch.envMode}
                    aria-label={gt("Branch") + `: ${branch.displayLabel}`}
                    className={cn(TOP_TRAY_PILL_BUTTON_CLASS, "max-w-60")}
                  />
                }
              />
            }
          >
            <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
            <span className="min-w-0 truncate">{branch.displayLabel}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-55" />
          </TooltipTrigger>
          <TooltipPopup data-pmx-glass-zone="overlays" side="top" align="start">
            {branch.tooltip}
          </TooltipPopup>
        </Tooltip>
        <MenuPopup
          data-pmx-glass-zone="overlays"
          data-composer-branch-menu="true"
          side="top"
          align="start"
          sideOffset={6}
          className="min-w-56 max-w-80"
        >
          <MenuGroup>
            <MenuGroupLabel>
              <T>Switch branch</T>
            </MenuGroupLabel>
            <div className="max-h-56 overflow-y-auto">
              {isLoadingBranches ? (
                <MenuItem disabled>
                  <span className="text-xs text-muted-foreground">{gt("Loading")}</span>
                </MenuItem>
              ) : branchOptions.length > 0 ? (
                branchOptions.map((option) => {
                  const isActive =
                    option.name === branch.branchName ||
                    (branch.branchName === null && option.current);
                  return (
                    <MenuItem
                      key={option.name}
                      data-branch-option={option.name}
                      disabled={!canSwitchBranch}
                      onClick={() => onSelectBranch?.(option.name)}
                    >
                      <GitBranchIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">
                        {option.name}
                      </span>
                      {isActive ? (
                        <CheckIcon
                          className="size-3.5 shrink-0 text-foreground"
                          aria-hidden="true"
                        />
                      ) : null}
                    </MenuItem>
                  );
                })
              ) : branch.branchName ? (
                <MenuItem disabled>
                  <GitBranchIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {branch.branchName}
                  </span>
                  <CheckIcon className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                </MenuItem>
              ) : null}
            </div>
          </MenuGroup>

          {branch.branchName && onCopyBranchName ? (
            <>
              <MenuSeparator />
              <MenuItem data-branch-copy-name="true" onClick={onCopyBranchName}>
                <CopyIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{gt("Copy branch name")}</span>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    ) : null;

  // Chief Secretary workspace is intentionally NOT a project and disallows manual
  // workspace/session creation — only the machine indicator and a locked workspace pill render.
  if (isChiefWorkspace) {
    const chiefPillClass = isTopTray
      ? "inline-flex h-6 min-w-0 max-w-56 shrink cursor-default items-center gap-1.5 rounded-lg border border-border/55 bg-foreground/[0.04] px-2 text-xs font-medium text-foreground/82 dark:bg-white/[0.05] dark:text-foreground/80"
      : "inline-flex h-6 min-w-0 max-w-48 shrink cursor-default items-center gap-1 rounded-md px-1.5 text-xs font-normal text-foreground/78 dark:text-foreground/75";
    return (
      <div
        data-composer-location-bar="true"
        data-composer-location-variant={variant}
        data-composer-chief-mode="true"
        className={cn("flex min-w-0 shrink items-center gap-1", className)}
      >
        {hostMenuNode}
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-composer-chief-workspace-pill="true"
                aria-label={project.displayLabel}
                className={chiefPillClass}
              />
            }
          >
            {project.project !== null ? (
              <ProjectFavicon project={project.project} className="size-3.5 shrink-0" />
            ) : null}
            <span className="min-w-0 truncate">{project.displayLabel}</span>
            <LockIcon aria-hidden="true" className="size-3 shrink-0 opacity-65" />
          </TooltipTrigger>
          <TooltipPopup
            data-pmx-glass-zone="overlays"
            side="top"
            align="start"
            className="max-w-72"
          >
            <T>Chief Workspace keeps a single persistent session. Use Rotate to start fresh.</T>
          </TooltipPopup>
        </Tooltip>
      </div>
    );
  }

  return (
    <div
      data-composer-location-bar="true"
      data-composer-location-variant={variant}
      className={cn("flex min-w-0 shrink items-center gap-1", className)}
    >
      {hostMenuNode}
      {projectMenuNode}
      {workspaceMenuNode}
      {isTopTray ? branchMenuNode : null}
      {isTopTray && !branch?.visible && showNonGitBadge ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-composer-non-git-badge="true"
                disabled={!onInitializeGit || isInitializingGit}
                onClick={onInitializeGit}
                aria-label={
                  onInitializeGit ? orcaCopy.initializeGitAction : orcaCopy.nonGitFolderBadge
                }
                className={cn(
                  "inline-flex h-6 shrink-0 items-center gap-1 rounded-lg border border-border/55 bg-foreground/[0.03] px-2 text-[11px] font-medium text-muted-foreground transition-colors outline-none dark:bg-white/[0.04]",
                  onInitializeGit
                    ? "cursor-pointer hover:border-primary/45 hover:bg-primary/10 hover:text-primary"
                    : "cursor-default opacity-80",
                  isInitializingGit && "opacity-60",
                )}
              />
            }
          >
            <FolderIcon aria-hidden="true" className="size-3 shrink-0 opacity-75" />
            <span>{orcaCopy.nonGitFolderBadge}</span>
          </TooltipTrigger>
          <TooltipPopup
            data-pmx-glass-zone="overlays"
            side="top"
            align="start"
            className="max-w-72"
          >
            {onInitializeGit ? orcaCopy.initializeGitTooltip : orcaCopy.nonGitFolderTooltip}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

export const ComposerWorkspaceLocationBar = memo(function ComposerWorkspaceLocationBar(props: {
  readonly variant?: ComposerLocationBarVariant | undefined;
  readonly target?: ScopedThreadRef | DraftId | null | undefined;
  readonly className?: string | undefined;
}) {
  const variant = props.variant ?? "top-tray";
  const gt = useGT();
  const orcaCopy = useOrcaProjectsCopy();
  const m = useMessages();
  const navigate = useNavigate();
  const routeTarget = useThreadRouteTarget();
  const effectiveTarget =
    props.target !== undefined
      ? props.target === null
        ? null
        : typeof props.target === "string"
          ? { kind: "draft" as const, draftId: props.target }
          : { kind: "server" as const, threadRef: props.target }
      : routeTarget;
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const allProjects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject, startScratchThread } =
    useScratchProject();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);

  const routeDraftId = effectiveTarget?.kind === "draft" ? effectiveTarget.draftId : null;
  const routeThreadRef = effectiveTarget?.kind === "server" ? effectiveTarget.threadRef : null;
  const activeServerThread = useQuietThreadShell(routeThreadRef);
  const draftSession = useComposerDraftStore((store) =>
    routeDraftId !== null ? (store.draftThreadsByThreadKey[routeDraftId] ?? null) : null,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);

  const activeEnvironmentId: EnvironmentId | null =
    draftSession?.environmentId ??
    activeServerThread?.environmentId ??
    routeThreadRef?.environmentId ??
    primaryEnvironmentId ??
    environments[0]?.environmentId ??
    null;

  const activeProjectId: ProjectId | null =
    draftSession?.projectId ?? activeServerThread?.projectId ?? null;

  const activeProject =
    activeEnvironmentId !== null && activeProjectId !== null
      ? (allProjects.find(
          (project) =>
            project.environmentId === activeEnvironmentId && project.id === activeProjectId,
        ) ?? null)
      : null;

  const activeProjectRef =
    activeProject !== null ? scopeProjectRef(activeProject.environmentId, activeProject.id) : null;
  const projectWorkspaces = useProjectWorkspaces(activeProjectRef);
  const activeProjectWorkspaces = projectWorkspaces.filter((ws) => ws.archivedAt == null);

  const activeWorktreePath: string | null =
    draftSession?.worktreePath ?? activeServerThread?.worktreePath ?? null;

  const resolvedActiveWorkspaceId: WorkspaceId | null =
    activeProject !== null
      ? resolveWorkspaceIdForThread(
          {
            projectId: activeProject.id,
            workspaceId: draftSession?.workspaceId ?? activeServerThread?.workspaceId ?? null,
            worktreePath: activeWorktreePath,
          },
          activeProjectWorkspaces,
        )
      : null;

  const activeWorkspace =
    resolvedActiveWorkspaceId !== null
      ? (activeProjectWorkspaces.find((ws) => ws.id === resolvedActiveWorkspaceId) ?? null)
      : null;

  const activeEnvPresentation =
    activeEnvironmentId !== null
      ? (environments.find((env) => env.environmentId === activeEnvironmentId) ?? null)
      : null;
  const activeScratchRoot =
    activeEnvPresentation?.serverConfig?.scratchWorkspaceRoot ??
    scratchWorkspaceRootFor(activeEnvironmentId);
  const activeScratchRoots = activeEnvPresentation?.serverConfig?.scratchWorkspaceRoots;
  const activeProjectIsScratch =
    activeProject !== null &&
    isScratchProject(activeProject, activeScratchRoot, activeScratchRoots);
  const activeProjectIsChief = activeProject !== null && isChiefWorkspaceProject(activeProject);

  const branchCwd =
    activeWorkspace?.worktreePath ?? activeWorktreePath ?? activeProject?.workspaceRoot ?? null;
  const gitStatus = useAtomValue(
    activeEnvironmentId !== null && branchCwd !== null && !activeProjectIsScratch
      ? chatGitStatusAtom(
          vcsEnvironment.status({
            environmentId: activeEnvironmentId,
            input: { cwd: branchCwd },
          }),
        )
      : NO_CHAT_GIT_STATUS_ATOM,
  );
  const canWriteSourceControl = useEnvironmentScope(
    activeEnvironmentId,
    AuthSourceControlWriteScope,
  );
  const nonGitInitAction = useVcsInitAction({
    environmentId:
      activeEnvironmentId !== null && branchCwd !== null && !activeProjectIsScratch
        ? activeEnvironmentId
        : null,
    cwd:
      activeEnvironmentId !== null && branchCwd !== null && !activeProjectIsScratch
        ? branchCwd
        : null,
  });
  const showNonGitBadge =
    !activeProjectIsScratch &&
    !activeProjectIsChief &&
    activeProject !== null &&
    gitStatus !== null &&
    !gitStatus.isRepo;
  const branchListQuery = useEnvironmentQuery(
    branchMenuOpen && activeEnvironmentId !== null && branchCwd !== null && !activeProjectIsScratch
      ? vcsEnvironment.listRefs({
          environmentId: activeEnvironmentId,
          input: { cwd: branchCwd, query: "", limit: 24 },
        })
      : null,
  );

  const hostDisplay = resolveComposerHostDisplay({
    activeEnvironmentId,
    environments: environments.map((env) => ({
      environmentId: env.environmentId,
      savedLabel: env.label,
      runtimeLabel: env.serverConfig?.environment.label ?? null,
      isPrimary: env.environmentId === primaryEnvironmentId,
      connected: env.connection.phase === "connected",
      machine: resolveEnvironmentMachineKind(env.serverConfig ?? null),
      displayUrl: env.displayUrl,
      scratchWorkspaceRoot: env.serverConfig?.scratchWorkspaceRoot ?? null,
    })),
    fallbackLocalLabel: gt("This device"),
    resolveMessage: m,
  });

  const projectDisplay = resolveComposerProjectDisplay({
    activeProject,
    scratchWorkspaceRoot: activeScratchRoot,
    isScratch: activeProjectIsScratch,
    scratchLabel: orcaCopy.playgroundTitle,
  });

  const workspaceDisplay = resolveComposerWorkspaceDisplay({
    activeProject,
    activeWorkspace,
    activeWorktreePath,
    draftEnvMode: draftSession?.envMode ?? null,
    isDraft: routeDraftId !== null,
    scratchWorkspaceRoot: activeScratchRoot,
    isScratch: activeProjectIsScratch,
    labels: {
      primaryWorkspace: gt("Primary workspace"),
      newWorktree: gt("New worktree"),
    },
  });

  const activeBranchName =
    gitStatus?.refName ??
    activeWorkspace?.branch ??
    (routeDraftId !== null ? draftSession?.branch : activeServerThread?.branch) ??
    null;

  const branchDisplay = resolveComposerBranchChipDisplay({
    activeBranch: activeBranchName,
    envMode: workspaceDisplay.envMode,
    hasWorktreePath:
      (activeWorkspace?.worktreePath ?? activeWorktreePath) !== null &&
      (activeWorkspace?.worktreePath ?? activeWorktreePath ?? "").trim().length > 0,
    isHomeOrScratch: workspaceDisplay.isHomeOrScratch,
    isGitRepo: gitStatus?.isRepo === true,
  });

  const branchOptions: readonly ComposerBranchOption[] = (branchListQuery.data?.refs ?? []).map(
    (item) => ({
      name: item.name,
      current: item.current,
      isRemote: item.isRemote === true,
    }),
  );

  const nonArchivedProjects = allProjects
    .filter(
      (project) =>
        project.archivedAt == null &&
        !isChiefWorkspaceProject(project) &&
        !isScratchProject(project, scratchWorkspaceRootFor(project.environmentId)),
    )
    .toSorted((a, b) => a.title.localeCompare(b.title));

  const targetScratchEnvId = scratchEnvironmentId(activeEnvironmentId);
  const canPickLocalFolder =
    readLocalApi()?.dialogs.pickFolder !== undefined &&
    (activeEnvironmentId === null || activeEnvironmentId === primaryEnvironmentId);

  const switchToProject = (project: ComposerLocationProjectInput) => {
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    if (routeDraftId !== null && composerDraftHasUserContent(getComposerDraft(routeDraftId))) {
      const fullProject = allProjects.find(
        (candidate) =>
          candidate.environmentId === project.environmentId && candidate.id === project.id,
      );
      if (fullProject) {
        const logicalKey = deriveLogicalProjectKeyFromSettings(
          fullProject,
          projectGroupingSettings,
        );
        setLogicalProjectDraftThreadId(logicalKey, projectRef, routeDraftId, {
          workspaceId: primaryWorkspaceId(project.id),
          worktreePath: null,
          envMode: "local",
        });
        seedDraftModelSelection(routeDraftId, projectRef);
        return;
      }
    }
    void handleNewThread(projectRef, {
      workspaceId: primaryWorkspaceId(project.id),
      ephemeral: true,
    });
  };

  const handleSelectWorkspace = (targetWorkspace: ComposerLocationWorkspaceInput) => {
    const projectRef = scopeProjectRef(targetWorkspace.environmentId, targetWorkspace.projectId);
    if (routeDraftId !== null) {
      setDraftThreadContext(routeDraftId, {
        projectRef,
        workspaceId: targetWorkspace.id,
        worktreePath: targetWorkspace.worktreePath,
        branch: targetWorkspace.branch,
        envMode: targetWorkspace.worktreePath !== null ? "worktree" : "local",
      });
      return;
    }
    void handleNewThread(projectRef, {
      workspaceId: targetWorkspace.id,
      forceNew: true,
      ephemeral: true,
    });
  };

  const handleCreateWorkspace = () => {
    if (!activeProject || activeProjectIsChief || activeProjectIsScratch) return;
    requestOpenCreateWorkspace({
      projectKey: scopedProjectKey(scopeProjectRef(activeProject.environmentId, activeProject.id)),
    });
  };

  const handleSelectEnvironment = async (nextEnvironmentId: EnvironmentId) => {
    if (activeProject && !activeProjectIsScratch && !activeProjectIsChief) {
      const currentLogicalKey = deriveLogicalProjectKeyFromSettings(
        activeProject,
        projectGroupingSettings,
      );
      const twin = allProjects.find(
        (candidate) =>
          candidate.archivedAt == null &&
          !isChiefWorkspaceProject(candidate) &&
          candidate.environmentId === nextEnvironmentId &&
          deriveLogicalProjectKeyFromSettings(candidate, projectGroupingSettings) ===
            currentLogicalKey,
      );
      if (twin) {
        switchToProject(twin);
        return;
      }
    }

    if (scratchWorkspaceRootFor(nextEnvironmentId) !== null) {
      const scratchProject = await openScratchProject(nextEnvironmentId);
      if (scratchProject) {
        switchToProject(scratchProject);
        return;
      }
    }

    const firstProjectOnTarget = nonArchivedProjects.find(
      (candidate) => candidate.environmentId === nextEnvironmentId,
    );
    if (firstProjectOnTarget) {
      switchToProject(firstProjectOnTarget);
      return;
    }

    openCommandPalette({ open: "add-project" });
  };

  const handleSelectScratch = async () => {
    if (targetScratchEnvId === null) return;
    if (routeDraftId !== null && composerDraftHasUserContent(getComposerDraft(routeDraftId))) {
      const scratchProject = await openScratchProject(targetScratchEnvId);
      if (scratchProject) {
        switchToProject(scratchProject);
      }
      return;
    }
    await startScratchThread(targetScratchEnvId);
  };

  const handleSelectBranch = async (branchName: string) => {
    if (routeDraftId !== null && workspaceDisplay.envMode === "worktree" && !branchCwd) {
      setDraftThreadContext(routeDraftId, { branch: branchName });
      return;
    }
    if (!activeEnvironmentId || !branchCwd || !canWriteSourceControl) return;
    const result = await switchRef({
      environmentId: activeEnvironmentId,
      input: { cwd: branchCwd, refName: branchName },
    });
    if (result._tag === "Success") {
      if (routeDraftId !== null) {
        setDraftThreadContext(routeDraftId, { branch: result.value.refName ?? branchName });
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Switch branch"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    }
  };

  const handleCopyBranchName = () => {
    if (!branchDisplay.branchName) return;
    void writeTextToClipboard(branchDisplay.branchName, {
      target: "branch name",
      unavailableMessage: msg("Clipboard API is unavailable while copying branch name."),
      failureMessage: msg("Failed to copy branch name to the clipboard."),
    }).then(
      () => {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt("Copied"),
            description: branchDisplay.branchName ?? undefined,
          }),
        );
      },
      () => undefined,
    );
  };

  const handlePickLocalFolder = async () => {
    const api = readLocalApi();
    const targetEnvId = primaryEnvironmentId ?? activeEnvironmentId;
    if (!api?.dialogs.pickFolder || !targetEnvId || isPickingFolder) {
      openCommandPalette({ open: "add-project" });
      return;
    }
    setIsPickingFolder(true);
    let pickedPath: string | null = null;
    try {
      const initialPath =
        workspaceDisplay.fullPath && workspaceDisplay.fullPath !== "~"
          ? workspaceDisplay.fullPath
          : undefined;
      pickedPath = await api.dialogs.pickFolder(initialPath ? { initialPath } : undefined);
    } catch {
      setIsPickingFolder(false);
      return;
    }
    setIsPickingFolder(false);
    if (!pickedPath) return;

    const existing = findProjectByPath(
      allProjects.filter((candidate) => candidate.environmentId === targetEnvId),
      pickedPath,
    );
    if (existing) {
      // Re-picking an archived local project unarchives it automatically.
      if (existing.archivedAt != null) {
        await updateProject({
          environmentId: existing.environmentId,
          input: { projectId: existing.id, archived: false },
        });
      }
      switchToProject(existing);
      return;
    }

    if (!readEnvironmentScope(targetEnvId, AuthOrchestrationOperateScope)) {
      openCommandPalette({ open: "add-project" });
      return;
    }

    const projectId = newProjectId();
    const createResult = await createProject({
      environmentId: targetEnvId,
      input: {
        projectId,
        title: inferProjectTitleFromPath(pickedPath),
        workspaceRoot: pickedPath,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
      },
    });
    if (createResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(createResult)) {
        const error = squashAtomCommandFailure(createResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Failed to add project"),
            description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
          }),
        );
      }
      return;
    }

    await settlePromise(() =>
      handleNewThread(scopeProjectRef(targetEnvId, projectId), {
        workspaceId: primaryWorkspaceId(projectId),
        ephemeral: true,
      }),
    );
  };

  const handleCopyWorkspacePath = () => {
    if (!workspaceDisplay.fullPath || workspaceDisplay.fullPath === "~") return;
    void writeTextToClipboard(workspaceDisplay.fullPath, {
      target: "workspace path",
      unavailableMessage: msg("Clipboard API is unavailable while copying workspace path."),
      failureMessage: msg("Failed to copy workspace path to the clipboard."),
    }).then(
      () => {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt("Copied"),
            description: workspaceDisplay.fullPath,
          }),
        );
      },
      () => undefined,
    );
  };

  return (
    <ComposerWorkspaceLocationBarView
      variant={variant}
      host={hostDisplay}
      project={projectDisplay}
      workspace={workspaceDisplay}
      workspaces={activeProjectWorkspaces}
      canCreateWorkspace={!activeProjectIsChief && !activeProjectIsScratch}
      isChiefWorkspace={activeProjectIsChief}
      branch={branchDisplay}
      branchOptions={branchOptions}
      isLoadingBranches={branchMenuOpen && branchListQuery.isPending && !branchListQuery.data}
      canSwitchBranch={canWriteSourceControl}
      showNonGitBadge={showNonGitBadge}
      isInitializingGit={nonGitInitAction.isPending}
      onInitializeGit={
        showNonGitBadge &&
        canWriteSourceControl &&
        activeEnvironmentId !== null &&
        branchCwd !== null
          ? () => {
              void nonGitInitAction.run();
            }
          : undefined
      }
      projects={nonArchivedProjects}
      scratchAvailable={targetScratchEnvId !== null}
      canPickLocalFolder={canPickLocalFolder}
      isPickingFolder={isPickingFolder}
      className={props.className}
      onSelectEnvironment={(nextEnvId) => {
        void handleSelectEnvironment(nextEnvId);
      }}
      onManageEnvironments={() => {
        void navigate({ to: "/settings/connections" });
      }}
      onSelectProject={switchToProject}
      onSelectScratch={() => {
        void handleSelectScratch();
      }}
      onSelectWorkspace={handleSelectWorkspace}
      onCreateWorkspace={handleCreateWorkspace}
      onBranchMenuOpenChange={setBranchMenuOpen}
      onSelectBranch={(branchName) => {
        void handleSelectBranch(branchName);
      }}
      onCopyBranchName={branchDisplay.branchName ? handleCopyBranchName : undefined}
      onPickLocalFolder={() => {
        void handlePickLocalFolder();
      }}
      onOpenAddProject={() => openCommandPalette({ open: "add-project" })}
      onCopyWorkspacePath={handleCopyWorkspacePath}
    />
  );
});
