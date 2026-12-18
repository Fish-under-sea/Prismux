import type {
  DeviceBootstrapState,
  DeviceBootstrapStepStatus,
  DeviceImageVariant,
  DeviceServiceState,
  EnvironmentId,
} from "@prismux/core-contracts";
import { useAtomMount } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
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
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { deviceBootstrapProbeAtom, deviceEnvironment } from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

function stepStatusVariant(
  status: DeviceBootstrapStepStatus,
): "secondary" | "outline" | "default" | "destructive" {
  switch (status) {
    case "done":
      return "secondary";
    case "running":
      return "default";
    case "failed":
      return "destructive";
    default:
      return "outline";
  }
}

function StepIcon({ status }: { readonly status: DeviceBootstrapStepStatus }) {
  if (status === "done") return <CheckCircle2 className="size-3.5 shrink-0 text-success" />;
  if (status === "running") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />;
  }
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
  const gt = useGT();
  const inspectCmd = useAtomCommand(deviceEnvironment.bootstrapInspect, { reportFailure: false });
  const bootstrapCmd = useAtomCommand(deviceEnvironment.bootstrap, { reportFailure: false });
  const listCmd = useAtomCommand(deviceEnvironment.list, { reportFailure: false });

  useAtomMount(deviceBootstrapProbeAtom(props.environmentId));

  const [localBootstrap, setLocalBootstrap] = useState<DeviceBootstrapState | null>(null);
  const [manualInspecting, setManualInspecting] = useState(false);
  const [sdkRootInput, setSdkRootInput] = useState("");
  const [sdkRootTouched, setSdkRootTouched] = useState(false);
  const [imageVariant, setImageVariant] = useState<DeviceImageVariant>("root");
  const [commandError, setCommandError] = useState<string | null>(null);

  const bootstrap = props.state.bootstrap ?? localBootstrap;
  const isRunning = bootstrap?.running === true;
  const inspecting = manualInspecting || (bootstrap === null && commandError === null);

  const effectiveSdkRoot = sdkRootTouched
    ? sdkRootInput
    : sdkRootInput || bootstrap?.sdkRoot || bootstrap?.defaultSdkRoot || "";

  const stepStatusLabel = (status: DeviceBootstrapStepStatus): string => {
    switch (status) {
      case "done":
        return gt("已完成");
      case "running":
        return gt("执行中");
      case "failed":
        return gt("失败");
      case "skipped":
        return gt("已跳过");
      default:
        return gt("待补齐");
    }
  };

  const handleInspect = () => {
    setManualInspecting(true);
    setCommandError(null);
    void inspectCmd({
      environmentId: props.environmentId,
      input: effectiveSdkRoot.trim() ? { sdkRoot: effectiveSdkRoot.trim() } : {},
    }).then((result) => {
      setManualInspecting(false);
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
        imageVariant,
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
              <h3 className="text-sm font-semibold text-foreground">
                <T>手机模拟器一键配置</T>
              </h3>
              {allReady ? (
                <Badge variant="secondary">
                  <T>环境已就绪</T>
                </Badge>
              ) : isRunning ? (
                <Badge>
                  <T>
                    配置中 <Var>{bootstrap?.progressPercent ?? 0}</Var>%
                  </T>
                </Badge>
              ) : (
                <Badge variant="outline">
                  <T>待初始化</T>
                </Badge>
              )}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {bootstrap?.summary ??
                gt(
                  "自动补齐 Android SDK、默认虚拟设备（AVD）、ffmpeg (libx264) 与 AI 联调工具链，配置完成后无需重启即可直接使用。",
                )}
            </p>
          </div>
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={inspecting || isRunning}
          onClick={handleInspect}
          title={gt("重新检测本机模拟器环境")}
        >
          {inspecting ? <Spinner size="xs" /> : <RefreshCw className="size-3.5" />}
        </Button>
      </div>

      {/* Editable Android SDK install directory */}
      <div className="space-y-1.5">
        <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <FolderOpen className="size-3.5 text-muted-foreground" />
          <span>
            <T>Android SDK 安装 / 复用路径</T>
          </span>
        </label>
        <Input
          size="sm"
          font="mono"
          disabled={isRunning}
          value={effectiveSdkRoot}
          placeholder={gt("默认 %LOCALAPPDATA%\\Android\\Sdk 或自定义路径")}
          onChange={(event) => {
            setSdkRootTouched(true);
            setSdkRootInput(event.target.value);
          }}
        />
        <p className="text-2xs text-muted-foreground">
          <T>
            已存在的 SDK
            将自动复用并仅补齐缺失组件；首次安装支持自定义目录，完成后自动热写入环境变量，无需重启软件。
          </T>
        </p>
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <Button
            type="button"
            size="xs"
            disabled={isRunning}
            variant={imageVariant === "root" ? "secondary" : "outline"}
            onClick={() => setImageVariant("root")}
          >
            <span>{gt("Root dev (google_apis)")}</span>
          </Button>
          <Button
            type="button"
            size="xs"
            disabled={isRunning}
            variant={imageVariant === "playstore" ? "secondary" : "outline"}
            onClick={() => setImageVariant("playstore")}
          >
            <span>{gt("Google Play")}</span>
          </Button>
        </div>
      </div>

      {/* Progress & step list */}
      {bootstrap && bootstrap.steps.length > 0 ? (
        <div className="space-y-2 rounded-lg border border-border/50 bg-background/50 p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">
              <T>环境检查与配置进度</T>
            </span>
            <span className="font-mono text-muted-foreground">{bootstrap.progressPercent}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${Math.max(4, Math.min(100, bootstrap.progressPercent))}%` }}
            />
          </div>
          <div className="space-y-1.5 pt-1">
            {bootstrap.steps.map((step) => (
              <div key={step.id} className="flex items-start justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-start gap-2">
                  <span className="mt-0.5">
                    <StepIcon status={step.status} />
                  </span>
                  <div className="min-w-0">
                    <div className="font-medium text-foreground">{step.label}</div>
                    {step.detail ? (
                      <div className="break-words text-2xs text-muted-foreground">
                        {step.detail}
                      </div>
                    ) : null}
                  </div>
                </div>
                <Badge variant={stepStatusVariant(step.status)} className="shrink-0">
                  {stepStatusLabel(step.status)}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      ) : inspecting ? (
        <div className="flex items-center gap-2 rounded-md border border-border/50 px-3 py-2 text-xs text-muted-foreground">
          <Spinner size="xs" />
          <span>
            <T>正在探测本机 Android SDK、ffmpeg 与设备联调工具链…</T>
          </span>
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
        <Button size="sm" disabled={isRunning} onClick={handleRunBootstrap}>
          {isRunning ? (
            <>
              <Spinner size="xs" />
              <span>
                <T>正在一键配置…</T>
              </span>
            </>
          ) : allReady ? (
            <>
              <RefreshCw className="size-3.5" />
              <span>
                <T>重新校验 / 补齐模拟器环境</T>
              </span>
            </>
          ) : (
            <>
              <Download className="size-3.5" />
              <span>
                <T>一键配置手机模拟器</T>
              </span>
            </>
          )}
        </Button>
        {props.onOpenBrowserMobileViewport ? (
          <Button
            size="sm"
            variant="outline"
            disabled={isRunning}
            onClick={props.onOpenBrowserMobileViewport}
          >
            <Globe className="size-3.5" />
            <span>
              <T>临时使用浏览器手机视口</T>
            </span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
