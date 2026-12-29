import { lazy } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { PluginViewGate } from "../prismux/settings/plugins/PluginViewGate";

const QqGroupLiveMonitorView = lazy(() =>
  import("../prismux/qq/QqGroupLiveMonitorView").then((mod) => ({
    default: mod.QqGroupLiveMonitorView,
  })),
);

function QqGroupsRoute() {
  return (
    <PluginViewGate pluginId="qq">
      <QqGroupLiveMonitorView standalone />
    </PluginViewGate>
  );
}

export const Route = createFileRoute("/_chat/qq-groups")({
  component: QqGroupsRoute,
});
