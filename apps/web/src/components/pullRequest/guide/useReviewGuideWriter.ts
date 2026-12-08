import type { EnvironmentId, PullRequestRef, ThreadId } from "@prismux/core-contracts";
import { squashAtomCommandFailure } from "@prismux/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../../ui/toast";
import { readableFailure } from "../pullRequestDetail.logic";
import { guideRunKey, useGuideRunStore } from "./guideRunStore";

export function useReviewGuideWriter({
  environmentId,
  reference,
  title,
  threadId,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  title: string | null;
  threadId?: ThreadId | undefined;
}) {
  const query = useEnvironmentQuery(
    pullRequestEnvironment.reviewGuide({ environmentId, input: reference }),
  );
  const canWrite = useAtomValue(
    pullRequestEnvironment.generateReviewGuide.permissionAtom(environmentId),
  );
  const generate = useAtomCommand(pullRequestEnvironment.generateReviewGuide, {
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  const data = query.data;
  const running = starting || data?.run?._tag === "Running";

  // A run reported by the server is watched where its answer lands (state/pullRequests.ts).
  const write = async () => {
    if (running) return;
    setStarting(true);
    useGuideRunStore.getState().watch({
      environmentId,
      reference,
      title,
      previousGuideAt: data?.guide?.generatedAt ?? null,
      previousFailedAt: data?.run?._tag === "Failed" ? data.run.failedAt : null,
      since: Date.now(),
    });
    const result = await generate({
      environmentId,
      input: {
        ...reference,
        ...(threadId !== undefined ? { threadId } : {}),
      },
    });
    setStarting(false);
    if (result._tag === "Failure") {
      useGuideRunStore.getState().settle(guideRunKey(environmentId, reference));
      toastManager.add({
        type: "error",
        title: m(msg("Could not start a review guide")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("Check your active session model or default chat model in Settings → Agents.")),
        ),
      });
    }
  };

  return { query, data, running, canWrite, write };
}
