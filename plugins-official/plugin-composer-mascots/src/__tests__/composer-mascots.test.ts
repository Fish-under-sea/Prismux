import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import type { PluginContext } from "@prismux/protocol";

import { apply, manifest } from "../index.js";

type RouteHandler = (
  body?: unknown,
  meta?: { readonly query?: Readonly<Record<string, string | undefined>> },
) => unknown;

function createMockContext(dataDir: string) {
  const routes = new Map<string, RouteHandler>();
  const actions: Array<(invocation: { readonly actionId: string }) => void> = [];
  const disposers: Array<() => void> = [];

  const ctx = {
    manifest,
    realm: "daemon" as const,
    distribution: "managed" as const,
    dataDir,
    effect: (fn: () => void) => {
      disposers.push(fn);
    },
    credentials: {
      get: async () => undefined,
      set: async () => undefined,
      delete: async () => undefined,
    },
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    },
    registerRoute: (method: "GET" | "POST" | "PUT" | "DELETE", path: string, handler: unknown) => {
      routes.set(`${method} ${path}`, handler as RouteHandler);
    },
    registerDeclarativePanel: (
      _panelId: string,
      _spec: Record<string, unknown>,
      handlers?: { onAction?: (invocation: { readonly actionId: string }) => void },
    ) => {
      if (handlers?.onAction) {
        actions.push(handlers.onAction);
      }
    },
  } as unknown as PluginContext & {
    registerDeclarativePanel: (...args: unknown[]) => void;
  };

  return { ctx, routes, actions, disposers };
}

NodeTest.test(
  "composer-mascots plugin serves all 9 Harness atlases and persists secondary override",
  () => {
    const tempDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "prismux-composer-mascots-test-"),
    );
    try {
      const { ctx, routes, actions, disposers } = createMockContext(tempDir);
      apply(ctx);

      NodeAssert.equal(manifest.id, "composer-mascots");
      NodeAssert.equal(manifest.icon, "assets/icon.png");
      NodeAssert.equal(manifest.modelVisible, false);
      const iconPath = NodePath.resolve(import.meta.dirname, "..", "..", "assets", "icon.png");
      NodeAssert.equal(
        NodeFS.existsSync(iconPath),
        true,
        "composer-mascots assets/icon.png must exist",
      );
      const iconHeader = NodeFS.readFileSync(iconPath).subarray(0, 8);
      NodeAssert.deepEqual(
        [...iconHeader],
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        "composer-mascots icon must be a valid PNG",
      );

      const status = routes.get("GET /plugins/composer-mascots/status")!() as {
        ok: boolean;
        readyHarnesses: string[];
        pendingHarnesses: string[];
        config: { overrideHarnessId: string | null };
      };
      NodeAssert.equal(status.ok, true);
      NodeAssert.equal(status.readyHarnesses.length, 9);
      NodeAssert.deepEqual(status.pendingHarnesses, []);
      NodeAssert.equal(status.config.overrideHarnessId, null);

      const manifestData = routes.get("GET /plugins/composer-mascots/manifest")!() as {
        ok: boolean;
        mascots: Array<{ harnessId: string; displayName: string }>;
      };
      NodeAssert.equal(manifestData.ok, true);
      NodeAssert.deepEqual(
        manifestData.mascots.map((m) => [m.harnessId, m.displayName]),
        [
          ["claude-code", "Claude"],
          ["antigravity", "Gemini"],
          ["codex", "GPT"],
          ["dsh", "DeepSeek"],
          ["pi", "Pi"],
          ["zcode", "GLM"],
          ["qoder", "Qwen"],
          ["grokbuild", "Grok"],
          ["minimax", "MiniMax"],
        ],
      );

      for (const id of [
        "claude-code",
        "antigravity",
        "codex",
        "dsh",
        "pi",
        "zcode",
        "qoder",
        "grokbuild",
        "minimax",
      ]) {
        const atlas = routes.get("GET /plugins/composer-mascots/atlas")!(undefined, {
          query: { harnessId: id },
        }) as { ok: boolean; mimeType: string; bytes: number; dataUrl: string };
        NodeAssert.equal(atlas.ok, true, `Expected ready atlas for ${id}`);
        NodeAssert.equal(atlas.mimeType, "image/png");
        NodeAssert.ok(atlas.bytes > 10_000);
        NodeAssert.ok(atlas.dataUrl.startsWith("data:image/png;base64,"));
      }

      const badReq = routes.get("GET /plugins/composer-mascots/atlas")!(undefined, {
        query: { harnessId: "../etc/passwd" },
      }) as { statusCode: number };
      NodeAssert.equal(badReq.statusCode, 400);

      const notFound = routes.get("GET /plugins/composer-mascots/atlas")!(undefined, {
        query: { harnessId: "unknown-harness" },
      }) as { statusCode: number };
      NodeAssert.equal(notFound.statusCode, 404);

      const pinned = routes.get("POST /plugins/composer-mascots/config")!({
        overrideHarnessId: "minimax",
        sizePx: 80,
        positionXRatio: 0.99,
      }) as {
        ok: boolean;
        config: { overrideHarnessId: string | null; sizePx: number; positionXRatio: number };
      };
      NodeAssert.equal(pinned.ok, true);
      NodeAssert.equal(pinned.config.overrideHarnessId, "minimax");
      NodeAssert.equal(pinned.config.sizePx, 80);
      NodeAssert.equal(pinned.config.positionXRatio, 0.84);

      // Declarative panel follow_harness action resets override back to Auto (null).
      actions[0]?.({ actionId: "follow_harness" });
      const afterReset = routes.get("GET /plugins/composer-mascots/config")!() as {
        ok: boolean;
        config: { overrideHarnessId: string | null };
      };
      NodeAssert.equal(afterReset.config.overrideHarnessId, null);

      for (const dispose of disposers) dispose();
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  },
);
