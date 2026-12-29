import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";

const CODEX_REVIEW_USAGE =
  "Usage: /review [--base <branch> | --commit <sha> [title] | <instructions>]";

export type ParsedCodexReviewCommand =
  | { readonly ok: true; readonly target: CodexSchema.V2ReviewStartParams__ReviewTarget }
  | { readonly ok: false; readonly message: string };

/** 解析 Codex 原生 /review 斜杠命令参数为 app-server review/start 的 ReviewTarget。 */
export function parseCodexReviewCommand(message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): ParsedCodexReviewCommand | null {
  const match = /^\/review(?:\s+([\s\S]*))?$/iu.exec(message.text.trim());
  if (match === null) return null;
  if ((message.attachments?.length ?? 0) > 0) {
    return {
      ok: false,
      message: "Codex /review does not support file attachments; pass text arguments only.",
    };
  }
  const argument = (match[1] ?? "").trim();
  if (argument.length === 0 || argument.toLowerCase() === "--uncommitted") {
    return { ok: true, target: { type: "uncommittedChanges" } };
  }
  const baseFlag = /^(?:--base|-b)(?:=|\s|$)([\s\S]*)$/iu.exec(argument);
  if (baseFlag !== null) {
    const branch = (baseFlag[1] ?? "").trim();
    if (branch.length === 0) {
      return { ok: false, message: CODEX_REVIEW_USAGE };
    }
    return { ok: true, target: { type: "baseBranch", branch } };
  }
  const commitFlag = /^(?:--commit|-c)(?:=|\s|$)([\s\S]*)$/iu.exec(argument);
  if (commitFlag !== null) {
    const rest = (commitFlag[1] ?? "").trim();
    if (rest.length === 0) {
      return { ok: false, message: CODEX_REVIEW_USAGE };
    }
    const [sha, ...titleParts] = rest.split(/\s+/u);
    if (!sha) {
      return { ok: false, message: CODEX_REVIEW_USAGE };
    }
    const title = titleParts.join(" ").trim();
    return {
      ok: true,
      target: title.length > 0 ? { type: "commit", sha, title } : { type: "commit", sha },
    };
  }
  return { ok: true, target: { type: "custom", instructions: argument } };
}
