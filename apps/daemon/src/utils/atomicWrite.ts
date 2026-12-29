import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  writeFileSync,
  linkSync,
  renameSync,
  rmSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function retry(error: unknown, attempt: number) {
  return (
    process.platform === "win32" &&
    attempt < 20 &&
    ["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
  );
}

export function publishFileSync(source: string, target: string, exclusive = false) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (exclusive) linkSync(source, target);
      else renameSync(source, target);
      return;
    } catch (error) {
      if (!retry(error, attempt)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export function writeFileAtomicSync(
  filePath: string,
  data: Uint8Array | string,
  options?: { mode?: number; exclusive?: boolean },
) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", options?.mode ?? 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    publishFileSync(tmp, filePath, options?.exclusive);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 异步原子发布临时文件至目标路径，并在 Windows 杀软/句柄暂占时退避重试。 */
export async function publishFileAsync(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(source, target);
      return;
    } catch (error) {
      if (!retry(error, attempt)) throw error;
      await delay(50);
    }
  }
}

// 大文件复制保持异步，避免把整份壁纸读入内存。
export async function writeFileAtomic(
  filePath: string,
  data: Uint8Array | string | { source: string },
) {
  await fs.mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    const copying = typeof data === "object" && "source" in data;
    if (copying) await fs.copyFile(data.source, tmp, fs.constants.COPYFILE_EXCL);
    const fd = await fs.open(tmp, copying ? "r+" : "wx", 0o600);
    try {
      if (!copying) await fd.writeFile(data);
      await fd.sync();
    } finally {
      await fd.close();
    }
    await publishFileAsync(tmp, filePath);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
export function writeJsonAtomicSync(
  filePath: string,
  payload: unknown,
  options?: { readonly mode?: number; readonly trailingNewline?: boolean },
): void {
  const serialized = `${JSON.stringify(payload, null, 2)}${options?.trailingNewline === false ? "" : "\n"}`;
  writeFileAtomicSync(filePath, serialized, options);
}

export const writeJsonAtomic = writeJsonAtomicSync;
