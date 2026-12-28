import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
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
      )
        throw new SyntaxError("同步状态无效");
      return states as States;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      NodeFS.renameSync(this.path, `${this.path}.corrupt.${Date.now()}`);
      return {};
    }
  }
  get(channel: SyncChannelKind): SyncChannelState | undefined {
    return this.read()[channel];
  }
  set(channel: SyncChannelKind, state: SyncChannelState): void {
    if (!isState(state)) throw new TypeError("同步状态无效");
    writeFileAtomicSync(this.path, JSON.stringify({ ...this.read(), [channel]: state }));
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
    for (let attempt = 0; ; attempt++) {
      try {
        NodeFS.renameSync(temp, targetPath);
        published = true;
        break;
      } catch (error) {
        if (
          NodePath.sep !== "\\" ||
          attempt >= 5 ||
          !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
  } finally {
    if (!published) NodeFS.rmSync(temp, { force: true });
  }
}
