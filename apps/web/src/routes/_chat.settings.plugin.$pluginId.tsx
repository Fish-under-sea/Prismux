import { lazy } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { PluginViewGate } from "../prismux/settings/plugins/PluginViewGate";

const QqBotPluginWorkspace = lazy(() =>
  import("../prismux/settings/plugins/qq/QqBotPluginWorkspace").then((mod) => ({
    default: mod.QqBotPluginWorkspace,
  })),
);

function SettingsPluginDynamicRoute() {
  const { pluginId } = Route.useParams();
  return (
    <PluginViewGate pluginId={pluginId}>
      {pluginId === "qq" ? <QqBotPluginWorkspace /> : null}
    </PluginViewGate>
  );
}

export const Route = createFileRoute("/_chat/settings/plugin/$pluginId")({
  component: SettingsPluginDynamicRoute,
});
