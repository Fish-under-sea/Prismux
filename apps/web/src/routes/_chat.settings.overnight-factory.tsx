import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/settings/overnight-factory")({
  beforeLoad: ({ location }) => {
    const cleanHash = location.hash ? location.hash.replace(/^#/, "").trim() : "";
    throw redirect({
      to: "/overnight-factory",
      ...(cleanHash ? { hash: cleanHash } : {}),
      replace: true,
    });
  },
  component: () => null,
});
