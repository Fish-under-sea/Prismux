import { describe, expect, it } from "vite-plus/test";

import {
  filterRedundantMediaTags,
  formatQqPlainPreview,
  formatQqProviderBadgeName,
  parseQqDisplaySegments,
} from "./qqMessageFormat";
import monitorSource from "./QqGroupLiveMonitorView.tsx?raw";
import studioSource from "../settings/plugins/qq/QqAnthropomorphismStudio.tsx?raw";

describe("qqMessageFormat", () => {
  it("formats [CQ:at,qq=...] mentioning bot as a highlighted bot mention instead of raw CQ code", () => {
    const segments = parseQqDisplaySegments("[CQ:at,qq=3922300018]", {
      botQqId: "3922300018",
      botName: "区区",
    });
    expect(segments).toEqual([
      { kind: "mention", qqId: "3922300018", label: "@区区", isBot: true },
    ]);
    expect(
      formatQqPlainPreview("[CQ:at,qq=3922300018] 帮我看下日志", {
        botQqId: "3922300018",
        botName: "区区",
      }),
    ).toBe("@区区 帮我看下日志");
  });

  it("renders other mentions, CQ media, and normalized Chinese media placeholders cleanly", () => {
    const segments = parseQqDisplaySegments(
      "[CQ:reply,id=123][CQ:at,qq=1661715118] 看看这张 [CQ:image,file=a.png] [CQ:face,id=12] [图片] [表情]",
      { botQqId: "3922300018", botName: "区区" },
    );
    expect(segments).toEqual([
      { kind: "tag", label: "引用回复", icon: "reply" },
      { kind: "mention", qqId: "1661715118", label: "@1661715118", isBot: false },
      { kind: "text", text: " 看看这张 " },
      { kind: "tag", label: "图片", icon: "image" },
      { kind: "text", text: " " },
      { kind: "tag", label: "表情", icon: "face" },
      { kind: "text", text: " " },
      { kind: "tag", label: "图片", icon: "image" },
      { kind: "text", text: " " },
      { kind: "tag", label: "表情", icon: "face" },
    ]);
    expect(filterRedundantMediaTags("[图片]", ["图片", "语音"])).toEqual(["语音"]);
    expect(formatQqProviderBadgeName("pi")).toBe("Pi");
    expect(formatQqProviderBadgeName("antigravity")).toBe("Antigravity");
  });

  it("wires QqGroupLiveMonitorView into inner-stage tri-mode frame, live QQ avatars, resizable widths, and bounded embedded height", () => {
    expect(monitorSource).toContain("PrismuxStageFrame");
    expect(monitorSource).toContain('glassZone="workPanels"');
    expect(monitorSource).toContain("SidebarInset");
    expect(monitorSource).toContain("qq-group-compliance-pill");
    expect(monitorSource).toContain("parseQqDisplaySegments");
    expect(monitorSource).toContain("buildQqAvatarUrl");
    expect(monitorSource).toContain("qq-group-sidebar-resize-handle");
    expect(monitorSource).toContain("qq-group-content-resize-left");
    expect(monitorSource).toContain("qq-group-content-resize-right");
    expect(monitorSource).toContain("flex-none");
    expect(monitorSource).toContain('height: "clamp(540px, 68vh, 720px)"');
    expect(monitorSource).not.toContain("max-w-4xl");

    expect(studioSource).toContain("ownerOnlyLocked");
    expect(studioSource).toContain("advancedPacingOpen");
    expect(studioSource).toContain("groupCompliance");
  });
});
