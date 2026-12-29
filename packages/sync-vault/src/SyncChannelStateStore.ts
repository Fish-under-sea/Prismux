import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { SyncChannelKind } from "./types.js";

export interface SyncChannelState {
  lastSyncedEtag: string | null;
  lastSyncedAt: number;
  baseConfig: Record<string, unknown>;
}

type States = Partial<Record<SyncChannelKind, SyncChannelState>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isState(value: unknown): value is SyncChannelState {
  return (
    isRecord(value) &&
    (value.lastSyncedEtag === null || typeof value.lastSyncedEtag === "string") &&
    Number.isFinite(value.lastSyncedAt) &&
    isRecord(value.baseConfig)
  );
}

function isTransientRenameError(error: unknown, attempt: number): boolean {
  return (
    NodePath.sep === "\\" &&
    attempt < 10 &&
    ["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
  );
}

function renameSyncWithRetry(source: string, target: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      NodeFS.renameSync(source, target);
      return;
    } catch (error) {
      if (!isTransientRenameError(error, attempt)) throw error;
      const delayMs = Math.min(200, 10 * 2 ** attempt);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}

function backupCorruptFileSync(targetPath: string): void {
  let suffix = Date.now();
  let backupPath = `${targetPath}.corrupt.${suffix}`;
  while (NodeFS.existsSync(backupPath)) {
    suffix += 1;
    backupPath = `${targetPath}.corrupt.${suffix}`;
  }
  renameSyncWithRetry(targetPath, backupPath);
}

export class SyncChannelStateStore {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private read(): States {
    let raw: string;
    try {
      raw = NodeFS.readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    try {
      const states: unknown = JSON.parse(raw);
      if (
        !isRecord(states) ||
        !Object.entries(states).every(
          ([key, value]) => ["github", "s3", "webdav"].includes(key) && isState(value),
        )
      ) {
        throw new SyntaxError("同步状态无效");
      }
      return states as States;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      backupCorruptFileSync(this.path);
      return {};
    }
  }

  get(channel: SyncChannelKind): SyncChannelState | undefined {
    const state = this.read()[channel];
    return state ? structuredClone(state) : undefined;
  }

  set(channel: SyncChannelKind, state: SyncChannelState): void {
    if (!isState(state)) throw new TypeError("同步状态无效");
    const cloned = structuredClone(state);
    writeFileAtomicSync(this.path, JSON.stringify({ ...this.read(), [channel]: cloned }));
  }

  clear(channel: SyncChannelKind): void {
    const states = this.read();
    delete states[channel];
    writeFileAtomicSync(this.path, JSON.stringify(states));
  }
}

function writeFileAtomicSync(targetPath: string, content: string | Uint8Array): void {
  const dir = NodePath.dirname(targetPath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = NodePath.join(dir, `.tmp-${NodeCrypto.randomUUID()}.tmp`);
  const fd = NodeFS.openSync(temp, "wx", 0o600);
  let published = false;
  try {
    try {
      NodeFS.writeFileSync(fd, content);
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    renameSyncWithRetry(temp, targetPath);
    published = true;
  } finally {
    if (!published) NodeFS.rmSync(temp, { force: true });
  }
}
