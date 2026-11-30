import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, PuzzleIcon } from "lucide-react";

import { cn } from "../../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../../components/ui/tooltip";
import { useOptionalPrismuxRuntime } from "../../PrismuxRuntimeProvider";
import { resolvePrismuxLogoSrc } from "../../PrismuxBootSplash";

export const PRISMUX_PLUGINS_CHANGED_EVENT = "prismux:plugins-changed";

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
  readonly icon: "prismux-app" | "puzzle";
  readonly routePath: string;
  readonly statusRoute?: string;
}

interface InstalledPluginApiItem {
  readonly enabled?: boolean;
  readonly mounted?: boolean;
  readonly manifest?: {
    readonly id?: string;
    readonly version?: string;
    readonly settingsEntry?: {
      readonly slot?: string;
      readonly title?: string;
      readonly subtitle?: string;
      readonly icon?: "prismux-app" | "puzzle";
      readonly routeSlug?: string;
      readonly statusRoute?: string;
    };
  };
}

interface PluginLiveSummary {
  readonly tone: "online" | "waiting" | "idle" | "error";
  readonly label: string;
}

export function extractSidebarFooterEntries(
  rawResponse: unknown,
): SidebarFooterPluginEntry[] {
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
          : "插件控制台",
      icon: entry.icon === "prismux-app" ? "prismux-app" : "puzzle",
      routePath: `/settings/plugin/${entry.routeSlug.trim()}`,
      ...(typeof entry.statusRoute === "string" && entry.statusRoute.startsWith("/")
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
      ? "独立隔离"
      : rec.runtime?.activeMode === "wsl-linux"
        ? "WSL2"
        : "本机 QQ";
  const phase = rec.runtime?.phase;
  if (phase === "ready" || rec.wsConnected === true) {
    return {
      tone: "online",
      label: rec.runtime?.botUin ? `${modeLabel} · ${rec.runtime.botUin}` : `${modeLabel} · 在线`,
    };
  }
  if (phase === "waiting_login" || phase === "starting" || phase === "installing") {
    return {
      tone: "waiting",
      label: phase === "installing" ? "部署运行时中…" : `${modeLabel} · 待扫码`,
    };
  }
  if (phase === "error") {
    return { tone: "error", label: `${modeLabel} · 异常` };
  }
  return { tone: "idle", label: `${modeLabel} · 未启动` };
}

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
  const [entries, setEntries] = useState<readonly SidebarFooterPluginEntry[]>(
    entriesOverride ?? [],
  );
  const [summaries, setSummaries] = useState<Readonly<Record<string, PluginLiveSummary>>>({});

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to daemon installed-plugin registry & live plugin-change events
  useEffect(() => {
    if (entriesOverride !== undefined) {
      setEntries(entriesOverride);
      return;
    }
    if (!daemon) {
      setEntries([]);
      return;
    }
    let disposed = false;
    const load = async () => {
      try {
        const res = await daemon.requestJson<unknown>("/v1/plugins/installed");
        if (disposed) return;
        const next = extractSidebarFooterEntries(res);
        setEntries(next);
        // Probe live status for each mounted footer plugin
        for (const item of next) {
          if (!item.statusRoute) continue;
          try {
            const status = await daemon.requestJson<unknown>(item.statusRoute);
            if (disposed) return;
            setSummaries((prev) => ({
              ...prev,
              [item.pluginId]: summarizePluginStatus(status, item.subtitle),
            }));
          } catch {
            // Keep fallback subtitle if status probe is momentarily unavailable
          }
        }
      } catch {
        if (!disposed) setEntries([]);
      }
    };
    void load();
    const onChanged = () => {
      void load();
    };
    window.addEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, onChanged);
    const timer = window.setInterval(() => {
      void load();
    }, 10_000);
    return () => {
      disposed = true;
      window.removeEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, onChanged);
      window.clearInterval(timer);
    };
  }, [daemon, entriesOverride]);

  if (entries.length === 0) {
    return null;
  }

  const logoSrc = resolvePrismuxLogoSrc();

  return (
    <div
      data-settings-plugin-footer="true"
      className={cn(
        "shrink-0 border-t border-sidebar-border/60 p-2.5",
        compactRail && "px-1.5 py-2",
      )}
    >
      <div className="flex flex-col gap-2">
        {entries.map((entry) => {
          const isActive =
            pathname === entry.routePath || pathname.startsWith(`${entry.routePath}/`);
          const summary = summaries[entry.pluginId] ?? {
            tone: "idle" as const,
            label: entry.subtitle,
          };
          const statusDotClass =
            summary.tone === "online"
              ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.75)]"
              : summary.tone === "waiting"
                ? "bg-amber-400 animate-pulse"
                : summary.tone === "error"
                  ? "bg-destructive"
                  : "bg-muted-foreground/55";

          const cardButton = (
            <button
              key={entry.pluginId}
              type="button"
              data-settings-plugin-entry={entry.pluginId}
              data-active={isActive ? "true" : "false"}
              aria-current={isActive ? "page" : undefined}
              onClick={() => {
                void navigate({ to: entry.routePath as never });
              }}
              className={cn(
                "group/plugin-card relative flex w-full cursor-pointer items-center gap-3 overflow-hidden rounded-xl border text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                compactRail ? "justify-center p-2" : "px-3 py-3",
                isActive
                  ? "border-primary/45 bg-sidebar-row-selected shadow-sm ring-1 ring-inset ring-primary/25"
                  : "border-sidebar-border/75 bg-sidebar-accent/35 hover:border-sidebar-border hover:bg-sidebar-row-hover",
                "[[data-pmx-glass='1']_&]:border-foreground/14 [[data-pmx-glass='1']_&]:bg-foreground/[0.045] [[data-pmx-glass='1']_&]:hover:border-foreground/24 [[data-pmx-glass='1']_&]:hover:bg-foreground/[0.08]",
                isActive &&
                  "[[data-pmx-glass='1']_&]:border-primary/50 [[data-pmx-glass='1']_&]:bg-primary/12",
              )}
            >
              {isActive && !compactRail ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-2.5 start-0.5 w-0.5 rounded-full bg-primary"
                />
              ) : null}
              <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/70 shadow-xs">
                {entry.icon === "prismux-app" ? (
                  <img
                    src={logoSrc}
                    alt={entry.title}
                    className="size-6 rounded-sm object-contain select-none"
                    draggable={false}
                  />
                ) : (
                  <PuzzleIcon className="size-4.5 text-primary" />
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
              {!compactRail ? (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold tracking-wide text-sidebar-foreground">
                        {entry.title}
                      </span>
                      <span className="rounded bg-foreground/[0.07] px-1 py-0.5 font-mono text-[10px] leading-none text-sidebar-muted-foreground">
                        插件
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-[11px] leading-4 text-sidebar-muted-foreground">
                      {summary.label}
                    </span>
                  </span>
                  <ChevronRightIcon className="size-4 shrink-0 text-sidebar-muted-foreground/70 transition-transform duration-150 group-hover/plugin-card:translate-x-0.5 group-hover/plugin-card:text-sidebar-foreground" />
                </>
              ) : null}
            </button>
          );

          if (compactRail) {
            return (
              <Tooltip key={entry.pluginId}>
                <TooltipTrigger render={cardButton} />
                <TooltipPopup side="right">
                  {entry.title} · {summary.label}
                </TooltipPopup>
              </Tooltip>
            );
          }

          return cardButton;
        })}
      </div>
    </div>
  );
}
