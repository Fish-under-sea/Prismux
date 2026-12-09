import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/settings/updates")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/about", hash: "prismux-updates", replace: true });
  },
});
