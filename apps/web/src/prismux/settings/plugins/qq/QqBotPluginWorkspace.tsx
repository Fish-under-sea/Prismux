import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2Icon,
  DownloadCloudIcon,
  ExternalLinkIcon,
  HeartHandshakeIcon,
  LayersIcon,
  LaptopIcon,
  PlayIcon,
  QrCodeIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";

import { cn } from "../../../../lib/utils";
import { SettingsPageContainer } from "../../../../components/settings/settingsLayout";
import { Button } from "../../../../components/ui/button";
import { Input } from "../../../../components/ui/input";
import { Switch } from "../../../../components/ui/switch";
import { useOptionalPrismuxRuntime } from "../../../PrismuxRuntimeProvider";
import { resolvePrismuxLogoSrc } from "../../../PrismuxBootSplash";

type QqRuntimeMode = "win-local" | "win-isolated" | "wsl-linux";

interface QqProcessInfo {
  readonly pid: number;
  readonly name: string;
  readonly windowTitle: string;
  readonly executablePath: string;
  readonly memoryMb: number;
}

interface WslDistroInfo {
  readonly name: string;
  readonly state: string;
  readonly version: number;
  readonly isDefault: boolean;
}

interface WslDependencyReport {
  readonly distro: string;
  readonly hasNode24: boolean;
  readonly nodeVersion: string | null;
  readonly hasXvfb: boolean;
  readonly hasLinuxQq: boolean;
  readonly hasCaptureTool: boolean;
  readonly hasNeroNet: boolean;
}

interface QqModeAvailability {
  readonly mode: QqRuntimeMode;
  readonly available: boolean;
  readonly readiness: "ready" | "needs_setup" | "unavailable";
  readonly summary: string;
  readonly blockers: readonly string[];
}

interface QqEnvironmentReport {
  readonly platform: string;
  readonly checkedAt: number;
  readonly nodeVersion: string;
  readonly windowsQqExecutable: string | null;
  readonly runningQqProcesses: readonly QqProcessInfo[];
  readonly neronetWinInstalled: boolean;
  readonly neronetWinDir: string;
  readonly wslAvailable: boolean;
  readonly wslDistros: readonly WslDistroInfo[];
  readonly selectedWslReport: WslDependencyReport | null;
  readonly modes: Readonly<Record<QqRuntimeMode, QqModeAvailability>>;
}

interface QqQrSnapshot {
  readonly phase: string;
  readonly mode: QqRuntimeMode;
  readonly imageDataUrl: string | null;
  readonly message: string;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
  readonly targetPid: number | null;
  readonly hintAutoLogin: boolean;
}

interface QqModeSettings {
  readonly activeMode: QqRuntimeMode;
  readonly winLocalBotPid: number | null;
  readonly winLocalAdminPid: number | null;
  readonly winLocalStatusPort: number;
  readonly winLocalWsPort: number;
  readonly winIsolatedQqPath: string;
  readonly winIsolatedStatusPort: number;
  readonly winIsolatedWsPort: number;
  readonly winIsolatedHttpPort: number;
  readonly winIsolatedWebUiPort: number;
  readonly winIsolatedAutoHideOnReady: boolean;
  readonly wslDistro: string;
  readonly wslDisplay: string;
  readonly wslStatusPort: number;
  readonly wslWsPort: number;
  readonly wslHttpPort: number;
  readonly licenseAccepted: boolean;
  readonly licenseAcceptedAt: number | null;
  readonly licenseAcceptedVersion: string | null;
}

interface NeroNetAttribution {
  readonly projectName: string;
  readonly repositoryUrl: string;
  readonly licenseName: string;
  readonly licenseUrl: string;
  readonly eulaUrl: string;
  readonly requiredNotice: string;
  readonly recommendedVersion: string;
  readonly nonCommercialSummary: string;
  readonly riskNotice: string;
}

interface QqPluginStatusResponse {
  readonly disposed: boolean;
  readonly wsConnected: boolean;
  readonly config: {
    readonly mode: "forward-ws" | "reverse-ws";
    readonly wsUrl: string;
    readonly ownerQqId: string;
    readonly authorizedGroups: readonly string[];
    readonly implementation?: string;
    readonly botQqId?: string;
    readonly hasAccessToken: boolean;
  };
  readonly runtime: {
    readonly phase: string;
    readonly activeMode: QqRuntimeMode;
    readonly statusMessage: string;
    readonly lastError: string | null;
    readonly managedPid: number | null;
    readonly isolatedQqPid: number | null;
    readonly botUin: string | null;
    readonly installProgress: {
      readonly active: boolean;
      readonly phase: string;
      readonly percent: number;
      readonly message: string;
      readonly error?: string;
    };
    readonly qr: QqQrSnapshot;
    readonly settings: QqModeSettings;
    readonly attribution: NeroNetAttribution;
    readonly runtimeInstalled: {
      readonly winX64: boolean;
      readonly linuxX64Cached: boolean;
    };
  };
}

interface QqLogEntry {
  readonly id: number;
  readonly timestamp: number;
  readonly level: "info" | "warn" | "error";
  readonly source: string;
  readonly message: string;
}

const MODE_CARDS: ReadonlyArray<{
  readonly mode: QqRuntimeMode;
  readonly title: string;
  readonly badge: string;
  readonly desc: string;
  readonly icon: typeof LaptopIcon;
}> = [
  {
    mode: "win-local",
    title: "本机 Windows QQ",
    badge: "推荐 · 轻量直连",
    desc: "借助本机已登录的 Windows NTQQ 运行 NeroNet；支持多 QQ 环境下显式指定机器人 PID 与主号免疫排除。",
    icon: LaptopIcon,
  },
  {
    mode: "win-isolated",
    title: "Windows 独立隔离实例",
    badge: "无 WSL · 沙箱隔离",
    desc: "无需 WSL/Docker，使用独立数据目录与沙箱环境变量启动第二个隔离 QQ 进程，自动排除个人主号并在登录后最小化隐藏。",
    icon: LayersIcon,
  },
  {
    mode: "wsl-linux",
    title: "WSL2 Linux 隔离运行",
    badge: "24h 挂机 · 彻底隔离",
    desc: "在 WSL2 发行版内通过 Xvfb 虚拟屏幕运行 Linux QQ 与 NeroNet，全程无 Windows 窗口打扰，内置虚拟屏扫码同步。",
    icon: TerminalIcon,
  },
];

const FALLBACK_ATTRIBUTION: NeroNetAttribution = {
  projectName: "RinkaSK/NeroNet",
  repositoryUrl: "https://github.com/RinkaSK/NeroNet",
  licenseName: "PolyForm Noncommercial License 1.0.0",
  licenseUrl: "https://github.com/RinkaSK/NeroNet/blob/main/LICENSE",
  eulaUrl: "https://github.com/RinkaSK/NeroNet/blob/main/EULA.md",
  requiredNotice: "Required Notice: Copyright 2026 NeroNet 项目组",
  recommendedVersion: "2.1.1",
  nonCommercialSummary:
    "NeroNet 仅按需下载至插件隔离目录运行，不包含在 Prismux MIT 主源码或桌面安装包内。依据 PolyForm Noncommercial License 1.0.0，仅限个人、学习、研究与非商业用途使用。",
  riskNotice:
    "NeroNet 与腾讯无任何关联；以非官方方式接入 QQ 可能违反服务条款并存在账号受限风险，建议使用专用小号并自行评估承担风险。",
};

const API_BASE = "/v1/plugins/runtime/qq";

export function QqBotPluginWorkspace() {
  const runtime = useOptionalPrismuxRuntime();
  const daemon = runtime?.daemon;

  const [status, setStatus] = useState<QqPluginStatusResponse | null>(null);
  const [envReport, setEnvReport] = useState<QqEnvironmentReport | null>(null);
  const [logs, setLogs] = useState<readonly QqLogEntry[]>([]);
  const [logLevelFilter, setLogLevelFilter] = useState<"all" | "info" | "warn" | "error">("all");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [wslManualHint, setWslManualHint] = useState<string | null>(null);

  // Editable OneBot routing form state
  const [ownerQqId, setOwnerQqId] = useState("10001");
  const [groupsText, setGroupsText] = useState("");
  const [wsUrl, setWsUrl] = useState("ws://127.0.0.1:3001");
  const [oneBotMode, setOneBotMode] = useState<"forward-ws" | "reverse-ws">("forward-ws");
  const [accessTokenInput, setAccessTokenInput] = useState("");
  const [configHydrated, setConfigHydrated] = useState(false);

  // Editable isolated / WSL inputs
  const [isolatedQqPath, setIsolatedQqPath] = useState("");
  const [wslDistroInput, setWslDistroInput] = useState("");
  const [wslDisplayInput, setWslDisplayInput] = useState(":99");

  // Loopback quick test state
  const [loopbackType, setLoopbackType] = useState<"private" | "group">("private");
  const [loopbackText, setLoopbackText] = useState("你好主秘书，汇报一下当前状态");
  const [loopbackGroupId, setLoopbackGroupId] = useState("");
  const [loopbackResult, setLoopbackResult] = useState<string | null>(null);

  const loadStatusAndLogs = useCallback(async () => {
    if (!daemon) return;
    try {
      const [statusRes, logsRes] = await Promise.all([
        daemon.requestJson<QqPluginStatusResponse>(`${API_BASE}/status`),
        daemon.requestJson<{ logs?: QqLogEntry[] }>(`${API_BASE}/logs?limit=200`),
      ]);
      setStatus(statusRes);
      setLogs(Array.isArray(logsRes.logs) ? logsRes.logs : []);
      if (!configHydrated && statusRes?.config) {
        setOwnerQqId(statusRes.config.ownerQqId || "10001");
        setGroupsText((statusRes.config.authorizedGroups ?? []).join(", "));
        setWsUrl(statusRes.config.wsUrl || "ws://127.0.0.1:3001");
        setOneBotMode(statusRes.config.mode === "reverse-ws" ? "reverse-ws" : "forward-ws");
        setIsolatedQqPath(statusRes.runtime.settings.winIsolatedQqPath || "");
        setWslDistroInput(statusRes.runtime.settings.wslDistro || "");
        setWslDisplayInput(statusRes.runtime.settings.wslDisplay || ":99");
        setConfigHydrated(true);
      }
    } catch (err) {
      setFeedback({
        tone: "error",
        text: `无法读取 QQBOT 插件状态：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [configHydrated, daemon]);

  const loadEnvironment = useCallback(async () => {
    if (!daemon) return;
    try {
      const report = await daemon.requestJson<QqEnvironmentReport>(`${API_BASE}/env-detect`);
      setEnvReport(report);
      if (report.windowsQqExecutable && !isolatedQqPath) {
        setIsolatedQqPath(report.windowsQqExecutable);
      }
      if (!wslDistroInput && report.wslDistros.length > 0) {
        const preferred =
          report.wslDistros.find((d) => d.isDefault && d.version >= 2) ?? report.wslDistros[0];
        if (preferred) setWslDistroInput(preferred.name);
      }
    } catch {
      // Non-fatal: env report can be refreshed manually
    }
  }, [daemon, isolatedQqPath, wslDistroInput]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- polls live QQBOT daemon plugin runtime state and environment report
  useEffect(() => {
    void loadStatusAndLogs();
    void loadEnvironment();
    const timer = window.setInterval(() => {
      void loadStatusAndLogs();
    }, 3500);
    return () => window.clearInterval(timer);
  }, [loadEnvironment, loadStatusAndLogs]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    setFeedback(null);
    try {
      await fn();
      await loadStatusAndLogs();
    } catch (err) {
      setFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const activeMode: QqRuntimeMode = status?.runtime.activeMode ?? "win-local";
  const settings = status?.runtime.settings;
  const attribution = status?.runtime.attribution ?? FALLBACK_ATTRIBUTION;
  const phase = status?.runtime.phase ?? "stopped";
  const qr = status?.runtime.qr;
  const installProgress = status?.runtime.installProgress;
  const logoSrc = resolvePrismuxLogoSrc();

  const phaseBadge = (() => {
    if (phase === "ready" || status?.wsConnected) {
      return {
        label: status?.runtime.botUin ? `在线 · ${status.runtime.botUin}` : "在线运行中",
        cls: "border-emerald-500/40 bg-emerald-500/15 text-emerald-400",
      };
    }
    if (phase === "waiting_login" || phase === "starting" || phase === "installing") {
      return {
        label:
          phase === "installing"
            ? "部署运行时…"
            : phase === "starting"
              ? "启动中…"
              : "等待扫码登录",
        cls: "border-amber-500/40 bg-amber-500/15 text-amber-400",
      };
    }
    if (phase === "error") {
      return {
        label: "运行异常",
        cls: "border-destructive/40 bg-destructive/15 text-destructive",
      };
    }
    return {
      label: "已停止",
      cls: "border-border/70 bg-muted/40 text-muted-foreground",
    };
  })();

  const filteredLogs =
    logLevelFilter === "all" ? logs : logs.filter((entry) => entry.level === logLevelFilter);

  const postJson = useCallback(
    async <T = unknown,>(path: string, payload: Record<string, unknown> = {}): Promise<T> => {
      if (!daemon) {
        throw new Error("Prismux Daemon 尚未连接");
      }
      return daemon.requestJson<T>(path, {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    [daemon],
  );

  const handleSelectMode = async (mode: QqRuntimeMode) => {
    await runAction(`mode:${mode}`, async () => {
      await postJson(`${API_BASE}/mode/settings`, { activeMode: mode });
      const defaultPort = mode === "win-isolated" ? 3011 : mode === "wsl-linux" ? 3021 : 3001;
      setWsUrl(`ws://127.0.0.1:${defaultPort}`);
      setFeedback({ tone: "ok", text: `已切换至「${MODE_CARDS.find((c) => c.mode === mode)?.title}」` });
    });
  };

  const handleAcceptLicense = async (accepted: boolean) => {
    await runAction("license", async () => {
      await postJson(`${API_BASE}/license/accept`, { accepted });
      setFeedback({
        tone: "ok",
        text: accepted
          ? "已确认 PolyForm Noncommercial 1.0.0 许可与风控须知，现可按需安装并启动 NeroNet。"
          : "已撤回许可确认。",
      });
    });
  };

  const handleInstallNeroNet = async (platform: "win-x64" | "linux-x64" | "linux-x64-with-node") => {
    await runAction(`install:${platform}`, async () => {
      await postJson(`${API_BASE}/runtime/install`, { platform });
      await loadEnvironment();
      setFeedback({ tone: "ok", text: `NeroNet ${attribution.recommendedVersion} (${platform}) 下载并校验完成！` });
    });
  };

  const handleInstallWindowsQq = async () => {
    await runAction("install-win-qq", async () => {
      const res = await postJson<{ message?: string; downloadUrl?: string }>(
        `${API_BASE}/deps/install-win-qq`,
        { launchInstaller: true },
      );
      await loadEnvironment();
      setFeedback({
        tone: "ok",
        text: res.message ?? "已启动官方 Windows QQ 下载与安装流程。",
      });
    });
  };

  const handleProvisionWsl = async () => {
    await runAction("provision-wsl", async () => {
      setWslManualHint(null);
      const res = await postJson<{ ok?: boolean; message?: string; manualHint?: string }>(
        `${API_BASE}/deps/provision-wsl`,
        { distro: wslDistroInput.trim() || envReport?.selectedWslReport?.distro || "" },
      );
      await loadEnvironment();
      if (res.manualHint) {
        setWslManualHint(res.manualHint);
      }
      setFeedback({
        tone: res.ok === false ? "error" : "ok",
        text: res.message ?? "WSL 依赖补齐流程已完成。",
      });
    });
  };

  const handleStart = async () => {
    await runAction("start", async () => {
      await postJson(`${API_BASE}/mode/settings`, {
        activeMode,
        winIsolatedQqPath: isolatedQqPath.trim(),
        wslDistro: wslDistroInput.trim(),
        wslDisplay: wslDisplayInput.trim() || ":99",
      });
      await postJson(`${API_BASE}/mode/start`, { mode: activeMode });
      setFeedback({ tone: "ok", text: "实例启动指令已发出，正在同步登录与就绪状态。" });
    });
  };

  const handleStop = async () => {
    await runAction("stop", async () => {
      await postJson(`${API_BASE}/mode/stop`, {});
      setFeedback({ tone: "ok", text: "已优雅停止 QQBOT 实例并回收子进程。" });
    });
  };

  const handleRefreshQr = async () => {
    await runAction("qr", async () => {
      await postJson(`${API_BASE}/qr/refresh`, {});
    });
  };

  const handleSaveOneBotConfig = async () => {
    await runAction("save-config", async () => {
      const authorizedGroups = groupsText
        .split(/[\s,，;；]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      await postJson(`${API_BASE}/config`, {
        mode: oneBotMode,
        wsUrl: wsUrl.trim(),
        ownerQqId: ownerQqId.trim(),
        authorizedGroups,
        implementation: "neronet",
        ...(accessTokenInput.trim().length > 0 ? { accessToken: accessTokenInput.trim() } : {}),
      });
      setAccessTokenInput("");
      setFeedback({ tone: "ok", text: "OneBot v11 路由与群聊白名单配置已保存（Token 已加密存储）。" });
    });
  };

  const handleRunLoopback = async () => {
    await runAction("loopback", async () => {
      const res = await postJson<unknown>(`${API_BASE}/loopback`, {
        messageType: loopbackType,
        text: loopbackText,
        ...(loopbackType === "group"
          ? { groupId: loopbackGroupId.trim() || "100001", mentionsBot: true }
          : {}),
      });
      setLoopbackResult(JSON.stringify(res, null, 2));
    });
  };

  const handleSetWinPids = async (patch: { winLocalBotPid?: number | null; winLocalAdminPid?: number | null }) => {
    await runAction("pids", async () => {
      await postJson(`${API_BASE}/mode/settings`, patch);
      setFeedback({ tone: "ok", text: "本机 QQ 进程绑定策略已更新。" });
    });
  };

  return (
    <SettingsPageContainer width="full">
      <div data-qqbot-workspace="true" className="flex flex-col gap-6 pb-8">
        {/* Hero Status Header */}
        <section className="pmx-step-card flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
          <div className="flex min-w-0 items-center gap-4">
            <div className="relative flex size-13 shrink-0 items-center justify-center rounded-2xl border border-border/70 bg-background/80 shadow-sm">
              <img
                src={logoSrc}
                alt="QQBOT"
                className="size-8 rounded-md object-contain select-none"
                draggable={false}
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-semibold tracking-tight text-foreground">QQBOT</h1>
                <span className={cn("rounded-full border px-2.5 py-0.5 text-xs font-medium", phaseBadge.cls)}>
                  {phaseBadge.label}
                </span>
                <span className="rounded-full border border-border/60 bg-muted/30 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                  OneBot v11 · NeroNet {attribution.recommendedVersion}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {status?.runtime.statusMessage ?? "纯插件隔离运行：私聊直通 Prismux 主秘书，群聊物理锁死独立 SQLite 命名空间。"}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void runAction("detect", loadEnvironment)}
            >
              <RefreshCwIcon className={cn("size-3.5", busyAction === "detect" && "animate-spin")} />
              刷新探测
            </Button>
            {phase === "stopped" || phase === "error" ? (
              <Button
                size="sm"
                disabled={busyAction !== null || !settings?.licenseAccepted}
                onClick={() => void handleStart()}
              >
                <PlayIcon className="size-3.5" />
                启动实例
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction("restart", async () => {
                      await postJson(`${API_BASE}/mode/restart`, { mode: activeMode });
                    })
                  }
                >
                  <RotateCcwIcon className="size-3.5" />
                  重启
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busyAction !== null}
                  onClick={() => void handleStop()}
                >
                  <SquareIcon className="size-3.5" />
                  停止实例
                </Button>
              </>
            )}
          </div>
        </section>

        {feedback ? (
          <div
            role="status"
            className={cn(
              "flex items-center gap-2 rounded-xl border px-4 py-2.5 text-xs",
              feedback.tone === "ok"
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-400"
                : "border-destructive/40 bg-destructive/10 text-destructive",
            )}
          >
            {feedback.tone === "ok" ? (
              <CheckCircle2Icon className="size-4 shrink-0" />
            ) : (
              <ShieldAlertIcon className="size-4 shrink-0" />
            )}
            <span className="min-w-0 flex-1">{feedback.text}</span>
          </div>
        ) : null}

        {/* License & On-Demand Runtime Installer Gate */}
        <section className="pmx-step-card rounded-2xl p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <DownloadCloudIcon className="size-4 text-primary" />
                <span>NeroNet 按需运行时与非商业许可确认</span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {attribution.nonCommercialSummary}
              </p>
              <p className="text-xs leading-relaxed text-amber-400/90">
                {attribution.riskNotice}
              </p>
            </div>
            <div className="flex flex-col items-end gap-2">
              <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-xs">
                <Switch
                  checked={settings?.licenseAccepted === true}
                  disabled={busyAction !== null}
                  onCheckedChange={(checked) => void handleAcceptLicense(Boolean(checked))}
                />
                <span className="font-medium text-foreground">
                  我已阅读并同意 PolyForm 非商业许可与账号风险须知
                </span>
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant={status?.runtime.runtimeInstalled.winX64 ? "outline" : "default"}
                  disabled={busyAction !== null || !settings?.licenseAccepted}
                  onClick={() => void handleInstallNeroNet("win-x64")}
                >
                  <DownloadCloudIcon className="size-3.5" />
                  {status?.runtime.runtimeInstalled.winX64
                    ? `重新校准 Windows 运行时 (${attribution.recommendedVersion})`
                    : `一键下载校验 Windows 运行时 (${attribution.recommendedVersion})`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null || !settings?.licenseAccepted}
                  onClick={() => void handleInstallNeroNet("linux-x64")}
                >
                  <DownloadCloudIcon className="size-3.5" />
                  {status?.runtime.runtimeInstalled.linuxX64Cached
                    ? "重新缓存 Linux/WSL 运行时包"
                    : "预缓存 Linux/WSL 运行时包"}
                </Button>
              </div>
            </div>
          </div>

          {installProgress && (installProgress.active || installProgress.phase === "error") ? (
            <div className="mt-3 rounded-xl border border-border/60 bg-background/40 p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="text-foreground">{installProgress.message}</span>
                <span className="font-mono tabular-nums text-muted-foreground">
                  {installProgress.percent}%
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-200"
                  style={{ width: `${Math.max(4, Math.min(100, installProgress.percent))}%` }}
                />
              </div>
            </div>
          ) : null}
        </section>

        {/* Three-Mode Selector */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground">运行模式选择（三模式合一）</h2>
            <span className="text-xs text-muted-foreground">
              所有数据与运行时严格隔离在插件自有目录，卸载即清理
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            {MODE_CARDS.map((card) => {
              const Icon = card.icon;
              const selected = activeMode === card.mode;
              const availability = envReport?.modes[card.mode];
              const readinessBadge =
                availability?.readiness === "ready"
                  ? { label: "环境就绪", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/35" }
                  : availability?.readiness === "needs_setup"
                    ? { label: "需补齐依赖", cls: "bg-amber-500/15 text-amber-400 border-amber-500/35" }
                    : availability?.readiness === "unavailable"
                      ? { label: "当前不可用", cls: "bg-muted text-muted-foreground border-border/60" }
                      : { label: "检测中…", cls: "bg-muted text-muted-foreground border-border/60" };

              const needsWinQq =
                (card.mode === "win-local" || card.mode === "win-isolated") &&
                envReport !== null &&
                !envReport.windowsQqExecutable &&
                envReport.runningQqProcesses.length === 0;
              const needsWinNeroNet =
                (card.mode === "win-local" || card.mode === "win-isolated") &&
                status !== null &&
                !status.runtime.runtimeInstalled.winX64;
              const needsWslProvision =
                card.mode === "wsl-linux" &&
                availability?.readiness === "needs_setup";

              return (
                <div
                  key={card.mode}
                  role="button"
                  tabIndex={0}
                  data-qq-mode-card={card.mode}
                  data-selected={selected ? "true" : "false"}
                  aria-pressed={selected}
                  onClick={() => {
                    if (busyAction === null) void handleSelectMode(card.mode);
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === "Enter" || e.key === " ") && busyAction === null) {
                      e.preventDefault();
                      void handleSelectMode(card.mode);
                    }
                  }}
                  style={
                    selected
                      ? {
                          borderColor: "var(--pmx-accent, var(--primary))",
                          borderWidth: "1.5px",
                          backgroundImage:
                            "linear-gradient(145deg, color-mix(in srgb, var(--pmx-accent, var(--primary)) 16%, transparent) 0%, color-mix(in srgb, var(--pmx-accent, var(--primary)) 4%, transparent) 55%, transparent 100%)",
                          boxShadow:
                            "0 0 0 1px color-mix(in srgb, var(--pmx-accent, var(--primary)) 42%, transparent), 0 10px 28px -14px color-mix(in srgb, var(--pmx-accent, var(--primary)) 55%, transparent)",
                        }
                      : undefined
                  }
                  className={cn(
                    "pmx-step-card relative flex cursor-pointer flex-col gap-2.5 overflow-hidden rounded-2xl p-4 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    !selected && "opacity-85 hover:opacity-100 hover:border-foreground/25",
                  )}
                >
                  {selected ? (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-3 start-0 w-[3px] rounded-r-full"
                      style={{ backgroundColor: "var(--pmx-accent, var(--primary))" }}
                    />
                  ) : null}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span
                        className="flex size-8 items-center justify-center rounded-lg transition-colors"
                        style={
                          selected
                            ? {
                                backgroundColor: "color-mix(in srgb, var(--pmx-accent, var(--primary)) 22%, transparent)",
                                color: "var(--pmx-accent-text, var(--primary))",
                              }
                            : {
                                backgroundColor: "color-mix(in srgb, var(--foreground) 8%, transparent)",
                                color: "var(--muted-foreground)",
                              }
                        }
                      >
                        <Icon className="size-4" />
                      </span>
                      <div>
                        <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                          <span>{card.title}</span>
                          {selected ? (
                            <span
                              data-mode-selected-badge="true"
                              className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                              style={{
                                backgroundColor: "var(--pmx-accent, var(--primary))",
                                color: "var(--pmx-accent-ink, #090d0b)",
                              }}
                            >
                              ✓ 已选
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[11px] text-muted-foreground">{card.badge}</div>
                      </div>
                    </div>
                    <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium", readinessBadge.cls)}>
                      {readinessBadge.label}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{card.desc}</p>
                  {availability ? (
                    <div className="mt-auto space-y-2 border-t border-border/50 pt-2.5 text-[11px] text-muted-foreground">
                      <div>{availability.summary}</div>
                      {availability.blockers.length > 0 ? (
                        <ul className="list-disc space-y-0.5 pl-4 text-amber-400/90">
                          {availability.blockers.map((b) => (
                            <li key={b}>{b}</li>
                          ))}
                        </ul>
                      ) : null}
                      {needsWinQq || needsWinNeroNet || needsWslProvision ? (
                        <div
                          className="flex flex-wrap gap-1.5 pt-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {needsWinQq ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busyAction !== null}
                              onClick={() => void handleInstallWindowsQq()}
                            >
                              <DownloadCloudIcon className="size-3" />
                              {busyAction === "install-win-qq" ? "下载官方 QQ 中…" : "联网下载官方 Windows QQ"}
                            </Button>
                          ) : null}
                          {needsWinNeroNet ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busyAction !== null || !settings?.licenseAccepted}
                              onClick={() => void handleInstallNeroNet("win-x64")}
                            >
                              <DownloadCloudIcon className="size-3" />
                              下载 NeroNet 运行时
                            </Button>
                          ) : null}
                          {needsWslProvision ? (
                            <Button
                              size="xs"
                              variant="default"
                              disabled={busyAction !== null || !settings?.licenseAccepted}
                              onClick={() => void handleProvisionWsl()}
                            >
                              <DownloadCloudIcon className="size-3" />
                              {busyAction === "provision-wsl"
                                ? "自动补齐 WSL 依赖中…"
                                : "一键补齐 WSL 全部依赖"}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          {wslManualHint ? (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-300">
              <div className="font-semibold">WSL 需要 sudo 权限完成系统包安装，请复制执行：</div>
              <pre className="mt-1.5 overflow-x-auto rounded bg-black/30 p-2 font-mono text-[11px] select-text">
                {wslManualHint}
              </pre>
            </div>
          ) : null}
        </section>

        {/* Main Dual-Column Workbench */}
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
          {/* Left: QR Login & Mode-Specific Process / Sandbox / WSL Control */}
          <section className="pmx-step-card flex flex-col gap-4 rounded-2xl p-5 xl:col-span-6">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <QrCodeIcon className="size-4 text-primary" />
                <span>扫码登录与实例控制台</span>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() => void handleRefreshQr()}
              >
                <RefreshCwIcon className={cn("size-3.5", busyAction === "qr" && "animate-spin")} />
                刷新登录画面 / 二维码
              </Button>
            </div>

            {/* Unified QR Login Preview Stage */}
            <div
              data-qq-qr-stage="true"
              className="flex flex-col items-center justify-center rounded-xl border border-border/60 bg-background/50 p-4 text-center"
            >
              {qr?.phase === "online" ? (
                <div className="flex flex-col items-center gap-2 py-6">
                  <CheckCircle2Icon className="size-10 text-emerald-400" />
                  <div className="text-sm font-semibold text-foreground">{qr.message}</div>
                  <p className="text-xs text-muted-foreground">
                    OneBot v11 会话已就绪，可通过右侧配置测试私聊主秘书或群聊隔离转发。
                  </p>
                </div>
              ) : qr?.imageDataUrl ? (
                <div className="flex flex-col items-center gap-2.5">
                  <img
                    src={qr.imageDataUrl}
                    alt="QQ 扫码登录画面"
                    className="max-h-72 rounded-xl border border-border/70 bg-white object-contain shadow-sm"
                  />
                  <p className="text-xs text-foreground">{qr.message}</p>
                  {qr.hintAutoLogin ? (
                    <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-400">
                      提示：WSL 无头模式下首次扫码请务必勾选「自动登录」，重启后即可免扫码自动重连。
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 py-6">
                  <QrCodeIcon className="size-10 text-muted-foreground/60" />
                  <div className="text-xs font-medium text-foreground">
                    {qr?.message ?? "点击上方「启动实例」后即可在此同步扫码登录界面。"}
                  </div>
                  <p className="max-w-md text-[11px] text-muted-foreground">
                    {activeMode === "win-local"
                      ? "本机 QQ 模式：打开本机机器人 QQ 登录窗后点「刷新登录画面」可预览二维码，或在 QQ 窗口直接扫码完成挂载。"
                      : activeMode === "win-isolated"
                        ? "独立隔离模式：启动后会以沙箱目录拉起独立 QQ 并抓取其二维码窗口，登录成功后自动最小化隐藏。"
                        : "WSL2 模式：启动后自动拉起 Xvfb 虚拟屏与 Linux QQ，点击「刷新登录画面」即可同步虚拟屏中的二维码。"}
                  </p>
                </div>
              )}
            </div>

            {/* Mode-Specific Controls */}
            {activeMode === "win-local" ? (
              <div className="space-y-2.5 border-t border-border/50 pt-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">
                    本机 QQ 进程列表（防误接个人主号）
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    BotPid: {settings?.winLocalBotPid ?? "自动"} · 保护主号 AdminPid:{" "}
                    {settings?.winLocalAdminPid ?? "未设置"}
                  </span>
                </div>
                {envReport && envReport.runningQqProcesses.length > 0 ? (
                  <div className="space-y-1.5">
                    {envReport.runningQqProcesses.map((proc) => {
                      const isBot = settings?.winLocalBotPid === proc.pid;
                      const isAdmin = settings?.winLocalAdminPid === proc.pid;
                      return (
                        <div
                          key={proc.pid}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-mono font-medium text-foreground">
                              PID {proc.pid}{" "}
                              <span className="font-sans text-muted-foreground">
                                {proc.windowTitle || "QQNT 进程"} ({proc.memoryMb} MB)
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant={isBot ? "default" : "outline"}
                              onClick={() =>
                                void handleSetWinPids({
                                  winLocalBotPid: isBot ? null : proc.pid,
                                })
                              }
                            >
                              {isBot ? "已设为机器人" : "设为机器人"}
                            </Button>
                            <Button
                              size="xs"
                              variant={isAdmin ? "secondary" : "ghost"}
                              onClick={() =>
                                void handleSetWinPids({
                                  winLocalAdminPid: isAdmin ? null : proc.pid,
                                })
                              }
                            >
                              {isAdmin ? "已保护为主号" : "排除(主号)"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    当前未检测到运行中的 Windows QQ 进程；请先启动并登录机器人 QQ，再点击「刷新探测」。
                  </p>
                )}
              </div>
            ) : null}

            {activeMode === "win-isolated" ? (
              <div className="space-y-3 border-t border-border/50 pt-3">
                <div className="text-xs font-semibold text-foreground">
                  Windows 沙箱隔离参数（无 WSL）
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-muted-foreground">
                    NTQQ 可执行文件路径（支持本机安装或便携副本）
                  </label>
                  <Input
                    value={isolatedQqPath}
                    onChange={(e) => setIsolatedQqPath(e.target.value)}
                    placeholder="C:\Program Files\Tencent\QQNT\QQ.exe"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex items-center justify-between rounded-lg border border-border/60 bg-background/40 px-3 py-2 text-xs">
                  <div>
                    <div className="font-medium text-foreground">登录成功后自动最小化隐藏隔离窗口</div>
                    <div className="text-[11px] text-muted-foreground">
                      启动时会自动把当前已运行的所有个人 QQ PID 写入 -AdminPid 免疫名单
                    </div>
                  </div>
                  <Switch
                    checked={settings?.winIsolatedAutoHideOnReady !== false}
                    onCheckedChange={(checked) =>
                      void runAction("auto-hide", async () => {
                        await postJson(`${API_BASE}/mode/settings`, {
                          winIsolatedAutoHideOnReady: Boolean(checked),
                        });
                      })
                    }
                  />
                </div>
              </div>
            ) : null}

            {activeMode === "wsl-linux" ? (
              <div className="space-y-3 border-t border-border/50 pt-3">
                <div className="text-xs font-semibold text-foreground">WSL2 Linux 隔离环境配置</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-[11px] text-muted-foreground">目标 WSL 发行版</label>
                    <Input
                      value={wslDistroInput}
                      onChange={(e) => setWslDistroInput(e.target.value)}
                      placeholder={envReport?.wslDistros[0]?.name ?? "Ubuntu"}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-muted-foreground">Xvfb 虚拟显示编号</label>
                    <Input
                      value={wslDisplayInput}
                      onChange={(e) => setWslDisplayInput(e.target.value)}
                      placeholder=":99"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                {envReport?.selectedWslReport ? (
                  <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border/60 bg-background/40 p-2.5 text-[11px] sm:grid-cols-3">
                    <span>
                      Node 24:{" "}
                      <b className={envReport.selectedWslReport.hasNode24 ? "text-emerald-400" : "text-amber-400"}>
                        {envReport.selectedWslReport.nodeVersion ?? "缺失"}
                      </b>
                    </span>
                    <span>
                      Xvfb:{" "}
                      <b className={envReport.selectedWslReport.hasXvfb ? "text-emerald-400" : "text-amber-400"}>
                        {envReport.selectedWslReport.hasXvfb ? "已就绪" : "缺失"}
                      </b>
                    </span>
                    <span>
                      Linux QQ:{" "}
                      <b className={envReport.selectedWslReport.hasLinuxQq ? "text-emerald-400" : "text-amber-400"}>
                        {envReport.selectedWslReport.hasLinuxQq ? "已安装" : "未安装"}
                      </b>
                    </span>
                    <span>
                      截屏工具:{" "}
                      <b className={envReport.selectedWslReport.hasCaptureTool ? "text-emerald-400" : "text-amber-400"}>
                        {envReport.selectedWslReport.hasCaptureTool ? "已就绪" : "缺 imagemagick"}
                      </b>
                    </span>
                    <span>
                      NeroNet Linux:{" "}
                      <b className={envReport.selectedWslReport.hasNeroNet ? "text-emerald-400" : "text-amber-400"}>
                        {envReport.selectedWslReport.hasNeroNet ? "已部署" : "未部署"}
                      </b>
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          {/* Right: Chief Routing, Group Isolation & Loopback */}
          <section className="pmx-step-card flex flex-col gap-4 rounded-2xl p-5 xl:col-span-6">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <ShieldCheckIcon className="size-4 text-emerald-400" />
                <span>主秘书路由与群聊防泄密隔离</span>
              </div>
              <Button
                size="xs"
                disabled={busyAction !== null}
                onClick={() => void handleSaveOneBotConfig()}
              >
                保存路由配置
              </Button>
            </div>

            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/8 px-3.5 py-2.5 text-xs leading-relaxed text-emerald-300/95">
              物理记忆隔离保障：主人私聊直通主秘书槽位（`private/chief`）；群聊消息在 SQLite 查询底层硬编码绑定{" "}
              <code className="rounded bg-black/20 px-1 py-0.5 font-mono text-[11px]">
                social/qq-group-&lt;gid&gt;
              </code>
              ，物理杜绝向群友泄露私密记忆与工作区上下文。
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-muted-foreground">主人 QQ 号（私聊主秘书）</label>
                <Input
                  value={ownerQqId}
                  onChange={(e) => setOwnerQqId(e.target.value)}
                  placeholder="输入你的主号 QQ"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-muted-foreground">OneBot v11 WebSocket 地址</label>
                <Input
                  value={wsUrl}
                  onChange={(e) => setWsUrl(e.target.value)}
                  placeholder="ws://127.0.0.1:3001"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="text-[11px] font-medium text-muted-foreground">
                  授权群号白名单（逗号分隔；未在白名单内的群消息将直接丢弃）
                </label>
                <Input
                  value={groupsText}
                  onChange={(e) => setGroupsText(e.target.value)}
                  placeholder="例如：123456789, 987654321"
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <label className="text-[11px] font-medium text-muted-foreground">
                  OneBot Access Token（留空保持不变；
                  {status?.config.hasAccessToken ? "当前已加密保存" : "当前未设置"}）
                </label>
                <Input
                  type="password"
                  value={accessTokenInput}
                  onChange={(e) => setAccessTokenInput(e.target.value)}
                  placeholder="可选：填入 NeroNet 管理界面生成的访问令牌"
                  className="font-mono text-xs"
                />
              </div>
            </div>

            {/* Loopback Test Box */}
            <div className="mt-auto space-y-2.5 border-t border-border/50 pt-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground">本地环回自测（免发真实 QQ 消息）</span>
                <div className="flex items-center gap-1">
                  <Button
                    size="xs"
                    variant={loopbackType === "private" ? "default" : "outline"}
                    onClick={() => setLoopbackType("private")}
                  >
                    模拟私聊主秘书
                  </Button>
                  <Button
                    size="xs"
                    variant={loopbackType === "group" ? "default" : "outline"}
                    onClick={() => setLoopbackType("group")}
                  >
                    模拟群聊隔离
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {loopbackType === "group" ? (
                  <Input
                    value={loopbackGroupId}
                    onChange={(e) => setLoopbackGroupId(e.target.value)}
                    placeholder="测试群号"
                    className="w-32 font-mono text-xs"
                  />
                ) : null}
                <Input
                  value={loopbackText}
                  onChange={(e) => setLoopbackText(e.target.value)}
                  placeholder="输入测试消息内容…"
                  className="min-w-0 flex-1 text-xs"
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() => void handleRunLoopback()}
                >
                  <SendIcon className="size-3.5" />
                  发送环回测试
                </Button>
              </div>
              {loopbackResult ? (
                <pre className="max-h-32 overflow-auto rounded-lg border border-border/60 bg-background/60 p-2.5 font-mono text-[11px] text-muted-foreground">
                  {loopbackResult}
                </pre>
              ) : null}
            </div>
          </section>
        </div>

        {/* Live Runtime Logs Console */}
        <section className="pmx-step-card rounded-2xl p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <TerminalIcon className="size-4 text-primary" />
              <span>运行日志（已自动脱敏令牌）</span>
              <span className="font-mono text-xs text-muted-foreground">({filteredLogs.length})</span>
            </div>
            <div className="flex items-center gap-1.5">
              {(["all", "info", "warn", "error"] as const).map((lvl) => (
                <Button
                  key={lvl}
                  size="xs"
                  variant={logLevelFilter === lvl ? "default" : "ghost"}
                  onClick={() => setLogLevelFilter(lvl)}
                >
                  {lvl === "all" ? "全部" : lvl.toUpperCase()}
                </Button>
              ))}
              <Button
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction("clear-logs", async () => {
                    await postJson(`${API_BASE}/logs/clear`, {});
                  })
                }
              >
                <Trash2Icon className="size-3.5" />
                清空
              </Button>
            </div>
          </div>
          <div className="mt-3 max-h-56 overflow-auto rounded-xl border border-border/60 bg-background/60 p-3 font-mono text-[11px] leading-5">
            {filteredLogs.length === 0 ? (
              <div className="text-muted-foreground">暂无运行日志。</div>
            ) : (
              filteredLogs.map((entry) => (
                <div key={entry.id} className="flex gap-2">
                  <span className="shrink-0 text-muted-foreground/70 tabular-nums">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                  <span
                    className={cn(
                      "w-11 shrink-0 uppercase",
                      entry.level === "error"
                        ? "text-destructive"
                        : entry.level === "warn"
                          ? "text-amber-400"
                          : "text-emerald-400/90",
                    )}
                  >
                    {entry.level}
                  </span>
                  <span className="shrink-0 text-primary/80">[{entry.source}]</span>
                  <span className="min-w-0 break-all text-foreground/90">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Open-Source Attribution & Thanks Card */}
        <section
          data-qq-attribution-card="true"
          className="pmx-step-card rounded-2xl p-5"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <HeartHandshakeIcon className="size-4 text-primary" />
            <span>开源致谢与许可证声明</span>
          </div>
          <div className="mt-2.5 space-y-2 text-xs leading-relaxed text-muted-foreground">
            <p>
              本插件的 QQ OneBot v11 进程接入与多环境部署方案参考并按需集成开源项目{" "}
              <a
                href={attribution.repositoryUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-0.5 font-semibold text-primary hover:underline"
              >
                {attribution.projectName}
                <ExternalLinkIcon className="size-3" />
              </a>
              ，特此向 NeroNet 项目组致谢！
            </p>
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/60 bg-background/50 px-3 py-2 font-mono text-[11px] text-foreground/90">
              <span>{attribution.requiredNotice}</span>
              <span className="text-muted-foreground">·</span>
              <a
                href={attribution.licenseUrl}
                target="_blank"
                rel="noreferrer"
                className="text-primary hover:underline"
              >
                {attribution.licenseName}
              </a>
              <span className="text-muted-foreground">·</span>
              <a
                href={attribution.eulaUrl}
                target="_blank"
                rel="noreferrer"
                className="text-primary hover:underline"
              >
                EULA 使用须知
              </a>
            </div>
            <p className="text-[11px] text-muted-foreground/85">
              协议与隔离声明：Prismux 主仓采用 MIT 许可证；本插件为默认不预装的独立官方插件，NeroNet
              非商业运行时由用户确认后按需下载至本地插件隔离目录，严格遵循上游非商业许可要求。
            </p>
          </div>
        </section>
      </div>
    </SettingsPageContainer>
  );
}
