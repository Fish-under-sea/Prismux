import type { ServerProvider } from "@prismux/core-contracts";
import { makeWindow } from "@prismux/core-shared/usageFormat";
import { msg, useMessages } from "gt-react";
import { GaugeIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { Popover, PopoverTrigger } from "~/components/ui/popover";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useUsage } from "~/state/usage";
import type { PrismuxDaemonClient } from "../daemonClient";
import { StatusBarPopoverPopup } from "./StatusBarPopoverPopup";
import {
  collectStatusBarUsageSummary,
  formatCompactUsageTokens,
  isSameUsageWindow,
  resolveServerProviderUsageKind,
  STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS,
  type PrismuxProviderProbeSnapshot,
  type StatusBarProviderDisplayOptions,
} from "./statusBarUsage";
import { UsageStatusPopover } from "./UsageStatusPopover";

interface DaemonProvidersProbeResponse {
  readonly ok?: boolean;
  readonly providers?: readonly PrismuxProviderProbeSnapshot[];
}

interface UsageStatusSegmentProps {
  readonly allProviders: readonly ServerProvider[];
  readonly statusBarProviderDisplayOptions: StatusBarProviderDisplayOptions;
  readonly daemonClient: Pick<PrismuxDaemonClient, "requestJson"> | null;
  readonly occluded: boolean;
  readonly quotaNow: number;
  readonly usageOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function providerProbeEndpoint(
  allProviders: UsageStatusSegmentProps["allProviders"],
  statusBarProviderDisplayOptions: StatusBarProviderDisplayOptions,
) {
  const ids = new Set<string>();
  for (const provider of allProviders) {
    if (!provider.enabled) continue;
    const id = resolveServerProviderUsageKind(provider, statusBarProviderDisplayOptions.entries)
      .trim()
      .toLowerCase();
    if (id) ids.add(id);
  }
  if (!ids.size) return null;
  const query = new URLSearchParams({ providers: [...ids].sort().join(",") });
  return "/v1/providers/probe?" + query.toString();
}

function latestUsageRefresh(
  usageLastRefreshedAt: number | null,
  environments: ReturnType<typeof useUsage>["selectedEnvironments"],
) {
  let latest: number | null = usageLastRefreshedAt;
  for (const env of environments) {
    if (env.summary === null) continue;
    const parsed = Date.parse(env.summary.readAt);
    if (Number.isFinite(parsed) && (latest === null || parsed > latest)) {
      latest = parsed;
    }
  }
  return latest;
}

// 用量订阅、探测和刷新只更新这一段，状态栏只协调互斥弹层。
export const UsageStatusSegment = memo(function UsageStatusSegment({
  allProviders,
  statusBarProviderDisplayOptions,
  daemonClient,
  occluded,
  quotaNow,
  usageOpen,
  onOpenChange,
}: UsageStatusSegmentProps) {
  const resolve = useMessages();
  const [usageRefreshing, setUsageRefreshing] = useState(false);
  const [usageLastRefreshedAt, setUsageLastRefreshedAt] = useState<number | null>(null);
  const usageRefreshInflightRef = useRef<Promise<void> | null>(null);
  const [providerProbeSnapshots, setProviderProbeSnapshots] = useState<
    readonly PrismuxProviderProbeSnapshot[]
  >([]);
  const probeRef = useRef<AbortController | null>(null);
  const [usageWindow, setUsageWindow] = useState(() => makeWindow(7, undefined, "day"));
  const [usageBootReady, setUsageBootReady] = useState(usageOpen);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 延后七日用量扫描，打开弹层立即启用，窗口不可见时暂停预热。
  useEffect(() => {
    if (occluded || usageBootReady) return;
    const timer = setTimeout(() => setUsageBootReady(true), 2_500);
    return () => clearTimeout(timer);
  }, [usageBootReady, occluded]);

  const usageView = useUsage(usageWindow, null, undefined, {
    enabled: usageBootReady || usageOpen,
  });
  const mergedUsage = usageView.shown?.merged ?? usageView.merged;

  const probeEndpoint = providerProbeEndpoint(allProviders, statusBarProviderDisplayOptions);
  const fetchProviderProbeSnapshots = useStableCallback(async () => {
    if (!probeEndpoint || !daemonClient?.requestJson || probeRef.current || occluded) return;
    const controller = new AbortController();
    probeRef.current = controller;
    try {
      const response = await daemonClient.requestJson<DaemonProvidersProbeResponse>(probeEndpoint, {
        signal: controller.signal,
      });
      if (!controller.signal.aborted && Array.isArray(response?.providers)) {
        setProviderProbeSnapshots(response.providers);
      }
    } catch {
      // 暂时不可用时保留上次的快照，首次失败则沿用提供方信息。
    } finally {
      if (probeRef.current === controller) probeRef.current = null;
    }
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 切换提供方或断开连接后，旧探测不可替换新结果。
  useEffect(() => {
    if (!probeEndpoint || !daemonClient || occluded) return;
    void fetchProviderProbeSnapshots();
    return () => {
      probeRef.current?.abort();
      probeRef.current = null;
    };
  }, [fetchProviderProbeSnapshots, daemonClient, probeEndpoint, occluded]);
  const usageSummary = collectStatusBarUsageSummary(
    allProviders,
    quotaNow,
    mergedUsage,
    usageWindow.untilDay,
    providerProbeSnapshots,
    statusBarProviderDisplayOptions,
  );
  const effectiveUsageLastRefreshedAt = latestUsageRefresh(
    usageLastRefreshedAt,
    usageView.selectedEnvironments,
  );

  const runUsageRefresh = useStableCallback(async (mode: "manual" | "auto") => {
    if (usageRefreshInflightRef.current) {
      if (mode === "auto") return;
      await usageRefreshInflightRef.current;
      return;
    }
    const nextWindow = makeWindow(7, undefined, "day");
    setUsageWindow((prev) => (isSameUsageWindow(prev, nextWindow) ? prev : nextWindow));
    if (mode === "manual") {
      setUsageRefreshing(true);
    }
    const run = usageView
      .refresh(nextWindow, {
        pricingRefreshMode: mode === "manual" ? "background" : "skip",
      })
      .then(() => {
        setUsageLastRefreshedAt(Date.now());
      })
      .catch(() => {})
      .finally(() => {
        if (usageRefreshInflightRef.current === run) {
          usageRefreshInflightRef.current = null;
        }
        if (mode === "manual") {
          setUsageRefreshing(false);
        }
      });
    usageRefreshInflightRef.current = run;
    if (mode === "manual") {
      // 后台核对登录状态，直接呈现已刷新的用量。
      void fetchProviderProbeSnapshots();
    }
    await run;
  });

  const handleRefreshUsage = async () => {
    await runUsageRefresh("manual");
  };

  const runScheduledUsageRefresh = useStableCallback(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    void runUsageRefresh("auto");
  });
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 用量可见时每半小时刷新本地统计。
  useEffect(() => {
    if (occluded) return;
    const timer = setInterval(runScheduledUsageRefresh, STATUS_BAR_USAGE_AUTO_REFRESH_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [runScheduledUsageRefresh, occluded]);

  const handleUsageOpenChange = (open: boolean) => {
    if (open) {
      setUsageBootReady(true);
      const nextWindow = makeWindow(7, undefined, "day");
      setUsageWindow((prev) => (isSameUsageWindow(prev, nextWindow) ? prev : nextWindow));
      void fetchProviderProbeSnapshots();
    }
    onOpenChange(open);
  };
  const { telemetry: usageTelemetry } = usageSummary;
  return (
    <Popover open={usageOpen} onOpenChange={handleUsageOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="status-bar-usage-trigger"
            aria-label={resolve(msg("Open usage overview"))}
            className="inline-flex h-4 shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1.5 font-medium text-foreground tabular-nums transition-colors hover:bg-accent/70 active:translate-y-px focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          />
        }
      >
        {usageTelemetry.todayTokens > 0 ? (
          <>
            <GaugeIcon aria-hidden className="size-[11px] shrink-0 text-success" />
            <span>
              {resolve(
                msg("Today {tokens}", {
                  tokens: formatCompactUsageTokens(usageTelemetry.todayTokens),
                }),
              )}
            </span>
          </>
        ) : usageTelemetry.weekTokens > 0 ? (
          <>
            <GaugeIcon aria-hidden className="size-[11px] shrink-0 text-foreground/80" />
            <span>
              {resolve(
                msg("7d {tokens}", { tokens: formatCompactUsageTokens(usageTelemetry.weekTokens) }),
              )}
            </span>
          </>
        ) : usageSummary.enabledProviderCount > 0 ? (
          <>
            <GaugeIcon aria-hidden className="size-[11px] shrink-0 text-muted-foreground" />
            <span>
              {resolve(msg("Providers · {count}", { count: usageSummary.enabledProviderCount }))}
            </span>
          </>
        ) : (
          <>
            <GaugeIcon aria-hidden className="size-[11px] shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">{resolve(msg("Usage overview"))}</span>
          </>
        )}
      </PopoverTrigger>
      <StatusBarPopoverPopup align="start">
        <UsageStatusPopover
          summary={usageSummary}
          now={quotaNow}
          lastRefreshedAt={effectiveUsageLastRefreshedAt}
          loading={usageRefreshing || usageView.isPending}
          onRefresh={handleRefreshUsage}
          onClose={() => onOpenChange(false)}
          embeddedInPopover
        />
      </StatusBarPopoverPopup>
    </Popover>
  );
});
