import { createFileRoute } from "@tanstack/react-router";

import { QqGroupLiveMonitorView } from "../prismux/qq/QqGroupLiveMonitorView";

function QqGroupsRoute() {
  return <QqGroupLiveMonitorView standalone />;
}

export const Route = createFileRoute("/_chat/qq-groups")({
  component: QqGroupsRoute,
});
