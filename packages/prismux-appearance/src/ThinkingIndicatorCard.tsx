import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import {
  DEFAULT_THINKING_INDICATOR_CONFIG,
  THINKING_INDICATOR_LIMITS,
  type AppearanceConfig,
  type ThinkingIndicatorConfig,
  type ThinkingIndicatorMode,
} from "./types.js";
import { normalizeThinkingIndicatorConfig } from "./glassEngine.js";
import {
  THINKING_GIF_MAX_STORED_BYTES,
  ThinkingGifOptimizationError,
  bytesToBase64,
  formatThinkingGifStatsSummary,
  optimizeThinkingGif,
  type ThinkingGifOptimizationResult,
} from "./thinkingGifOptimizer.js";
import {
  THINKING_PHRASE_ROTATION_INTERVAL_MS,
  advanceThinkingPhraseRotator,
  createThinkingPhraseRotatorState,
  getDefaultThinkingPhrase,
  getThinkingPhraseText,
} from "./thinkingPhrases.js";

export interface ThinkingGifResolvedUrls {
  readonly animatedUrl: string;
  readonly staticUrl: string;
}

export interface ThinkingIndicatorCardProps {
  config: AppearanceConfig;
  onChange: (next: AppearanceConfig) => void;
  /** Resolved Daemon or offline URLs for the user's custom thinking GIF and static PNG fallback. */
  thinkingGifUrls?: ThinkingGifResolvedUrls | null;
  /** Optional built-in default PRTS animated icon URL (falls back to crisp inline SVG). */
  defaultThinkingIconSrc?: string;
  /** Optional built-in default PRTS static icon URL for reduced-motion fallback. */
  defaultThinkingStaticSrc?: string;
  /**
   * Optional host upload handler (e.g. Daemon `PUT /v1/appearance/thinking-gif`).
   * When omitted, falls back to persisting bounded data URLs in `config.thinkingIndicator`.
   */
  onUploadThinkingGif?: (
    result: ThinkingGifOptimizationResult,
  ) => Promise<AppearanceConfig | void> | AppearanceConfig | void;
  /**
   * Optional host reset/delete handler (e.g. Daemon `DELETE /v1/appearance/thinking-gif`).
   * When omitted, resets `config.thinkingIndicator` back to `DEFAULT_THINKING_INDICATOR_CONFIG`.
   */
  onResetThinkingGif?: () => Promise<AppearanceConfig | void> | AppearanceConfig | void;
  /** Compact variant tailored for the 320-420px right appearance sidebar. */
  compact?: boolean;
  className?: string;
}

const DISPLAY_SIZE_PRESETS: ReadonlyArray<{ px: number; label: string }> = [
  { px: 28, label: "精致 28px" },
  { px: 36, label: "推荐 36px" },
  { px: 44, label: "醒目 44px" },
];

const CUSTOM_GIF_DISABLED_REASON = "未导入自定义 GIF，请先上传";

function DisabledCrossIcon({
  compact = false,
  variant = "badge",
}: {
  compact?: boolean;
  variant?: "badge" | "thumb";
}) {
  if (variant === "thumb") {
    return (
      <span
        className="pmx-disabled-cross-thumb-icon"
        aria-hidden="true"
        data-pmx-disabled-cross-icon="1"
      >
        <svg
          width={10}
          height={10}
          viewBox="0 0 12 12"
          fill="none"
          className="pmx-disabled-cross-svg"
        >
          <path
            d="M3 3L9 9M9 3L3 9"
            stroke="#ef4444"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  const size = compact ? 13 : 14;
  return (
    <span
      className="pmx-disabled-cross-badge"
      aria-hidden="true"
      data-pmx-disabled-cross-icon="1"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 14 14"
        fill="none"
        className="pmx-disabled-cross-svg"
      >
        <circle cx="7" cy="7" r="6" fill="currentColor" />
        <path
          d="M4.6 4.6L9.4 9.4M9.4 4.6L4.6 9.4"
          stroke="#ffffff"
          strokeWidth="1.65"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

function DefaultPrtsGlyph({ sizePx }: { sizePx: number }) {
  return (
    <svg
      width={sizePx}
      height={sizePx}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className="pmx-thinking-default-svg"
    >
      <rect
        x="4"
        y="4"
        width="24"
        height="24"
        rx="7"
        fill="currentColor"
        fillOpacity="0.14"
        stroke="currentColor"
        strokeOpacity="0.45"
        strokeWidth="1.5"
      />
      <circle cx="16" cy="16" r="5" fill="currentColor" fillOpacity="0.88" />
      <circle cx="16" cy="7.5" r="1.6" fill="currentColor" />
      <circle cx="24.5" cy="16" r="1.6" fill="currentColor" />
      <circle cx="16" cy="24.5" r="1.6" fill="currentColor" />
      <circle cx="7.5" cy="16" r="1.6" fill="currentColor" />
    </svg>
  );
}

/**
 * Custom Thinking Indicator GIF importer, compressor, live preview bar, and size/pixel-crisp
 * controls. Pure host visual layer (0 LLM token overhead), synced across settings & sidebar.
 */
export function ThinkingIndicatorCard({
  config,
  onChange,
  thinkingGifUrls = null,
  defaultThinkingIconSrc,
  defaultThinkingStaticSrc,
  onUploadThinkingGif,
  onResetThinkingGif,
  compact = false,
  className,
}: ThinkingIndicatorCardProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewPhraseRef = useRef<HTMLSpanElement | null>(null);
  const lastAnimatedPhraseStepRef = useRef(0);
  const [processing, setProcessing] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [failedPreviewKey, setFailedPreviewKey] = useState<string | null>(null);
  const [phraseState, setPhraseState] = useState(() => createThinkingPhraseRotatorState());

  const indicator: ThinkingIndicatorConfig = normalizeThinkingIndicatorConfig(
    config.thinkingIndicator,
  );
  const phraseRotationEnabled = indicator.phraseRotation !== false;
  const previewPhrase = phraseRotationEnabled
    ? getThinkingPhraseText(phraseState.index, "zh")
    : getDefaultThinkingPhrase("zh");
  const previewPhraseStep = phraseRotationEnabled ? phraseState.step : 0;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- drives 4.5s live preview phrase rotation timer inside ThinkingIndicatorCard
  useEffect(() => {
    if (!phraseRotationEnabled || typeof window === "undefined") return;
    const timer = window.setInterval(() => {
      setPhraseState((prev) => advanceThinkingPhraseRotator(prev));
    }, THINKING_PHRASE_ROTATION_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [phraseRotationEnabled]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- triggers subtle 3px fade-in GPU enter animation on preview phrase swap while honoring prefers-reduced-motion
  useLayoutEffect(() => {
    if (previewPhraseStep <= 0 || previewPhraseStep === lastAnimatedPhraseStepRef.current) {
      return;
    }
    lastAnimatedPhraseStepRef.current = previewPhraseStep;
    const el = previewPhraseRef.current;
    if (!el || typeof el.animate !== "function") return;
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (prefersReducedMotion) return;
    el.animate(
      [
        { opacity: 0, transform: "translate3d(0, 3px, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: 280,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );
  }, [previewPhraseStep]);

  const resolvedAnimatedUrl =
    thinkingGifUrls?.animatedUrl || indicator.inlineGifDataUrl || "";
  const resolvedStaticUrl =
    thinkingGifUrls?.staticUrl || indicator.inlineStaticDataUrl || resolvedAnimatedUrl;
  const previewKey = `${indicator.revision}:${resolvedAnimatedUrl}`;
  const previewImgError = failedPreviewKey !== null && failedPreviewKey === previewKey;

  const hasCustomAsset = Boolean(
    indicator.revision || indicator.inlineGifDataUrl || resolvedAnimatedUrl,
  );
  const showingCustom =
    indicator.mode === "custom" && Boolean(resolvedAnimatedUrl) && !previewImgError;

  const statsSummary =
    indicator.width > 0 && indicator.height > 0 && indicator.optimizedBytes > 0
      ? formatThinkingGifStatsSummary({
          width: indicator.width,
          height: indicator.height,
          originalWidth: indicator.originalWidth || indicator.width,
          originalHeight: indicator.originalHeight || indicator.height,
          originalBytes: indicator.originalBytes || indicator.optimizedBytes,
          optimizedBytes: indicator.optimizedBytes,
          frameCount: indicator.frameCount || 1,
        })
      : "";

  const updateIndicator = useCallback(
    (patch: Partial<ThinkingIndicatorConfig>) => {
      onChange({
        ...config,
        thinkingIndicator: normalizeThinkingIndicatorConfig({
          ...indicator,
          ...patch,
        }),
      });
    },
    [config, indicator, onChange],
  );

  const handleModeChange = useCallback(
    (nextMode: ThinkingIndicatorMode) => {
      if (processing) return;
      if (nextMode === "custom" && !hasCustomAsset) return;
      setErrorMessage("");
      updateIndicator({ mode: nextMode });
    },
    [hasCustomAsset, processing, updateIndicator],
  );

  const handleSizeChange = useCallback(
    (px: number) => {
      if (!hasCustomAsset || processing) return;
      const clamped = Math.max(
        THINKING_INDICATOR_LIMITS.displaySizeMin,
        Math.min(THINKING_INDICATOR_LIMITS.displaySizeMax, Math.round(px)),
      );
      updateIndicator({ displaySizePx: clamped });
    },
    [hasCustomAsset, processing, updateIndicator],
  );

  const handleTogglePixelCrisp = useCallback(() => {
    if (!hasCustomAsset || processing) return;
    updateIndicator({ pixelCrisp: !indicator.pixelCrisp });
  }, [hasCustomAsset, indicator.pixelCrisp, processing, updateIndicator]);

  const handleTogglePhraseRotation = useCallback(() => {
    if (processing) return;
    updateIndicator({ phraseRotation: !phraseRotationEnabled });
  }, [phraseRotationEnabled, processing, updateIndicator]);

  const processGifFile = useCallback(
    async (file: File) => {
      setErrorMessage("");
      setStatusMessage("");
      setProcessing(true);
      try {
        const buffer = await file.arrayBuffer();
        const result = optimizeThinkingGif(new Uint8Array(buffer));

        if (onUploadThinkingGif) {
          const maybeNext = await onUploadThinkingGif(result);
          if (maybeNext) {
            onChange(maybeNext);
          }
        } else {
          if (result.optimizedBytes > THINKING_GIF_MAX_STORED_BYTES) {
            throw new ThinkingGifOptimizationError(
              "FILE_TOO_LARGE",
              "压缩后的动图体积仍超过安全上限，请换用帧数更少或尺寸更小的 GIF。",
            );
          }
          const inlineGifDataUrl = `data:image/gif;base64,${bytesToBase64(result.gifBytes)}`;
          const inlineStaticDataUrl = `data:image/png;base64,${bytesToBase64(result.staticPngBytes)}`;
          onChange({
            ...config,
            thinkingIndicator: normalizeThinkingIndicatorConfig({
              ...indicator,
              mode: "custom",
              pixelCrisp: result.pixelCrisp,
              revision: `inline-${Date.now().toString(36)}`,
              width: result.width,
              height: result.height,
              originalWidth: result.originalWidth,
              originalHeight: result.originalHeight,
              originalBytes: result.originalBytes,
              optimizedBytes: result.optimizedBytes,
              frameCount: result.frameCount,
              inlineGifDataUrl,
              inlineStaticDataUrl,
            }),
          });
        }

        setFailedPreviewKey(null);
        setStatusMessage(`已优化并启用思考态动图：${formatThinkingGifStatsSummary(result)}`);
      } catch (err) {
        if (err instanceof ThinkingGifOptimizationError) {
          setErrorMessage(err.message);
        } else if (err instanceof Error && err.message.trim().length > 0) {
          setErrorMessage(err.message);
        } else {
          setErrorMessage("导入 GIF 失败，请确认文件为有效的标准 GIF87a / GIF89a 动图。");
        }
      } finally {
        setProcessing(false);
      }
    },
    [config, indicator, onChange, onUploadThinkingGif],
  );

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      void processGifFile(file);
    },
    [processGifFile],
  );

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setDragOver(false);
      const file = event.dataTransfer?.files?.[0];
      if (!file) return;
      void processGifFile(file);
    },
    [processGifFile],
  );

  const handleReset = useCallback(async () => {
    if (processing || (!hasCustomAsset && indicator.mode === "default")) return;
    setErrorMessage("");
    setStatusMessage("");
    setProcessing(true);
    try {
      if (onResetThinkingGif) {
        const maybeNext = await onResetThinkingGif();
        if (maybeNext) {
          onChange(maybeNext);
        }
      } else {
        onChange({
          ...config,
          thinkingIndicator: {
            ...DEFAULT_THINKING_INDICATOR_CONFIG,
            phraseRotation: phraseRotationEnabled,
          },
        });
      }
      setFailedPreviewKey(null);
      setStatusMessage("已恢复内置 PRTS 思考态图标。");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "重置思考态图标失败，请稍后重试。");
    } finally {
      setProcessing(false);
    }
  }, [
    config,
    hasCustomAsset,
    indicator.mode,
    onChange,
    onResetThinkingGif,
    phraseRotationEnabled,
    processing,
  ]);

  const previewHeight = showingCustom ? indicator.displaySizePx : 32;
  const previewMaxWidth = Math.round(indicator.displaySizePx * 1.65);

  const renderPreviewBar = () => (
    <div className="pmx-thinking-preview-wrap" data-pmx-thinking-preview-bar="1">
      <div className="pmx-thinking-preview-row">
        <span className="pmx-thinking-preview-slot" aria-hidden="true">
          {showingCustom ? (
            <picture className="pmx-thinking-picture">
              {resolvedStaticUrl ? (
                <source media="(prefers-reduced-motion: reduce)" srcSet={resolvedStaticUrl} />
              ) : null}
              <img
                src={resolvedAnimatedUrl}
                alt=""
                draggable={false}
                className={`pmx-thinking-preview-img${indicator.pixelCrisp ? " is-pixel-crisp" : ""}`}
                style={{
                  height: `${previewHeight}px`,
                  width: "auto",
                  maxWidth: `${previewMaxWidth}px`,
                  imageRendering: indicator.pixelCrisp ? "pixelated" : undefined,
                }}
                onError={() => setFailedPreviewKey(previewKey)}
              />
            </picture>
          ) : defaultThinkingIconSrc ? (
            <picture className="pmx-thinking-picture">
              {defaultThinkingStaticSrc ? (
                <source
                  media="(prefers-reduced-motion: reduce)"
                  srcSet={defaultThinkingStaticSrc}
                />
              ) : null}
              <img
                src={defaultThinkingIconSrc}
                alt=""
                draggable={false}
                width={32}
                height={32}
                className="pmx-thinking-preview-img"
                style={{ height: "32px", width: "32px" }}
              />
            </picture>
          ) : (
            <DefaultPrtsGlyph sizePx={32} />
          )}
        </span>
        <span className="pmx-thinking-preview-copy">
          <span
            ref={previewPhraseRef}
            className="pmx-thinking-preview-phrase"
            data-pmx-thinking-preview-phrase="1"
            data-phrase-rotation={phraseRotationEnabled ? "on" : "off"}
            style={{ display: "inline-block" }}
          >
            {previewPhrase}
          </span>
          <span>，用时</span>
          <span className="pmx-thinking-preview-sec">12秒</span>
          <span className="pmx-thinking-preview-dots" aria-hidden="true">
            ···
          </span>
        </span>
      </div>
      {statsSummary ? (
        <div className="pmx-thinking-stats-row" data-pmx-thinking-stats="1">
          <span className="pmx-thinking-stats-badge">{statsSummary}</span>
          {indicator.pixelCrisp ? (
            <span className="pmx-thinking-crisp-tag">像素锐利</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  const renderDropzone = () => (
    <div
      className={`pmx-thinking-dropzone${dragOver ? " is-dragover" : ""}${processing ? " is-busy" : ""}`}
      data-pmx-thinking-gif-dropzone="1"
      aria-busy={processing}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="pmx-thinking-dropzone-text">
        <span className="pmx-thinking-dropzone-title">
          {processing
            ? "正在智能裁边并压缩 GIF…"
            : hasCustomAsset
              ? "拖拽或点击替换自定义 GIF"
              : "拖拽或点击导入自定义 GIF"}
        </span>
        <span className="pmx-thinking-dropzone-hint">
          支持标准 GIF（≤ 15 MB），自动裁透明边、压至最佳 HiDPI 尺寸并生成静态降级图
        </span>
      </div>
      <button
        type="button"
        className="pbtn sm al"
        disabled={processing}
        data-pmx-thinking-upload-btn="1"
        onClick={() => fileInputRef.current?.click()}
      >
        {processing ? "压缩中…" : hasCustomAsset ? "更换 GIF" : "选择 GIF"}
      </button>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/gif,.gif"
        hidden
        data-pmx-thinking-file-input="1"
        onChange={handleFileInputChange}
      />
    </div>
  );

  const customModeDisabled = !hasCustomAsset || processing;
  const customControlsDisabled = !hasCustomAsset || processing;
  const resetDisabled = processing || (!hasCustomAsset && indicator.mode === "default");
  const resetDisabledReason = processing
    ? "正在处理动图，请稍候"
    : "当前已是默认 PRTS 图标，未导入自定义 GIF";

  const renderControls = () => (
    <div className="pmx-thinking-controls">
      {!hasCustomAsset ? (
        <div
          className="pmx-thinking-disabled-banner"
          role="note"
          data-pmx-thinking-disabled-hint="1"
        >
          <DisabledCrossIcon compact />
          <span>{CUSTOM_GIF_DISABLED_REASON}；导入后将自动解锁动图尺寸与像素锐利选项。</span>
        </div>
      ) : null}

      {/* Mode switch */}
      <div className="pmx-thinking-row">
        <span className="pmx-thinking-lbl">展示来源</span>
        <div
          className="seg pmx-thinking-segmented pmx-thinking-seg"
          role="group"
          aria-label="思考态图标来源"
        >
          <button
            type="button"
            className={indicator.mode === "default" ? "on" : ""}
            aria-pressed={indicator.mode === "default"}
            disabled={processing}
            data-pmx-thinking-mode="default"
            onClick={() => handleModeChange("default")}
          >
            <span>默认 PRTS</span>
          </button>
          <button
            type="button"
            className={[
              indicator.mode === "custom" && !customModeDisabled ? "on" : "",
              customModeDisabled ? "pmx-disabled-cross" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            aria-pressed={indicator.mode === "custom" && !customModeDisabled}
            disabled={customModeDisabled}
            aria-disabled={customModeDisabled ? "true" : undefined}
            data-disabled-cross={customModeDisabled ? "true" : undefined}
            data-disabled-reason={customModeDisabled ? CUSTOM_GIF_DISABLED_REASON : undefined}
            aria-label={
              customModeDisabled ? `自定义动图（${CUSTOM_GIF_DISABLED_REASON}）` : "自定义动图"
            }
            data-pmx-thinking-mode="custom"
            onClick={() => handleModeChange("custom")}
          >
            {customModeDisabled ? <DisabledCrossIcon compact={compact} /> : null}
            <span>自定义动图</span>
          </button>
        </div>
      </div>

      {/* Size presets */}
      <div className="pmx-thinking-row">
        <span className="pmx-thinking-lbl">展示尺寸</span>
        <div
          className="seg pmx-thinking-segmented pmx-thinking-seg"
          role="group"
          aria-label="思考态动图尺寸预设"
        >
          {DISPLAY_SIZE_PRESETS.map((preset) => {
            const active = hasCustomAsset && indicator.displaySizePx === preset.px;
            return (
              <button
                key={preset.px}
                type="button"
                className={[
                  active && !customControlsDisabled ? "on" : "",
                  customControlsDisabled ? "pmx-disabled-cross" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                aria-pressed={active && !customControlsDisabled}
                disabled={customControlsDisabled}
                aria-disabled={customControlsDisabled ? "true" : undefined}
                data-disabled-cross={customControlsDisabled ? "true" : undefined}
                data-disabled-reason={
                  customControlsDisabled ? CUSTOM_GIF_DISABLED_REASON : undefined
                }
                aria-label={
                  customControlsDisabled
                    ? `${preset.label}（${CUSTOM_GIF_DISABLED_REASON}）`
                    : preset.label
                }
                data-pmx-thinking-size-preset={preset.px}
                onClick={() => handleSizeChange(preset.px)}
              >
                {customControlsDisabled ? <DisabledCrossIcon compact={compact} /> : null}
                <span>{compact ? `${preset.px}px` : preset.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Micro-adjust size slider */}
      <label
        className={[
          "pmx-gz-slider-row",
          "pmx-thinking-slider-row",
          customControlsDisabled ? "pmx-disabled-cross" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        data-disabled-cross={customControlsDisabled ? "true" : undefined}
        data-disabled-reason={customControlsDisabled ? CUSTOM_GIF_DISABLED_REASON : undefined}
      >
        <span className="pmx-gz-slider-lbl">尺寸微调</span>
        <input
          type="range"
          className="rng"
          min={THINKING_INDICATOR_LIMITS.displaySizeMin}
          max={THINKING_INDICATOR_LIMITS.displaySizeMax}
          step={2}
          disabled={customControlsDisabled}
          aria-disabled={customControlsDisabled ? "true" : undefined}
          data-disabled-cross={customControlsDisabled ? "true" : undefined}
          aria-label={
            customControlsDisabled
              ? `思考态动图展示高度（${CUSTOM_GIF_DISABLED_REASON}）`
              : "思考态动图展示高度"
          }
          data-pmx-thinking-size-slider="1"
          value={indicator.displaySizePx}
          onChange={(e) => handleSizeChange(Number(e.target.value))}
        />
        <output className="rv pmx-thinking-slider-val">
          {customControlsDisabled ? <DisabledCrossIcon compact /> : null}
          <span>{indicator.displaySizePx}px</span>
        </output>
      </label>

      {/* Pixel crisp switch */}
      <div className="pmx-boot-toggle-row">
        <div className="pmx-boot-toggle-meta">
          <span className="pmx-boot-toggle-lbl">像素锐利模式</span>
          <span className="pmx-boot-toggle-note">
            {customControlsDisabled
              ? `${CUSTOM_GIF_DISABLED_REASON}；≤ 64px 像素风小人导入后将自动开启`
              : "≤ 64px 像素风小人自动开启，保持清晰像素边缘不糊化"}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={indicator.pixelCrisp}
          disabled={customControlsDisabled}
          aria-disabled={customControlsDisabled ? "true" : undefined}
          data-disabled-cross={customControlsDisabled ? "true" : undefined}
          data-disabled-reason={customControlsDisabled ? CUSTOM_GIF_DISABLED_REASON : undefined}
          aria-label={
            customControlsDisabled
              ? `像素锐利模式（${CUSTOM_GIF_DISABLED_REASON}）`
              : "像素锐利模式"
          }
          data-pmx-thinking-pixel-crisp="1"
          data-checked={indicator.pixelCrisp ? "1" : "0"}
          className={["pmx-switch", customControlsDisabled ? "pmx-disabled-cross" : ""]
            .filter(Boolean)
            .join(" ")}
          onClick={handleTogglePixelCrisp}
        >
          <span className="pmx-switch-thumb" aria-hidden="true">
            {customControlsDisabled ? <DisabledCrossIcon variant="thumb" /> : null}
          </span>
        </button>
      </div>

      {/* Playful phrase rotation switch (available for both default PRTS and custom GIF) */}
      <div className="pmx-boot-toggle-row">
        <div className="pmx-boot-toggle-meta">
          <span className="pmx-boot-toggle-lbl">趣味语料轮换</span>
          <span className="pmx-boot-toggle-note">
            {compact
              ? "每 4.5s 轮换思考态趣味文案，关闭则固定「正在处理」"
              : "思考时每 4.5 秒无连续重复轮换趣味提示语；关闭后固定显示「正在处理」，纯宿主渲染 0 Token 开销"}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={phraseRotationEnabled}
          disabled={processing}
          aria-label="趣味语料轮换"
          data-pmx-thinking-phrase-rotation="1"
          data-checked={phraseRotationEnabled ? "1" : "0"}
          className="pmx-switch"
          onClick={handleTogglePhraseRotation}
        >
          <span className="pmx-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      {/* Reset action */}
      <div className="pmx-thinking-footer">
        {!compact ? (
          <span className="pmx-boot-toggle-note">
            在系统开启「减少动态效果」时将自动切换至首帧静态 PNG；纯宿主渲染 0 Token 开销。
          </span>
        ) : null}
        <button
          type="button"
          className={[
            "pbtn",
            "sm",
            "pmx-pbtn-with-cross",
            resetDisabled ? "pmx-disabled-cross" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          disabled={resetDisabled}
          aria-disabled={resetDisabled ? "true" : undefined}
          data-disabled-cross={resetDisabled ? "true" : undefined}
          data-disabled-reason={resetDisabled ? resetDisabledReason : undefined}
          aria-label={
            resetDisabled ? `恢复默认 PRTS 图标（${resetDisabledReason}）` : "恢复默认 PRTS 图标"
          }
          data-pmx-thinking-reset="1"
          onClick={() => void handleReset()}
        >
          {resetDisabled ? <DisabledCrossIcon compact={compact} /> : null}
          <span>恢复默认 PRTS 图标</span>
        </button>
      </div>
    </div>
  );

  const feedbackNodes = (
    <>
      {statusMessage ? (
        <div className="pmx-status-note ok" role="status" aria-live="polite">
          {statusMessage}
        </div>
      ) : null}
      {errorMessage ? (
        <div className="pmx-status-note bad" role="alert">
          {errorMessage}
        </div>
      ) : null}
    </>
  );

  if (compact) {
    return (
      <section
        className={["pmx-inline-section", "pmx-thinking-card", "is-compact", className ?? ""]
          .filter(Boolean)
          .join(" ")}
        data-pmx-thinking-indicator-section="1"
      >
        <div className="pmx-inline-section__head">
          <span className="pmx-inline-section__title">思考态动图</span>
          <span className="pmx-inline-section__hint">
            {showingCustom ? `自定义 · ${indicator.displaySizePx}px` : "默认 PRTS"}
          </span>
        </div>
        {renderPreviewBar()}
        {renderDropzone()}
        {renderControls()}
        {feedbackNodes}
      </section>
    );
  }

  return (
    <section
      className={["pmx-appearance", "ilook-sec-card", "pmx-thinking-card", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      data-pmx-thinking-indicator-section="1"
    >
      <div className="ilook-hero-head">
        <div className="ilook-box-head">
          <span className="ilook-box-title">思考态动图（Thinking Indicator）</span>
          <span className="ilook-box-note">
            自定义对话中「正在处理，用时 X秒 ···」左侧的思考态小人/动图，自动压缩至 HiDPI 最佳清晰尺寸。
          </span>
        </div>
        <span className="ilook-hero-badge" data-pmx-thinking-badge="1">
          {showingCustom ? `自定义动图 · ${indicator.displaySizePx}px` : "默认 PRTS 图标"}
        </span>
      </div>

      {renderPreviewBar()}
      {renderDropzone()}
      {renderControls()}
      {feedbackNodes}
    </section>
  );
}
