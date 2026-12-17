import type {
  DeviceBootstrapState,
  DeviceBootstrapStepStatus,
  DeviceServiceState,
  EnvironmentId,
} from "@prismux/core-contracts";
import {
  CheckCircle2,
  Circle,
  CircleAlert,
  Download,
  FolderOpen,
  Globe,
  Loader2,
  RefreshCw,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { deviceEnvironment } from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

function stepStatusBadge(status: DeviceBootstrapStepStatus): {
  readonly label: string;
  readonly variant: "secondary" | "outline" | "default" | "destructive";
} {
  switch (status) {
    case "done":
      return { label: "已完成", variant: "secondary" };
    case "running":
      return { label: "执行中", variant: "default" };
    case "failed":
      return { label: "失败", variant: "destructive" };
    case "skipped":
      return { label: "已跳过", variant: "outline" };
    default:
      return { label: "待补齐", variant: "outline" };
  }
}

function StepIcon({ status }: { readonly status: DeviceBootstrapStepStatus }) {
  if (status === "done") return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />;
  if (status === "running")
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />;
  if (status === "failed") return <CircleAlert className="size-3.5 shrink-0 text-destructive" />;
  return <Circle className="size-3.5 shrink-0 text-muted-foreground/60" />;
}

export function DeviceBootstrapPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly state: DeviceServiceState;
  readonly compact?: boolean;
  readonly onOpenBrowserMobileViewport?: () => void;
  readonly onCompleted?: () => void;
}) {
  const inspectCmd = useAtomCommand(deviceEnvironment.bootstrapInspect, { reportFailure: false });
  const bootstrapCmd = useAtomCommand(deviceEnvironment.bootstrap, { reportFailure: false });
  const listCmd = useAtomCommand(deviceEnvironment.list, { reportFailure: false });

  const [localBootstrap, setLocalBootstrap] = useState<DeviceBootstrapState | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [sdkRootInput, setSdkRootInput] = useState("");
  const [sdkRootTouched, setSdkRootTouched] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);

  const bootstrap = props.state.bootstrap ?? localBootstrap;
  const isRunning = bootstrap?.running === true;

  useEffect(() => {
    let cancelled = false;
    setInspecting(true);
    setCommandError(null);
    void inspectCmd({
      environmentId: props.environmentId,
      input: {},
    }).then((result) => {
      if (cancelled) return;
      setInspecting(false);
      if (result._tag === "Success") {
        setLocalBootstrap(result.value);
        const suggestedRoot = result.value.sdkRoot ?? result.value.defaultSdkRoot ?? "";
        if (suggestedRoot) {
          setSdkRootInput((prev) => (prev.trim().length > 0 ? prev : suggestedRoot));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inspectCmd, props.environmentId]);

  const effectiveSdkRoot = sdkRootTouched
    ? sdkRootInput
    : sdkRootInput || bootstrap?.sdkRoot || bootstrap?.defaultSdkRoot || "";

  const handleInspect = () => {
    setInspecting(true);
    setCommandError(null);
    void inspectCmd({
      environmentId: props.environmentId,
      input: effectiveSdkRoot.trim() ? { sdkRoot: effectiveSdkRoot.trim() } : {},
    }).then((result) => {
      setInspecting(false);
      if (result._tag === "Success") {
        setLocalBootstrap(result.value);
        const suggestedRoot = result.value.sdkRoot ?? result.value.defaultSdkRoot ?? "";
        if (!sdkRootTouched && suggestedRoot) {
          setSdkRootInput(suggestedRoot);
        }
      } else {
        setCommandError(formatEnvironmentQueryError(result.cause));
      }
    });
  };

  const handleRunBootstrap = () => {
    setCommandError(null);
    void bootstrapCmd({
      environmentId: props.environmentId,
      input: {
        ...(effectiveSdkRoot.trim() ? { sdkRoot: effectiveSdkRoot.trim() } : {}),
        autoCreateAvd: true,
        enableAgentAccess: true,
      },
    }).then((result) => {
      if (result._tag === "Success") {
        setLocalBootstrap(result.value);
        if (!result.value.error) {
          void listCmd({ environmentId: props.environmentId, input: {} });
          props.onCompleted?.();
        }
      } else {
        setCommandError(formatEnvironmentQueryError(result.cause));
      }
    });
  };

  const allReady =
    bootstrap !== null &&
    !isRunning &&
    bootstrap.error === null &&
    bootstrap.steps.length > 0 &&
    bootstrap.steps.every((step) => step.status === "done" || step.status === "skipped");

  return (
    <div
      data-device-bootstrap-panel="1"
      className={cn(
        "flex w-full flex-col gap-4 rounded-xl border border-border/60 bg-card/60 text-left backdrop-blur-sm",
        props.compact ? "p-3.5" : "mx-auto max-w-xl p-5",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border border-primary/25 bg-primary/10 text-primary">
            <Smartphone className="size-4" />
          </span>
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">手机模拟器一键配置</h3>
              {allReady ? (
                <Badge variant="secondary" className="text-[11px]">
                  环境已就绪
                </Badge>
              ) : isRunning ? (
                <Badge className="text-[11px]">配置中 {bootstrap?.progressPercent ?? 0}%</Badge>
              ) : (
                <Badge variant="outline" className="text-[11px]">
                  待初始化
                </Badge>
              )}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {bootstrap?.summary ??
                "自动补齐 Android SDK、虚拟设备（AVD）、ffmpeg (libx264) 与 AI 联调工具链，配置完成后无需重启即可直接使用。"}
            </p>
          </div>
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={inspecting || isRunning}
          onClick={handleInspect}
          title="重新检测本机模拟器环境"
        >
          {inspecting ? <Spinner size="xs" /> : <RefreshCw className="size-3.5" />}
        </Button>
      </div>

      {/* Editable Android SDK install directory */}
      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <FolderOpen className="size-3.5 text-muted-foreground" />
          <span>Android SDK 安装 / 复用路径</span>
        </label>
        <Input
          size="sm"
          font="mono"
          disabled={isRunning}
          value={effectiveSdkRoot}
          placeholder="例如 D:\Harbor\04_Toolchain\android-sdk 或默认 %LOCALAPPDATA%\Android\Sdk"
          onChange={(event) => {
            setSdkRootTouched(true);
            setSdkRootInput(event.target.value);
          }}
        />
        <p className="text-[11px] text-muted-foreground">
          已存在的 SDK
          将自动复用并仅补齐缺失组件；首次安装支持自定义目录，完成后自动热写入环境变量，无需重启软件。
        </p>
      </div>

      {/* Progress & step list */}
      {bootstrap && bootstrap.steps.length > 0 ? (
        <div className="space-y-2 rounded-lg border border-border/50 bg-background/50 p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">环境检查与配置进度</span>
            <span className="font-mono text-muted-foreground">{bootstrap.progressPercent}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${Math.max(4, Math.min(100, bootstrap.progressPercent))}%` }}
            />
          </div>
          <div className="space-y-1.5 pt-1">
            {bootstrap.steps.map((step) => {
              const badge = stepStatusBadge(step.status);
              return (
                <div key={step.id} className="flex items-start justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5">
                      <StepIcon status={step.status} />
                    </span>
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">{step.label}</div>
                      {step.detail ? (
                        <div className="break-words text-[11px] text-muted-foreground">
                          {step.detail}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <Badge variant={badge.variant} className="shrink-0 text-[10px]">
                    {badge.label}
                  </Badge>
                </div>
              );
            })}
          </div>
        </div>
      ) : inspecting ? (
        <div className="flex items-center gap-2 rounded-md border border-border/50 px-3 py-2 text-xs text-muted-foreground">
          <Spinner size="xs" />
          <span>正在探测本机 Android SDK、ffmpeg 与设备联调工具链…</span>
        </div>
      ) : null}

      {commandError || bootstrap?.error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
            {commandError ?? bootstrap?.error}
          </span>
        </div>
      ) : null}

      {/* Actions */}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={isRunning} onClick={handleRunBootstrap} className="gap-1.5">
          {isRunning ? (
            <>
              <Spinner size="xs" />
              <span>正在一键配置…</span>
            </>
          ) : allReady ? (
            <>
              <Sparkles className="size-3.5" />
              <span>重新校验 / 补齐模拟器环境</span>
            </>
          ) : (
            <>
              <Download className="size-3.5" />
              <span>一键配置手机模拟器</span>
            </>
          )}
        </Button>
        {props.onOpenBrowserMobileViewport ? (
          <Button
            size="sm"
            variant="outline"
            disabled={isRunning}
            onClick={props.onOpenBrowserMobileViewport}
            className="gap-1.5"
          >
            <Globe className="size-3.5" />
            <span>临时使用浏览器手机视口</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
