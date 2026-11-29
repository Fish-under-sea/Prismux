import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { DraftId } from "../composerDraftStore";
import {
  destroyEphemeralNewSessionIfUnused,
  shouldDestroyEphemeralDraftOnRouteLeave,
} from "../lib/ephemeralNewThread";
import { resolveThreadRouteTarget } from "../threadRoutes";

function DraftRouteLifecycleGuard() {
  const { draftId } = Route.useParams();
  const router = useRouter();

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- destroys unused ephemeral new-session draft and tab when navigating away to an existing session or non-modal route
  useEffect(() => {
    const leavingDraftId = DraftId.make(draftId);
    return () => {
      const nextPathname = router.state.location.pathname;
      const nextParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
      const nextRouteTarget = resolveThreadRouteTarget(nextParams);
      if (
        shouldDestroyEphemeralDraftOnRouteLeave({
          leavingDraftId,
          nextPathname,
          nextRouteTarget,
        })
      ) {
        destroyEphemeralNewSessionIfUnused(leavingDraftId);
      }
    };
  }, [draftId, router]);

  return null;
}

// The _chat layout owns ChatView so draft promotion keeps it mounted.
export const Route = createFileRoute("/_chat/draft/$draftId")({
  component: DraftRouteLifecycleGuard,
});
