import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ACTIVE_USAGE_PROVIDER_KINDS, UsageProviderKind } from "./usage.ts";

const decodeUsageProviderKind = Schema.decodeUnknownSync(UsageProviderKind);

describe("usage provider kinds", () => {
  it("exports only active built-in driver provider kinds", () => {
    expect(ACTIVE_USAGE_PROVIDER_KINDS).toEqual([
      "claude",
      "codex",
      "opencode",
      "antigravity",
      "pi",
      "dsh",
    ]);
    expect(ACTIVE_USAGE_PROVIDER_KINDS).not.toContain("grok");
    expect(ACTIVE_USAGE_PROVIDER_KINDS).not.toContain("cursor");
    expect(ACTIVE_USAGE_PROVIDER_KINDS).not.toContain("muse");
  });

  it("keeps legacy upstream provider literals and generic acp decodable while keeping active default list lean", () => {
    expect(decodeUsageProviderKind("grok")).toBe("grok");
    expect(decodeUsageProviderKind("cursor")).toBe("cursor");
    expect(decodeUsageProviderKind("muse")).toBe("muse");
    expect(decodeUsageProviderKind("acp")).toBe("acp");
    for (const provider of ACTIVE_USAGE_PROVIDER_KINDS) {
      expect(decodeUsageProviderKind(provider)).toBe(provider);
    }
  });
});
