// @effect-diagnostics nodeBuiltinImport:off - Effect's FileSystem has no rmdir.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const NON_EMPTY_DIRECTORY_CODES = new Set(["ENOTEMPTY", "EEXIST"]);
const TRANSIENT_RMDIR_CODES = new Set(["EBUSY", "EPERM"]);
const RMDIR_RETRY_DELAYS_MS = [0, 30, 80, 160] as const;

export class RemoveEmptyDirectoryError extends Schema.TaggedError<RemoveEmptyDirectoryError>()(
  "RemoveEmptyDirectoryError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not remove the directory ${this.path}.`;
  }
}

function readErrnoCode(cause: unknown): string | undefined {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = (cause as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

/**
 * Removes `path` only while it is an empty directory. Succeeds with false when
 * anything else is there (`ENOTEMPTY` / `EEXIST`), including files written after
 * the caller looked. Retries briefly on transient Windows `EBUSY` / `EPERM` locks;
 * other failures, such as a permission error, stay errors.
 */
export const removeEmptyDirectory = Effect.fn("removeEmptyDirectory")(function* (
  path: string,
  rmdirImpl: (target: string) => Promise<void> = NodeFSP.rmdir,
) {
  let lastError: RemoveEmptyDirectoryError | undefined;
  for (let attempt = 0; attempt < RMDIR_RETRY_DELAYS_MS.length; attempt++) {
    const delayMs = RMDIR_RETRY_DELAYS_MS[attempt]!;
    if (delayMs > 0) {
      yield* Effect.sleep(`${delayMs} millis`);
    }
    const result = yield* Effect.result(
      Effect.tryPromise({
        try: () => rmdirImpl(path),
        catch: (cause) => new RemoveEmptyDirectoryError({ path, cause }),
      }),
    );
    if (result._tag === "Success") {
      return true;
    }
    const code = readErrnoCode(result.failure.cause);
    if (code !== undefined && NON_EMPTY_DIRECTORY_CODES.has(code)) {
      return false;
    }
    if (code === "ENOENT") {
      return true;
    }
    lastError = result.failure;
    if (code === undefined || !TRANSIENT_RMDIR_CODES.has(code)) {
      break;
    }
  }
  return yield* lastError!;
});
