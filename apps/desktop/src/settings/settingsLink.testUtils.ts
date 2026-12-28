import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

// Windows 未授予创建符号链接权限时，只模拟链接解析。目标写入和原路径检查仍使用真实文件系统。
export const makeSettingsLink = Effect.fn("makeSettingsLink")(function* (
  fs: FileSystem.FileSystem,
  target: string,
  link: string,
) {
  const windows = (yield* HostProcess.Platform) === "win32";
  return yield* fs.symlink(target, link).pipe(
    Effect.as(fs),
    Effect.catchIf(
      (error) => windows && error.reason._tag === "PermissionDenied",
      () =>
        Effect.succeed(
          FileSystem.FileSystem.of({
            ...fs,
            readLink: Effect.fn("settingsLink.readLink")((path: string) =>
              path === link
                ? fs
                    .exists(path)
                    .pipe(
                      Effect.flatMap((exists) =>
                        exists ? fs.readLink(path) : Effect.succeed(target),
                      ),
                    )
                : fs.readLink(path),
            ),
          }),
        ),
    ),
  );
});
