import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const ClaudeAccountConfigSchema = Schema.Struct({
  oauthAccount: Schema.optional(
    Schema.Struct({
      organizationUuid: Schema.optional(Schema.String),
      accountUuid: Schema.optional(Schema.Unknown),
    }),
  ),
});

const decodeClaudeAccountConfig = Schema.decodeEffect(
  Schema.fromJsonString(ClaudeAccountConfigSchema),
);

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  configDir: string | undefined,
) {
  const path = yield* Path.Path;
  return configDir
    ? path.join(configDir, ".claude.json")
    : path.join(yield* HostProcess.HomeDirectory, ".claude.json");
});

/** Reads only non-secret account/org UUID metadata from `~/.claude.json` (never reads OAuth tokens). */
export const readClaudeOauthAccount = Effect.fn("readClaudeOauthAccount")(
  function* (accountConfigPath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const raw = yield* fileSystem.readFileString(accountConfigPath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
      }),
    );
    const parsed = yield* decodeClaudeAccountConfig(raw);
    return parsed.oauthAccount;
  },
  Effect.orElseSucceed(() => undefined),
);

export const readClaudeOrganizationId = (accountConfigPath: string) =>
  readClaudeOauthAccount(accountConfigPath).pipe(
    Effect.map((account) => account?.organizationUuid?.trim() || undefined),
  );
