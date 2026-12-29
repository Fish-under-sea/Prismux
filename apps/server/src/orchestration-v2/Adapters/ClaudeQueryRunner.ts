import { ProviderDriverKind } from "@prismux/core-contracts";
import * as Context from "effect/Context";

import type { ClaudeAgentSdkQueryRunnerShape } from "./claude/queryProtocol.ts";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");
/** The query exited before the turn attached, so the prompt was never offered. */
export const CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL =
  "Claude provider query ended before the turn could start.";

export class ClaudeAgentSdkQueryRunner extends Context.Service<
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerShape
>()("@prismux/server/orchestration-v2/Adapters/ClaudeQueryRunner/ClaudeAgentSdkQueryRunner") {}
