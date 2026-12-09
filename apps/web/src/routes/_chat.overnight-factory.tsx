import { createFileRoute, redirect } from "@tanstack/react-router";

import { PrismuxOvernightFactorySettingsPage } from "../prismux/settings/PrismuxOvernightFactorySettingsPage";

function OvernightFactoryRoute() {
  return <PrismuxOvernightFactorySettingsPage standalone lockedViewMode="factory" />;
}

export const Route = createFileRoute("/_chat/overnight-factory")({
  beforeLoad: ({ location }) => {
    const hash = (location.hash ?? "").replace(/^#/, "").toLowerCase();
    if (hash === "email" || hash === "email-routing" || hash === "email-routing-policy") {
      throw redirect({
        to: "/settings/memory",
        hash: "email",
        replace: true,
      });
    }
  },
  component: OvernightFactoryRoute,
});
