// @effect-diagnostics-next-line nodeBuiltinImport:off -- unit test reads local component source to guard Rules-of-Hooks ordering
import { readFileSync } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- unit test resolves sibling component source path
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  clampMascotPositionRatio,
  deriveMascotFsmState,
  getMascotRenderSpec,
  MASCOT_ATLAS_ROWS,
  MASCOT_MAX_POSITION_RATIO,
  MASCOT_MIN_POSITION_RATIO,
  shouldSuspendMascotAnimation,
} from "./composerMascotFsm";

const BASE_INPUTS = {
  isWorking: false,
  isWaiting: false,
  isTyping: false,
  isSleeping: false,
  petActive: false,
  celebrateActive: false,
  errorActive: false,
} as const;

describe("composerMascotFsm", () => {
  it("prioritizes pet > error > waiting > working > celebrate > typing > sleep > idle", () => {
    expect(deriveMascotFsmState(BASE_INPUTS)).toBe("idle");
    expect(deriveMascotFsmState({ ...BASE_INPUTS, isSleeping: true })).toBe("sleep");
    expect(deriveMascotFsmState({ ...BASE_INPUTS, isSleeping: true, isTyping: true })).toBe(
      "typing",
    );
    expect(deriveMascotFsmState({ ...BASE_INPUTS, isTyping: true, celebrateActive: true })).toBe(
      "celebrate",
    );
    expect(deriveMascotFsmState({ ...BASE_INPUTS, celebrateActive: true, isWorking: true })).toBe(
      "working",
    );
    expect(deriveMascotFsmState({ ...BASE_INPUTS, isWorking: true, isWaiting: true })).toBe(
      "waiting",
    );
    expect(deriveMascotFsmState({ ...BASE_INPUTS, isWaiting: true, errorActive: true })).toBe(
      "error",
    );
    expect(deriveMascotFsmState({ ...BASE_INPUTS, errorActive: true, petActive: true })).toBe(
      "pet",
    );
  });

  it("uses Row 7 peek posture for idle and typing in peek-first mode and pops up for active states", () => {
    const idleSpec = getMascotRenderSpec("idle", "peek-first", false);
    expect(idleSpec.row).toBe(MASCOT_ATLAS_ROWS.peek);
    expect(idleSpec.posture).toBe("peek");
    expect(idleSpec.showTypingDots).toBe(false);
    expect(idleSpec.fps).toBeGreaterThan(0);

    const typingSpec = getMascotRenderSpec("typing", "peek-first", false);
    expect(typingSpec.row).toBe(MASCOT_ATLAS_ROWS.peek);
    expect(typingSpec.posture).toBe("peek");
    expect(typingSpec.showTypingDots).toBe(true);

    const workingSpec = getMascotRenderSpec("working", "peek-first", false);
    expect(workingSpec.row).toBe(MASCOT_ATLAS_ROWS.working);
    expect(workingSpec.posture).toBe("stand");

    const petSpec = getMascotRenderSpec("pet", "peek-first", false);
    expect(petSpec.row).toBe(MASCOT_ATLAS_ROWS.pet);
    expect(petSpec.posture).toBe("stand");
  });

  it("supports full standing mode and strictly suspends at 0 FPS when sleeping, hidden, blurred, or reduced-motion", () => {
    const fullIdle = getMascotRenderSpec("idle", "full", false);
    expect(fullIdle.row).toBe(MASCOT_ATLAS_ROWS.idleStand);
    expect(fullIdle.posture).toBe("stand");

    const sleepSpec = getMascotRenderSpec("sleep", "peek-first", false);
    expect(sleepSpec.row).toBe(MASCOT_ATLAS_ROWS.sleep);
    expect(sleepSpec.fps).toBe(0);
    expect(sleepSpec.showSleepZzz).toBe(true);

    const reducedWorking = getMascotRenderSpec("working", "peek-first", true);
    expect(reducedWorking.fps).toBe(0);

    expect(
      shouldSuspendMascotAnimation({
        documentHidden: true,
        windowFocused: true,
        reducedMotion: false,
        hasTopDrawerOverlap: false,
        fps: 5,
      }),
    ).toBe(true);

    expect(
      shouldSuspendMascotAnimation({
        documentHidden: false,
        windowFocused: false,
        reducedMotion: false,
        hasTopDrawerOverlap: false,
        fps: 5,
      }),
    ).toBe(true);

    expect(
      shouldSuspendMascotAnimation({
        documentHidden: false,
        windowFocused: true,
        reducedMotion: false,
        hasTopDrawerOverlap: true,
        fps: 5,
      }),
    ).toBe(true);

    expect(
      shouldSuspendMascotAnimation({
        documentHidden: false,
        windowFocused: true,
        reducedMotion: false,
        hasTopDrawerOverlap: false,
        fps: 5,
      }),
    ).toBe(false);
  });

  it("clamps horizontal position ratio away from the right-side vial/stash safe zone", () => {
    expect(clampMascotPositionRatio(-0.5)).toBe(MASCOT_MIN_POSITION_RATIO);
    expect(clampMascotPositionRatio(0.99)).toBe(MASCOT_MAX_POSITION_RATIO);
    expect(clampMascotPositionRatio(0.42)).toBe(0.42);
  });

  it("never calls React hooks after the early null return in ComposerMascotRoofStage (prevents React #310 on plugin install)", () => {
    const src = readFileSync(resolve(import.meta.dirname, "ComposerMascotRoofStage.tsx"), "utf8");
    const earlyReturnMarker = "if (!stageEnabled || !loadedAtlas) {\n    return null;\n  }";
    const earlyReturnIdx = src.replace(/\r\n/g, "\n").indexOf(earlyReturnMarker);
    expect(earlyReturnIdx).toBeGreaterThan(0);
    const afterEarlyReturn = src.replace(/\r\n/g, "\n").slice(earlyReturnIdx);
    expect(afterEarlyReturn).not.toMatch(
      /\buse(?:Effect|State|Ref|Memo|Callback|SyncExternalStore|LayoutEffect)\s*\(/,
    );
  });
});
