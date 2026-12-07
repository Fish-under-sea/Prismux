import {
  type EnvironmentId,
  ProviderConsumeResetCreditInput,
  resolveUsageProviderKind,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
  UsageProviderKind,
} from "@prismux/core-contracts";
import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@prismux/client-runtime/state/provider-instance-display";
import { paceOf, paceRemainingPercent, remainingPercent } from "@prismux/core-shared/usageLimits";
import { T, useGT, useMessages } from "gt-react";
import { Fragment } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageLimitsPooled } from "./UsageLimitsPooled";
import { resolveAgentBrandId } from "../../prismux/agentBrand";
import {
  PaceIcon,
  ResetCreditDialog,
  barColor,
  usePaceMark,
  useResetCredit,
} from "./usageLimitsShared";
import { formatResetsIn, resetCreditChoices } from "@prismux/core-shared/usageLimitsCopy";
import {
  formatOfficialAntigravityStatusNote,
  mapOfficialAntigravityToUsageLimits,
  useOfficialAntigravityQuota,
} from "./useOfficialAntigravityQuota";

export { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit };

function WindowBar({
  color,
  window,
  now,
}: {
  readonly color: string;
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [barRef, paceMark] = usePaceMark(timeLeft);
  const resetsIn = formatResetsIn(window, now, m);
  const resetsAt = window.resetsAt
    ? formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)
    : null;
  const label = window.label;
  const summary =
    timeLeft === null
      ? resetsIn
        ? gt("{label}: {remaining}% left, {resetsIn}", { label, remaining, resetsIn })
        : gt("{label}: {remaining}% left", { label, remaining })
      : resetsIn
        ? gt("{label}: {remaining}% left, {timeLeft}% of the window left, {resetsIn}", {
            label,
            remaining,
            timeLeft,
            resetsIn,
          })
        : gt("{label}: {remaining}% left, {timeLeft}% of the window left", {
            label,
            remaining,
            timeLeft,
          });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            ref={barRef}
            role="img"
            aria-label={summary}
            tabIndex={0}
            className="relative h-6 cursor-default rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          />
        }
      >
        {/* Clip both layers so the gap exposes even a translucent composer surface. */}
        <div className="absolute inset-0" style={paceMark?.gap}>
          <div className="absolute inset-x-0 inset-y-1.5 rounded-full bg-muted" />
          {remaining > 0 ? (
            <div
              className="absolute inset-y-1.5 left-0 rounded-full"
              style={{ width: `${remaining}%`, backgroundColor: color }}
            />
          ) : null}
        </div>
        {paceMark ? (
          <span
            aria-hidden
            className="absolute inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={paceMark.tick}
          />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">
            {timeLeft !== null
              ? gt("{remaining}% left · {timeLeft}% of the window left", { remaining, timeLeft })
              : gt("{remaining}% left", { remaining })}
          </span>
          {timeLeft !== null ? (
            <span className="text-muted-foreground">
              <T>The line is where even spending would be.</T>
            </span>
          ) : null}
          {resetsAt ? (
            <span className="text-muted-foreground">
              {resetsIn
                ? gt("Resets {resetsAt} · {resetsIn}", { resetsAt, resetsIn })
                : gt("Resets {resetsAt}", { resetsAt })}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

export function LimitWindows({
  driver,
  accentColor,
  windows,
  now,
  compact = false,
}: {
  readonly driver: ServerProvider["driver"];
  readonly accentColor?: string | undefined;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  readonly now: number;
  readonly compact?: boolean;
}) {
  const color = normalizeProviderAccentColor(accentColor) ?? barColor(driver);
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      className={
        compact
          ? "grid grid-cols-[minmax(0,9rem)_minmax(3rem,1fr)_auto] gap-x-3 gap-y-0.5"
          : "grid grid-cols-[11rem_minmax(0,1fr)_7rem] gap-x-4 gap-y-1"
      }
    >
      {windows.map((window) => {
        const pace = paceOf(window, now);
        const resetsIn = formatResetsIn(window, now, m);
        return (
          <Fragment key={window.id}>
            <span className="flex min-w-0 items-center gap-2 text-xs">
              <span className="truncate text-muted-foreground">{window.label}</span>
              <span className="ms-auto shrink-0 font-medium text-foreground tabular-nums">
                {gt("{remaining}% left", { remaining: remainingPercent(window) })}
              </span>
            </span>
            <WindowBar color={color} window={window} now={now} />
            <span className="flex items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
              {pace ? <PaceIcon pace={pace} /> : null}
              <span className="ms-auto shrink-0">{resetsIn ?? ""}</span>
            </span>
          </Fragment>
        );
      })}
    </div>
  );
}

export function ResetCredits({
  environmentId,
  input,
  credits,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly input: ProviderConsumeResetCreditInput;
  readonly credits: ServerProviderResetCredits;
  readonly now: number;
}) {
  const { canManageProviders, choice, confirming, setConfirming, confirm, busy, status, redeem } =
    useResetCredit(environmentId);
  const gt = useGT();
  const m = useMessages();
  if (credits.availableCount === 0 && status === null) return null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {resetCreditChoices(credits, input, now, false, m).map((choice) => (
        <div key={choice.key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="tabular-nums">{choice.summary}</span>
          {choice.availableCount > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canManageProviders}
              onClick={() => confirm(choice)}
            >
              {busy ? gt("Using…") : choice.actionLabel}
            </Button>
          ) : null}
        </div>
      ))}
      {status ? <span className="text-foreground">{status}</span> : null}
      <ResetCreditDialog
        open={confirming}
        onOpenChange={setConfirming}
        choice={choice}
        onConfirm={() => void redeem()}
        disabled={!canManageProviders}
      />
    </div>
  );
}

export function isUsageLimitProviderVisible(
  provider: {
    readonly driver: string;
    readonly instanceId?: string | null | undefined;
    readonly displayName?: string | null | undefined;
    readonly acpRegistryAgentId?: string | null | undefined;
  },
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): boolean {
  if (hiddenProviders.size === 0) return true;
  const isDsh =
    resolveAgentBrandId(provider.acpRegistryAgentId) === "dsh" ||
    resolveAgentBrandId(provider.instanceId) === "dsh" ||
    resolveAgentBrandId(provider.displayName) === "dsh";
  const kind = isDsh
    ? "dsh"
    : resolveUsageProviderKind({
        driver: provider.driver,
        providerInstanceId: provider.instanceId ?? undefined,
        agentId: provider.acpRegistryAgentId ?? undefined,
      });
  return !hiddenProviders.has(kind);
}

/** Advance now only on explicit refresh to avoid page repaints from ticking. */
export function UsageLimitsSection({
  selectedEnvironmentIds,
  hiddenProviders,
  now,
  refreshSignal = 0,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
  readonly refreshSignal?: number;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const antigravityVisible = !hiddenProviders.has("antigravity");
  const hasAntigravityProvider = [...presentations].some(
    ([id, presentation]) =>
      (selectedEnvironmentIds === null || selectedEnvironmentIds.has(id)) &&
      (presentation.serverConfig?.providers ?? []).some(
        (provider) => provider.driver === "antigravity",
      ),
  );
  const officialAgyQuota = useOfficialAntigravityQuota({
    enabled: antigravityVisible && hasAntigravityProvider,
    refreshSignal,
  });
  const mappedAgyLimits = mapOfficialAntigravityToUsageLimits(officialAgyQuota.snapshot);
  const agyStatusNote = formatOfficialAntigravityStatusNote(
    officialAgyQuota.snapshot,
    officialAgyQuota.error,
  );
  const selected = new Map(
    [...presentations].flatMap(([id, presentation]) => {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
      const config = presentation.serverConfig;
      if (config === null) return [[id, presentation] as const];
      const nextProviders = config.providers
        .filter((provider) => isUsageLimitProviderVisible(provider, hiddenProviders))
        .map((provider) => {
          if (provider.driver !== "antigravity") return provider;
          // 优先注入 Daemon 安全官方 `agy` 缓存额度，消除误导性的 `Antigravity ACP does not expose quota...` 告警条。
          if (mappedAgyLimits !== null) {
            return {
              ...provider,
              usageLimits: mappedAgyLimits,
            };
          }
          if (provider.usageLimits?.unavailable?.reason === "unsupported") {
            return {
              ...provider,
              usageLimits: undefined,
            };
          }
          return provider;
        });
      const nextSources =
        hiddenProviders.size === 0
          ? config.usageLimitSources
          : config.usageLimitSources?.flatMap((source) => {
              const accounts = source.accounts.filter((account) =>
                isUsageLimitProviderVisible(
                  {
                    driver: account.driver,
                    instanceId: account.id,
                    displayName: source.label,
                  },
                  hiddenProviders,
                ),
              );
              return accounts.length === 0 && source.accounts.length > 0
                ? []
                : [{ ...source, accounts }];
            });
      return [
        [
          id,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: nextProviders,
              usageLimitSources: nextSources,
            },
          },
        ] as const,
      ];
    }),
  );
  const gt = useGT();
  const showOfficialAgyMeta =
    antigravityVisible &&
    hasAntigravityProvider &&
    (mappedAgyLimits !== null || officialAgyQuota.loading || agyStatusNote !== null);
  return (
    <div className="flex flex-col gap-5">
      <UsageLimitsPooled presentations={selected} now={now} />
      {showOfficialAgyMeta ? (
        <div
          data-testid="usage-antigravity-official-cache-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-foreground/[0.08] bg-foreground/[0.03] px-3.5 py-2.5 text-xs text-muted-foreground"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              <T>Antigravity official cache</T>
            </span>
            {mappedAgyLimits !== null ? (
              <>
                <span aria-hidden>·</span>
                <span className="tabular-nums">
                  {officialAgyQuota.remainingCredits !== null
                    ? gt("{credits} Credits remaining", {
                        credits: officialAgyQuota.remainingCredits.toLocaleString(),
                      })
                    : gt("From official agy CLI (15m cached)")}
                </span>
                {officialAgyQuota.stale ? (
                  <span className="rounded bg-foreground/[0.08] px-1.5 py-0.5 text-3xs text-foreground/80">
                    <T>Refreshing…</T>
                  </span>
                ) : null}
              </>
            ) : officialAgyQuota.loading ? (
              <span>
                <T>Loading official agy quota cache…</T>
              </span>
            ) : agyStatusNote ? (
              <span>{agyStatusNote}</span>
            ) : null}
          </div>
          {officialAgyQuota.snapshot?.fetchedAtIso ? (
            <span className="text-3xs text-muted-foreground/85 tabular-nums">
              {gt("Cached {time}", {
                time: new Date(officialAgyQuota.snapshot.fetchedAtIso).toLocaleTimeString(),
              })}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
