/* oxlint-disable prismux/no-untranslated-copy -- Prismux Chinese localized official agy quota cache diagnostics */
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@prismux/core-contracts";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { prismuxDaemonClient } from "../../prismux/daemonClient";
import { useOptionalPrismuxRuntime } from "../../prismux/PrismuxRuntimeProvider";

export interface OfficialQuotaWindowEntryDto {
  readonly id: string;
  readonly group: string;
  readonly groupId: string;
  readonly window: "weekly" | "5h" | "other";
  readonly shortLabel: string;
  readonly detailLabel: string;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly resetAtIso: string | null;
  readonly resetAtMs: number | null;
}

export interface OfficialQuotaProviderSnapshotDto {
  readonly id: "antigravity";
  readonly providerId: "antigravity";
  readonly displayName: "Antigravity";
  readonly source: "official-cli";
  readonly command: string;
  readonly status: "ok" | "not_installed" | "unauthenticated" | "timeout" | "error";
  readonly available: boolean;
  readonly executablePath: string | null;
  readonly windows: readonly OfficialQuotaWindowEntryDto[];
  readonly remainingCredits: number | null;
  readonly fetchedAt: number;
  readonly fetchedAtIso: string;
  readonly error: string | null;
}

interface OfficialQuotaSummaryResponseDto {
  readonly ok: boolean;
  readonly cached?: boolean;
  readonly stale?: boolean;
  readonly refreshing?: boolean;
  readonly fetchedAtIso?: string;
  readonly antigravity?: OfficialQuotaProviderSnapshotDto;
}

interface OfficialQuotaCreditsResponseDto {
  readonly ok: boolean;
  readonly remainingCredits?: number | null;
  readonly status?: OfficialQuotaProviderSnapshotDto["status"];
  readonly available?: boolean;
  readonly error?: string | null;
}

export interface OfficialAntigravityQuotaState {
  readonly loading: boolean;
  readonly cached: boolean;
  readonly stale: boolean;
  readonly snapshot: OfficialQuotaProviderSnapshotDto | null;
  readonly remainingCredits: number | null;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
}

const FIVE_HOURS_MINS = 5 * 60;
const ONE_WEEK_MINS = 7 * 24 * 60;

/**
 * 将 Daemon 安全官方 `agy` 缓存快照映射为 `/usage` 标准 `ServerProviderUsageLimits`。
 * 严格保持纯数据转换，零外部网络请求与零私密凭据读取。
 */
export function mapOfficialAntigravityToUsageLimits(
  snapshot: OfficialQuotaProviderSnapshotDto | null,
): ServerProviderUsageLimits | null {
  if (!snapshot) return null;
  if (snapshot.status !== "ok" || !snapshot.available || snapshot.windows.length === 0) {
    return null;
  }

  const windows: ServerProviderUsageWindow[] = snapshot.windows.map((entry) => {
    const kind: ServerProviderUsageWindow["kind"] =
      entry.window === "5h" ? "session" : entry.window === "weekly" ? "weekly" : "other";
    const windowDurationMins =
      entry.window === "5h"
        ? FIVE_HOURS_MINS
        : entry.window === "weekly"
          ? ONE_WEEK_MINS
          : undefined;
    const rawUsed = Number.isFinite(entry.usedPercent)
      ? entry.usedPercent
      : Number.isFinite(entry.remainingPercent)
        ? 100 - entry.remainingPercent
        : 0;
    const usedPercent = Math.max(0, Math.min(100, Math.round(rawUsed * 10) / 10));
    const label = (entry.detailLabel || entry.shortLabel || entry.group || entry.id).trim();
    return {
      id: entry.id,
      kind,
      label: label.length > 0 ? label : entry.id,
      usedPercent,
      ...(entry.resetAtIso ? { resetsAt: entry.resetAtIso } : {}),
      ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    };
  });

  return {
    checkedAt: snapshot.fetchedAtIso || new Date(snapshot.fetchedAt || Date.now()).toISOString(),
    windows,
  };
}

export function formatOfficialAntigravityStatusNote(
  snapshot: OfficialQuotaProviderSnapshotDto | null,
  fallbackError: string | null,
): string | null {
  if (!snapshot) {
    return fallbackError;
  }
  switch (snapshot.status) {
    case "ok":
      return null;
    case "not_installed":
      return "未检测到官方 agy CLI，安装并登录 Antigravity 后即可在此查看安全缓存额度。";
    case "unauthenticated":
      return "官方 agy CLI 尚未登录，请在终端运行 agy 登录后点击右上角刷新。";
    case "timeout":
      return "官方 agy 额度查询超时，请稍后点击右上角刷新重试。";
    case "error":
      return snapshot.error?.trim() || "暂无法读取官方 agy 额度，请稍后点击右上角刷新。";
  }
}

/**
 * 复用与状态栏相同的 Daemon 安全官方配额路由（15 分钟随机抖动缓存 + 懒刷新 + 单飞互斥），
 * 绝不绕过 Daemon 或并发双开 `/credits`。
 */
export function useOfficialAntigravityQuota(options: {
  readonly enabled: boolean;
  readonly refreshSignal?: number;
}): OfficialAntigravityQuotaState {
  const { enabled, refreshSignal = 0 } = options;
  const runtime = useOptionalPrismuxRuntime();
  const daemonReady = runtime ? runtime.daemonInfo.ready : true;
  const [loading, setLoading] = useState(false);
  const [cached, setCached] = useState(true);
  const [stale, setStale] = useState(false);
  const [snapshot, setSnapshot] = useState<OfficialQuotaProviderSnapshotDto | null>(null);
  const [remainingCredits, setRemainingCredits] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const lastRefreshSignalRef = useRef(refreshSignal);

  const loadQuota = useStableCallback(async (force: boolean) => {
    if (!enabled || !daemonReady) return;
    if (inFlightRef.current) {
      return inFlightRef.current;
    }
    const task = (async () => {
      setLoading(true);
      try {
        const summary = force
          ? await prismuxDaemonClient.requestJson<OfficialQuotaSummaryResponseDto>(
              "/v1/quota/refresh",
              {
                method: "POST",
                body: JSON.stringify({ includeCredits: false }),
              },
            )
          : await prismuxDaemonClient.requestJson<OfficialQuotaSummaryResponseDto>(
              "/v1/quota/summary?allowStale=1",
            );
        const agy = summary?.antigravity ?? null;
        setSnapshot(agy);
        setCached(summary?.cached === true);
        setStale(summary?.stale === true);
        setError(agy?.error ?? null);

        let creditsValue =
          typeof agy?.remainingCredits === "number" && Number.isFinite(agy.remainingCredits)
            ? agy.remainingCredits
            : null;
        // 仅在摘要未带积分且 AGY 已可用时串行补读一次 `/v1/quota/credits?allowStale=1`（严守单飞不并发双开）。
        if (creditsValue === null && agy?.status === "ok" && agy.available) {
          try {
            const creditsRes =
              await prismuxDaemonClient.requestJson<OfficialQuotaCreditsResponseDto>(
                "/v1/quota/credits?allowStale=1",
              );
            if (
              typeof creditsRes?.remainingCredits === "number" &&
              Number.isFinite(creditsRes.remainingCredits)
            ) {
              creditsValue = creditsRes.remainingCredits;
            }
          } catch {
            // 积分读取失败不阻断窗口额度展示。
          }
        }
        setRemainingCredits(creditsValue);
      } catch (err) {
        setError(err instanceof Error ? err.message : "无法连接本地守护进程读取官方额度缓存。");
      } finally {
        setLoading(false);
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = task;
    return task;
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- lazily loads shared cached official Antigravity quota when Limits view is open
  useEffect(() => {
    if (!enabled || !daemonReady) return;
    void loadQuota(false);
  }, [daemonReady, enabled, loadQuota]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- reacts to explicit user refresh button clicks in UsagePage
  useEffect(() => {
    if (refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    if (!enabled || !daemonReady) return;
    void loadQuota(true);
  }, [daemonReady, enabled, loadQuota, refreshSignal]);

  const refresh = useStableCallback(async () => {
    await loadQuota(true);
  });

  return {
    loading,
    cached,
    stale,
    snapshot,
    remainingCredits,
    error,
    refresh,
  };
}
