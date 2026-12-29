import type { AntigravitySettings } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { makeUnavailableUsageLimits } from "@prismux/provider-core/server/usageLimits";

/** 官方 ACP 只报告套餐和会话用量。额度与余额留给原生 CLI，禁止读取令牌或调用私有接口。 */
export const ANTIGRAVITY_ACP_QUOTA_UNSUPPORTED_MESSAGE =
  "Antigravity ACP does not expose quota or credit balances. Run 'agy' and use /usage or /credits in a terminal.";

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function (_input: {
  readonly profileDirectory: string;
  readonly userHome?: string;
  readonly authMethod: AntigravitySettings["authMethod"];
}) {
  const probe = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: ANTIGRAVITY_ACP_QUOTA_UNSUPPORTED_MESSAGE,
    });
  });
  return Effect.succeed({
    probe,
    clear: Effect.void,
  });
});
