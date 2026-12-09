import { createFileRoute, redirect } from "@tanstack/react-router";

import { PocketReviewPage } from "../components/pocket/PocketReviewPage";

export const Route = createFileRoute("/pocket")({
  beforeLoad: async ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: PocketReviewPage,
});
