import { useAtomValue } from "@effect/atom-react";
import { useLocation } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  BanIcon,
  CheckCircle2Icon,
  MailIcon,
  MoonStarIcon,
  RefreshCwIcon,
  SearchCheckIcon,
  XIcon,
} from "lucide-react";
import { SettingsPageContainer, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  PrismuxStageFrame,
  useWorkspaceTopbarPortal,
} from "../../components/workspace/WorkspaceTopbarPortalContext";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { isChiefWorkspaceProject } from "../../components/sidebar/sidebarWorkspaceGrouping";
import { primaryServerProvidersAtom } from "../../state/server";
import { prismuxDaemonClient } from "../daemonClient";
import { useSubscriptionWaiverState } from "../SubscriptionRiskWaiverSection";
import { PMX_ACCENT_BADGE_STYLE } from "./PrismuxOvernightFactorySection";
import {
  useOvernightFactoryModel,
  type OvernightFactoryShellProps,
  type PrismuxOvernightFactorySettingsPageProps,
  type OvernightWorkspaceViewMode,
} from "./PrismuxOvernightFactoryModel";
import {
  useOptionalPrismuxConnection,
  useOptionalPrismuxChiefSlot,
} from "../PrismuxRuntimeProvider";
import { OvernightSummary } from "./PrismuxOvernightFactorySummary";
import { OvernightTasks } from "./PrismuxOvernightFactoryTasks";
import { OvernightStrategy } from "./PrismuxOvernightFactoryStrategy";
import { OvernightHistory } from "./PrismuxOvernightFactoryHistory";
import { OvernightEmail } from "./PrismuxOvernightFactoryEmail";
import { OvernightMail } from "./PrismuxOvernightFactoryMail";

export type {
  OvernightWorkspaceViewMode,
  PrismuxOvernightFactorySettingsPageProps,
} from "./PrismuxOvernightFactoryModel";
function defaultOpenExternalUrl(url: string): void {
  if (typeof window === "undefined") return;
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
    // 受限环境无法打开外部窗口时，保留当前页面。
  }
}

function PrismuxOvernightFactoryShell(props: OvernightFactoryShellProps) {
  const topbarPortal = useWorkspaceTopbarPortal();
  const model = useOvernightFactoryModel(props);
  const {
    copy,
    workspaceViewMode,
    handleSelectWorkspaceViewMode,
    draft,
    chiefEnabled,
    navigate,
    errorMsg,
    statusMsg,
    standalone,
    lockedViewMode,
    daemonReady,
    detectingEnv,
    loadAll,
    loading,
    navigateToMainApp,
  } = model.shell;
  const workspaceModeSwitcher = (
    <div
      data-testid="overnight-workspace-mode-switcher"
      className="inline-flex items-center rounded-xl border border-border/70 bg-background/55 p-0.5 backdrop-blur-md"
      role="tablist"
      aria-label={copy.workspaceSwitch}
    >
      <button
        type="button"
        role="tab"
        aria-selected={workspaceViewMode === "email"}
        data-testid="workspace-tab-email"
        onClick={() => handleSelectWorkspaceViewMode("email")}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-[background-color,color,box-shadow] duration-150",
          workspaceViewMode === "email"
            ? "bg-primary/16 text-foreground inset-shadow-2xs inset-shadow-white/12 ring-1 ring-primary/35"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <MailIcon className="size-3.5 text-info" aria-hidden="true" />
        <span>{copy.emailManagement}</span>
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            draft.emailEnabled ? "bg-success" : "bg-muted-foreground/35",
          )}
        />
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={workspaceViewMode === "factory"}
        data-testid="workspace-tab-factory"
        onClick={() => handleSelectWorkspaceViewMode("factory")}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-[background-color,color,box-shadow] duration-150",
          workspaceViewMode === "factory"
            ? "bg-primary/16 text-foreground inset-shadow-2xs inset-shadow-white/12 ring-1 ring-primary/35"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <MoonStarIcon className="size-3.5 text-primary" aria-hidden="true" />
        <span>{copy.factory}</span>
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            draft.enabled ? "bg-primary" : "bg-muted-foreground/35",
          )}
        />
      </button>
    </div>
  );

  const alertBanners = (
    <>
      {!chiefEnabled ? (
        <div
          role="status"
          data-testid="overnight-chief-disabled-banner"
          data-pmx-work-panel-card="1"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/45 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
        >
          <span className="inline-flex min-w-0 items-center gap-2 font-medium">
            <BanIcon className="size-4 shrink-0" />
            <span>
              {workspaceViewMode === "email" ? copy.emailChiefDisabled : copy.factoryChiefDisabled}
            </span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="destructive-outline"
            onClick={() => void navigate({ to: "/settings/memory" })}
          >
            {copy.openChiefSettings}
          </Button>
        </div>
      ) : null}
      {errorMsg ? (
        <div
          role="alert"
          data-pmx-work-panel-card="1"
          className="flex items-center gap-2 rounded-xl border border-destructive/45 bg-destructive/12 px-3.5 py-2.5 text-xs text-destructive"
        >
          <AlertTriangleIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{errorMsg}</span>
        </div>
      ) : null}

      {statusMsg ? (
        <div
          role="status"
          aria-live="polite"
          data-pmx-work-panel-card="1"
          className="flex items-center gap-2 rounded-xl border border-success/35 bg-success/10 px-3.5 py-2.5 text-xs text-foreground"
        >
          <CheckCircle2Icon className="size-4 shrink-0 text-success-foreground" />
          <span className="min-w-0 flex-1">{statusMsg}</span>
        </div>
      ) : null}
    </>
  );

  const isEmail = workspaceViewMode === "email";
  const content = (
    <div
      {...(!standalone
        ? { id: "prismux-overnight-factory", "data-pmx-overnight-settings-page": "" }
        : {})}
      data-testid={isEmail ? "prismux-email-panel" : "prismux-factory-panel"}
      className={
        !standalone && isEmail ? "space-y-4 px-4 py-4" : "flex w-full min-w-0 flex-col gap-4"
      }
    >
      {alertBanners}
      {isEmail ? (
        <OvernightEmail {...model.email}>
          <OvernightMail {...model.mail} gmail={model.gmail} agent={model.agent} />
        </OvernightEmail>
      ) : (
        <>
          <OvernightSummary {...model.summary} />
          <div
            data-testid="overnight-workbench-grid"
            className="grid w-full min-w-0 grid-cols-1 items-stretch gap-4 xl:grid-cols-12"
          >
            <div className="flex min-w-0 flex-col xl:col-span-7">
              <OvernightTasks {...model.tasks} />
            </div>
            <div className="flex min-w-0 flex-col xl:col-span-5">
              <OvernightHistory {...model.history} />
            </div>
          </div>
          <div data-testid="overnight-strategy-band" className="w-full min-w-0">
            <OvernightStrategy {...model.strategy} />
          </div>
        </>
      )}
    </div>
  );
  if (standalone) {
    return (
      <SidebarInset className="h-dvh min-w-0 flex-1 overflow-hidden">
        <PrismuxStageFrame
          glassZone="workPanels"
          rightPanelOpen={topbarPortal.standaloneRightPanelOpen}
        >
          <div
            id="prismux-overnight-factory"
            data-pmx-overnight-settings-page=""
            data-testid="prismux-overnight-factory-page"
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <header className="flex flex-none flex-wrap items-center justify-between gap-2.5 border-b border-border/65 px-4 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <span
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg"
                  style={PMX_ACCENT_BADGE_STYLE}
                >
                  {workspaceViewMode === "email" ? (
                    <MailIcon className="size-4" aria-hidden="true" />
                  ) : (
                    <MoonStarIcon className="size-4" aria-hidden="true" />
                  )}
                </span>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
                    {workspaceViewMode === "email" ? copy.emailCenter : copy.factory}
                  </h1>
                  {lockedViewMode ? null : workspaceModeSwitcher}
                  <Badge
                    variant={
                      workspaceViewMode === "email"
                        ? draft.emailEnabled
                          ? "success"
                          : "secondary"
                        : draft.enabled
                          ? "success"
                          : "secondary"
                    }
                  >
                    {workspaceViewMode === "email"
                      ? draft.emailEnabled
                        ? copy.receivingIndependently
                        : copy.switchedOff
                      : draft.enabled
                        ? copy.nightDuty
                        : copy.defaultOff}
                  </Badge>
                  {!daemonReady ? <Badge variant="warning">{copy.daemonOffline}</Badge> : null}
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {workspaceViewMode === "email" ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-pmx-work-panel-control="1"
                    disabled={detectingEnv}
                    aria-busy={detectingEnv}
                    onClick={() => void loadAll("detect")}
                  >
                    <SearchCheckIcon
                      className={cn(
                        "size-3.5",
                        detectingEnv && "animate-pulse motion-reduce:animate-none",
                      )}
                    />
                    {detectingEnv ? copy.probing : copy.probeAgain}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-pmx-work-panel-control="1"
                  disabled={loading}
                  aria-busy={loading}
                  onClick={() => void loadAll()}
                >
                  <RefreshCwIcon
                    className={cn("size-3.5", loading && "animate-spin motion-reduce:animate-none")}
                  />
                  {copy.refresh}
                </Button>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost-muted"
                        size="icon-sm"
                        data-testid="overnight-factory-close-button"
                        onClick={() => void navigateToMainApp()}
                        aria-label={copy.closePanel}
                      />
                    }
                  >
                    <XIcon className="size-4" />
                  </TooltipTrigger>
                  <TooltipPopup side="bottom" sideOffset={6}>
                    {copy.returnToChat}
                  </TooltipPopup>
                </Tooltip>
              </div>
            </header>

            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4 scrollbar-gutter-both">
              {content}
            </div>
          </div>
        </PrismuxStageFrame>
      </SidebarInset>
    );
  }

  if (workspaceViewMode === "email") {
    return (
      <SettingsSection id="prismux-email-channel" title={copy.embeddedEmailDetails}>
        {content}
      </SettingsSection>
    );
  }
  return <SettingsPageContainer className="gap-4">{content}</SettingsPageContainer>;
}

export function PrismuxOvernightFactorySettingsPage({
  standalone,
  initialViewModeOverride,
  lockedViewMode,
  daemonOverride,
  daemonReadyOverride,
  daemonBaseUrlOverride,
  serverProvidersOverride,
  settingsOverride,
  waiverOverride,
  chiefProviderOverride,
  initialSnapshotOverride,
  initialRunsOverride,
  initialTasksOverride,
  initialMailSetupExpandedOverride,
  workspaceOptionsOverride,
  onOpenExternalUrl,
}: PrismuxOvernightFactorySettingsPageProps = {}) {
  const locationInfo = useLocation({
    select: (loc) => ({ pathname: loc.pathname, hash: loc.hash }),
  });
  const isStandaloneWorkPanel = standalone ?? locationInfo.pathname === "/overnight-factory";
  const normalizedRouteHash = locationInfo.hash.replace(/^#/, "").toLowerCase();
  const resolvedInitialViewMode: OvernightWorkspaceViewMode =
    initialViewModeOverride ??
    (normalizedRouteHash === "email" ||
    normalizedRouteHash === "email-routing" ||
    normalizedRouteHash === "email-routing-policy"
      ? "email"
      : "factory");
  const runtime = useOptionalPrismuxConnection();
  const chief = useOptionalPrismuxChiefSlot();
  const projects = useProjects();
  const liveServerProviders = useAtomValue(primaryServerProvidersAtom);
  const primarySettings = usePrimarySettings();
  const liveWaiver = useSubscriptionWaiverState(runtime?.daemon ?? prismuxDaemonClient);

  const daemon = daemonOverride ?? runtime?.daemon ?? prismuxDaemonClient;
  const daemonReady = daemonReadyOverride ?? runtime?.daemonInfo.ready ?? false;
  const daemonBaseUrl =
    daemonBaseUrlOverride ??
    runtime?.daemonInfo.baseUrl ??
    prismuxDaemonClient.getCachedConnectionInfo().baseUrl;
  const serverProviders = serverProvidersOverride ?? liveServerProviders;
  const settings = settingsOverride !== undefined ? settingsOverride : primarySettings;
  const waiver = waiverOverride ?? liveWaiver;
  const chiefProvider = chiefProviderOverride ?? chief?.chiefProvider ?? "";
  const workspaceOptions =
    workspaceOptionsOverride ??
    projects
      .filter((p) => p.archivedAt === null && !p.isScratch && !isChiefWorkspaceProject(p))
      .map((p) => ({
        title: p.title,
        cwd: p.workspaceRoot,
      }));

  return (
    <PrismuxOvernightFactoryShell
      standalone={isStandaloneWorkPanel}
      initialViewMode={resolvedInitialViewMode}
      routeManaged={isStandaloneWorkPanel && initialViewModeOverride === undefined}
      {...(lockedViewMode !== undefined ? { lockedViewMode } : {})}
      daemon={daemon}
      daemonReady={daemonReady}
      daemonBaseUrl={daemonBaseUrl}
      serverProviders={serverProviders}
      settings={settings}
      waiver={waiver}
      chiefProvider={chiefProvider}
      {...(initialSnapshotOverride !== undefined ? { initialSnapshotOverride } : {})}
      {...(initialRunsOverride !== undefined ? { initialRunsOverride } : {})}
      {...(initialTasksOverride !== undefined ? { initialTasksOverride } : {})}
      {...(initialMailSetupExpandedOverride !== undefined
        ? { initialMailSetupExpandedOverride }
        : {})}
      workspaceOptions={workspaceOptions}
      onOpenExternalUrl={onOpenExternalUrl ?? defaultOpenExternalUrl}
    />
  );
}

/** 主秘书设置内仅显示邮箱通道，不渲染夜间执行工作台。 */
export function PrismuxEmailChannelSettingsSection(
  props: Omit<PrismuxOvernightFactorySettingsPageProps, "standalone" | "lockedViewMode"> = {},
) {
  return (
    <PrismuxOvernightFactorySettingsPage
      {...props}
      standalone={false}
      lockedViewMode="email"
      initialViewModeOverride="email"
    />
  );
}
