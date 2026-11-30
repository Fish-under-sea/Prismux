/**
 * Pure leaf type definitions for local AgentAux inspection and file watching.
 * Extracted to eliminate circular dependencies between `AgentAuxService` and `AgentAuxWatcher`.
 */

export type AgentAuxKind =
  | "agy-swarm"
  | "agy-subagents"
  | "claude-team"
  | "codex-collab"
  | "provider-subagents";

export interface AgentAuxInspectQuery {
  provider?: string;
  sessionId?: string;
  cwd?: string;
  etag?: string;
}

export interface AgentAuxSwarmFailure {
  kind: "quota" | "error";
  text: string;
}

export interface AgentAuxSwarmMember {
  name: string;
  conversationId: string;
  model: string;
  role: string;
  wakeMode: string;
  status: "working" | "waiting" | "killed";
  waitSince: number;
  lastReadSeq: number;
  unread: number;
  killed: boolean;
  steps: number;
  activity: string;
  activityKind: "tool" | "thinking" | "";
  replied: boolean;
  replyAsk: string;
  narrator: boolean;
  roleWorker: boolean;
  failure: AgentAuxSwarmFailure | null;
  transcriptMtime: number;
  posts: number;
  lastPostSeq: number;
  lastPostTime: string;
  lastPostTs: number | null;
  workspace?: string;
  workspaceMode?: string;
  forkedFrom?: string;
  spawnedAt?: number;
  killedAt?: number;
  channels?: string[];
}

export interface AgentAuxSwarmMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  ts: number | null;
  mentions: string[];
  all: boolean;
  kind?: string;
  channel?: string;
  viaChannel?: string[];
  channelMentions?: string[];
  control?: Record<string, unknown>;
}

export interface AgentAuxEdge {
  from: string;
  to: string;
  count: number;
  direct: number;
  viaAll: number;
}

export interface AgentAuxSystemAttentionItem {
  id: string;
  kind: "quota" | "error" | "stuck";
  member: string;
  conversationId: string;
  text: string;
  detail: string;
  since?: number;
}

export interface AgentAuxSwarmPlan {
  goal?: { title?: string; line?: string } | null;
  tasks?: Record<string, string>;
  threads?: Array<{
    id?: string;
    title: string;
    goal?: string;
    tasks: string[];
  }>;
}

export interface AgentAuxSwarmView {
  as_of_seq?: number;
  updated_at?: string;
  headline?: string;
  running_summary?: string;
  phase?: { label?: string; index?: number; total?: number };
  goal?: { title?: string; line?: string };
  now?: Record<string, string>;
  attention?: Array<{
    id?: string;
    kind?: string;
    severity?: string;
    title?: string;
    why?: string;
    refs?: Array<{ seq?: number; member?: string }>;
    actions?: Array<{ type?: string; target?: string | number; label?: string }>;
  }>;
  workstreams?: Array<{
    id?: string;
    title?: string;
    owners?: string[];
    state?: string;
    note?: string;
    progress?: { done?: number; total?: number; label?: string } | number;
    blocked_on?: string;
    refs?: Array<{ seq?: number; member?: string }>;
  }>;
  threads?: Array<{
    id?: string;
    title?: string;
    goal?: string;
    now?: string;
    state?: string;
    workstreams?: string[];
    attention?: string[];
  }>;
  milestones?: Array<{ id?: string; text?: string }>;
  risks?: Array<{ id?: string; text?: string }>;
}

export interface AgentAuxSwarmSnapshot {
  id: string;
  title: string;
  selfMember: string | null;
  head: number;
  channels?: string[];
  createdAt?: number;
  members: AgentAuxSwarmMember[];
  messages: AgentAuxSwarmMessage[];
  edges: AgentAuxEdge[];
  plan: AgentAuxSwarmPlan | null;
  view: AgentAuxSwarmView | null;
  systemAttention: AgentAuxSystemAttentionItem[];
}

export interface AgentAuxNativeStep {
  index: number;
  type: string;
  status: string | null;
  text: string | null;
  toolCalls: Array<{ name: string; summary: string }>;
}

export interface AgentAuxNativeSubagent {
  conversationId: string;
  role: string;
  state: string;
  status: "working" | "waiting" | "done" | "killed";
  stepsCount: number;
  activity: string;
  activityKind: "tool" | "thinking" | "";
  steps: AgentAuxNativeStep[];
  transcriptMtime: number;
}

export interface AgentAuxClaudeTeamMember {
  agentId: string;
  name: string;
  agentType: string;
  model: string;
  color: string;
  cwd: string;
  backendType: string;
  status: "working" | "waiting" | "done";
  isLead: boolean;
  joinedAt?: number;
}

export interface AgentAuxClaudeTeamMessage {
  seq: number;
  agent: string;
  recipient: string;
  text: string;
  summary: string;
  time: string;
  ts: number | null;
  mentions: string[];
  all: boolean;
  read: boolean;
  color?: string;
}

export interface AgentAuxClaudeTeamSnapshot {
  teamName: string;
  description: string;
  leadSessionId: string;
  members: AgentAuxClaudeTeamMember[];
  messages: AgentAuxClaudeTeamMessage[];
  edges: AgentAuxEdge[];
}

export interface AgentAuxCodexGoal {
  threadId: string;
  goalId: string;
  objective: string;
  status:
    | "active"
    | "paused"
    | "blocked"
    | "usage_limited"
    | "budget_limited"
    | "complete";
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AgentAuxCodexSpawnedThread {
  threadId: string;
  parentThreadId: string;
  status: string;
  title: string;
  nickname: string;
  role: string;
  model: string;
  reasoningEffort: string;
  cwd: string;
  updatedAtMs: number;
}

export interface AgentAuxCodexSnapshot {
  goals: AgentAuxCodexGoal[];
  spawnedThreads: AgentAuxCodexSpawnedThread[];
}

export interface AgentAuxTaskItem {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  owner: string;
  blockedBy: string[];
  blocks: string[];
  source: "claude-tasks" | "codex-goals";
  progressLabel?: string;
}

export interface AgentAuxInspectResponse {
  ok: true;
  active: boolean;
  hasLiveWork: boolean;
  kind: AgentAuxKind | null;
  title: string;
  activationKey: string | null;
  etag?: string;
  unchanged?: boolean;
  swarm?: AgentAuxSwarmSnapshot;
  agySubagents?: AgentAuxNativeSubagent[];
  claudeTeam?: AgentAuxClaudeTeamSnapshot;
  codex?: AgentAuxCodexSnapshot;
  tasks?: AgentAuxTaskItem[];
  updatedAt: number;
}

export interface AgentAuxWatcherOptions {
  readonly debounceMs?: number;
  readonly idleGraceMs?: number;
  readonly promotePollMs?: number;
  readonly maxWatchedDirs?: number;
  readonly maxSubscribersPerDir?: number;
}

export type AgentAuxWatchListener = (snapshot: AgentAuxInspectResponse) => void;

export interface AgentAuxInspectable {
  inspect(query: AgentAuxInspectQuery): Promise<AgentAuxInspectResponse>;
  resolveWatchTargets(
    query: AgentAuxInspectQuery
  ): Promise<{ dirs: string[]; resolvedExact: boolean }>;
}
