import { describe, expect, it } from "vite-plus/test";
import composerSource from "../chat/ChatComposer.tsx?raw";
import selectSource from "../ui/select.tsx?raw";
import headerSource from "./SplitArenaHeaderBar.tsx?raw";
import dialogSource from "./SplitArenaLaunchDialog.tsx?raw";

describe("SplitArenaLaunchDialog structural & tri-mode UI invariants", () => {
  it("uses Prismux tri-mode Select and Textarea primitives instead of raw HTML select/textarea", () => {
    expect(dialogSource).toContain("SelectTrigger");
    expect(dialogSource).toContain("SelectPopup");
    expect(dialogSource).toContain("SelectGroup");
    expect(dialogSource).toContain("SelectItem");
    expect(dialogSource).toContain("Textarea");
    expect(dialogSource).not.toMatch(/<select[\s>]/);
    expect(dialogSource).not.toMatch(/<option[\s>]/);
    expect(dialogSource).not.toMatch(/<textarea[\s>]/);
  });

  it("renders ProviderInstanceIcon (for DSH & ACP brand fidelity) instead of bare AgentBrandLogo", () => {
    expect(dialogSource).toContain("ProviderInstanceIcon");
    expect(dialogSource).toContain("acpRegistryAgentId");
    expect(dialogSource).not.toContain("AgentBrandLogo");
    expect(headerSource).toContain("ProviderInstanceIcon");
    expect(headerSource).not.toContain("AgentBrandLogo");
  });

  it("keeps SelectPopup scroll arrows non-occluding without 200% popover masks", () => {
    expect(selectSource).not.toContain("before:h-[200%]");
    expect(selectSource).not.toContain("before:from-50%");
  });

  it("keeps Competitor A/B titles non-wrapping with dedicated branch sub-rows for vertical alignment", () => {
    expect(dialogSource).toContain("data-split-arena-competitor={side}");
    expect(dialogSource).toContain("data-split-arena-model-select={side}");
    expect(dialogSource).toContain("whitespace-nowrap text-xs font-semibold text-foreground");
    expect(dialogSource).toContain('gt("Competitor A · Left")');
    expect(dialogSource).toContain('gt("Competitor B · Right")');
    expect(dialogSource).toContain('gt("Swap A / B")');
  });

  it("places the Split Arena trigger button inside the Composer top tray beside Invite Collaboration", () => {
    const topTrayStart = composerSource.indexOf('data-pmx-composer-top-tray="1"');
    const innerCardStart = composerSource.indexOf('data-pmx-composer-inner-card="1"');
    const splitArenaBtnIdx = composerSource.indexOf('data-composer-split-arena-button="true"');
    const collabIdx = composerSource.indexOf("<ComposerCollaboratorsPopover");

    expect(topTrayStart).toBeGreaterThan(-1);
    expect(innerCardStart).toBeGreaterThan(topTrayStart);
    expect(splitArenaBtnIdx).toBeGreaterThan(topTrayStart);
    expect(splitArenaBtnIdx).toBeLessThan(collabIdx);
    expect(collabIdx).toBeLessThan(innerCardStart);
    const btnSnippet = composerSource.slice(splitArenaBtnIdx, collabIdx);
    expect(btnSnippet).toContain("SwordsIcon");
    expect(btnSnippet).not.toContain('gt("Split Arena")');
  });
});
