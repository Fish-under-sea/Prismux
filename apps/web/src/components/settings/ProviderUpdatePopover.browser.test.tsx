import {
  EnvironmentId,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@prismux/core-contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "@prismux/appearance/styles.css";
import "~/index.css";
import { render } from "../../../test/render";
import { ProviderInstanceCard } from "./ProviderInstanceCard";

describe("ProviderInstanceCard version advisory popover (real Chromium geometry)", () => {
  it("opens a long CLI update command popover with zero horizontal overflow, zero focus-scroll clipping, and readable list name", async () => {
    await page.viewport(1280, 900);
    const codexId = ProviderInstanceId.make("codex");
    const codexDriver = ProviderDriverKind.make("codex");
    const longCommand = "pnpm add -g --allow-scripts=@openai/codex @openai/codex@latest";
    const liveProvider: ServerProvider = {
      instanceId: codexId,
      driver: codexDriver,
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "0.172.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: IsoDateTime.make("2026-12-03T16:00:00.000Z"),
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "0.172.0",
        latestVersion: "0.173.0",
        updateCommand: longCommand,
        canUpdate: true,
        checkedAt: IsoDateTime.make("2026-12-03T16:00:00.000Z"),
        message: "Codex v0.173.0 is available. Run the official CLI command below to upgrade.",
      },
      models: [],
      slashCommands: [],
      skills: [],
    };

    await using _screen = await render(
      <div className="p-8" style={{ width: 312 }}>
        <ProviderInstanceCard
          mode="list"
          environmentId={EnvironmentId.make("local")}
          instanceId={codexId}
          instance={{ driver: codexDriver, displayName: "Codex", enabled: true }}
          driverOption={undefined}
          liveProvider={liveProvider}
          selected
          readOnly={false}
          canWriteSettings
          onSelect={vi.fn()}
          onUpdate={vi.fn(async () => true)}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={vi.fn()}
          onModelOrderChange={vi.fn()}
        />
      </div>,
    );

    const trigger = page.getByRole("button", { name: /view details/i });
    await trigger.click();

    const popup = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
      expect(el).not.toBeNull();
      return el!;
    });

    const viewport = popup.querySelector<HTMLElement>('[data-slot="popover-viewport"]');
    expect(viewport).not.toBeNull();
    expect(viewport!.scrollLeft).toBe(0);
    expect(viewport!.scrollWidth).toBeLessThanOrEqual(viewport!.clientWidth + 1);

    const popupRect = popup.getBoundingClientRect();
    const codeEl = popup.querySelector<HTMLElement>("code");
    const copyBtn = popup.querySelector<HTMLElement>('button[aria-label*="Copy"]');
    const titleEl = popup.querySelector<HTMLElement>("p");
    expect(codeEl?.textContent).toContain(longCommand);
    expect(copyBtn).not.toBeNull();
    expect(titleEl).not.toBeNull();

    for (const child of [titleEl!, codeEl!, copyBtn!]) {
      const rect = child.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.left).toBeGreaterThanOrEqual(popupRect.left - 1);
      expect(rect.right).toBeLessThanOrEqual(popupRect.right + 1);
    }
  });
});
