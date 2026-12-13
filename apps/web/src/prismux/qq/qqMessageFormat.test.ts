import { describe, expect, it } from "vite-plus/test";

import { formatQqPlainPreview, parseQqDisplaySegments } from "./qqMessageFormat";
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

  it("renders other mentions and rich media CQ codes as clean semantic tags", () => {
    const segments = parseQqDisplaySegments(
      "[CQ:reply,id=123][CQ:at,qq=1661715118] 看看这张 [CQ:image,file=a.png] [CQ:face,id=12]",
      { botQqId: "3922300018", botName: "区区" },
    );
    expect(segments).toEqual([
      { kind: "tag", label: "引用回复", icon: "reply" },
      { kind: "mention", qqId: "1661715118", label: "@1661715118", isBot: false },
      { kind: "text", text: " 看看这张 " },
      { kind: "tag", label: "图片", icon: "image" },
      { kind: "text", text: " " },
      { kind: "tag", label: "表情", icon: "face" },
    ]);
  });

  it("wires QqGroupLiveMonitorView into Prismux inner-stage tri-mode frame and QqAnthropomorphismStudio owner-only lock", () => {
    expect(monitorSource).toContain("PrismuxStageFrame");
    expect(monitorSource).toContain('glassZone="workPanels"');
    expect(monitorSource).toContain("SidebarInset");
    expect(monitorSource).toContain("qq-group-compliance-pill");
    expect(monitorSource).toContain("parseQqDisplaySegments");

    expect(studioSource).toContain("ownerOnlyLocked");
    expect(studioSource).toContain("advancedPacingOpen");
    expect(studioSource).toContain("groupCompliance");
  });
});
