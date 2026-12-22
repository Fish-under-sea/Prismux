import * as NodePerfHooks from "node:perf_hooks";
import { createClient } from "./client.mjs";

const AGENTS = new Map([
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["agy", "Antigravity"],
  ["opencode", "OpenCode"],
  ["dsh", "DeepSeek Harness"],
  ["zcode", "ZCode"],
  ["pi", "Pi"],
  ["omp", "omp"],
]);
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const WAIT_MS = 120_000;
const LEASE_MS = 30_000;
const MAX_PENDING = 5;
const nowMs = () => NodePerfHooks.performance.now();
const keyOf = ({ agent, sessionKey }) => agent + "." + sessionKey;
const validId = (id) => typeof id === "string" && UUID.test(id);
const validRevision = (n) => Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER;
const validSession = (s) =>
  AGENTS.has(s?.agent) && typeof s.sessionKey === "string" && /^[a-f0-9]{64}$/.test(s.sessionKey);

function validSnapshot(body) {
  if (
    !validId(body?.owner) ||
    !validRevision(body.revision) ||
    !Array.isArray(body.sessions) ||
    body.sessions.length > 128
  )
    return false;
  const unique = new Set();
  for (const s of body.sessions) {
    if (!validSession(s) || Object.keys(s).length !== 2 || unique.has(keyOf(s))) return false;
    unique.add(keyOf(s));
  }
  return true;
}

export function createBridge(send = createClient(), now = nowMs) {
  const owners = new Map();
  const pending = new Map();
  const ended = new Set();
  let closed = false;
  let lastResult = "idle";

  function remember(id) {
    ended.add(id);
    if (ended.size > 512) ended.delete(ended.values().next().value);
  }

  function authorized(request) {
    const lease = owners.get(request.owner);
    return (
      !closed &&
      lease?.confirmed &&
      lease.until > now() &&
      request.revision <= lease.confirmedRevision &&
      lease.sessions.get(keyOf(request)) <= request.revision
    );
  }

  function revoke(owner, keys) {
    for (const item of pending.values()) {
      if (item.owner === owner && !keys.has(item.key)) item.controller.abort();
    }
  }

  async function sync(body) {
    if (closed || !validSnapshot(body)) return { ok: false };
    const { owner, revision, sessions } = body;
    const before = owners.get(owner);
    if (before && before.revision >= revision) return { ok: false };
    const start = now();
    for (const [id, other] of owners) {
      if (other.until <= start && !other.busy) owners.delete(id);
    }
    if (owners.size >= 8 && !owners.has(owner)) return { ok: false };
    const keys = new Map(
      sessions.map((s) => {
        const key = keyOf(s);
        return [key, (before?.until > start ? before.sessions.get(key) : undefined) ?? revision];
      }),
    );
    const lease = {
      revision,
      sessions: keys,
      confirmed: before?.confirmed ?? false,
      confirmedRevision: before?.confirmedRevision ?? 0,
      until: before?.until ?? 0,
      busy: true,
      controller: new AbortController(),
    };
    owners.set(owner, lease);
    before?.controller.abort();
    revoke(owner, keys);
    try {
      const response = await send(
        "/v1/approval-claims",
        { owner, revision, sessions },
        lease.controller.signal,
      );
      if (closed || owners.get(owner) !== lease) return { ok: false };
      const ack = response.body;
      if (
        response.status !== 200 ||
        ack?.ok !== true ||
        ack.revision !== revision ||
        ack.count !== keys.size ||
        ack.ttlMs !== LEASE_MS
      ) {
        lastResult =
          response.status === 409
            ? "conflict"
            : response.status === 404 || response.status === 403
              ? "disabled"
              : "unavailable";
        lease.confirmed = false;
        revoke(owner, new Map());
        return { ok: false };
      }
      lease.confirmed = true;
      lease.confirmedRevision = revision;
      lease.until = start + LEASE_MS;
      lastResult = keys.size ? "connected" : "idle";
      return { ok: true, revision, count: keys.size, ttlMs: LEASE_MS };
    } catch {
      if (!closed && owners.get(owner) === lease) lastResult = "unavailable";
      return { ok: false };
    } finally {
      lease.busy = false;
    }
  }

  async function ask(input, signal) {
    const local = { id: input?.id, decision: "local" };
    if (
      !validId(input?.id) ||
      !validId(input.owner) ||
      !validRevision(input.revision) ||
      !validSession(input) ||
      !authorized(input) ||
      signal?.aborted ||
      pending.has(input.id) ||
      ended.has(input.id) ||
      pending.size >= MAX_PENDING ||
      typeof input.purpose !== "string" ||
      !input.purpose.trim() ||
      input.purpose.length > 1000 ||
      [...input.purpose].length > 500 ||
      /[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(input.purpose)
    )
      return local;
    const { id, owner, revision, agent, sessionKey, purpose } = input;
    const controller = new AbortController();
    const item = { owner, key: keyOf(input), controller };
    pending.set(id, item);
    const disconnected = () => {
      void cancel({ owner, id });
    };
    signal?.addEventListener("abort", disconnected, { once: true });
    const limit = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const deadline = now() + WAIT_MS;
    try {
      const response = await send(
        "/ask",
        {
          id,
          caller: "Prismux · " + AGENTS.get(agent),
          purpose,
          wait_ms: WAIT_MS,
          claim: { owner, revision, agent, sessionKey },
        },
        limit,
        WAIT_MS + 2_500,
      );
      if (limit.aborted || !authorized(input) || now() >= deadline || response.body?.id !== id)
        return local;
      if (response.status === 200 && response.body.decision === "allow")
        return { id, decision: "accept" };
      if (response.status === 403 && response.body.decision === "deny")
        return { id, decision: "decline" };
      return local;
    } catch {
      return local;
    } finally {
      signal?.removeEventListener("abort", disconnected);
      pending.delete(id);
      remember(id);
    }
  }

  async function cancel(body) {
    if (!validId(body?.id) || !validId(body.owner)) return { ok: false };
    const item = pending.get(body.id);
    if (item && item.owner !== body.owner) return { ok: false };
    remember(body.id);
    item?.controller.abort();
    if (!item || closed) return { ok: true };
    try {
      const response = await send(
        "/ask",
        { id: body.id, cancel: true },
        AbortSignal.timeout(2_500),
      );
      return { ok: response.status === 200 };
    } catch {
      return { ok: false };
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) item.controller.abort();
    const releases = [];
    for (const [owner, lease] of owners) {
      lease.controller.abort();
      if (lease.sessions.size || lease.busy) {
        releases.push(
          send(
            "/v1/approval-claims",
            { owner, revision: lease.revision + 1, sessions: [] },
            AbortSignal.timeout(2_500),
          ),
        );
      }
    }
    owners.clear();
    await Promise.allSettled(releases);
  }

  function status() {
    let sessions = 0;
    const counts = new Map();
    const time = now();
    for (const lease of owners.values()) {
      if (!lease.confirmed || lease.until <= time) continue;
      sessions += lease.sessions.size;
      for (const key of lease.sessions.keys()) {
        const name = AGENTS.get(key.slice(0, key.indexOf(".")));
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return {
      agents: Array.from(counts, ([name, count]) => ({ name, count })),
      enabled: !closed,
      state: closed ? "closed" : lastResult === "connected" && !sessions ? "idle" : lastResult,
      sessions,
      pending: pending.size,
    };
  }
  return { sync, ask, cancel, close, status };
}
