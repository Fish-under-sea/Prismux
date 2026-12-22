import { msg } from "gt-react";
import { pluginStatusHook } from "./pluginStatusStore";
import { m } from "../../../i18n/messages";

export const ATOLL_STATUS_ROUTE = "/v1/plugins/runtime/atoll/status";
const labels = {
  idle: msg("Waiting for a supported session"),
  connected: msg("Connected to Atoll"),
  disabled: msg("Local approvals are off in Atoll"),
  conflict: msg("Another window is handling these approvals"),
  unavailable: msg("Atoll is unavailable"),
};
const validAgent = new Set([
  "Codex",
  "Claude Code",
  "Antigravity",
  "OpenCode",
  "DeepSeek Harness",
  "ZCode",
  "Pi",
  "omp",
]);
interface AtollStatus {
  enabled: boolean;
  state: keyof typeof labels;
  sessions: number;
  pending: number;
  agents: { name: string; count: number }[];
}
const unavailable: AtollStatus = {
  enabled: false,
  state: "unavailable",
  sessions: 0,
  pending: 0,
  agents: [],
};

export function parseAtollStatus(raw: unknown): AtollStatus {
  if (!raw || typeof raw !== "object") return unavailable;
  const { enabled, state, sessions, pending, agents } = raw as Partial<AtollStatus>;
  if (
    enabled !== true ||
    typeof state !== "string" ||
    !Object.hasOwn(labels, state) ||
    typeof sessions !== "number" ||
    !Number.isSafeInteger(sessions) ||
    sessions < 0 ||
    sessions > 1024 ||
    typeof pending !== "number" ||
    !Number.isSafeInteger(pending) ||
    pending < 0 ||
    pending > 5
  )
    return unavailable;
  const list = Array.isArray(agents)
    ? agents
        .filter((a) => validAgent.has(a?.name) && Number.isSafeInteger(a.count) && a.count > 0)
        .map(({ name, count }) => ({ name, count }))
    : [];
  return {
    enabled,
    state,
    sessions,
    pending,
    agents: list.reduce((sum, a) => sum + a.count, 0) === sessions ? list : [],
  };
}

export function atollSummary(status: AtollStatus) {
  const { state, sessions, pending } = status;
  if (state === "connected")
    return {
      tone: pending ? ("waiting" as const) : ("online" as const),
      label: m(msg("{sessions} managed · {pending} pending"), { sessions, pending }),
    };
  return {
    tone: state === "idle" ? ("idle" as const) : ("error" as const),
    label: m(labels[state]),
  };
}

export function atollStateLabel(status: AtollStatus) {
  return m(labels[status.state]);
}

export const useAtollStatus = pluginStatusHook(
  async (daemon, signal) =>
    parseAtollStatus(await daemon.requestJson(ATOLL_STATUS_ROUTE, { signal })),
  unavailable,
);
