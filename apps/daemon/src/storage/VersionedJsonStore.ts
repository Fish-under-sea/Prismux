import * as NodeProcess from "node:process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  publishFileAsync,
  publishFileSync,
  writeJsonAtomicSync,
  writeFileAtomicSync,
} from "../utils/atomicWrite.js";

export function readJsonProtected(
  file: string,
  valid?: (value: unknown) => boolean,
  copyBackupDir?: string,
): unknown {
  let text: string;
  try {
    text = NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (valid && !valid(value)) throw new SyntaxError("配置结构不合法");
    return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const base = copyBackupDir ? NodePath.join(copyBackupDir, NodePath.basename(file)) : file;
    let time = Date.now();
    for (let attempt = 0; ; attempt += 1) {
      let backup = `${base}.corrupt-${time}`;
      while (NodeFS.existsSync(backup)) {
        time += 1;
        backup = `${base}.corrupt-${time}`;
      }
      try {
        if (copyBackupDir) {
          writeFileAtomicSync(backup, text, { exclusive: true });
        } else {
          publishFileSync(file, backup);
        }
        console.warn("JSON 文件损坏，正在备份到", backup);
        return undefined;
      } catch (backupError) {
        if (
          copyBackupDir &&
          attempt < 16 &&
          (backupError as NodeJS.ErrnoException).code === "EEXIST"
        ) {
          time += 1;
          continue;
        }
        throw backupError;
      }
    }
  }
}

const pending = new Map<string, Promise<void>>();

async function pathExistsAsync(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonProtectedAsync(
  file: string,
  options?: { readonly ignoreBackupError?: boolean; readonly onCorrupt?: "backup" | "throw" },
): Promise<unknown> {
  let text: string;
  try {
    text = await NodeFSP.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    // 迁移时移走原件会导致另一进程误判为首次启动。
    if (!(error instanceof SyntaxError) || options?.onCorrupt === "throw") throw error;
    let time = Date.now();
    while (await pathExistsAsync(`${file}.corrupt-${time}`)) {
      time += 1;
    }
    const backup = `${file}.corrupt-${time}`;
    console.warn("JSON 文件损坏，正在备份到", backup);
    try {
      await publishFileAsync(file, backup);
    } catch (backupError) {
      if (options?.ignoreBackupError !== true) {
        throw backupError;
      }
    }
    return undefined;
  }
}
export class VersionedJsonStore {
  private readonly file: string;
  private readonly version: number;
  private readonly migrations: readonly ((value: unknown) => unknown)[];
  constructor(
    file: string,
    schemaVersion: number,
    migrations: readonly ((value: unknown) => unknown)[] = [],
  ) {
    this.file = NodePath.resolve(file);
    this.version = schemaVersion;
    this.migrations = migrations;
  }
  read(): unknown {
    let value = readJsonProtected(this.file);
    if (value === undefined) return undefined;
    const version =
      typeof value === "object" && value && "schemaVersion" in value ? value.schemaVersion : 0;
    if (
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 0 ||
      version > this.version
    )
      throw new Error("不支持的配置版本");
    for (let i = version; i < this.version; i++) {
      const migrate = this.migrations[i];
      if (!migrate) throw new Error(`缺少版本 ${i} 的迁移函数`);
      value = migrate(value);
    }
    return value;
  }
  write(value: object): Promise<void> {
    const snapshot = structuredClone({ ...value, schemaVersion: this.version });
    const key = NodeProcess.platform === "win32" ? this.file.toLowerCase() : this.file;
    const next = (pending.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        // 写入前仅在目标文件存在时校验版本，防止降级覆写更新版本配置
        if (NodeFS.existsSync(this.file)) {
          this.read();
        }
        writeJsonAtomicSync(this.file, snapshot);
      })
      .finally(() => {
        if (pending.get(key) === next) pending.delete(key);
      });
    pending.set(key, next);
    return next;
  }
}
