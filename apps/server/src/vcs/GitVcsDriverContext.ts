import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

export class GitNothingToCommitError extends Schema.TaggedError<GitNothingToCommitError>()(
  "GitNothingToCommitError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Nothing to commit in ${this.operation} (${this.cwd}): ${this.detail}`;
  }
}

/**
 * Set by a one-time reader, such as the startup automatic pull, that has no later poll to see a
 * background fetch's result.
 */
export const AwaitStatusFetch = Context.Reference<boolean>("prismux/vcs/AwaitStatusFetch", {
  defaultValue: () => false,
});

/** Set by background discovery so its Git commands run in their own small lane, not the user's. */
export const BackgroundGitWork = Context.Reference<boolean>("prismux/vcs/BackgroundGitWork", {
  defaultValue: () => false,
});
