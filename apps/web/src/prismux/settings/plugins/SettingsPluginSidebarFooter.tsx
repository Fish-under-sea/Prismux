import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { isPluginStatusRoute } from "@prismux/protocol";

import { cn } from "../../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../components/ui/tooltip";
import { useOptionalPrismuxRuntime } from "../../PrismuxRuntimeProvider";
import { useChiefAvatarSrc } from "../../ChiefSecretaryAvatar";
import { PluginIconBadge } from "./PluginIconBadge";
import { ATOLL_STATUS_ROUTE, atollSummary, useAtollStatus } from "./atollStatus";

import {
  PRISMUX_PLUGINS_CHANGED_EVENT,
  pluginStatusHook,
  useInstalledPlugins,
  type InstalledPluginApiItem,
} from "./pluginStatusStore";
import { msg, useMessages } from "gt-react";
import { m } from "../../../i18n/messages";
export { PRISMUX_PLUGINS_CHANGED_EVENT };
export function dispatchPrismuxPluginsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PRISMUX_PLUGINS_CHANGED_EVENT));
  }
}

export interface SidebarFooterPluginEntry {
  readonly pluginId: string;
  readonly version: string;
  readonly title: string;
  readonly subtitle: string;
  readonly icon: "plugin-icon" | "prismux-app" | "puzzle";
  readonly iconUrl?: string;
  readonly routePath: string;
  readonly statusRoute?: string;
}

interface PluginLiveSummary {
  readonly tone: "online" | "waiting" | "idle" | "error";
  readonly label: string;
}

export function extractSidebarFooterEntries(rawResponse: unknown): SidebarFooterPluginEntry[] {
  if (typeof rawResponse !== "object" || rawResponse === null) return [];
  const rec = rawResponse as { plugins?: unknown };
  if (!Array.isArray(rec.plugins)) return [];

  const entries: SidebarFooterPluginEntry[] = [];
  for (const item of rec.plugins as InstalledPluginApiItem[]) {
    if (!item || item.enabled !== true || item.mounted !== true) continue;
    const manifest = item.manifest;
    const entry = manifest?.settingsEntry;
    if (
      !manifest?.id ||
      !entry ||
      entry.slot !== "settings-sidebar-footer" ||
      typeof entry.title !== "string" ||
      !entry.title.trim() ||
      typeof entry.routeSlug !== "string" ||
      !entry.routeSlug.trim()
    ) {
      continue;
    }
    entries.push({
      pluginId: manifest.id,
      version: typeof manifest.version === "string" ? manifest.version : "",
      title: entry.title.trim(),
      subtitle:
        typeof entry.subtitle === "string" && entry.subtitle.trim().length > 0
          ? entry.subtitle.trim()
          : m(msg("Plugin dashboard")),
      icon:
        entry.icon === "plugin-icon"
          ? "plugin-icon"
          : entry.icon === "prismux-app"
            ? "prismux-app"
            : "puzzle",
      ...(typeof item.iconUrl === "string" && item.iconUrl.trim().length > 0
        ? { iconUrl: item.iconUrl.trim() }
        : {}),
      routePath: `/settings/plugin/${entry.routeSlug.trim()}`,
      ...(isPluginStatusRoute(manifest.id, entry.statusRoute)
        ? { statusRoute: entry.statusRoute }
        : {}),
    });
  }
  return entries;
}

function summarizePluginStatus(raw: unknown, fallbackSubtitle: string): PluginLiveSummary {
  if (typeof raw !== "object" || raw === null) {
    return { tone: "idle", label: fallbackSubtitle };
  }
  const rec = raw as {
    wsConnected?: boolean;
    runtime?: {
      phase?: string;
      activeMode?: string;
      botUin?: string | null;
    };
  };
  const modeLabel =
    rec.runtime?.activeMode === "win-isolated"
      ? m(msg("Isolated"))
      : rec.runtime?.activeMode === "wsl-linux"
        ? "WSL2"
        : rec.runtime?.activeMode === "linux-native"
          ? m(msg("Managed Linux"))
          : rec.runtime?.activeMode === "external-onebot"
            ? m(msg("External OneBot"))
            : m(msg("Local QQ"));
  const phase = rec.runtime?.phase;
  if (phase === "ready" || rec.wsConnected === true) {
    return {
      tone: "online",
      label: rec.runtime?.botUin
        ? `${modeLabel} · ${rec.runtime.botUin}`
        : `${modeLabel} · ${m(msg("Online"))}`,
    };
  }
  if (phase === "waiting_login" || phase === "starting" || phase === "installing") {
    return {
      tone: "waiting",
      label:
        phase === "installing"
          ? m(msg("Installing runtime…"))
          : `${modeLabel} · ${m(msg("Scan to sign in"))}`,
    };
  }
  if (phase === "error") {
    return { tone: "error", label: `${modeLabel} · ${m(msg("Error"))}` };
  }
  return { tone: "idle", label: `${modeLabel} · ${m(msg("Stopped"))}` };
}

const QQ_STATUS_ROUTE = "/v1/plugins/runtime/qq/status";
const useQQStatus = pluginStatusHook(async (daemon, signal) => {
  const status = await daemon.requestJson<{
    wsConnected?: boolean;
    runtime?: { phase?: string; activeMode?: string; botUin?: string | null };
  }>(QQ_STATUS_ROUTE, { signal });
  const { phase, activeMode, botUin } = status.runtime ?? {};
  return { wsConnected: status.wsConnected, runtime: { phase, activeMode, botUin } };
}, null);

export function SettingsPluginSidebarFooter({
  pathname,
  compactRail,
  entriesOverride,
}: {
  readonly pathname: string;
  readonly compactRail: boolean;
  /** Optional test hook to inject entries directly without live daemon fetch. */
  readonly entriesOverride?: readonly SidebarFooterPluginEntry[];
}) {
  const navigate = useNavigate();
  const runtime = useOptionalPrismuxRuntime();
  const daemon = runtime?.daemon;
  const resolve = useMessages();
  const { status: plugins } = useInstalledPlugins(
    entriesOverride === undefined ? daemon : undefined,
  );
  const entries = entriesOverride ?? extractSidebarFooterEntries({ plugins });
  const { status: atoll } = useAtollStatus(
    entries.some((entry) => entry.pluginId === "atoll" && entry.statusRoute === ATOLL_STATUS_ROUTE)
      ? daemon
      : undefined,
  );
  const { status: qq } = useQQStatus(
    entries.some((entry) => entry.pluginId === "qq" && entry.statusRoute === QQ_STATUS_ROUTE)
      ? daemon
      : undefined,
  );
  const chiefAvatar = useChiefAvatarSrc();
  const [failedAvatarSrc, setFailedAvatarSrc] = useState<string | null>(null);

  if (entries.length === 0) {
    return null;
  }

  const hasCustomChiefAvatar = chiefAvatar.isCustom && failedAvatarSrc !== chiefAvatar.src;
  return (
    <div
      data-settings-plugin-footer="true"
      className={cn("relative shrink-0", compactRail ? "p-1.5" : "pt-1")}
    >
      {/* Decorative soft gradient top edge instead of a harsh horizontal divider */}
      <div
        aria-hidden="true"
        data-plugin-footer-top-rim="true"
        className="pointer-events-none mx-3 h-px"
        style={{
          background:
            "linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--pmx-accent, var(--primary)) 42%, var(--sidebar-border)) 50%, transparent 100%)",
        }}
      />
      <div className="flex flex-col">
        {entries.map((entry) => {
          const isActive =
            pathname === entry.routePath || pathname.startsWith(`${entry.routePath}/`);
          const summary =
            entry.pluginId === "atoll" && atoll
              ? atollSummary(atoll)
              : entry.pluginId === "qq" && qq
                ? summarizePluginStatus(qq, entry.subtitle)
                : { tone: "idle", label: entry.subtitle };
          const statusDotClass =
            summary.tone === "online"
              ? "bg-success"
              : summary.tone === "waiting"
                ? "bg-warning motion-safe:animate-pulse"
                : summary.tone === "error"
                  ? "bg-destructive"
                  : "bg-muted-foreground/55";

          const dockButton = (
            <button
              key={entry.pluginId}
              type="button"
              data-settings-plugin-entry={entry.pluginId}
              data-active={isActive ? "true" : "false"}
              aria-current={isActive ? "page" : undefined}
              onClick={() => {
                void navigate({ to: entry.routePath as never });
              }}
              style={
                isActive
                  ? {
                      background:
                        "linear-gradient(180deg, color-mix(in srgb, var(--pmx-accent, var(--primary)) 16%, transparent) 0%, color-mix(in srgb, var(--pmx-accent, var(--primary)) 7%, transparent) 100%)",
                      boxShadow:
                        "inset 0 1px 0 color-mix(in srgb, var(--pmx-accent, var(--primary)) 35%, transparent)",
                    }
                  : {
                      background:
                        "linear-gradient(180deg, color-mix(in srgb, var(--sidebar-foreground) 4%, transparent) 0%, transparent 100%)",
                    }
              }
              className={cn(
                "group/plugin-dock relative flex w-full cursor-pointer items-center gap-3 overflow-hidden text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                compactRail
                  ? "justify-center rounded-xl p-2 hover:bg-sidebar-row-hover"
                  : "rounded-b-xl px-4 py-3.5 hover:bg-sidebar-row-hover/85",
              )}
            >
              {isActive && !compactRail ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-2.5 start-0 w-0.75 rounded-r-full"
                  style={{ backgroundColor: "var(--pmx-accent, var(--primary))" }}
                />
              ) : null}
              {(() => {
                const useSyncedChiefAvatar =
                  hasCustomChiefAvatar &&
                  (entry.icon === "prismux-app" ||
                    entry.pluginId === "qq" ||
                    entry.pluginId === "prismux-plugin-qq");
                return (
                  <span
                    className={cn(
                      "relative flex size-9 shrink-0 items-center justify-center bg-background/55 ring-1 ring-inset ring-foreground/10",
                      useSyncedChiefAvatar ? "rounded-full" : "rounded-xl",
                    )}
                  >
                    {useSyncedChiefAvatar ? (
                      <img
                        src={chiefAvatar.src}
                        alt={entry.title}
                        data-pmx-qqbot-synced-avatar="true"
                        data-pmx-chief-avatar-custom="1"
                        onError={() => {
                          setFailedAvatarSrc(chiefAvatar.src);
                        }}
                        className="size-7 rounded-full object-cover select-none"
                        draggable={false}
                      />
                    ) : (
                      <PluginIconBadge
                        pluginId={entry.pluginId}
                        alt={entry.title}
                        resolvedDaemonIconUrl={
                          entry.iconUrl && typeof daemon?.resolveMediaUrl === "function"
                            ? daemon.resolveMediaUrl(entry.iconUrl)
                            : null
                        }
                        fallbackKind={entry.icon === "prismux-app" ? "prismux-app" : "puzzle"}
                        className="size-8 rounded-lg border-0 bg-transparent"
                        sizePx={32}
                      />
                    )}
                    <span
                      aria-hidden="true"
                      data-plugin-status-tone={summary.tone}
                      className={cn(
                        "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background",
                        statusDotClass,
                      )}
                    />
                  </span>
                );
              })()}
              {!compactRail ? (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold tracking-wide text-sidebar-foreground">
                        {entry.title}
                      </span>
                      <span className="rounded-full bg-foreground/8 px-1.5 py-0.5 font-mono text-xs leading-none text-sidebar-muted-foreground">
                        {resolve(msg("Plugin"))}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-xs leading-4 text-sidebar-muted-foreground">
                      {summary.label}
                    </span>
                  </span>
                  <ChevronRightIcon className="size-4 shrink-0 text-sidebar-muted-foreground/65 transition-transform duration-150 group-hover/plugin-dock:translate-x-0.5 group-hover/plugin-dock:text-sidebar-foreground" />
                </>
              ) : null}
            </button>
          );

          if (compactRail) {
            return (
              <Tooltip key={entry.pluginId}>
                <TooltipTrigger render={dockButton} />
                <TooltipPopup side="right">
                  {entry.title} · {summary.label}
                </TooltipPopup>
              </Tooltip>
            );
          }

          return dockButton;
        })}
      </div>
    </div>
  );
}
