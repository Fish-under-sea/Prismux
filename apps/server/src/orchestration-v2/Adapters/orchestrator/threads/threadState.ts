import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  threadIssueKeysEqual,
  type ThreadPullRequestLink,
  ThreadLinkedPullRequest,
  type ThreadPullRequestWatch,
  type PullRequestWatchUntil,
} from "@prismux/core-contracts";
import { canonicalizeGitCafePullRequestUrl } from "@prismux/source-control-definitions/registry";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  threadPullRequestsOf,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "../../../../sourceControl/threadPullRequests.ts";

/** 存在尚未结束的运行（含排队运行）或未关闭的请求时，不得将线程移动到其他项目。 */
export function threadHasUnfinishedWork(records: {
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean {
  return (
    records.runs.some(
      (run) =>
        run.status !== "completed" &&
        run.status !== "failed" &&
        run.status !== "cancelled" &&
        run.status !== "interrupted" &&
        run.status !== "rolled_back",
    ) || records.runtimeRequests.some((request) => request.status === "pending")
  );
}

export type ThreadMutationCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.archive"
      | "thread.unarchive"
      | "thread.settle"
      | "thread.unsettle"
      | "thread.snooze"
      | "thread.unsnooze"
      | "thread.auto-settle.set"
      | "thread.pin"
      | "thread.unpin"
      | "thread.pin.reorder"
      | "thread.tag.set"
      | "thread.active.reorder"
      | "thread.mark-unread"
      | "thread.metadata.update"
      | "thread.pull-request.link"
      | "thread.pull-request.unlink"
      | "thread.pull-request-link.sync"
      | "thread.issue.link"
      | "thread.issue.unlink"
      | "thread.pull-request.watch"
      | "thread.pull-request-watch.sync"
      | "thread.pull-request-watch.checks-reopen"
      | "thread.pull-request.sync"
      | "thread.title.regeneration.complete"
      | "thread.runtime-mode.set"
      | "thread.interaction-mode.set"
      | "thread.model-selection.set"
      | "provider.switch";
  }
>;

/** 只计算线程字段变化，无数据库读写。传入的时钟和恢复时间由命令层统一确定。 */
export function applyThreadMutation(
  command: ThreadMutationCommand,
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  restoredUnsettledAt: DateTime.Utc | null | undefined,
  snoozedUntil: DateTime.Utc | null,
  markUnreadVisitedAt: DateTime.Utc | null,
): OrchestrationV2AppThread {
  switch (command.type) {
    case "thread.archive":
      return {
        ...thread,
        archivedAt: now,
        titleRegeneration: null,
        guestShare: null,
        pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
        updatedAt: now,
      };
    case "thread.unarchive":
      return { ...thread, archivedAt: null, updatedAt: now };
    case "thread.settle": {
      const wasPinned = thread.pinnedAt != null;
      const alreadySettled =
        thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
      return {
        ...thread,
        settledOverride: "settled",
        settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
        // 已结算线程拒绝恢复，应清除自动恢复设置，避免取消结算后意外生效。
        limitRecovery: thread.limitRecovery
          ? { ...thread.limitRecovery, autoResume: false, snooze: false }
          : thread.limitRecovery,
        pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
        unsettledAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt:
          alreadySettled && thread.snoozedUntil == null && thread.snoozedAt == null
            ? thread.updatedAt
            : now,
      };
    }
    case "thread.unsettle": {
      const alreadyPinnedActive = thread.settledOverride === "active";
      return {
        ...thread,
        settledOverride: "active",
        settledAt: null,
        unsettledAt: alreadyPinnedActive
          ? (thread.unsettledAt ?? null)
          : restoredUnsettledAt === undefined
            ? now
            : restoredUnsettledAt,
        updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
      };
    }
    case "thread.snooze": {
      // 即使时间相同，再次暂缓也会确认最近的唤醒。重试通过 commandId 去重。
      return {
        ...thread,
        snoozedUntil,
        limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
        snoozedAt: now,
        updatedAt: now,
      };
    }
    case "thread.unsnooze": {
      const alreadyAwake = thread.snoozedUntil == null;
      return {
        ...thread,
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
        updatedAt: alreadyAwake ? thread.updatedAt : now,
      };
    }
    case "thread.auto-settle.set": {
      const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
      return {
        ...thread,
        autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
        updatedAt: unchanged ? thread.updatedAt : now,
      };
    }
    case "thread.pin": {
      const alreadyPinned = thread.pinnedAt != null;
      const promotes = thread.settledOverride === "settled" || thread.snoozedUntil != null;
      return {
        ...thread,
        pinnedAt: alreadyPinned ? thread.pinnedAt : now,
        ...(alreadyPinned || command.orderKey === undefined
          ? {}
          : { pinOrderKey: command.orderKey }),
        settledOverride: thread.settledOverride === "settled" ? "active" : thread.settledOverride,
        settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
        ...(thread.settledOverride === "settled" ? { unsettledAt: now } : {}),
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: thread.snoozedUntil == null ? thread.lastSnoozeWakeAt : now,
        updatedAt: alreadyPinned && !promotes ? thread.updatedAt : now,
      };
    }
    case "thread.unpin": {
      const alreadyUnpinned = thread.pinnedAt == null;
      return {
        ...thread,
        pinnedAt: null,
        pinOrderKey: null,
        updatedAt: alreadyUnpinned ? thread.updatedAt : now,
      };
    }
    case "thread.pin.reorder": {
      const keyUnchanged = thread.pinOrderKey === command.orderKey;
      return {
        ...thread,
        pinOrderKey: command.orderKey,
        updatedAt: keyUnchanged ? thread.updatedAt : now,
      };
    }
    case "thread.active.reorder": {
      return {
        ...thread,
        activeOrderKey: command.orderKey,
        updatedAt: thread.updatedAt,
      };
    }
    case "thread.tag.set": {
      const current = thread.tags ?? [];
      return {
        ...thread,
        tags: command.tagged
          ? current.includes(command.tag)
            ? current
            : [...current, command.tag]
          : current.filter((tag) => tag !== command.tag),
      };
    }
    case "thread.mark-unread": {
      // 回退访问记录前先结束唤醒，保留其结算计时器。
      const snoozeExpired =
        thread.snoozedUntil != null &&
        DateTime.toEpochMillis(thread.snoozedUntil) <= DateTime.toEpochMillis(now);
      return {
        ...thread,
        lastVisitedAt: markUnreadVisitedAt,
        ...(snoozeExpired
          ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: thread.snoozedUntil }
          : {}),
      };
    }
    case "thread.metadata.update": {
      const previousRecovery =
        thread.limitRecovery?.runId === command.limitRecovery?.runId &&
        thread.limitRecovery?.resetAt === command.limitRecovery?.resetAt
          ? thread.limitRecovery
          : null;
      const limitRecovery =
        command.limitRecovery === undefined
          ? thread.limitRecovery
          : command.limitRecovery === null
            ? null
            : {
                ...command.limitRecovery,
                autoResume:
                  command.limitRecovery.autoResume ?? previousRecovery?.autoResume ?? false,
                snooze: command.limitRecovery.snooze ?? previousRecovery?.snooze ?? false,
                requestId: command.commandId,
              };
      return {
        ...thread,
        ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
        ...(command.limitRecovery === undefined ? {} : { limitRecovery }),
        ...(command.limitRecovery !== undefined &&
        limitRecovery?.snooze === true &&
        Date.parse(limitRecovery.resetAt) > DateTime.toEpochMillis(now)
          ? {
              snoozedUntil: DateTime.makeUnsafe(limitRecovery.resetAt),
              // 恢复更新确认的是同一条已停止运行，其时间戳不应触发新的失败唤醒。
              snoozedAt: now,
            }
          : command.limitRecovery !== undefined &&
              thread.limitRecovery?.snooze &&
              thread.snoozedUntil != null &&
              DateTime.toEpochMillis(thread.snoozedUntil) ===
                Date.parse(thread.limitRecovery.resetAt)
            ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
            : {}),
        ...(command.branch === undefined ? {} : { branch: command.branch }),
        ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
        ...(command.workspaceId === undefined ? {} : { workspaceId: command.workspaceId }),
        ...(command.linkedPullRequest === undefined
          ? {}
          : {
              linkedPullRequest: command.linkedPullRequest,
              pullRequests: [
                ...threadPullRequestsOf(thread).filter(
                  (link) =>
                    !(
                      thread.linkedPullRequest &&
                      threadPullRequestKeysEqual(
                        link,
                        legacyThreadPullRequestKey(thread.linkedPullRequest),
                      )
                    ) &&
                    !(
                      command.linkedPullRequest &&
                      threadPullRequestKeysEqual(
                        link,
                        legacyThreadPullRequestKey(command.linkedPullRequest),
                      )
                    ),
                ),
                ...(command.linkedPullRequest
                  ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                  : []),
              ],
            }),
        ...(command.regenerateTitle === true
          ? { titleRegeneration: { requestId: command.commandId, startedAt: now } }
          : command.regenerateTitle === false || command.title !== undefined
            ? { titleRegeneration: null }
            : {}),
        updatedAt: now,
      };
    }
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
    case "thread.pull-request-link.sync": {
      const key = normalizeThreadPullRequestKey(command);
      const links = threadPullRequestsOf(thread);
      const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
      let pullRequests = links;
      if (command.type === "thread.pull-request.link") {
        const undismisses =
          existing?.source === "stack-dismissed" &&
          command.source !== "stack" &&
          command.source !== "stack-dismissed";
        if (existing && !undismisses) return thread;
        const link = existing
          ? {
              ...existing,
              source: command.source,
              url: canonicalizeGitCafePullRequestUrl(command.url),
              ...(command.repositoryWebUrl !== undefined && {
                repositoryWebUrl: command.repositoryWebUrl,
              }),
            }
          : {
              ...key,
              url: canonicalizeGitCafePullRequestUrl(command.url),
              ...(command.repositoryWebUrl !== undefined && {
                repositoryWebUrl: command.repositoryWebUrl,
              }),
              source: command.source,
              linkedAt: DateTime.formatIso(now),
              snapshot: null,
              stack: null,
            };
        const branch = thread.branchPullRequest;
        const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
        // 关联会隐藏当前分支的拉取请求，因此首次关联时要保留它。用户主动关联时始终保留，
        // 本地打开的请求若来自其他仓库也要保留。
        const keepsBranchPullRequest =
          command.source === "manual" ||
          (command.source === "created" &&
            branchKey !== null &&
            (branchKey.host !== key.host || branchKey.repository !== key.repository));
        pullRequests = [
          ...(keepsBranchPullRequest &&
          branch &&
          branchKey &&
          visibleThreadPullRequests(links).length === 0 &&
          !threadPullRequestKeysEqual(branchKey, key) &&
          !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
            ? [
                {
                  ...branchKey,
                  url: canonicalizeGitCafePullRequestUrl(branch.url),
                  source: "manual" as const,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                },
              ]
            : []),
          ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
          link,
        ];
      } else if (command.type === "thread.pull-request.unlink") {
        if (!existing) return thread;
        const belongsToStack =
          existing.source === "stack" ||
          existing.stack !== null ||
          links.some(
            (link) =>
              link.host.toLowerCase() === key.host &&
              link.repository.toLowerCase() === key.repository &&
              link.stack?.layers.some((layer) => layer.number === key.number),
          );
        pullRequests = belongsToStack
          ? links.map((link) =>
              link === existing
                ? {
                    ...withPullRequestWatch(link, undefined),
                    source: "stack-dismissed" as const,
                  }
                : link,
            )
          : links.filter((link) => link !== existing);
      } else {
        if (!existing) return thread;
        pullRequests = links.map((link) =>
          link === existing ? { ...link, snapshot: command.snapshot, stack: command.stack } : link,
        );
      }
      return {
        ...thread,
        pullRequests,
        linkedPullRequest:
          thread.linkedPullRequest &&
          pullRequests.some(
            (link) =>
              link.source !== "stack-dismissed" &&
              threadPullRequestKeysEqual(
                link,
                legacyThreadPullRequestKey(thread.linkedPullRequest!),
              ),
          )
            ? thread.linkedPullRequest
            : null,
        updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
      };
    }
    case "thread.issue.link":
    case "thread.issue.unlink": {
      const links = thread.issues ?? [];
      const existing = links.find((link) => threadIssueKeysEqual(link, command));
      if (command.type === "thread.issue.unlink") {
        if (!existing) return thread;
        return { ...thread, issues: links.filter((link) => link !== existing), updatedAt: now };
      }
      if (existing) return thread;
      return {
        ...thread,
        issues: [
          ...links,
          {
            tracker: command.tracker,
            host: command.host.trim().toLowerCase(),
            scope: command.scope.trim(),
            key: command.key.trim(),
            projectId: command.projectId,
            url: command.url,
            displayKey: command.displayKey,
            title: command.title,
            source: command.source,
            linkedAt: DateTime.formatIso(now),
          },
        ],
        updatedAt: now,
      };
    }
    case "thread.pull-request-watch.checks-reopen": {
      const linked = threadPullRequestsOf(thread);
      if (!linked.some((link) => link.watch?.checksPending !== undefined)) return thread;
      return {
        ...thread,
        pullRequests: linked.map((link) =>
          link.watch?.checksPending === undefined
            ? link
            : { ...link, watch: withoutChecksAnswer(link.watch) },
        ),
      };
    }
    case "thread.pull-request.watch":
    case "thread.pull-request-watch.sync": {
      const key = normalizeThreadPullRequestKey(command);
      const startedAt = DateTime.formatIso(now);
      const linked = threadPullRequestsOf(thread);
      const visible = (link: ThreadPullRequestLink) =>
        link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
      const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
      const links =
        command.type === "thread.pull-request.watch" &&
        command.watching &&
        command.link !== undefined &&
        !linked.some(visible)
          ? [
              ...linked.filter((link) => !threadPullRequestKeysEqual(link, key)),
              {
                ...key,
                url: canonicalizeGitCafePullRequestUrl(command.link.url),
                ...((command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl) !==
                  undefined && {
                  repositoryWebUrl: command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl,
                }),
                source: command.link.source,
                linkedAt: startedAt,
                snapshot: null,
                stack: null,
                ...(dismissed?.endedWatch && { endedWatch: dismissed.endedWatch }),
              },
            ]
          : linked;
      const existing = links.find(visible);
      if (existing === undefined) return thread;
      const watch =
        command.type === "thread.pull-request-watch.sync"
          ? existing.watch?.startedAt === command.startedAt
            ? syncedPullRequestWatch(existing.watch, command)
            : existing.watch
          : !command.watching
            ? undefined
            : withUntil(
                existing.watch ?? {
                  startedAt,
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  conflicting: false,
                  // 重新监听不得重复报告上次已通知过的检查或冲突信息。
                  ...(existing.endedWatch && {
                    headSha: existing.endedWatch.headSha,
                    failedChecks: existing.endedWatch.failedChecks,
                    passed: existing.endedWatch.passed,
                    passedChecks: existing.endedWatch.passedChecks,
                    conflicting: existing.endedWatch.conflicting,
                    rebaseRequired: existing.endedWatch.rebaseRequired,
                  }),
                  awaitingBaseline: existing.endedWatch
                    ? existing.endedWatch.awaitingBaseline
                    : "all",
                  ...(existing.endedWatch?.owedChecks !== undefined && {
                    owedChecks: existing.endedWatch.owedChecks,
                  }),
                  ...(existing.endedWatch?.awaitingApproval !== undefined && {
                    awaitingApproval: existing.endedWatch.awaitingApproval,
                  }),
                  ...(existing.endedWatch?.approvalAnnounced !== undefined && {
                    approvalAnnounced: existing.endedWatch.approvalAnnounced,
                  }),
                  // 监听开始时尚未失败的 CI 检查可能在首次读取前失败。
                  // 调用方的新读取优先于上次同步，旧监听保留的检查完成回复可能属于更早的提交。
                  ...((command.type === "thread.pull-request.watch" &&
                  command.checksPending !== undefined
                    ? command.checksPending
                    : existing.snapshot?.checksState === "pending" ||
                      existing.endedWatch?.checksPending === true) && { checksPending: true }),
                  ...(existing.endedWatch?.checksAwaitedSince !== undefined && {
                    checksAwaitedSince: existing.endedWatch.checksAwaitedSince,
                  }),
                  remarksThrough: startedAt,
                  remarkIds: [],
                  wakes: 0,
                },
                command.until,
              );
      if (watch === existing.watch && links === linked) return thread;
      const final =
        command.type === "thread.pull-request-watch.sync" && watch === undefined
          ? command.endedWatch
          : undefined;
      return {
        ...thread,
        pullRequests: links.map((link) =>
          link === existing
            ? withPullRequestWatch(final ? { ...link, watch: final } : link, watch)
            : link,
        ),
        updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
      };
    }
    case "thread.pull-request.sync":
      return {
        ...thread,
        branchPullRequest: command.branchPullRequest,
        ...(command.linkedPullRequest === undefined
          ? {}
          : {
              linkedPullRequest: command.linkedPullRequest,
              pullRequests: [
                ...threadPullRequestsOf(thread).filter(
                  (link) =>
                    !(
                      thread.linkedPullRequest &&
                      threadPullRequestKeysEqual(
                        link,
                        legacyThreadPullRequestKey(thread.linkedPullRequest),
                      )
                    ) &&
                    !(
                      command.linkedPullRequest &&
                      threadPullRequestKeysEqual(
                        link,
                        legacyThreadPullRequestKey(command.linkedPullRequest),
                      )
                    ),
                ),
                ...(command.linkedPullRequest
                  ? [legacyPullRequestLink(thread, command.linkedPullRequest, now)]
                  : []),
              ],
            }),
        updatedAt: thread.updatedAt,
      };
    case "thread.title.regeneration.complete":
      return thread.titleRegeneration?.requestId === command.requestId
        ? {
            ...thread,
            ...(command.title === undefined ? {} : { title: command.title, titleRenamed: false }),
            ...(command.outcome === undefined
              ? {}
              : {
                  lastTitleRegeneration: {
                    ...command.outcome,
                    requestId: command.requestId,
                    completedAt: now,
                  },
                }),
            titleRegeneration: null,
            updatedAt: now,
          }
        : thread;
    case "thread.runtime-mode.set":
      return { ...thread, runtimeMode: command.runtimeMode, updatedAt: now };
    case "thread.interaction-mode.set":
      return { ...thread, interactionMode: command.interactionMode, updatedAt: now };
    case "thread.model-selection.set":
    case "provider.switch":
      return {
        ...thread,
        providerInstanceId: command.modelSelection.instanceId,
        modelSelection: command.modelSelection,
        updatedAt: now,
      };
  }
}

export const threadPullRequestLinksEqual = Schema.toEquivalence(
  Schema.NullOr(ThreadLinkedPullRequest),
);

export function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // 只有代理设置 until，已发出的读取应保留监听当前的值。
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // 读取期间推送已清除回复，说明本次读取的回复属于旧提交。
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

const withoutChecksAnswer = ({
  checksPending: _answer,
  ...watch
}: ThreadPullRequestWatch): ThreadPullRequestWatch => watch;

function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  const existing = threadPullRequestsOf(thread).find((link) =>
    threadPullRequestKeysEqual(link, key),
  );
  return withPullRequestWatch(
    {
      ...key,
      url: canonicalizeGitCafePullRequestUrl(linked.url),
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
}
