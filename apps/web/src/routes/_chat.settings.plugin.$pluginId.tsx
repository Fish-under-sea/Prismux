import { lazy, Suspense } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PuzzleIcon, ShieldAlertIcon } from "lucide-react";

import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { useOptionalPrismuxRuntime } from "../prismux/PrismuxRuntimeProvider";
import { useInstalledPlugins } from "../prismux/settings/plugins/pluginStatusStore";
import { msg, useMessages } from "gt-react";

const AtollApprovalPanel = lazy(() => import("../prismux/settings/plugins/AtollApprovalPanel"));

const QqBotPluginWorkspace = lazy(() =>
  import("../prismux/settings/plugins/qq/QqBotPluginWorkspace").then((mod) => ({
    default: mod.QqBotPluginWorkspace,
  })),
);

function SettingsPluginDynamicRoute() {
  const { pluginId } = Route.useParams();
  const navigate = useNavigate();
  const runtime = useOptionalPrismuxRuntime();
  const daemon = runtime?.daemon;
  const resolve = useMessages();
  const { status: plugins } = useInstalledPlugins(daemon);
  const match =
    plugins?.find((item) => item.manifest.id === pluginId) ??
    (pluginId === "qq" || pluginId === "atoll"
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
              {gate.installed
                ? resolve(msg("{plugin} is disabled"), { plugin: gate.title })
                : resolve(msg("{plugin} is not installed"), { plugin: gate.title })}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {resolve(
              msg("Install and enable this plugin in the plugin center to open its settings."),
            )}
          </p>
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

  if (pluginId === "atoll") {
    return (
      <Suspense
        fallback={
          <SettingsPageContainer>
            <Spinner className="size-4" />
          </SettingsPageContainer>
        }
      >
        <AtollApprovalPanel />
      </Suspense>
    );
  }

  if (pluginId === "qq") {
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
        <QqBotPluginWorkspace />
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

export const Route = createFileRoute("/_chat/settings/plugin/$pluginId")({
  component: SettingsPluginDynamicRoute,
});
