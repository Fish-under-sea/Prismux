import type { ReactNode } from "react";
import { msg } from "gt-react";
import { m } from "../../../../i18n/messages";
import type { PrismuxDaemonClient } from "../../../daemonClient";
import { pluginStatusHook, QQ_STATUS_ROUTE, watchActivePlugin } from "../pluginStatusStore";
import type { PluginLiveSummary } from "../SettingsPluginSidebarFooter";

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

const useQQStatus = pluginStatusHook(
  async (daemon, signal) => {
    const status = await daemon.requestJson<{
      wsConnected?: boolean;
      runtime?: { phase?: string; activeMode?: string; botUin?: string | null };
    }>(QQ_STATUS_ROUTE, { signal });
    const { phase, activeMode, botUin } = status.runtime ?? {};
    return { wsConnected: status.wsConnected, runtime: { phase, activeMode, botUin } };
  },
  null,
  undefined,
  watchActivePlugin("qq", QQ_STATUS_ROUTE),
);

export function QqSidebarStatus({
  daemon,
  subtitle,
  children,
}: {
  readonly daemon: PrismuxDaemonClient;
  readonly subtitle: string;
  readonly children: (summary: PluginLiveSummary) => ReactNode;
}) {
  const { status } = useQQStatus(daemon);
  return children(summarizePluginStatus(status, subtitle));
}
