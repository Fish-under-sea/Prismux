import { lazy, Suspense, useEffect, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PuzzleIcon, ShieldAlertIcon } from "lucide-react";

import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { useOptionalPrismuxRuntime } from "../prismux/PrismuxRuntimeProvider";
import { PRISMUX_PLUGINS_CHANGED_EVENT } from "../prismux/settings/plugins/SettingsPluginSidebarFooter";

const QqBotPluginWorkspace = lazy(() =>
  import("../prismux/settings/plugins/qq/QqBotPluginWorkspace").then((mod) => ({
    default: mod.QqBotPluginWorkspace,
  })),
);

interface PluginGateState {
  readonly loading: boolean;
  readonly active: boolean;
  readonly installed: boolean;
  readonly title: string;
}

function SettingsPluginDynamicRoute() {
  const { pluginId } = Route.useParams();
  const navigate = useNavigate();
  const runtime = useOptionalPrismuxRuntime();
  const daemon = runtime?.daemon;
  const [gate, setGate] = useState<PluginGateState>({
    loading: true,
    active: false,
    installed: false,
    title: pluginId.toUpperCase(),
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- verifies plugin installation and mounted status from daemon before rendering plugin workspace
  useEffect(() => {
    if (!daemon) {
      setGate({
        loading: false,
        active: false,
        installed: false,
        title: pluginId.toUpperCase(),
      });
      return;
    }
    let disposed = false;
    const verify = async () => {
      try {
        const res = await daemon.requestJson<{
          plugins?: Array<{
            enabled?: boolean;
            mounted?: boolean;
            manifest?: {
              id?: string;
              settingsEntry?: { title?: string; routeSlug?: string };
            };
          }>;
        }>("/v1/plugins/installed");
        if (disposed) return;
        const matched = (res.plugins ?? []).find(
          (item) =>
            item.manifest?.id === pluginId || item.manifest?.settingsEntry?.routeSlug === pluginId,
        );
        setGate({
          loading: false,
          installed: matched !== undefined,
          active: matched?.enabled === true && matched?.mounted === true,
          title: matched?.manifest?.settingsEntry?.title ?? pluginId.toUpperCase(),
        });
      } catch {
        if (!disposed) {
          setGate({
            loading: false,
            installed: false,
            active: false,
            title: pluginId.toUpperCase(),
          });
        }
      }
    };
    void verify();
    const onChanged = () => void verify();
    window.addEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, onChanged);
    return () => {
      disposed = true;
      window.removeEventListener(PRISMUX_PLUGINS_CHANGED_EVENT, onChanged);
    };
  }, [daemon, pluginId]);

  if (gate.loading) {
    return (
      <SettingsPageContainer width="full">
        <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>正在验证插件隔离运行状态…</span>
        </div>
      </SettingsPageContainer>
    );
  }

  if (!gate.active) {
    return (
      <SettingsPageContainer width="full">
        <div className="pmx-step-card flex flex-col items-start gap-3 rounded-2xl p-6">
          <div className="flex items-center gap-2 text-base font-semibold text-foreground">
            <ShieldAlertIcon className="size-5 text-amber-400" />
            <span>
              插件「{gate.title}」{gate.installed ? "当前已禁用" : "尚未安装"}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Prismux 严格遵守插件隔离原则：官方与第三方插件默认不预装，仅在「插件中心」显式安装并启用后才会加载其运行时与设置界面。
          </p>
          <Button
            size="sm"
            onClick={() => {
              void navigate({ to: "/settings/plugins" });
            }}
          >
            <PuzzleIcon className="size-3.5" />
            前往插件中心
          </Button>
        </div>
      </SettingsPageContainer>
    );
  }

  if (pluginId === "qq") {
    return (
      <Suspense
        fallback={
          <SettingsPageContainer width="full">
            <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              <span>正在加载 QQBOT 控制面…</span>
            </div>
          </SettingsPageContainer>
        }
      >
        <QqBotPluginWorkspace />
      </Suspense>
    );
  }

  return (
    <SettingsPageContainer width="full">
      <div className="pmx-step-card flex flex-col items-start gap-3 rounded-2xl p-6">
        <div className="flex items-center gap-2 text-base font-semibold text-foreground">
          <PuzzleIcon className="size-5 text-primary" />
          <span>{gate.title}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          该插件未提供独立自绘页面，请在插件中心详情抽屉中管理其声明式面板与运行日志。
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigate({ to: "/settings/plugins" });
          }}
        >
          返回插件中心
        </Button>
      </div>
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/plugin/$pluginId")({
  component: SettingsPluginDynamicRoute,
});
