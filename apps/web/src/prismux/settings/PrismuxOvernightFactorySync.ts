import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import {
  getDocumentActivity,
  subscribeDocumentActivity,
  subscribeDocumentReturn,
} from "../../lib/documentActivity";
import type { PrismuxDaemonClient, DaemonOvernightConfigSnapshot } from "../daemonClient";
import {
  extractAgentMailStatusFromSnapshot,
  isMailChannelConfigured,
  type OvernightFactoryDraft,
} from "./overnightFactory.logic";

export type OvernightDaemonSubset = Pick<
  PrismuxDaemonClient,
  | "fetchOvernightConfig"
  | "updateOvernightConfig"
  | "testOvernightMail"
  | "sendOvernightTestReport"
  | "pollOvernightNow"
  | "fetchOvernightRuns"
  | "startOvernightGmailOAuth"
  | "disconnectOvernightGmail"
> &
  Partial<
    Pick<
      PrismuxDaemonClient,
      | "fetchOvernightStatus"
      | "fetchEmailInbox"
      | "deleteEmailInboxRecord"
      | "pollEmailChannelNow"
      | "fetchOvernightTasks"
      | "createOvernightTask"
      | "deleteOvernightTask"
      | "runOvernightTask"
      | "runOvernightNow"
      | "cancelOvernightRun"
      | "retryOvernightRun"
      | "deleteOvernightRun"
      | "resetOvernightCircuitBreaker"
      | "requestJson"
    >
  >;

export async function readOvernightWorkspace(daemon: OvernightDaemonSubset, forceRefresh: boolean) {
  const [snapshot, activity, inbox] = await Promise.all([
    daemon.fetchOvernightConfig(forceRefresh),
    readActivity(daemon),
    daemon.fetchEmailInbox?.(30).catch(() => null),
  ]);
  return { snapshot, ...activity, inbox: inbox?.records };
}

export type OvernightWorkspaceSnapshot = Awaited<ReturnType<typeof readOvernightWorkspace>>;

async function readActivity(daemon: OvernightDaemonSubset) {
  const [runs, tasks] = await Promise.all([
    daemon.fetchOvernightRuns(30),
    daemon.fetchOvernightTasks?.().catch(() => null),
  ]);
  return { runs: runs.runs, lastPollAt: runs.lastPollAt, tasks: tasks?.tasks };
}

interface PollOptions<T> {
  readonly intervalMs: number | null;
  readonly refreshOnFocus?: boolean;
  readonly read: () => Promise<T>;
  readonly apply: (value: T) => void;
}

// 首次挂载由工作区加载配置。后续只在前台按工作区的短周期刷新，切回窗口立即补一次。
export function subscribeOvernightPoll<T>({
  intervalMs,
  refreshOnFocus,
  read,
  apply,
}: PollOptions<T>): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  let disposed = false;
  let lastReadAt = -Infinity;
  let visible = getDocumentActivity().visible;
  const run = async () => {
    if (disposed || busy || !getDocumentActivity().visible) return;
    busy = true;
    lastReadAt = Date.now();
    try {
      const result = await read();
      if (!disposed && getDocumentActivity().visible) apply(result);
    } catch {
      // 后台探测偶发断连保留当前草稿和结果，下一轮重试。
    } finally {
      busy = false;
    }
  };
  const schedule = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = visible && intervalMs !== null ? setInterval(() => void run(), intervalMs) : undefined;
  };
  const unsubscribe = subscribeDocumentActivity(() => {
    const next = getDocumentActivity().visible;
    if (next === visible) return;
    visible = next;
    schedule();
    if (visible) void run();
  });
  const unsubscribeReturn = refreshOnFocus
    ? subscribeDocumentReturn(() => {
        if (Date.now() - lastReadAt >= 3000) void run();
      })
    : undefined;
  schedule();
  return () => {
    disposed = true;
    unsubscribe();
    unsubscribeReturn?.();
    if (timer !== undefined) clearInterval(timer);
  };
}

interface OvernightActivityOptions {
  readonly daemon: OvernightDaemonSubset;
  readonly enabled: boolean;
  readonly authorizing: boolean;
  readonly running: boolean;
  readonly applyMail: (snapshot: DaemonOvernightConfigSnapshot, authorizing: boolean) => void;
  readonly applyActivity: (value: Awaited<ReturnType<typeof readActivity>>) => void;
}

export function useOvernightActivity({
  daemon,
  enabled,
  authorizing,
  running,
  applyMail,
  applyActivity,
}: OvernightActivityOptions) {
  const onMail = useStableCallback(applyMail);
  const onActivity = useStableCallback(applyActivity);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 将窗口返回事件与 OAuth 授权探测绑定到当前守护进程，切换后撤销旧订阅。
  useEffect(() => {
    if (!enabled) return;
    return subscribeOvernightPoll({
      intervalMs: authorizing ? 3000 : null,
      refreshOnFocus: true,
      read: () => daemon.fetchOvernightConfig(true),
      apply: (snapshot) => onMail(snapshot, authorizing),
    });
  }, [daemon, enabled, authorizing, onMail]);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 仅在队列或运行中的任务存在时维持当前守护进程的前台轮询。
  useEffect(() => {
    if (!enabled || !running) return;
    return subscribeOvernightPoll({
      intervalMs: 2000,
      read: () => readActivity(daemon),
      apply: onActivity,
    });
  }, [daemon, enabled, running, onActivity]);
}

// 环境探测只合并服务端状态，不能覆盖用户仍在编辑的密钥、收件人或其他策略。
export function mergeOvernightMail(
  prev: OvernightFactoryDraft,
  snapshot: DaemonOvernightConfigSnapshot,
  am: ReturnType<typeof extractAgentMailStatusFromSnapshot>,
  authorizing: boolean,
  recipient: string | undefined,
): OvernightFactoryDraft {
  const hasSecret = Boolean(
    prev.imapPasswordInput.trim() ||
    prev.smtpPasswordInput.trim() ||
    prev.gmailClientSecretInput.trim(),
  );
  const authorized = Boolean(am.cliInstalled && am.authorizedEmail);
  const promote = authorizing
    ? Boolean(am.authorizedEmail)
    : authorized && !hasSecret && !isMailChannelConfigured(prev);
  return {
    ...prev,
    ...(promote
      ? {
          mode: "imap" as const,
          emailProvider: "agent_mail" as const,
          preset: "agent_mail" as const,
        }
      : {}),
    agentMailCliInstalled: am.cliInstalled,
    agentMailVersion: am.version ?? prev.agentMailVersion,
    agentMailCliPath: am.cliPath ?? prev.agentMailCliPath,
    agentMailLoggedIn: Boolean(am.loggedIn || authorized),
    agentMailConfigured: Boolean(am.configured || authorized),
    agentMailAuthorizedEmail: am.authorizedEmail,
    agentMailAddress: am.authorizedEmail || prev.agentMailAddress,
    agentMailScopes: am.scopes ? [...am.scopes] : prev.agentMailScopes,
    agentMailDailySendQuota: am.dailySendQuota ?? prev.agentMailDailySendQuota,
    agentMailAuthInProgress: am.authInProgress,
    agentMailPendingAuthUrl: am.pendingAuthUrl,
    agentMailLastError: am.lastError,
    ...(authorizing
      ? {}
      : {
          testRecipient: recipient ?? prev.testRecipient,
          gmailConnected: snapshot.config.gmail.connected,
          gmailBoundEmail: snapshot.config.gmail.boundEmail || prev.gmailBoundEmail,
          gmailConnectedAt: snapshot.config.gmail.connectedAt,
          hasImapPassword: snapshot.secrets.hasImapPassword,
          hasSmtpPassword: snapshot.secrets.hasSmtpPassword,
          hasGmailClientSecret: snapshot.secrets.hasGmailClientSecret,
          hasGmailRefreshToken: snapshot.secrets.hasGmailRefreshToken,
        }),
  };
}
