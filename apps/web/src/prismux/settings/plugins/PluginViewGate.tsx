import { Suspense, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { PuzzleIcon, ShieldAlertIcon } from "lucide-react";

import { SettingsPageContainer } from "../../../components/settings/settingsLayout";
import { Button } from "../../../components/ui/button";
import { Spinner } from "../../../components/ui/spinner";
import { useOptionalPrismuxConnection } from "../../PrismuxRuntimeProvider";
import { useInstalledPlugins } from "./pluginStatusStore";
import { msg, useMessages } from "gt-react";

/** 从普通设置页或独立视图直达都先检查宿主清单，失活时立即卸载子树。 */
export function PluginViewGate({
  pluginId,
  children,
}: {
  readonly pluginId: string;
  readonly children?: ReactNode;
}) {
  const navigate = useNavigate();
  const runtime = useOptionalPrismuxConnection();
  const daemon = runtime?.daemonInfo.ready ? runtime.daemon : undefined;
  const resolve = useMessages();
  const { status: plugins } = useInstalledPlugins(daemon);
  const match =
    plugins?.find((item) => item.manifest.id === pluginId) ??
    (pluginId === "qq"
      ? undefined
      : plugins?.find((item) => item.manifest.settingsEntry?.routeSlug === pluginId));
  const gate = {
    title: match?.manifest.settingsEntry?.title ?? pluginId.toUpperCase(),
    installed: match !== undefined,
    active: match?.mounted === true && match.enabled === true,
    loading: Boolean(daemon && !plugins),
  };

  if (gate.loading) {
    return (
      <SettingsPageContainer>
        <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>{resolve(msg("Checking plugin status…"))}</span>
        </div>
      </SettingsPageContainer>
    );
  }

  if (!gate.active) {
    return (
      <SettingsPageContainer>
        <div className="pmx-step-card flex flex-col items-start gap-3 rounded-2xl p-6">
          <div className="flex items-center gap-2 text-base font-semibold text-foreground">
            <ShieldAlertIcon className="size-5 text-warning" />
            <span>
              {!daemon
                ? resolve(msg("Offline mode"))
                : gate.installed
                  ? resolve(msg("{plugin} is disabled"), { plugin: gate.title })
                  : resolve(msg("{plugin} is not installed"), { plugin: gate.title })}
            </span>
          </div>
          {daemon ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {resolve(
                msg("Install and enable this plugin in the plugin center to open its settings."),
              )}
            </p>
          ) : null}
          <Button
            size="sm"
            onClick={() => {
              void navigate({ to: "/settings/plugins" });
            }}
          >
            <PuzzleIcon className="size-3.5" />
            {resolve(msg("Open plugin center"))}
          </Button>
        </div>
      </SettingsPageContainer>
    );
  }

  if (children) {
    return (
      <Suspense
        fallback={
          <SettingsPageContainer>
            <div className="flex min-h-48 items-center justify-center gap-2 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              <span>{resolve(msg("Loading QQBOT…"))}</span>
            </div>
          </SettingsPageContainer>
        }
      >
        {children}
      </Suspense>
    );
  }

  return (
    <SettingsPageContainer>
      <div className="pmx-step-card flex flex-col items-start gap-3 rounded-2xl p-6">
        <div className="flex items-center gap-2 text-base font-semibold text-foreground">
          <PuzzleIcon className="size-5 text-primary" />
          <span>{gate.title}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {resolve(msg("View settings and logs in the plugin center."))}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigate({ to: "/settings/plugins" });
          }}
        >
          {resolve(msg("Back to plugin center"))}
        </Button>
      </div>
    </SettingsPageContainer>
  );
}
