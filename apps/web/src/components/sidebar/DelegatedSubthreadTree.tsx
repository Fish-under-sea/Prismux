import { scopeThreadRef, scopedThreadKey } from "@prismux/client-runtime/environment";
import { threadRuntimeCanArchive } from "@prismux/client-runtime/state/models";
import {
  ProviderDriverKind,
  type ContextMenuSource,
  type ScopedThreadRef,
} from "@prismux/core-contracts";
import { useGT, T } from "gt-react";
import {
  ArchiveIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  Trash2Icon,
  UserRoundIcon,
} from "lucide-react";
import {
  memo,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { threadPrefetchHandlers } from "../../state/threads.js";
import {
  acpBrandKeyToAgentBrandId,
  inferAgentBrandFromModel,
  resolveAcpAgentBrandKey,
  resolveAgentBrandId,
  type AgentBrandId,
} from "../../prismux/agentBrand";
import type { SidebarThreadSummary } from "../../types";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  hasUnseenCompletion,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { SidebarProviderEntry } from "./SidebarThreadRow";
import {
  buildDelegatedTreeConnectorGeometry,
  buildDelegatedTreeMaskDataUri,
  computeSyncedAnimationDelaySec,
  DELEGATED_CHILD_PHASE_STAGGER_SEC,
  DELEGATED_TREE_FLOW_PERIOD_SEC,
  DELEGATED_TREE_RAIL_WIDTH_PX,
  isDelegatedChildThreadActive,
  SIDEBAR_LOGO_BREATHE_PERIOD_SEC,
  SIDEBAR_RGB_BORDER_PERIOD_SEC,
  type DelegatedTreeConnectorGeometry,
} from "./delegatedThreadTree.logic";
import { resolveAgentRuntimeLamp } from "./sidebarMicroIndicators";
import { resolveSidebarModelShortName } from "./sidebarWorkspaceGrouping";

export interface DelegatedSubthreadTreeProps {
  readonly parentKey: string;
  readonly childThreads: readonly SidebarThreadSummary[];
  readonly activeThreadKey: string | null;
  readonly inWorkspaceCard?: boolean | undefined;
  readonly indentClassName?: string | undefined;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly localLastVisitedAtById?: Readonly<Record<string, string | undefined>> | undefined;
  readonly canOperateEnvironment?: boolean | undefined;
  readonly onSelectChild: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onActivateChild: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenuChild: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onArchiveChild?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly onDeleteChild?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

function readAnimationClockMs(): number {
  return typeof performance !== "undefined" ? performance.now() : 0;
}

function createSyncedActivePhaseStyle(nowMs: number, staggerOffsetSec: number): CSSProperties {
  return {
    "--pmx-rgb-phase-delay": computeSyncedAnimationDelaySec(
      nowMs,
      SIDEBAR_RGB_BORDER_PERIOD_SEC,
      staggerOffsetSec,
    ),
    "--pmx-logo-phase-delay": computeSyncedAnimationDelaySec(
      nowMs,
      SIDEBAR_LOGO_BREATHE_PERIOD_SEC,
      staggerOffsetSec,
    ),
  } as CSSProperties;
}

function createSyncedTreePhaseStyle(nowMs: number): CSSProperties {
  return {
    "--pmx-tree-phase-delay": computeSyncedAnimationDelaySec(
      nowMs,
      DELEGATED_TREE_FLOW_PERIOD_SEC,
      0,
    ),
  } as CSSProperties;
}

/**
 * Latches a clock-aligned CSS variable style object once per active cycle so concurrent active
 * rows and trees share a unified wave front without restarting animations on React re-renders.
 */
export function useSyncedActivePhaseStyle(
  active: boolean,
  staggerOffsetSec = 0,
): CSSProperties | undefined {
  const [latched, setLatched] = useState<{
    readonly active: boolean;
    readonly staggerOffsetSec: number;
    readonly style: CSSProperties | undefined;
  }>(() =>
    active
      ? {
          active: true,
          staggerOffsetSec,
          style: createSyncedActivePhaseStyle(readAnimationClockMs(), staggerOffsetSec),
        }
      : { active: false, staggerOffsetSec, style: undefined },
  );

  if (latched.active !== active || (active && latched.staggerOffsetSec !== staggerOffsetSec)) {
    const next = active
      ? {
          active: true,
          staggerOffsetSec,
          style: createSyncedActivePhaseStyle(readAnimationClockMs(), staggerOffsetSec),
        }
      : { active: false, staggerOffsetSec, style: undefined };
    setLatched(next);
    return next.style;
  }

  return latched.style;
}

function useSyncedTreeBeamPhaseStyle(active: boolean): CSSProperties | undefined {
  const [latched, setLatched] = useState<{
    readonly active: boolean;
    readonly style: CSSProperties | undefined;
  }>(() =>
    active
      ? { active: true, style: createSyncedTreePhaseStyle(readAnimationClockMs()) }
      : { active: false, style: undefined },
  );

  if (latched.active !== active) {
    const next = active
      ? { active: true, style: createSyncedTreePhaseStyle(readAnimationClockMs()) }
      : { active: false, style: undefined };
    setLatched(next);
    return next.style;
  }

  return latched.style;
}

/**
 * Single continuous file-tree connector rail shared across all delegated children under a parent.
 * Static grey geometry renders in one SVG; active RGB energy conduction mounts at most ONE
 * GPU-composited transform-only ribbon clipped by a seamless tree mask (O(1) layers per tree).
 */
const DelegatedTreeConnectorRail = memo(function DelegatedTreeConnectorRail(props: {
  readonly geometry: DelegatedTreeConnectorGeometry;
}) {
  const { geometry } = props;
  const hasActiveRgb = geometry.activeCombinedPath !== null;
  const beamPhaseStyle = useSyncedTreeBeamPhaseStyle(hasActiveRgb);

  const maskImage =
    geometry.activeCombinedPath !== null
      ? buildDelegatedTreeMaskDataUri(geometry.activeCombinedPath, geometry.totalHeight)
      : null;

  const maskLayerStyle: CSSProperties | undefined =
    maskImage === null
      ? undefined
      : {
          height: `${geometry.totalHeight}px`,
          WebkitMaskImage: maskImage,
          maskImage,
        };

  return (
    <div
      aria-hidden
      data-testid="delegated-tree-connector-rail"
      data-rgb-active={hasActiveRgb ? "1" : "0"}
      style={{ height: `${geometry.totalHeight}px` }}
      className="pointer-events-none absolute top-0 start-0 w-5 select-none"
    >
      <svg
        aria-hidden
        viewBox={`0 0 ${DELEGATED_TREE_RAIL_WIDTH_PX} ${geometry.totalHeight}`}
        width={DELEGATED_TREE_RAIL_WIDTH_PX}
        height={geometry.totalHeight}
        fill="none"
        data-connector-part="rail-static"
        className="block h-full w-5 overflow-visible"
      >
        {geometry.staticTrunkPath !== null ? (
          <path
            d={geometry.staticTrunkPath}
            data-connector-part="trunk-static"
            stroke="currentColor"
            strokeWidth="1.25"
            className="text-sidebar-border/70"
          />
        ) : null}
        {geometry.staticBranchPaths.map((d) => (
          <path
            key={d}
            d={d}
            data-connector-part="branch-static"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            className="text-sidebar-border/70"
          />
        ))}
      </svg>

      {hasActiveRgb && maskLayerStyle !== undefined ? (
        <div
          data-pmx-tree-rgb-layer="1"
          data-connector-part="tree-rgb-conductor"
          style={maskLayerStyle}
        >
          <div data-connector-part="tree-rgb-base" data-pmx-tree-rgb-base="1" />
          <div
            data-connector-part="tree-rgb-beam"
            data-pmx-tree-rgb-beam="1"
            style={beamPhaseStyle}
          />
        </div>
      ) : null}
    </div>
  );
});

function DelegatedChildStatusIcon(props: {
  readonly status: ReturnType<typeof resolveSidebarRowStatus>;
  readonly isUnread: boolean;
  readonly hasRun: boolean;
}) {
  const { status, isUnread, hasRun } = props;
  if (status === "working" || status === "preparing") {
    // 运行态已由紧随其后的品牌 Logo 呼吸态与行流光边框表达，不再重复渲染行首橙色转圈
    return null;
  }
  if (status === "approval") {
    return (
      <ShieldQuestionIcon
        aria-hidden
        data-delegated-status="approval"
        className="size-3 shrink-0 text-warning"
      />
    );
  }
  if (status === "input") {
    return (
      <MessageCircleQuestionIcon
        aria-hidden
        data-delegated-status="input"
        className="size-3 shrink-0 text-info"
      />
    );
  }
  if (status === "request") {
    return (
      <UserRoundIcon
        aria-hidden
        data-delegated-status="request"
        className="size-3 shrink-0 text-guest-foreground"
      />
    );
  }
  if (status === "failed" || status === "limited") {
    return (
      <CircleAlertIcon
        aria-hidden
        data-delegated-status="failed"
        className="size-3 shrink-0 text-error"
      />
    );
  }
  if (!hasRun) {
    // 尚未运行的子代理会话展示静态品牌 Logo，不提前展示完成对勾
    return null;
  }
  return (
    <CircleCheckIcon
      aria-hidden
      data-delegated-status={isUnread ? "unread" : "done"}
      className={cn("size-3 shrink-0", isUnread ? "text-success" : "text-success/80")}
    />
  );
}

const GENERIC_ACP_IDENTIFIER_RE = /^(?:acp[-_]?registry|acp)$/i;

export interface DelegatedChildProviderPresentation {
  readonly brandId: AgentBrandId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly instanceId: string;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly acpCommandPath?: string | undefined;
  readonly model?: string | undefined;
}

export function resolveDelegatedChildProviderPresentation(input: {
  readonly providerEntry: SidebarProviderEntry | null;
  readonly modelInstanceId: string;
  readonly runtimeProviderName?: string | null | undefined;
  readonly modelSlug?: string | null | undefined;
  readonly selectedModelName?: string | null | undefined;
}): DelegatedChildProviderPresentation {
  const { providerEntry, modelInstanceId, runtimeProviderName, modelSlug, selectedModelName } =
    input;
  const trimmedInstanceId = modelInstanceId.trim();
  const trimmedRuntimeName = runtimeProviderName?.trim() || "";
  const trimmedModelSlug = modelSlug?.trim() || "";
  const trimmedSelectedModelName = selectedModelName?.trim() || "";
  const slugBrand = inferAgentBrandFromModel(trimmedModelSlug);
  const selectedNameBrand =
    slugBrand !== null ? null : inferAgentBrandFromModel(trimmedSelectedModelName);
  const inferredModelBrand = slugBrand ?? selectedNameBrand;
  const modelForInference =
    (slugBrand !== null
      ? trimmedModelSlug
      : selectedNameBrand !== null
        ? trimmedSelectedModelName
        : trimmedModelSlug || trimmedSelectedModelName) || undefined;

  const driverKind =
    providerEntry?.driverKind ??
    (/^acp[-_]?registry/i.test(trimmedInstanceId) || trimmedInstanceId.length === 0
      ? ProviderDriverKind.make("acpRegistry")
      : ProviderDriverKind.make(trimmedInstanceId));

  const displayName =
    providerEntry?.displayName?.trim() ||
    trimmedRuntimeName ||
    (!GENERIC_ACP_IDENTIFIER_RE.test(trimmedInstanceId) ? trimmedInstanceId : "");

  const directDriverBrand = providerEntry
    ? resolveAgentBrandId(providerEntry.driverKind)
    : "custom";
  const acpBrandKey = resolveAcpAgentBrandKey({
    agentId: providerEntry?.acpRegistryAgentId,
    commandPath: providerEntry?.acpCommandPath,
    instanceId: providerEntry?.instanceId ?? trimmedInstanceId,
    displayName: providerEntry?.displayName ?? trimmedRuntimeName,
  });
  const directInstanceBrand = resolveAgentBrandId(trimmedInstanceId);

  let brandId: AgentBrandId;
  if (directDriverBrand !== "acp" && directDriverBrand !== "custom") {
    brandId = directDriverBrand;
  } else if (acpBrandKey !== null) {
    brandId = acpBrandKeyToAgentBrandId(acpBrandKey);
  } else if (directInstanceBrand !== "acp" && directInstanceBrand !== "custom") {
    brandId = directInstanceBrand;
  } else if (inferredModelBrand !== null) {
    brandId = inferredModelBrand;
  } else if (driverKind === "acpRegistry" || driverKind === "acp") {
    brandId = "acp";
  } else {
    brandId = "custom";
  }

  return {
    brandId,
    driverKind,
    displayName,
    instanceId: providerEntry?.instanceId ?? trimmedInstanceId,
    accentColor: providerEntry?.accentColor,
    acpRegistryAgentId: providerEntry?.acpRegistryAgentId,
    acpRegistryIconUrl: providerEntry?.acpRegistryIconUrl,
    acpCommandPath: providerEntry?.acpCommandPath,
    model: modelForInference,
  };
}

const QUICK_ACTION_BUTTON_CLASS_NAME =
  "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded bg-transparent text-muted-foreground transition-colors hover:bg-sidebar-foreground/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

interface DelegatedChildRowProps {
  readonly parentKey: string;
  readonly child: SidebarThreadSummary;
  readonly index: number;
  readonly connectorKind: "middle" | "last";
  readonly isChildActive: boolean;
  readonly conductTrunkBelow: boolean;
  readonly isRouteActive: boolean;
  readonly localLastVisitedAt: string | undefined;
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  readonly canOperateEnvironment: boolean;
  readonly onSelectChild: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  readonly onActivateChild: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenuChild: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  readonly onArchiveChild?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly onDeleteChild?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

const DelegatedChildRow = memo(function DelegatedChildRow(props: DelegatedChildRowProps) {
  const gt = useGT();
  const {
    parentKey,
    child,
    index,
    connectorKind,
    isChildActive,
    conductTrunkBelow,
    isRouteActive,
    localLastVisitedAt,
    providerEntryByInstanceId,
    canOperateEnvironment,
    onSelectChild,
    onActivateChild,
    onContextMenuChild,
    onArchiveChild,
    onDeleteChild,
  } = props;

  const childRef = scopeThreadRef(child.environmentId, child.id);
  const childKey = scopedThreadKey(childRef);
  const lastVisitedAt = resolveThreadLastVisitedAt(child.lastVisitedAt, localLastVisitedAt);
  const status = resolveSidebarRowStatus({ ...child, lastVisitedAt });
  const agentLamp = resolveAgentRuntimeLamp(status);
  const isUnread = status === "ready" && hasUnseenCompletion({ ...child, lastVisitedAt });
  const modelInstanceId = child.runtime?.providerInstanceId ?? child.modelSelection.instanceId;
  const providerEntry = providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === child.modelSelection.model,
  );
  const modelLabel = resolveSidebarModelShortName({
    modelSlug: child.modelSelection.model,
    selectedModel,
    driverKind: providerEntry?.driverKind,
  });
  const providerPresentation = resolveDelegatedChildProviderPresentation({
    providerEntry,
    modelInstanceId,
    runtimeProviderName: child.runtime?.providerName,
    modelSlug: child.modelSelection.model,
    selectedModelName: selectedModel?.name,
  });

  // Gentle downward cascade offset so sibling borders flow in one coherent wave from parent -> trunk -> children.
  const activePhaseStyle = useSyncedActivePhaseStyle(
    isChildActive,
    (index + 1) * DELEGATED_CHILD_PHASE_STAGGER_SEC,
  );

  const canArchive =
    canOperateEnvironment && onArchiveChild !== undefined && threadRuntimeCanArchive(child.runtime);
  const canDelete = canOperateEnvironment && onDeleteChild !== undefined;
  const hasHoverActions = canArchive || canDelete;

  const handleRowClick = (event: ReactMouseEvent) => {
    event.stopPropagation();
    onSelectChild(event, childRef);
  };
  const handleRowKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    onActivateChild(childRef);
  };
  const handleRowContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onContextMenuChild(
      childRef,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };
  const handleActionPointerDown = (event: ReactPointerEvent) => {
    event.stopPropagation();
  };

  const hasRun = child.latestRun !== null;
  const isWorkingStatus = status === "working" || status === "preparing";
  const isAlertStatus =
    status === "approval" ||
    status === "input" ||
    status === "request" ||
    status === "failed" ||
    status === "limited";
  const showLeadingBrandLogo = isWorkingStatus || (!isAlertStatus && !hasRun);

  return (
    <li data-delegated-child-item={childKey} className="flex h-7 min-w-0 list-none items-center">
      {/* Geometry spacer aligned 1:1 with the unified DelegatedTreeConnectorRail */}
      <span
        aria-hidden
        data-testid="delegated-tree-connector"
        data-connector-kind={connectorKind}
        data-rgb-active={isChildActive ? "1" : "0"}
        data-rgb-trunk-active={conductTrunkBelow ? "1" : "0"}
        className="h-7 w-5 shrink-0"
      />
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={childKey}
        data-sidebar-parent={parentKey}
        data-delegated-child-row={childKey}
        data-sidebar-agent-active={isChildActive ? "1" : "0"}
        data-agent-lamp={agentLamp.state}
        data-testid="delegated-child-row"
        aria-current={isRouteActive ? "page" : undefined}
        aria-label={child.title}
        style={activePhaseStyle}
        {...threadPrefetchHandlers(child.environmentId, child.id)}
        onClick={handleRowClick}
        onKeyDown={handleRowKeyDown}
        onContextMenu={handleRowContextMenu}
        className={cn(
          "group/delegated-row relative flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 overflow-hidden rounded-md px-1.5 text-left text-xs outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isRouteActive
            ? "bg-sidebar-row-active/85 text-sidebar-foreground"
            : "text-sidebar-foreground/82 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        {showLeadingBrandLogo ? (
          <span
            aria-hidden
            data-agent-brand={providerPresentation.brandId}
            data-agent-logo-breathing={isChildActive ? "1" : "0"}
            className="inline-flex size-4 shrink-0 items-center justify-center"
          >
            <ProviderInstanceIcon
              driverKind={providerPresentation.driverKind}
              displayName={providerPresentation.displayName}
              instanceId={providerPresentation.instanceId}
              accentColor={providerPresentation.accentColor}
              acpRegistryAgentId={providerPresentation.acpRegistryAgentId}
              acpRegistryIconUrl={providerPresentation.acpRegistryIconUrl}
              acpCommandPath={providerPresentation.acpCommandPath}
              model={providerPresentation.model}
              size="compact"
              iconClassName="size-3.5 opacity-92 text-sidebar-foreground/90"
            />
          </span>
        ) : (
          <span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center">
            <DelegatedChildStatusIcon status={status} isUnread={isUnread} hasRun={hasRun} />
          </span>
        )}
        <span
          data-testid="delegated-child-title"
          className={cn(
            "min-w-0 flex-1 truncate text-xs leading-none",
            isRouteActive || isUnread || isChildActive
              ? "font-medium text-sidebar-foreground"
              : "font-normal text-sidebar-foreground/80 group-hover/delegated-row:text-sidebar-foreground",
          )}
          dir={textDirection(child.title)}
        >
          {child.title}
        </span>
        <span className="relative ml-auto flex h-4 shrink-0 items-center justify-end gap-1">
          {modelLabel ? (
            <span
              data-testid="delegated-child-model"
              className={cn(
                "max-w-16 truncate font-mono text-3xs leading-none text-sidebar-muted-foreground/75 transition-opacity",
                hasHoverActions &&
                  "group-hover/delegated-row:pointer-events-none group-hover/delegated-row:absolute group-hover/delegated-row:right-0 group-hover/delegated-row:opacity-0 group-focus-within/delegated-row:pointer-events-none group-focus-within/delegated-row:absolute group-focus-within/delegated-row:right-0 group-focus-within/delegated-row:opacity-0",
              )}
            >
              {modelLabel}
            </span>
          ) : null}
          {hasHoverActions ? (
            <span
              data-testid="delegated-child-hover-actions"
              className="pointer-events-none absolute inset-y-0 right-0 inline-flex items-center gap-0.5 opacity-0 transition-opacity group-hover/delegated-row:pointer-events-auto group-hover/delegated-row:static group-hover/delegated-row:opacity-100 group-focus-within/delegated-row:pointer-events-auto group-focus-within/delegated-row:static group-focus-within/delegated-row:opacity-100"
            >
              {canArchive ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-testid="delegated-child-archive-action"
                        aria-label={gt("Archive thread")}
                        onPointerDown={handleActionPointerDown}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onArchiveChild?.(childRef);
                        }}
                        className={QUICK_ACTION_BUTTON_CLASS_NAME}
                      />
                    }
                  >
                    <ArchiveIcon className="size-3" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    <T>Archive thread</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}
              {canDelete ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-testid="delegated-child-delete-action"
                        aria-label={gt("Delete", { $context: "verb, delete the thread" })}
                        onPointerDown={handleActionPointerDown}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onDeleteChild?.(childRef);
                        }}
                        className={cn(
                          QUICK_ACTION_BUTTON_CLASS_NAME,
                          "hover:bg-destructive/12 hover:text-destructive",
                        )}
                      />
                    }
                  >
                    <Trash2Icon className="size-3" />
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    <T context="verb, delete the thread">Delete</T>
                  </TooltipPopup>
                </Tooltip>
              ) : null}
            </span>
          ) : null}
        </span>
      </div>
    </li>
  );
});

export const DelegatedSubthreadTree = memo(function DelegatedSubthreadTree(
  props: DelegatedSubthreadTreeProps,
) {
  const gt = useGT();
  const {
    parentKey,
    childThreads,
    activeThreadKey,
    inWorkspaceCard = false,
    indentClassName,
    providerEntryByInstanceId,
    localLastVisitedAtById,
    canOperateEnvironment = true,
    onSelectChild,
    onActivateChild,
    onContextMenuChild,
    onArchiveChild,
    onDeleteChild,
  } = props;

  if (childThreads.length === 0) return null;

  const activeFlags = childThreads.map((child) => {
    const childKey = scopedThreadKey(scopeThreadRef(child.environmentId, child.id));
    return isDelegatedChildThreadActive(child, localLastVisitedAtById?.[childKey]);
  });
  const geometry = buildDelegatedTreeConnectorGeometry(activeFlags);

  return (
    <div className={cn(indentClassName ?? (inWorkspaceCard ? "pl-3.5 pr-0.5" : "pl-2 pr-0.5"))}>
      <div className="relative">
        <DelegatedTreeConnectorRail geometry={geometry} />
        <ul
          role="group"
          aria-label={gt("Delegated agent threads")}
          data-testid="delegated-subthread-tree"
          data-delegated-subthread-tree={parentKey}
          className="flex flex-col"
        >
          {childThreads.map((child, index) => {
            const childKey = scopedThreadKey(scopeThreadRef(child.environmentId, child.id));
            const rowMeta = geometry.rows[index]!;
            return (
              <DelegatedChildRow
                key={childKey}
                parentKey={parentKey}
                child={child}
                index={index}
                connectorKind={rowMeta.kind}
                isChildActive={rowMeta.isChildActive}
                conductTrunkBelow={rowMeta.conductTrunkBelow}
                isRouteActive={activeThreadKey === childKey}
                localLastVisitedAt={localLastVisitedAtById?.[childKey]}
                providerEntryByInstanceId={providerEntryByInstanceId}
                canOperateEnvironment={canOperateEnvironment}
                onSelectChild={onSelectChild}
                onActivateChild={onActivateChild}
                onContextMenuChild={onContextMenuChild}
                onArchiveChild={onArchiveChild}
                onDeleteChild={onDeleteChild}
              />
            );
          })}
        </ul>
      </div>
    </div>
  );
});
