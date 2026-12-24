import { describe, expect, it } from "vite-plus/test";

import {
  extractCommandFromApprovalDetail,
  extractSafeCommandPrefix,
  matchesApprovedCommandPrefix,
  normalizeCommandPrefix,
  SessionCommandPrefixAllowlist,
} from "./commandPrefixAllowlist.ts";

describe("commandPrefixAllowlist", () => {
  describe("extractSafeCommandPrefix", () => {
    it("extracts canonical safe prefixes for routine test, lint, build, and read commands", () => {
      expect(extractSafeCommandPrefix("pnpm test")).toBe("pnpm test");
      expect(extractSafeCommandPrefix("pnpm --filter @prismux/web test src/foo.test.ts")).toBe(
        "pnpm test",
      );
      expect(extractSafeCommandPrefix("pnpm run lint")).toBe("pnpm run lint");
      expect(extractSafeCommandPrefix("vp run build:desktop")).toBe("vp run build:desktop");
      expect(extractSafeCommandPrefix("git status --short")).toBe("git status");
      expect(extractSafeCommandPrefix("git -C D:/Harbor/01_Core/Prismux diff --stat")).toBe(
        "git diff",
      );
      expect(extractSafeCommandPrefix("cargo check --workspace")).toBe("cargo check");
      expect(extractSafeCommandPrefix("vitest run apps/web/src/foo.test.ts")).toBe("vitest");
      expect(extractSafeCommandPrefix("rg -n foo apps/web/src")).toBe("rg");
      expect(extractSafeCommandPrefix('"C:\\Program Files\\nodejs\\pnpm.cmd" test')).toBe(
        "pnpm test",
      );
      expect(extractSafeCommandPrefix("D:\\Harbor\\04_Toolchain\\bins\\pnpm.cmd test")).toBe(
        "pnpm test",
      );
    });

    it("extracts commands from Pi JSON confirmation payloads", () => {
      expect(extractCommandFromApprovalDetail('{"command":"pnpm test --run"}')).toBe(
        "pnpm test --run",
      );
      expect(extractSafeCommandPrefix('{"command":"pnpm test --run"}')).toBe("pnpm test");
    });

    it("rejects compound commands, pipelines, redirections, and subshell substitutions", () => {
      expect(extractSafeCommandPrefix("pnpm test && rm -rf /")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm test ; whoami")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm test || echo fail")).toBeNull();
      expect(extractSafeCommandPrefix("git status | cat")).toBeNull();
      expect(extractSafeCommandPrefix("git diff > out.patch")).toBeNull();
      expect(extractSafeCommandPrefix("vitest $(whoami)")).toBeNull();
      expect(extractSafeCommandPrefix('vitest "$(whoami)"')).toBeNull();
      expect(extractSafeCommandPrefix("vitest `whoami`")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm test\nrm -rf /")).toBeNull();
      expect(extractSafeCommandPrefix('pnpm test "unclosed')).toBeNull();
    });

    it("rejects shells, raw interpreters, destructive binaries, and risky subcommands", () => {
      expect(extractSafeCommandPrefix("bash -c 'echo hi'")).toBeNull();
      expect(extractSafeCommandPrefix("pwsh -Command Get-ChildItem")).toBeNull();
      expect(extractSafeCommandPrefix("rm -rf dist")).toBeNull();
      expect(extractSafeCommandPrefix("sudo apt update")).toBeNull();
      expect(extractSafeCommandPrefix("node -e 'process.exit(0)'")).toBeNull();
      expect(extractSafeCommandPrefix("python3 -c 'print(1)'")).toBeNull();
      expect(extractSafeCommandPrefix("curl https://example.com")).toBeNull();
      expect(extractSafeCommandPrefix("git push origin main")).toBeNull();
      expect(extractSafeCommandPrefix("git reset --hard HEAD")).toBeNull();
      expect(extractSafeCommandPrefix("git -c core.sshCommand=evil status")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm publish")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm run publish:all")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm run deploy")).toBeNull();
      expect(extractSafeCommandPrefix("pnpm run")).toBeNull();
      expect(extractSafeCommandPrefix("docker rm -f abc")).toBeNull();
    });
  });

  describe("normalizeCommandPrefix & matchesApprovedCommandPrefix", () => {
    it("rejects forged or unsafe prefixes fail-closed", () => {
      expect(normalizeCommandPrefix("rm")).toBeNull();
      expect(normalizeCommandPrefix("bash")).toBeNull();
      expect(normalizeCommandPrefix("pnpm")).toBeNull();
      expect(normalizeCommandPrefix("pnpm run")).toBeNull();
      expect(normalizeCommandPrefix("pnpm test && rm -rf /")).toBeNull();
      expect(normalizeCommandPrefix("PNPM   TEST")).toBe("pnpm test");
    });

    it("matches only single safe commands with the exact approved prefix", () => {
      expect(matchesApprovedCommandPrefix("pnpm --filter @prismux/web test", "pnpm test")).toBe(
        true,
      );
      expect(matchesApprovedCommandPrefix("pnpm test && rm -rf .", "pnpm test")).toBe(false);
      expect(matchesApprovedCommandPrefix("pnpm test > /tmp/x", "pnpm test")).toBe(false);
      expect(matchesApprovedCommandPrefix("pnpm lint", "pnpm test")).toBe(false);
      expect(matchesApprovedCommandPrefix("pnpm run lint", "pnpm run test")).toBe(false);
      expect(matchesApprovedCommandPrefix("pnpm run lint --fix", "pnpm run lint")).toBe(true);
    });
  });

  describe("SessionCommandPrefixAllowlist", () => {
    it("scopes prefixes strictly per session and clears on runtimeMode change or session end", () => {
      const store = new SessionCommandPrefixAllowlist();
      expect(store.allow("sess-1", "pnpm test", "approval-required")).toBe("pnpm test");
      expect(store.matches("sess-1", "pnpm --filter @prismux/web test", "approval-required")).toBe(
        true,
      );
      expect(store.matches("sess-2", "pnpm test", "approval-required")).toBe(false);
      expect(store.matches("sess-1", "pnpm test && echo injected", "approval-required")).toBe(
        false,
      );

      // Runtime mode change resets standing session prefixes automatically.
      expect(store.matches("sess-1", "pnpm test", "auto-accept-edits")).toBe(false);
      expect(store.list("sess-1")).toEqual([]);

      // Explicit session end cleanup.
      store.allow("sess-1", "git status", "approval-required");
      expect(store.list("sess-1")).toEqual(["git status"]);
      store.clearSession("sess-1");
      expect(store.matches("sess-1", "git status", "approval-required")).toBe(false);
    });
  });
});
