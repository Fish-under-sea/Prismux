import { describe, expect, it } from "vite-plus/test";
import {
  computeActiveGuideStep,
  computeInitialModeConfirmed,
  computeNextManualOverrideOnCardClick,
  getDefaultCardOriginPercent,
  mapVirtualScreenClickToX11,
  resolveStepDrawerTarget,
} from "./qqGuideStepperModel";

describe("qqGuideStepperModel", () => {
  it("guides first-time users progressively from Step 1 -> 2 -> 3 -> 4 (collapsed)", () => {
    expect(computeInitialModeConfirmed({ licenseAccepted: false, isInstanceRunning: false })).toBe(false);
    expect(computeInitialModeConfirmed({ licenseAccepted: true, isInstanceRunning: false })).toBe(true);

    // Step 1 active before mode confirmation
    const step1 = computeActiveGuideStep({
      modeConfirmed: false,
      licenseAccepted: false,
      allActiveDepsReady: false,
    });
    expect(step1).toBe(1);
    expect(resolveStepDrawerTarget({ currentGuideStep: step1, manualOverride: null })).toBe(1);

    // After confirming mode -> advances to Step 2
    const step2 = computeActiveGuideStep({
      modeConfirmed: true,
      licenseAccepted: false,
      allActiveDepsReady: false,
    });
    expect(step2).toBe(2);
    expect(resolveStepDrawerTarget({ currentGuideStep: step2, manualOverride: null })).toBe(2);

    // After accepting license -> advances to Step 3
    const step3 = computeActiveGuideStep({
      modeConfirmed: true,
      licenseAccepted: true,
      allActiveDepsReady: false,
    });
    expect(step3).toBe(3);
    expect(resolveStepDrawerTarget({ currentGuideStep: step3, manualOverride: null })).toBe(3);

    // Once dependencies are ready -> advances to Step 4 and collapses all setup cards
    const step4 = computeActiveGuideStep({
      modeConfirmed: true,
      licenseAccepted: true,
      allActiveDepsReady: true,
    });
    expect(step4).toBe(4);
    expect(resolveStepDrawerTarget({ currentGuideStep: step4, manualOverride: null })).toBeNull();
  });

  it("allows toggling any Step 1-3 card open/closed on demand and collapses all when clicking Step 4", () => {
    // Clicking Card 1 while all collapsed opens Card 1
    expect(
      computeNextManualOverrideOnCardClick({ clickedStep: 1, currentlyOpenStep: null }),
    ).toBe(1);
    expect(resolveStepDrawerTarget({ currentGuideStep: 4, manualOverride: 1 })).toBe(1);

    // Clicking Card 1 again collapses it back
    expect(
      computeNextManualOverrideOnCardClick({ clickedStep: 1, currentlyOpenStep: 1 }),
    ).toBe("collapsed");
    expect(resolveStepDrawerTarget({ currentGuideStep: 2, manualOverride: "collapsed" })).toBeNull();

    // Clicking Card 3 while Card 1 is open switches to Card 3
    expect(
      computeNextManualOverrideOnCardClick({ clickedStep: 3, currentlyOpenStep: 1 }),
    ).toBe(3);

    // Clicking Card 4 collapses any open setup drawer
    expect(
      computeNextManualOverrideOnCardClick({ clickedStep: 4, currentlyOpenStep: 2 }),
    ).toBe("collapsed");

    expect(getDefaultCardOriginPercent(1)).toBe("12.5%");
    expect(getDefaultCardOriginPercent(2)).toBe("37.5%");
    expect(getDefaultCardOriginPercent(3)).toBe("62.5%");
  });

  it("maps clicks on cropped virtual screen images back to exact X11 Xvfb coordinates", () => {
    const mapped = mapVirtualScreenClickToX11({
      clientX: 284, // halfway across 368px wide rendered image starting at left=100
      clientY: 354, // halfway down 508px tall rendered image starting at top=100
      rectLeft: 100,
      rectTop: 100,
      rectWidth: 368,
      rectHeight: 508,
      bounds: {
        fullWidth: 1280,
        fullHeight: 800,
        cropLeft: 456,
        cropTop: 146,
        width: 368,
        height: 508,
        trimmed: true,
      },
    });
    expect(mapped).toEqual({
      x: 640,
      y: 400,
      pctX: 50,
      pctY: 50,
    });

    // Clamps out-of-bounds clicks safely inside the virtual screen
    const clamped = mapVirtualScreenClickToX11({
      clientX: -50,
      clientY: 9999,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 200,
      rectHeight: 200,
      bounds: null,
    });
    expect(clamped).toEqual({ x: 0, y: 799, pctX: 0, pctY: 100 });

    expect(
      mapVirtualScreenClickToX11({
        clientX: 10,
        clientY: 10,
        rectLeft: 0,
        rectTop: 0,
        rectWidth: 0,
        rectHeight: 100,
      }),
    ).toBeNull();
  });
});
