export type MascotFsmState =
  | "idle"
  | "typing"
  | "working"
  | "waiting"
  | "celebrate"
  | "error"
  | "sleep"
  | "pet";

export type MascotDisplayMode = "peek-first" | "full";

export type MascotPosture = "peek" | "stand" | "sleep";

export interface MascotFsmInputs {
  readonly isWorking: boolean;
  readonly isWaiting: boolean;
  readonly isTyping: boolean;
  readonly isSleeping: boolean;
  readonly petActive: boolean;
  readonly celebrateActive: boolean;
  readonly errorActive: boolean;
}

export interface MascotRenderSpec {
  readonly state: MascotFsmState;
  readonly row: number;
  readonly frameCount: number;
  readonly fps: number;
  readonly posture: MascotPosture;
  readonly showTypingDots: boolean;
  readonly showSleepZzz: boolean;
}

/**
 * Standard 4-col x 9-row (320x720, 80x80 per frame) sprite atlas row layout.
 */
export const MASCOT_ATLAS_ROWS = {
  idleStand: 0,
  typingStand: 1,
  working: 2,
  waiting: 3,
  celebrate: 4,
  error: 5,
  sleep: 6,
  peek: 7,
  pet: 8,
} as const;

export const MASCOT_ATLAS_COLUMNS = 4;
export const MASCOT_ATLAS_FRAME_PX = 80;
export const MASCOT_SLEEP_IDLE_MS = 5 * 60 * 1000;
export const MASCOT_TYPING_SETTLE_MS = 2_400;
export const MASCOT_PET_DURATION_MS = 2_200;
export const MASCOT_CELEBRATE_DURATION_MS = 3_200;
export const MASCOT_ERROR_DURATION_MS = 4_500;
export const MASCOT_HARNESS_BADGE_MS = 2_000;

export const MASCOT_MIN_POSITION_RATIO = 0.04;
export const MASCOT_MAX_POSITION_RATIO = 0.84;
export const MASCOT_DEFAULT_POSITION_RATIO = 0.14;

export function clampMascotPositionRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return MASCOT_DEFAULT_POSITION_RATIO;
  return Math.min(MASCOT_MAX_POSITION_RATIO, Math.max(MASCOT_MIN_POSITION_RATIO, ratio));
}

/**
 * Pure priority state machine for the Composer pixel mascot.
 *
 * Priority: pet > error > waiting > working > celebrate > typing > sleep > idle.
 */
export function deriveMascotFsmState(inputs: MascotFsmInputs): MascotFsmState {
  if (inputs.petActive) return "pet";
  if (inputs.errorActive) return "error";
  if (inputs.isWaiting) return "waiting";
  if (inputs.isWorking) return "working";
  if (inputs.celebrateActive) return "celebrate";
  if (inputs.isTyping) return "typing";
  if (inputs.isSleeping) return "sleep";
  return "idle";
}

/**
 * Maps FSM state and display mode into atlas row, discrete FPS, and roof posture.
 * `sleep` and `reducedMotion` strictly return `fps: 0` so no animation timers run.
 */
export function getMascotRenderSpec(
  state: MascotFsmState,
  mode: MascotDisplayMode,
  reducedMotion: boolean,
): MascotRenderSpec {
  const peekFirst = mode === "peek-first";

  switch (state) {
    case "idle":
      return {
        state,
        row: peekFirst ? MASCOT_ATLAS_ROWS.peek : MASCOT_ATLAS_ROWS.idleStand,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 2.2,
        posture: peekFirst ? "peek" : "stand",
        showTypingDots: false,
        showSleepZzz: false,
      };
    case "typing":
      return {
        state,
        row: peekFirst ? MASCOT_ATLAS_ROWS.peek : MASCOT_ATLAS_ROWS.typingStand,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 3.4,
        posture: peekFirst ? "peek" : "stand",
        showTypingDots: true,
        showSleepZzz: false,
      };
    case "working":
      return {
        state,
        row: MASCOT_ATLAS_ROWS.working,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 5.5,
        posture: "stand",
        showTypingDots: false,
        showSleepZzz: false,
      };
    case "waiting":
      return {
        state,
        row: MASCOT_ATLAS_ROWS.waiting,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 3.0,
        posture: "stand",
        showTypingDots: false,
        showSleepZzz: false,
      };
    case "celebrate":
      return {
        state,
        row: MASCOT_ATLAS_ROWS.celebrate,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 5.5,
        posture: "stand",
        showTypingDots: false,
        showSleepZzz: false,
      };
    case "error":
      return {
        state,
        row: MASCOT_ATLAS_ROWS.error,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 4.0,
        posture: "stand",
        showTypingDots: false,
        showSleepZzz: false,
      };
    case "sleep":
      return {
        state,
        row: MASCOT_ATLAS_ROWS.sleep,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: 0,
        posture: "sleep",
        showTypingDots: false,
        showSleepZzz: true,
      };
    case "pet":
      return {
        state,
        row: MASCOT_ATLAS_ROWS.pet,
        frameCount: MASCOT_ATLAS_COLUMNS,
        fps: reducedMotion ? 0 : 5.0,
        posture: "stand",
        showTypingDots: false,
        showSleepZzz: false,
      };
  }
}

export function shouldSuspendMascotAnimation(input: {
  readonly documentHidden: boolean;
  readonly windowFocused: boolean;
  readonly reducedMotion: boolean;
  readonly hasTopDrawerOverlap: boolean;
  readonly fps: number;
}): boolean {
  return (
    input.documentHidden ||
    !input.windowFocused ||
    input.reducedMotion ||
    input.hasTopDrawerOverlap ||
    input.fps <= 0
  );
}

/**
 * Unfocused visible split panes set `backgroundThread=true` only to scope keyboard shortcuts;
 * keep their roof mascots visible while still hiding off-screen or non-split background surfaces.
 */
export function shouldHideComposerMascot(input: {
  readonly hiddenThread: boolean;
  readonly backgroundThread: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly inVisibleSplitPane: boolean;
}): boolean {
  if (input.hiddenThread || input.isComposerCollapsedMobile) {
    return true;
  }
  return input.backgroundThread && !input.inVisibleSplitPane;
}
