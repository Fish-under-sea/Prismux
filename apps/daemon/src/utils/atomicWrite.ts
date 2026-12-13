import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Atomically writes raw bytes or UTF-8 text to disk via a sibling temp file + rename.
 * Ensures parent directories exist and cleans up temporary files on failure.
 */
export function writeFileAtomicSync(
  filePath: string,
  data: Buffer | string,
  options?: { readonly mode?: number },
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tempPath, data, options?.mode !== undefined ? { mode: options.mode } : undefined);
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

/**
 * Atomically serializes and writes a JSON file to disk via a sibling temp file + rename.
 */
export function writeJsonAtomicSync(
  filePath: string,
  payload: unknown,
  options?: { readonly mode?: number; readonly trailingNewline?: boolean },
): void {
  const serialized = `${JSON.stringify(payload, null, 2)}${options?.trailingNewline === false ? "" : "\n"}`;
  writeFileAtomicSync(filePath, serialized, options);
}

export const writeJsonAtomic = writeJsonAtomicSync;
