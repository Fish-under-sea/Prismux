import type { OrchestrationV2RunStatus, ServerProvider } from "@prismux/core-contracts";
import { useGT, useLocale } from "gt-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { getActiveLocale } from "../../i18n/messages";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  readMascotPluginConfig,
  patchMascotPluginConfig,
  readLocalOverrideHarnessId,
  writeLocalOverrideHarnessId,
  COMPOSER_MASCOT_ACTION_EVENT,
  type ComposerMascotActionType,
} from "./composerMascotConfig";
import { usePrismuxOccluded } from "../../prismux/PrismuxRuntimeProvider";
import {
  PRISMUX_SEASONAL_BRIDGE_API,
  getSeasonalBridgeState,
  registerActiveComposerMascot,
  requestOpenExtensionsSidebar,
  subscribeSeasonalBridge,
} from "../../prismux/seasonal/seasonalSceneBridge";
import {
  COMPOSER_MASCOTS_PLUGIN_ID,
  type ActiveComposerMascotPlugin,
  useComposerMascotPlugin,
} from "./useComposerMascotPlugin";
import {
  clampMascotPositionRatio,
  computeMascotPropVisitRatio,
  deriveMascotFsmState,
  getMascotRenderSpec,
  MASCOT_ATLAS_FRAME_PX,
  MASCOT_ATLAS_ROWS,
  MASCOT_CELEBRATE_DURATION_MS,
  MASCOT_ERROR_DURATION_MS,
  MASCOT_HARNESS_BADGE_MS,
  MASCOT_PET_DURATION_MS,
  MASCOT_SEASONAL_IDLE_SHOWCASE_MS,
  MASCOT_SEASONAL_PLAY_MS,
  MASCOT_SEASONAL_WALK_MS,
  MASCOT_SLEEP_IDLE_MS,
  MASCOT_TYPING_SETTLE_MS,
  resolveMascotAtlasColumns,
  resolveSeasonalAtlasActivityRow,
  shouldSuspendMascotAnimation,
  type MascotAtlasPack,
  type MascotFsmState,
  type MascotRenderSpec,
} from "./composerMascotFsm";
import {
  MASCOT_EASTER_EGG_COOLDOWN_MS,
  MASCOT_EASTER_EGG_URL,
  recordMascotEasterTap,
  resolveComposerMascotHarness,
  resolveEffectiveMascotSelection,
  resolveMascotAtlasTarget,
  resolveMascotDisplayLabel,
  type MascotCatalogEntry,
} from "./composerMascotHarness";

export {
  COMPOSER_MASCOT_ACTION_EVENT,
  type ComposerMascotActionType,
  resolveMascotBrandId,
  normalizeMascotConfig,
  dispatchComposerMascotAction,
  readLocalOverrideHarnessId,
  writeLocalOverrideHarnessId,
  DEFAULT_MASCOT_PLUGIN_CONFIG,
  type MascotPluginConfig,
} from "./composerMascotConfig";
export {
  COMPOSER_MASCOTS_PLUGIN_ID,
  COMPOSER_MASCOT_CONFIG_CHANGED_EVENT,
} from "./useComposerMascotPlugin";

const MASCOT_PET_BUBBLE_DURATION_MS = 4_200;
type MascotFacingDirection = "right" | "left";
type SeasonalActivityPhase =
  | "none"
  | "walk_to_prop"
  | "play_at_prop"
  | "walk_home"
  | "idle_showcase";

interface MascotAtlasResponse {
  readonly ok?: boolean;
  readonly harnessId?: string;
  readonly pack?: MascotAtlasPack;
  readonly dataUrl?: string;
}

export interface ComposerMascotRoofStageProps {
  readonly plugin?: ActiveComposerMascotPlugin;
  /** Active model slug/name in the Composer; drives automatic mascot switching. */
  readonly selectedModel?: string | null;
  /** Authoritative provider snapshot used only as fallback when model family is unrecognized. */
  readonly providerStatus: Pick<
    ServerProvider,
    "canonicalHarnessId" | "driver" | "instanceId"
  > | null;
  readonly driverKind: string | null;
  readonly instanceId: string | null;
  readonly isWorking: boolean;
  readonly isWaiting: boolean;
  readonly hasTopDrawerOverlap: boolean;
  readonly latestRunId: string | null;
  readonly latestRunStatus: OrchestrationV2RunStatus | null;
  readonly promptLength: number;
  readonly promptActive: boolean;
  readonly hidden: boolean;
  readonly onOpenExtensionsSidebar?: (() => void) | undefined;
}

const atlasImageCache = new Map<string, HTMLImageElement>();
const atlasInflightCache = new Map<string, Promise<HTMLImageElement | null>>();

export function buildMascotAtlasRequestPath(
  harnessId: string,
  pack: MascotAtlasPack = "base",
): string {
  const base = `/v1/plugins/runtime/${COMPOSER_MASCOTS_PLUGIN_ID}/atlas?harnessId=${encodeURIComponent(harnessId)}`;
  return pack === "seasonal" ? `${base}&pack=seasonal` : base;
}

export function shouldLazyLoadSeasonalAtlas(input: {
  readonly stageEnabled: boolean;
  readonly seasonalInteractionEnabled: boolean;
  readonly seasonalActive: boolean;
  readonly entry: MascotCatalogEntry | null | undefined;
}): boolean {
  return (
    input.stageEnabled &&
    input.seasonalInteractionEnabled &&
    input.seasonalActive &&
    input.entry?.hasSeasonalAtlas === true
  );
}

export function resolveWalkFacingDirection(
  fromRatio: number,
  toRatio: number,
): MascotFacingDirection {
  return toRatio < fromRatio ? "left" : "right";
}

export interface MascotCanvasDrawPlan<TImage = CanvasImageSource> {
  readonly image: TImage;
  readonly imageNaturalWidth?: number;
  readonly imageNaturalHeight?: number;
  readonly row: number;
  readonly frameCount: number;
  readonly flipHorizontal: boolean;
  readonly usedFallback: boolean;
}

/**
 * Resolves the active atlas image, row, dynamic column count (6-frame 480px or legacy 4-frame 320px),
 * and horizontal flip flag for the current FSM frame, falling back to base `celebrate` if seasonal isn't ready.
 */
export function resolveMascotCanvasDrawPlan<
  TImage extends CanvasImageSource & {
    readonly naturalWidth?: number;
    readonly naturalHeight?: number;
  },
>(input: {
  readonly baseImage: TImage;
  readonly seasonalImage: TImage | null;
  readonly renderSpec: MascotRenderSpec;
  readonly fsmState: MascotFsmState;
  readonly facingDirection: MascotFacingDirection;
}): MascotCanvasDrawPlan<TImage> {
  const flipHorizontal =
    (input.fsmState === "walking" || input.fsmState === "seasonal_play") &&
    input.facingDirection === "left";

  if (input.renderSpec.atlasPack === "seasonal") {
    if (input.seasonalImage) {
      return {
        image: input.seasonalImage,
        ...(typeof input.seasonalImage.naturalWidth === "number"
          ? { imageNaturalWidth: input.seasonalImage.naturalWidth }
          : {}),
        ...(typeof input.seasonalImage.naturalHeight === "number"
          ? { imageNaturalHeight: input.seasonalImage.naturalHeight }
          : {}),
        row: input.renderSpec.row,
        frameCount: resolveMascotAtlasColumns(
          input.seasonalImage.naturalWidth,
          input.renderSpec.frameCount,
        ),
        flipHorizontal,
        usedFallback: false,
      };
    }
    return {
      image: input.baseImage,
      ...(typeof input.baseImage.naturalWidth === "number"
        ? { imageNaturalWidth: input.baseImage.naturalWidth }
        : {}),
      ...(typeof input.baseImage.naturalHeight === "number"
        ? { imageNaturalHeight: input.baseImage.naturalHeight }
        : {}),
      row: MASCOT_ATLAS_ROWS.celebrate,
      frameCount: resolveMascotAtlasColumns(
        input.baseImage.naturalWidth,
        input.renderSpec.frameCount,
      ),
      flipHorizontal,
      usedFallback: true,
    };
  }

  return {
    image: input.baseImage,
    ...(typeof input.baseImage.naturalWidth === "number"
      ? { imageNaturalWidth: input.baseImage.naturalWidth }
      : {}),
    ...(typeof input.baseImage.naturalHeight === "number"
      ? { imageNaturalHeight: input.baseImage.naturalHeight }
      : {}),
    row: input.renderSpec.row,
    frameCount: resolveMascotAtlasColumns(
      input.baseImage.naturalWidth,
      input.renderSpec.frameCount,
    ),
    flipHorizontal: false,
    usedFallback: false,
  };
}

export interface MascotCanvasContextLike {
  imageSmoothingEnabled: boolean;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  drawImage(
    image: CanvasImageSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
}

/**
 * Blits one crisp 80x80 nearest-neighbor pixel frame onto the mascot canvas,
 * mirroring horizontally via `ctx.scale(-1, 1)` when facing left during walk/play.
 */
export function drawMascotCanvasFrame(
  ctx: MascotCanvasContextLike,
  plan: MascotCanvasDrawPlan<CanvasImageSource>,
  col: number,
): void {
  const activeFrameCount = resolveMascotAtlasColumns(plan.imageNaturalWidth, plan.frameCount);
  const safeCol = ((col % activeFrameCount) + activeFrameCount) % activeFrameCount;
  const safeRow =
    typeof plan.imageNaturalHeight === "number" &&
    plan.imageNaturalHeight > 0 &&
    (plan.row + 1) * MASCOT_ATLAS_FRAME_PX > plan.imageNaturalHeight
      ? Math.min(
          MASCOT_ATLAS_ROWS.celebrate,
          Math.max(0, Math.floor(plan.imageNaturalHeight / MASCOT_ATLAS_FRAME_PX) - 1),
        )
      : plan.row;

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, MASCOT_ATLAS_FRAME_PX, MASCOT_ATLAS_FRAME_PX);
  ctx.imageSmoothingEnabled = false;
  if (plan.flipHorizontal) {
    ctx.translate(MASCOT_ATLAS_FRAME_PX, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(
    plan.image,
    safeCol * MASCOT_ATLAS_FRAME_PX,
    safeRow * MASCOT_ATLAS_FRAME_PX,
    MASCOT_ATLAS_FRAME_PX,
    MASCOT_ATLAS_FRAME_PX,
    0,
    0,
    MASCOT_ATLAS_FRAME_PX,
    MASCOT_ATLAS_FRAME_PX,
  );
  ctx.restore();
}

interface MascotFrame {
  readonly image: HTMLImageElement;
  readonly row: number;
  index: number;
}

// 保留画布最后一帧。恢复可见性不应回到第一帧，换角色、图集或动作时才重新起步。
function mountMascotCanvasLoop(input: {
  readonly canvas: HTMLCanvasElement;
  readonly cursor: { current: MascotFrame | null };
  readonly baseImage: HTMLImageElement;
  readonly seasonalImage: HTMLImageElement | null;
  readonly atlasPack: MascotAtlasPack;
  readonly row: number;
  readonly frameCount: number;
  readonly fps: number;
  readonly fsmState: MascotFsmState;
  readonly facingDirection: MascotFacingDirection;
  readonly animationSuspended: boolean;
}): () => void {
  const ctx = input.canvas.getContext("2d");
  if (!ctx) return () => {};

  const drawPlan = resolveMascotCanvasDrawPlan({
    baseImage: input.baseImage,
    seasonalImage: input.seasonalImage,
    renderSpec: {
      state: input.fsmState,
      atlasPack: input.atlasPack,
      row: input.row,
      frameCount: input.frameCount,
      fps: input.fps,
      posture: "stand",
      showTypingDots: false,
      showSleepZzz: false,
    },
    fsmState: input.fsmState,
    facingDirection: input.facingDirection,
  });

  const previous = input.cursor.current;
  const frame =
    previous?.image === drawPlan.image && previous.row === drawPlan.row
      ? previous
      : { image: drawPlan.image, row: drawPlan.row, index: 0 };
  input.cursor.current = frame;
  drawMascotCanvasFrame(ctx, drawPlan, frame.index);

  if (input.animationSuspended || input.fps <= 0) {
    return () => {};
  }

  const intervalMs = Math.max(80, Math.round(1000 / input.fps));
  const timer = window.setInterval(() => {
    frame.index = (frame.index + 1) % drawPlan.frameCount;
    drawMascotCanvasFrame(ctx, drawPlan, frame.index);
  }, intervalMs);

  return () => {
    window.clearInterval(timer);
  };
}

// 一次互动包含走近、玩耍和返回。暂停时保留各步骤的剩余时长，避免唤醒后集中触发。
function createSeasonalTimers() {
  interface Step {
    readonly run: () => void;
    remaining: number;
    started: number;
    timer?: number;
  }
  const steps = new Set<Step>();
  let paused = false;
  const start = (step: Step) => {
    step.started = performance.now();
    step.timer = window.setTimeout(() => {
      steps.delete(step);
      step.run();
    }, step.remaining);
  };
  return {
    schedule(run: () => void, delay: number) {
      const step = { run, remaining: delay, started: 0 };
      steps.add(step);
      if (!paused) start(step);
    },
    setPaused(next: boolean) {
      if (next === paused) return;
      paused = next;
      if (!paused) return steps.forEach(start);
      const now = performance.now();
      for (const step of steps) {
        window.clearTimeout(step.timer);
        step.remaining = Math.max(0, step.remaining - (now - step.started));
      }
    },
    clear() {
      for (const step of steps) window.clearTimeout(step.timer);
      steps.clear();
    },
  };
}

export interface ComposerMascotSpeechBubbleProps {
  readonly message: string;
  readonly actionLabel?: string | null;
  readonly accentColor?: string | undefined;
  readonly positionRatio: number;
  readonly solemn?: boolean;
}

/**
 * Cute pet-owned horizontal speech bubble rendered directly above the mascot's head.
 * Uses `w-max max-w-[230px] whitespace-normal` with downward pointer and accent glow.
 */
export function ComposerMascotSpeechBubble({
  message,
  actionLabel,
  accentColor,
  positionRatio,
  solemn = false,
}: ComposerMascotSpeechBubbleProps) {
  const alignClass =
    positionRatio < 0.22
      ? "left-0"
      : positionRatio > 0.65
        ? "right-[-8px]"
        : "left-1/2 -translate-x-1/2";
  const pointerAlignClass =
    positionRatio < 0.22
      ? "left-6"
      : positionRatio > 0.65
        ? "right-7"
        : "left-1/2 -translate-x-1/2";
  const accent = accentColor ?? "var(--color-primary)";

  return (
    <div
      role="status"
      aria-live="polite"
      data-pmx-pet-speech-bubble="1"
      data-pmx-pet-bubble-solemn={solemn ? "1" : "0"}
      className={cn(
        "pmx-pet-bubble pointer-events-none absolute bottom-full z-30 mb-2 w-max max-w-[230px] whitespace-normal rounded-2xl border px-3 py-1.5 text-2xs leading-snug font-medium text-popover-foreground backdrop-blur-xl",
        solemn ? "pmx-pet-bubble-solemn" : "pmx-pet-bubble-pop",
        alignClass,
      )}
      style={{
        borderColor: `color-mix(in srgb, ${accent} 42%, var(--border))`,
        boxShadow: solemn
          ? "0 6px 18px -4px rgba(15, 23, 42, 0.22)"
          : `0 8px 22px -6px rgba(15, 23, 42, 0.28), 0 0 14px -2px color-mix(in srgb, ${accent} 28%, transparent)`,
      }}
    >
      <div className="flex items-start gap-1.5">
        <span
          aria-hidden="true"
          className="mt-[5px] inline-block size-1.5 shrink-0 rounded-full"
          style={{
            backgroundColor: accent,
            boxShadow: solemn ? undefined : `0 0 6px ${accent}`,
          }}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          {actionLabel ? (
            <div
              data-pmx-pet-bubble-action="1"
              className="flex items-center gap-1 text-3xs leading-tight font-semibold tracking-tight opacity-85"
              style={{ color: accent }}
            >
              <span aria-hidden="true">{solemn ? "·" : "✦"}</span>
              <span>{actionLabel}</span>
            </div>
          ) : null}
          <div className="break-words text-popover-foreground">{message}</div>
        </div>
      </div>
      <span
        aria-hidden="true"
        data-pmx-pet-bubble-pointer="1"
        className={cn(
          "pmx-pet-bubble-pointer pointer-events-none absolute -bottom-[5px] size-2 rotate-45 border-r border-b",
          pointerAlignClass,
        )}
        style={{
          borderColor: `color-mix(in srgb, ${accent} 42%, var(--border))`,
        }}
      />
    </div>
  );
}

function subscribeReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  mediaQuery.addEventListener("change", onStoreChange);
  return () => mediaQuery.removeEventListener("change", onStoreChange);
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function subscribeWindowFocused(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("focus", onStoreChange);
  window.addEventListener("blur", onStoreChange);
  return () => {
    window.removeEventListener("focus", onStoreChange);
    window.removeEventListener("blur", onStoreChange);
  };
}

function getWindowFocusedSnapshot(): boolean {
  if (typeof document === "undefined") return true;
  return document.hasFocus();
}

function decodeDataUrlToImage(dataUrl: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

async function loadPluginAtlasImage(
  daemon: ActiveComposerMascotPlugin["daemon"],
  pluginVersion: string,
  harnessId: string,
  pack: MascotAtlasPack = "base",
): Promise<HTMLImageElement | null> {
  const cacheKey = `${pluginVersion}:${pack}:${harnessId}`;
  const cached = atlasImageCache.get(cacheKey);
  if (cached) return cached;

  const inflight = atlasInflightCache.get(cacheKey);
  if (inflight) return inflight;

  const request = (async (): Promise<HTMLImageElement | null> => {
    try {
      const response = await daemon.requestJson<MascotAtlasResponse>(
        buildMascotAtlasRequestPath(harnessId, pack),
      );
      if (
        !response?.ok ||
        typeof response.dataUrl !== "string" ||
        !response.dataUrl.startsWith("data:image/png;base64,")
      ) {
        return null;
      }
      const decoded = await decodeDataUrlToImage(response.dataUrl);
      if (decoded) {
        atlasImageCache.set(cacheKey, decoded);
      }
      return decoded;
    } catch {
      return null;
    } finally {
      atlasInflightCache.delete(cacheKey);
    }
  })();

  atlasInflightCache.set(cacheKey, request);
  return request;
}

function openMascotEasterUrlSafely(url: string): void {
  const api = readLocalApi();
  if (api?.shell?.openExternal) {
    void api.shell.openExternal(url).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function getStatusLabel(state: MascotFsmState, gt: ReturnType<typeof useGT>): string {
  switch (state) {
    case "working":
      return gt("Working");
    case "waiting":
      return gt("Waiting for you");
    case "celebrate":
      return gt("Done");
    case "error":
      return gt("Needs attention");
    case "sleep":
      return gt("Resting");
    case "typing":
      return gt("Listening");
    case "pet":
      return gt("Happy");
    case "walking":
      return gt("Strolling");
    case "seasonal_play":
      return gt("Playing");
    case "idle":
      return gt("Standing by");
  }
}

// 聊天入口已完成插件检查，独立挂载时仍可按原接口使用共享清单。
export function ComposerMascotRoofStage(props: ComposerMascotRoofStageProps) {
  return props.plugin ? (
    <MountedMascotStage {...props} plugin={props.plugin} />
  ) : (
    <StandaloneMascotStage {...props} />
  );
}

function StandaloneMascotStage(props: ComposerMascotRoofStageProps) {
  const plugin = useComposerMascotPlugin(props.hidden);
  return plugin && plugin.manifest.config?.enabled !== false ? (
    <MountedMascotStage {...props} plugin={plugin} />
  ) : null;
}

function MountedMascotStage({
  plugin,
  selectedModel,
  providerStatus,
  driverKind,
  instanceId,
  isWorking,
  isWaiting,
  hasTopDrawerOverlap,
  latestRunId,
  latestRunStatus,
  promptLength,
  promptActive,
  hidden,
  onOpenExtensionsSidebar,
}: ComposerMascotRoofStageProps & { readonly plugin: ActiveComposerMascotPlugin }) {
  const gt = useGT();
  const locale = useLocale();
  const isZh = (locale ?? getActiveLocale() ?? "en").toLowerCase().startsWith("zh");
  const { daemon, version: pluginVersion, manifest } = plugin;
  const { mascots: catalog, defaultHarnessId = "claude" } = manifest;
  const config = readMascotPluginConfig(plugin);
  const documentHidden = usePrismuxOccluded();

  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    () => false,
  );
  const windowFocused = useSyncExternalStore(
    subscribeWindowFocused,
    getWindowFocusedSnapshot,
    () => true,
  );

  const [loadedAtlas, setLoadedAtlas] = useState<{
    readonly harnessId: string;
    readonly image: HTMLImageElement;
  } | null>(null);
  const [loadedSeasonalAtlas, setLoadedSeasonalAtlas] = useState<{
    readonly harnessId: string;
    readonly image: HTMLImageElement;
  } | null>(null);

  const [isTyping, setIsTyping] = useState(false);
  const [isSleeping, setIsSleeping] = useState(false);
  const [petActive, setPetActive] = useState(false);
  const [celebrateActive, setCelebrateActive] = useState(false);
  const [errorActive, setErrorActive] = useState(false);
  const [switchHopActive, setSwitchHopActive] = useState(false);
  const [showHarnessBadge, setShowHarnessBadge] = useState(false);
  const [easterEggActive, setEasterEggActive] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [seasonalVisitRatio, setSeasonalVisitRatio] = useState<number | null>(null);
  const [seasonalPhase, setSeasonalPhase] = useState<SeasonalActivityPhase>("none");
  const [facingDirection, setFacingDirection] = useState<MascotFacingDirection>("right");
  const [petBubble, setPetBubble] = useState<{
    readonly seq: number;
    readonly harnessId: string;
    readonly sceneKey: string;
    readonly messageZh: string;
    readonly messageEn: string;
    readonly actionLabelZh: string | null;
    readonly actionLabelEn: string | null;
  } | null>(null);

  const seasonalBridge = useSyncExternalStore(
    subscribeSeasonalBridge,
    getSeasonalBridgeState,
    getSeasonalBridgeState,
  );
  const mascotInstanceKey = useId();

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameCursor = useRef<MascotFrame | null>(null);
  const previousPromptLengthRef = useRef(promptLength);
  const previousWorkingRef = useRef(isWorking);
  const previousHarnessIdRef = useRef<string | null>(null);
  const previousSeasonalRowRef = useRef<number | null | undefined>(undefined);
  const lastHandledRunRef = useRef<string | null>(null);
  const lastHandledInteractionSeqRef = useRef<number>(seasonalBridge.lastInteraction?.seq ?? 0);
  const petTimerRef = useRef<number | null>(null);
  const petBubbleTimerRef = useRef<number | null>(null);
  const easterTimerRef = useRef<number | null>(null);
  const [seasonalTimers] = useState(createSeasonalTimers);
  const { schedule: scheduleSeasonalTimer, clear: clearSeasonalTimers } = seasonalTimers;
  const readHomePosition = useStableCallback(() => config.positionXRatio);
  const activeHarnessIdRef = useRef<string>("claude");
  const latestInteractionSeqRef = useRef<number>(seasonalBridge.lastInteraction?.seq ?? 0);
  const easterTapTimestampsRef = useRef<readonly number[]>([]);
  const lastEasterTriggeredAtRef = useRef<number>(0);
  const dragStateRef = useRef<{
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startRatio: number;
    moved: boolean;
  } | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 按宿主可见性暂停或恢复屋檐互动的原生定时器。
  useEffect(() => {
    seasonalTimers.setPaused(documentHidden);
  }, [documentHidden, seasonalTimers]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 屋檐进入 idle_showcase 时挂接外部原生定时器，在超时后回退为 none。
  useEffect(() => {
    if (seasonalPhase !== "idle_showcase") return undefined;
    scheduleSeasonalTimer(() => {
      setSeasonalPhase((latest) => (latest === "idle_showcase" ? "none" : latest));
    }, MASCOT_SEASONAL_IDLE_SHOWCASE_MS);
    return undefined;
  }, [seasonalPhase, scheduleSeasonalTimer]);

  const cancelSeasonalActivity = useStableCallback(() => {
    clearSeasonalTimers();
    setSeasonalPhase("none");
    setSeasonalVisitRatio(null);
    setFacingDirection("right");
  });

  // Follow the active Composer model first, falling back to Harness metadata when unrecognized.
  const harnessResolution = resolveComposerMascotHarness({
    selectedModel,
    providerStatus,
    driverKind,
    instanceId,
  });
  const detectedHarnessId = harnessResolution.harnessId;
  const detectedHarnessLabel =
    harnessResolution.source === "model"
      ? harnessResolution.displayLabel
      : resolveMascotDisplayLabel(detectedHarnessId, catalog);
  const effectiveSelection = resolveEffectiveMascotSelection({
    detectedHarnessId,
    overrideHarnessId: config.overrideHarnessId,
    catalogEntries: catalog,
  });
  const activeHarnessId = effectiveSelection.effectiveHarnessId;
  const isMascotOverridden = effectiveSelection.isOverridden;
  const activeHarnessLabel = isMascotOverridden
    ? resolveMascotDisplayLabel(activeHarnessId, catalog)
    : detectedHarnessLabel;
  const targetAtlasEntry = resolveMascotAtlasTarget(activeHarnessId, catalog, defaultHarnessId);
  const targetAtlasHarnessId = targetAtlasEntry?.harnessId ?? null;

  const stageEnabled = !hidden && config.enabled && targetAtlasHarnessId !== null;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- loads cached or daemon-served base PNG atlas for the active Harness
  useEffect(() => {
    if (!stageEnabled || !daemon || !targetAtlasHarnessId) return;
    const controller = new AbortController();
    void loadPluginAtlasImage(daemon, pluginVersion, targetAtlasHarnessId, "base").then((img) => {
      if (!controller.signal.aborted && img) {
        setLoadedAtlas({ harnessId: targetAtlasHarnessId, image: img });
      }
    });
    return () => {
      controller.abort();
    };
  }, [daemon, pluginVersion, stageEnabled, targetAtlasHarnessId]);

  const seasonalAtlasRequested = shouldLazyLoadSeasonalAtlas({
    stageEnabled,
    seasonalInteractionEnabled: config.seasonalInteractionEnabled,
    seasonalActive: seasonalBridge.snapshot.active,
    entry: targetAtlasEntry,
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- lazily loads cached 17-row native seasonal PNG atlas only when seasonal mode is active
  useEffect(() => {
    if (!seasonalAtlasRequested || !daemon || !targetAtlasHarnessId) return;
    const controller = new AbortController();
    void loadPluginAtlasImage(daemon, pluginVersion, targetAtlasHarnessId, "seasonal").then(
      (img) => {
        if (!controller.signal.aborted && img) {
          setLoadedSeasonalAtlas({ harnessId: targetAtlasHarnessId, image: img });
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [daemon, pluginVersion, seasonalAtlasRequested, targetAtlasHarnessId]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- manages typing settle and 5-minute sleep inactivity timers
  useEffect(() => {
    if (!stageEnabled) return;

    const changed = promptLength !== previousPromptLengthRef.current;
    previousPromptLengthRef.current = promptLength;

    const timers: number[] = [];
    if (changed && promptActive) {
      timers.push(
        window.setTimeout(() => {
          setIsTyping(true);
          setIsSleeping(false);
        }, 0),
      );
      timers.push(window.setTimeout(() => setIsTyping(false), MASCOT_TYPING_SETTLE_MS));
    } else if (!promptActive) {
      timers.push(window.setTimeout(() => setIsTyping(false), 0));
    }

    if (isWorking || isWaiting || petActive) {
      timers.push(window.setTimeout(() => setIsSleeping(false), 0));
    } else {
      timers.push(window.setTimeout(() => setIsSleeping(true), MASCOT_SLEEP_IDLE_MS));
    }

    return () => {
      for (const id of timers) {
        window.clearTimeout(id);
      }
    };
  }, [isWaiting, isWorking, petActive, promptActive, promptLength, stageEnabled]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- schedules transient celebrate or error timer when a run reaches a terminal status
  useEffect(() => {
    if (!stageEnabled) return;

    const wasWorking = previousWorkingRef.current;
    previousWorkingRef.current = isWorking;

    const runSignature =
      latestRunId && latestRunStatus ? `${latestRunId}:${latestRunStatus}` : null;
    const timers: number[] = [];

    if (runSignature && runSignature !== lastHandledRunRef.current) {
      if (latestRunStatus === "failed") {
        lastHandledRunRef.current = runSignature;
        timers.push(window.setTimeout(() => setErrorActive(true), 0));
        timers.push(window.setTimeout(() => setErrorActive(false), MASCOT_ERROR_DURATION_MS));
        return () => {
          for (const id of timers) window.clearTimeout(id);
        };
      }
      if (latestRunStatus === "completed" && wasWorking && !isWorking) {
        lastHandledRunRef.current = runSignature;
        timers.push(window.setTimeout(() => setCelebrateActive(true), 0));
        timers.push(
          window.setTimeout(() => setCelebrateActive(false), MASCOT_CELEBRATE_DURATION_MS),
        );
        return () => {
          for (const id of timers) window.clearTimeout(id);
        };
      }
    }

    if (
      wasWorking &&
      !isWorking &&
      latestRunStatus !== "failed" &&
      latestRunStatus !== "cancelled"
    ) {
      timers.push(window.setTimeout(() => setCelebrateActive(true), 0));
      timers.push(window.setTimeout(() => setCelebrateActive(false), MASCOT_CELEBRATE_DURATION_MS));
      return () => {
        for (const id of timers) window.clearTimeout(id);
      };
    }

    return undefined;
  }, [isWorking, latestRunId, latestRunStatus, stageEnabled]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- schedules transient hop animation and Harness pill timers when Harness changes
  useEffect(() => {
    if (!stageEnabled) return;

    const previous = previousHarnessIdRef.current;
    previousHarnessIdRef.current = activeHarnessId;
    if (previous === null || previous === activeHarnessId) {
      return;
    }

    const startTimer = window.setTimeout(() => {
      setIsSleeping(false);
      setShowHarnessBadge(true);
      if (!reducedMotion) {
        setSwitchHopActive(true);
      }
    }, 0);
    const hopTimer = window.setTimeout(() => setSwitchHopActive(false), 280);
    const badgeTimer = window.setTimeout(() => setShowHarnessBadge(false), MASCOT_HARNESS_BADGE_MS);
    return () => {
      window.clearTimeout(startTimer);
      window.clearTimeout(hopTimer);
      window.clearTimeout(badgeTimer);
    };
  }, [activeHarnessId, reducedMotion, stageEnabled]);

  const seasonalRow = resolveSeasonalAtlasActivityRow(seasonalBridge.snapshot);
  const activeSeasonalImage =
    loadedSeasonalAtlas &&
    targetAtlasHarnessId !== null &&
    loadedSeasonalAtlas.harnessId === targetAtlasHarnessId
      ? loadedSeasonalAtlas.image
      : null;
  const hasLoadedSeasonalAtlas =
    config.seasonalInteractionEnabled &&
    seasonalBridge.snapshot.active &&
    activeSeasonalImage !== null &&
    loadedAtlas?.harnessId === targetAtlasHarnessId;

  const walkingActive = seasonalPhase === "walk_to_prop" || seasonalPhase === "walk_home";
  const seasonalPlayActive = seasonalPhase === "play_at_prop" || seasonalPhase === "idle_showcase";

  const fsmState = deriveMascotFsmState({
    isWorking,
    isWaiting,
    isTyping: isTyping && promptActive,
    isSleeping,
    petActive,
    celebrateActive,
    errorActive,
    walkingActive,
    seasonalPlayActive,
  });

  const hostGpuDisabled =
    typeof document !== "undefined" &&
    (document.documentElement?.getAttribute("data-pmx-gpu") === "0" ||
      document.documentElement?.getAttribute("data-prismux-gpu") === "0");
  const renderSpec = getMascotRenderSpec(fsmState, config.mode, reducedMotion, {
    hasSeasonalAtlas: hasLoadedSeasonalAtlas,
    seasonalRow,
  });
  const {
    atlasPack: renderAtlasPack,
    row: renderRow,
    frameCount: renderFrameCount,
    fps: renderFps,
  } = renderSpec;
  const loadedAtlasImage = loadedAtlas?.image ?? null;
  const animationSuspended =
    hostGpuDisabled ||
    shouldSuspendMascotAnimation({
      documentHidden,
      windowFocused,
      reducedMotion,
      hasTopDrawerOverlap,
      fps: renderFps,
    });

  const seasonalSceneKey =
    seasonalBridge.snapshot.active && config.seasonalInteractionEnabled
      ? `${seasonalBridge.snapshot.festival?.id ?? "none"}:${seasonalBridge.snapshot.solarTerm.id}`
      : null;
  const canOwnSeasonalBubble =
    stageEnabled &&
    loadedAtlasImage !== null &&
    config.seasonalInteractionEnabled &&
    !hasTopDrawerOverlap;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 同步当前角色、持久指定和互动序号，防止异步动作沿用旧角色。
  useEffect(() => {
    activeHarnessIdRef.current = activeHarnessId;
    if (
      manifest.config?.overrideHarnessId !== undefined &&
      readLocalOverrideHarnessId() !== config.overrideHarnessId
    ) {
      writeLocalOverrideHarnessId(config.overrideHarnessId);
    }
    latestInteractionSeqRef.current =
      seasonalBridge.lastInteraction?.seq ?? latestInteractionSeqRef.current;
  }, [
    activeHarnessId,
    config.overrideHarnessId,
    manifest.config?.overrideHarnessId,
    seasonalBridge.lastInteraction?.seq,
  ]);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 同步显示角色与节气气泡归属，允许两者独立切换。
  useEffect(() => {
    registerActiveComposerMascot(
      stageEnabled,
      mascotInstanceKey,
      activeHarnessId,
      canOwnSeasonalBubble,
    );
    return () => {
      registerActiveComposerMascot(false, mascotInstanceKey);
    };
  }, [activeHarnessId, canOwnSeasonalBubble, mascotInstanceKey, stageEnabled]);

  const clearPetBubble = useStableCallback(() => {
    if (petBubbleTimerRef.current !== null) {
      window.clearTimeout(petBubbleTimerRef.current);
      petBubbleTimerRef.current = null;
    }
    setPetBubble(null);
  });

  const sceneOwner = activeHarnessId + ":" + (seasonalSceneKey ?? "off");
  const previousSceneOwner = useRef(sceneOwner);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- cancels previous pet's seasonal walk timers and speech bubble on pet/scene change
  useEffect(() => {
    if (sceneOwner === previousSceneOwner.current) return;
    previousSceneOwner.current = sceneOwner;
    lastHandledInteractionSeqRef.current = Math.max(
      lastHandledInteractionSeqRef.current,
      latestInteractionSeqRef.current,
    );
    const id = window.setTimeout(() => {
      clearPetBubble();
      cancelSeasonalActivity();
    }, 0);
    return () => window.clearTimeout(id);
  }, [cancelSeasonalActivity, clearPetBubble, sceneOwner]);

  const showPetBubbleMessage = useStableCallback(
    (input: {
      readonly seq: number;
      readonly harnessId: string;
      readonly sceneKey: string;
      readonly messageZh: string;
      readonly messageEn: string;
      readonly actionLabelZh: string | null;
      readonly actionLabelEn: string | null;
    }) => {
      setPetBubble(input);
      if (petBubbleTimerRef.current !== null) {
        window.clearTimeout(petBubbleTimerRef.current);
      }
      petBubbleTimerRef.current = window.setTimeout(() => {
        petBubbleTimerRef.current = null;
        setPetBubble((prev) => (prev?.seq === input.seq ? null : prev));
      }, MASCOT_PET_BUBBLE_DURATION_MS);
    },
  );

  // Reset active seasonal choreography if seasonal interaction is disabled or work/error interrupts.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- cancels active seasonal walk/play timers when seasonal mode turns off or high-priority work starts
  useEffect(() => {
    if (seasonalPhase === "none") return undefined;
    const shouldCancelAll =
      !config.seasonalInteractionEnabled ||
      !seasonalBridge.snapshot.active ||
      isWorking ||
      isWaiting ||
      errorActive;
    const shouldCancelIdleShowcase = seasonalPhase === "idle_showcase" && isTyping && promptActive;
    if (!shouldCancelAll && !shouldCancelIdleShowcase) {
      return undefined;
    }
    const id = window.setTimeout(() => {
      cancelSeasonalActivity();
    }, 0);
    return () => window.clearTimeout(id);
  }, [
    cancelSeasonalActivity,
    config.seasonalInteractionEnabled,
    errorActive,
    isTyping,
    isWaiting,
    isWorking,
    promptActive,
    seasonalBridge.snapshot.active,
    seasonalPhase,
  ]);

  // Native pixel walk -> play -> walk-home choreography with exact zero-overlap prop left-edge alignment.
  const triggerSeasonalPlayWithProp = useStableCallback(
    (action: "manual-play" | "drag-play" | "autonomous-play" | "user-summon") => {
      const prop = seasonalBridge.registeredProp;
      if (!config.seasonalInteractionEnabled || !seasonalBridge.snapshot.active || !prop) {
        return;
      }
      const startX = seasonalVisitRatio ?? config.positionXRatio;
      const stageWidthPx = stageRef.current?.clientWidth || prop.stageWidthPx || 640;
      const visitX = computeMascotPropVisitRatio({
        propAnchorXRatio: prop.anchorXRatio,
        propWidthPx: prop.propWidthPx,
        stageWidthPx,
        mascotSizePx: config.sizePx,
      });
      const petCenterAtVisit = visitX + config.sizePx / (2 * Math.max(240, stageWidthPx));
      clearSeasonalTimers();
      setIsSleeping(false);

      const startWalkHome = () => {
        const homeX = readHomePosition();
        if (reducedMotion || Math.abs(homeX - visitX) < 0.02) {
          setSeasonalVisitRatio(null);
          setSeasonalPhase("none");
          setFacingDirection("right");
          return;
        }
        setFacingDirection(resolveWalkFacingDirection(visitX, homeX));
        setSeasonalPhase("walk_home");
        setSeasonalVisitRatio(null);
        scheduleSeasonalTimer(() => {
          setSeasonalPhase("none");
          setFacingDirection("right");
        }, MASCOT_SEASONAL_WALK_MS);
      };

      const startPlayAtProp = () => {
        setFacingDirection(resolveWalkFacingDirection(petCenterAtVisit, prop.anchorXRatio));
        setSeasonalPhase("play_at_prop");
        PRISMUX_SEASONAL_BRIDGE_API.interactWithProp({
          propId: prop.propId,
          actor: "pet",
          petHarnessId: activeHarnessIdRef.current,
          action,
        });
        scheduleSeasonalTimer(startWalkHome, MASCOT_SEASONAL_PLAY_MS);
      };

      if (action === "drag-play" || reducedMotion || Math.abs(visitX - startX) < 0.02) {
        setSeasonalVisitRatio(visitX);
        setFacingDirection(resolveWalkFacingDirection(petCenterAtVisit, prop.anchorXRatio));
        setSeasonalPhase("play_at_prop");
        scheduleSeasonalTimer(() => {
          PRISMUX_SEASONAL_BRIDGE_API.interactWithProp({
            propId: prop.propId,
            actor: "pet",
            petHarnessId: activeHarnessIdRef.current,
            action,
          });
        }, 80);
        scheduleSeasonalTimer(startWalkHome, MASCOT_SEASONAL_PLAY_MS);
        return;
      }

      setFacingDirection(resolveWalkFacingDirection(startX, visitX));
      setSeasonalPhase("walk_to_prop");
      setSeasonalVisitRatio(visitX);
      scheduleSeasonalTimer(startPlayAtProp, MASCOT_SEASONAL_WALK_MS);
    },
  );

  // Bidirectional prop-pet summoning + pet-owned speech bubble sync on seasonal bridge events.
  const latestInteraction = seasonalBridge.lastInteraction;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- reacts to external prop click / pet interaction bridge events to summon pet and display pet-owned speech bubble
  useEffect(() => {
    if (!canOwnSeasonalBubble || !latestInteraction || !seasonalSceneKey) return;
    if (latestInteraction.seq <= lastHandledInteractionSeqRef.current) return;
    lastHandledInteractionSeqRef.current = latestInteraction.seq;

    if (latestInteraction.actor === "pet") {
      const id = window.setTimeout(() => {
        showPetBubbleMessage({
          seq: latestInteraction.seq,
          harnessId: activeHarnessIdRef.current,
          sceneKey: seasonalSceneKey,
          messageZh: latestInteraction.messageZh,
          messageEn: latestInteraction.messageEn,
          actionLabelZh: latestInteraction.actionLabelZh,
          actionLabelEn: latestInteraction.actionLabelEn,
        });
      }, 0);
      return () => window.clearTimeout(id);
    }

    if (latestInteraction.actor === "user") {
      const canSummon =
        !isWorking &&
        !isWaiting &&
        !errorActive &&
        dragStateRef.current === null &&
        seasonalBridge.registeredProp !== null &&
        (seasonalPhase === "none" || seasonalPhase === "idle_showcase");
      const id = window.setTimeout(() => {
        if (canSummon) {
          triggerSeasonalPlayWithProp("user-summon");
        } else {
          showPetBubbleMessage({
            seq: latestInteraction.seq,
            harnessId: activeHarnessIdRef.current,
            sceneKey: seasonalSceneKey,
            messageZh: latestInteraction.messageZh,
            messageEn: latestInteraction.messageEn,
            actionLabelZh: null,
            actionLabelEn: null,
          });
        }
      }, 0);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [
    canOwnSeasonalBubble,
    errorActive,
    isWaiting,
    isWorking,
    latestInteraction,
    seasonalBridge.registeredProp,
    seasonalPhase,
    seasonalSceneKey,
    showPetBubbleMessage,
    triggerSeasonalPlayWithProp,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- occasional autonomous walk-and-play visit to active seasonal/festival roof prop while idle
  useEffect(() => {
    if (
      !stageEnabled ||
      !config.seasonalInteractionEnabled ||
      !seasonalBridge.snapshot.active ||
      !seasonalBridge.registeredProp ||
      animationSuspended ||
      isWorking ||
      isWaiting ||
      isSleeping ||
      reducedMotion
    ) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (dragStateRef.current !== null) return;
      triggerSeasonalPlayWithProp("autonomous-play");
    }, 95_000);
    return () => window.clearInterval(timer);
  }, [
    animationSuspended,
    config.seasonalInteractionEnabled,
    isSleeping,
    isWaiting,
    isWorking,
    reducedMotion,
    seasonalBridge.registeredProp,
    seasonalBridge.snapshot.active,
    stageEnabled,
    triggerSeasonalPlayWithProp,
  ]);

  // Occasional in-place native seasonal pixel showcase while standing idle (and instant preview when switching seasonal presets).
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- schedules occasional native seasonal pixel idle showcase frames when standing idle
  useEffect(() => {
    if (
      !stageEnabled ||
      !hasLoadedSeasonalAtlas ||
      seasonalRow === null ||
      animationSuspended ||
      isWorking ||
      isWaiting ||
      isSleeping ||
      (isTyping && promptActive) ||
      reducedMotion
    ) {
      previousSeasonalRowRef.current = seasonalRow;
      return undefined;
    }

    const triggerIdleShowcase = () => {
      if (dragStateRef.current !== null) return;
      setSeasonalPhase((current) => (current === "none" ? "idle_showcase" : current));
    };

    const previousRow = previousSeasonalRowRef.current;
    previousSeasonalRowRef.current = seasonalRow;
    let previewTimer: number | null = null;
    if (previousRow !== undefined && previousRow !== seasonalRow) {
      previewTimer = window.setTimeout(triggerIdleShowcase, 120);
    }

    const periodicTimer = window.setInterval(triggerIdleShowcase, 38_000);
    return () => {
      if (previewTimer !== null) {
        window.clearTimeout(previewTimer);
      }
      window.clearInterval(periodicTimer);
    };
  }, [
    animationSuspended,
    hasLoadedSeasonalAtlas,
    isSleeping,
    isTyping,
    isWaiting,
    isWorking,
    promptActive,
    reducedMotion,
    seasonalRow,
    stageEnabled,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- drives imperative 2D Canvas blitting via primitive track fields so typing/bridge updates never reset frame index
  useEffect(() => {
    if (documentHidden || !stageEnabled || !loadedAtlasImage) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    return mountMascotCanvasLoop({
      canvas,
      cursor: frameCursor,
      baseImage: loadedAtlasImage,
      seasonalImage: activeSeasonalImage,
      atlasPack: renderAtlasPack,
      row: renderRow,
      frameCount: renderFrameCount,
      fps: renderFps,
      fsmState,
      facingDirection,
      animationSuspended,
    });
  }, [
    activeSeasonalImage,
    animationSuspended,
    documentHidden,
    facingDirection,
    fsmState,
    loadedAtlasImage,
    renderAtlasPack,
    renderFps,
    renderFrameCount,
    renderRow,
    stageEnabled,
  ]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- handles remote mascot actions dispatched from Extensions sidebar & settings panels
  useEffect(() => {
    if (!stageEnabled) return undefined;
    const onMascotAction = (event: Event) => {
      const action = (
        event as CustomEvent<{ readonly action?: ComposerMascotActionType } | undefined>
      ).detail?.action;
      if (!action) return;
      if (action === "play-prop") {
        setIsSleeping(false);
        triggerSeasonalPlayWithProp("manual-play");
      } else if (action === "reset-position") {
        cancelSeasonalActivity();
      } else if (action === "rest") {
        cancelSeasonalActivity();
        setPetActive(false);
        setIsSleeping(true);
      }
    };
    window.addEventListener(COMPOSER_MASCOT_ACTION_EVENT, onMascotAction);
    return () => {
      window.removeEventListener(COMPOSER_MASCOT_ACTION_EVENT, onMascotAction);
    };
  }, [cancelSeasonalActivity, stageEnabled, triggerSeasonalPlayWithProp]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears pending pet, bubble, seasonal, and easter-egg timers on unmount
  useEffect(() => {
    return () => {
      if (petTimerRef.current !== null) {
        window.clearTimeout(petTimerRef.current);
        petTimerRef.current = null;
      }
      if (petBubbleTimerRef.current !== null) {
        window.clearTimeout(petBubbleTimerRef.current);
        petBubbleTimerRef.current = null;
      }
      if (easterTimerRef.current !== null) {
        window.clearTimeout(easterTimerRef.current);
        easterTimerRef.current = null;
      }
      clearSeasonalTimers();
    };
  }, [clearSeasonalTimers]);

  if (!stageEnabled || !loadedAtlas) {
    return null;
  }

  const activePositionRatio = dragRatio ?? seasonalVisitRatio ?? config.positionXRatio;
  const displaySizePx = config.sizePx;
  const statusLabel = getStatusLabel(fsmState, gt);
  // Row 7 (peek) and Row 6 (sleep) atlases are already anchored at y=80 with top headroom
  // baked into the 80x80 frame; avoid large translateY offsets that double-clip the face.
  const postureTranslatePercent = switchHopActive
    ? "-12%"
    : renderSpec.posture === "peek"
      ? "2%"
      : renderSpec.posture === "sleep"
        ? "2%"
        : "0%";

  const triggerPet = () => {
    if (seasonalPhase === "idle_showcase") {
      cancelSeasonalActivity();
    }
    setIsSleeping(false);
    setPetActive(true);
    if (petTimerRef.current !== null) {
      window.clearTimeout(petTimerRef.current);
    }
    petTimerRef.current = window.setTimeout(() => {
      petTimerRef.current = null;
      setPetActive(false);
    }, MASCOT_PET_DURATION_MS);

    // 连续点击 5 次伴宠触发「FX 简单!」彩蛋跳转（与欢迎页 5 连点杂鱼彩蛋一致）
    const nowMs = Date.now();
    const tap = recordMascotEasterTap(easterTapTimestampsRef.current, nowMs);
    easterTapTimestampsRef.current = tap.timestamps;
    if (
      tap.triggered &&
      nowMs - lastEasterTriggeredAtRef.current >= MASCOT_EASTER_EGG_COOLDOWN_MS
    ) {
      lastEasterTriggeredAtRef.current = nowMs;
      setEasterEggActive(true);
      if (easterTimerRef.current !== null) {
        window.clearTimeout(easterTimerRef.current);
      }
      easterTimerRef.current = window.setTimeout(() => {
        easterTimerRef.current = null;
        setEasterEggActive(false);
      }, 2_600);
      openMascotEasterUrlSafely(MASCOT_EASTER_EGG_URL);
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startRatio: activePositionRatio,
      moved: false,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const stageWidth = stageRef.current?.clientWidth ?? 0;
    if (stageWidth <= 0) return;
    const deltaX = event.clientX - drag.startClientX;
    if (!drag.moved && Math.abs(deltaX) > 5) {
      drag.moved = true;
      if (seasonalPhase !== "none") {
        cancelSeasonalActivity();
      }
    }
    if (drag.moved) {
      const nextRatio = clampMascotPositionRatio(drag.startRatio + deltaX / stageWidth);
      setDragRatio(nextRatio);
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.moved) {
      const committed = clampMascotPositionRatio(dragRatio ?? drag.startRatio);
      setDragRatio(null);
      patchMascotPluginConfig(plugin, { positionXRatio: committed });
      const activeProp = seasonalBridge.registeredProp;
      const stageW = stageRef.current?.clientWidth || activeProp?.stageWidthPx || 640;
      const petCenterRatio = committed + displaySizePx / (2 * Math.max(240, stageW));
      if (
        config.seasonalInteractionEnabled &&
        seasonalBridge.snapshot.active &&
        activeProp &&
        Math.abs(petCenterRatio - activeProp.anchorXRatio) <= 0.16
      ) {
        triggerSeasonalPlayWithProp("drag-play");
      }
    } else {
      triggerPet();
    }
  };

  const isSolemnQingming =
    seasonalBridge.snapshot.active && seasonalBridge.snapshot.festival?.tone === "solemn";
  const showActivePetSpeechBubble =
    petBubble !== null &&
    petBubble.harnessId === activeHarnessId &&
    petBubble.sceneKey === seasonalSceneKey &&
    !hasTopDrawerOverlap &&
    !easterEggActive;
  const playModeAttr =
    seasonalPhase === "play_at_prop"
      ? "play_at_prop"
      : seasonalPhase === "idle_showcase"
        ? "idle_showcase"
        : "none";

  return (
    <div
      ref={stageRef}
      data-composer-mascot-stage="true"
      data-composer-mascot-harness={activeHarnessId}
      data-composer-mascot-detected-harness={detectedHarnessId}
      data-composer-mascot-override={isMascotOverridden ? "true" : "false"}
      data-composer-mascot-state={fsmState}
      data-composer-mascot-posture={renderSpec.posture}
      data-composer-mascot-atlas-pack={renderSpec.atlasPack}
      data-composer-mascot-facing={facingDirection}
      data-composer-mascot-play-mode={playModeAttr}
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-full z-20 select-none transition-opacity duration-200 motion-reduce:transition-none",
        hasTopDrawerOverlap ? "opacity-0" : "opacity-100",
      )}
      style={{ height: `${displaySizePx}px` }}
    >
      <div
        className={cn(
          "absolute bottom-0",
          dragRatio === null && !reducedMotion
            ? "transition-[left] duration-700 ease-out"
            : undefined,
        )}
        style={{
          left: `${(activePositionRatio * 100).toFixed(2)}%`,
          width: `${displaySizePx}px`,
          height: `${displaySizePx}px`,
        }}
      >
        {showActivePetSpeechBubble && petBubble ? (
          <ComposerMascotSpeechBubble
            key={petBubble.seq}
            message={isZh ? petBubble.messageZh : petBubble.messageEn}
            actionLabel={
              seasonalPhase === "play_at_prop"
                ? isZh
                  ? petBubble.actionLabelZh
                  : petBubble.actionLabelEn
                : null
            }
            accentColor={targetAtlasEntry?.accentColor}
            positionRatio={activePositionRatio}
            solemn={isSolemnQingming}
          />
        ) : null}

        {(showHarnessBadge || petActive || easterEggActive) &&
        !showActivePetSpeechBubble &&
        !hasTopDrawerOverlap ? (
          <div
            role="status"
            aria-live="polite"
            data-composer-mascot-easter={easterEggActive ? "fx-simple" : undefined}
            className={cn(
              "pointer-events-none absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-3xs font-medium shadow-sm backdrop-blur-md",
              easterEggActive
                ? "border-primary/60 bg-primary/18 text-foreground"
                : "border-border/70 bg-popover/90 text-popover-foreground",
            )}
          >
            {easterEggActive
              ? gt("✨ Boop! Opening FX Simple…")
              : `${activeHarnessLabel} · ${statusLabel}`}
          </div>
        ) : null}

        {renderSpec.showTypingDots && !hasTopDrawerOverlap && !showHarnessBadge && !petActive ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-border/60 bg-popover/85 px-1.5 py-0.5 shadow-xs backdrop-blur-sm"
            style={{ bottom: renderSpec.posture === "peek" ? "74%" : "96%" }}
          >
            <span className="size-1 rounded-full bg-primary/85 animate-pulse motion-reduce:animate-none" />
            <span
              className="size-1 rounded-full bg-primary/65 animate-pulse motion-reduce:animate-none"
              style={{ animationDelay: "140ms" }}
            />
            <span
              className="size-1 rounded-full bg-primary/45 animate-pulse motion-reduce:animate-none"
              style={{ animationDelay: "280ms" }}
            />
          </div>
        ) : null}

        {renderSpec.showSleepZzz && !hasTopDrawerOverlap && !showHarnessBadge && !petActive ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-0 font-mono text-3xs font-semibold text-muted-foreground/85"
            style={{ bottom: "86%" }}
          >
            zZ
          </span>
        ) : null}

        <div className="size-full overflow-hidden">
          <button
            type="button"
            disabled={hasTopDrawerOverlap}
            aria-label={`${activeHarnessLabel} (${statusLabel})`}
            data-composer-mascot-button="true"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={() => {
              dragStateRef.current = null;
              setDragRatio(null);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              if (onOpenExtensionsSidebar) {
                onOpenExtensionsSidebar();
              } else {
                requestOpenExtensionsSidebar();
              }
            }}
            className="pointer-events-auto block size-full cursor-grab border-0 bg-transparent p-0 transition-transform duration-300 ease-out active:cursor-grabbing focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
            style={{
              transform: `translateY(${postureTranslatePercent})`,
              transitionTimingFunction: "cubic-bezier(0.34, 1.56, 0.64, 1)",
            }}
          >
            <canvas
              ref={canvasRef}
              width={MASCOT_ATLAS_FRAME_PX}
              height={MASCOT_ATLAS_FRAME_PX}
              className="block size-full"
              style={{ imageRendering: "pixelated" }}
            />
          </button>
        </div>
      </div>
    </div>
  );
}
