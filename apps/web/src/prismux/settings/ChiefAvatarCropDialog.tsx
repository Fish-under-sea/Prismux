/* oxlint-disable prismux/no-untranslated-copy -- Prismux Chief Secretary circular avatar crop & framing dialog */
import {
  CheckIcon,
  ImagePlusIcon,
  MoveIcon,
  RotateCcwIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import {
  AVATAR_CROP_CIRCLE_DIAMETER_PX,
  AVATAR_CROP_VIEWPORT_PX,
  AVATAR_EXPORT_SIZE_PX,
  clampAvatarCropOffset,
  clampAvatarCropZoom,
  computeAvatarSourceCropRect,
  computeBaseCoverSize,
  MAX_AVATAR_CROP_ZOOM,
  MIN_AVATAR_CROP_ZOOM,
  type AvatarImageDimensions,
} from "./chiefAvatarCrop.logic";

export interface ChiefAvatarCropDialogProps {
  readonly open: boolean;
  readonly imageSrc: string | null;
  readonly secretaryName: string;
  readonly saving?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPickAnotherFile?: () => void;
  readonly onConfirm: (croppedDataUrl: string) => Promise<void> | void;
}

interface PreviewCircleProps {
  readonly diameter: number;
  readonly imageSrc: string;
  readonly natural: AvatarImageDimensions | null;
  readonly zoom: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

function CircularCropLivePreview({
  diameter,
  imageSrc,
  natural,
  zoom,
  offsetX,
  offsetY,
}: PreviewCircleProps) {
  const ratio = diameter / AVATAR_CROP_CIRCLE_DIAMETER_PX;
  const base = natural
    ? computeBaseCoverSize(natural, AVATAR_CROP_CIRCLE_DIAMETER_PX)
    : { width: AVATAR_CROP_CIRCLE_DIAMETER_PX, height: AVATAR_CROP_CIRCLE_DIAMETER_PX };
  const imgW = base.width * zoom * ratio;
  const imgH = base.height * zoom * ratio;
  const tx = offsetX * ratio;
  const ty = offsetY * ratio;

  return (
    <span
      style={{ width: diameter, height: diameter }}
      className="relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-background/80 ring-1 ring-inset ring-foreground/15 dark:ring-white/20"
    >
      <img
        src={imageSrc}
        alt=""
        draggable={false}
        style={{
          width: imgW,
          height: imgH,
          maxWidth: "none",
          transform: `translate3d(${tx}px, ${ty}px, 0)`,
        }}
        className="pointer-events-none shrink-0 select-none"
      />
    </span>
  );
}

/**
 * Interactive circular-frame avatar cropper:
 * - Renders a smooth circular cutout overlay (never a jarring square frame)
 * - Supports pointer drag panning, wheel & slider zooming, and keyboard micro-adjustments
 * - Displays live circular previews matching the QQBOT footer card, sidebar capsule, and tab icon
 */
export function ChiefAvatarCropDialog({
  open,
  imageSrc,
  secretaryName,
  saving = false,
  onOpenChange,
  onPickAnotherFile,
  onConfirm,
}: ChiefAvatarCropDialogProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [natural, setNatural] = useState<AvatarImageDimensions | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [offset, setOffset] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const dragOriginRef = useRef<{
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startOffsetX: number;
    readonly startOffsetY: number;
  } | null>(null);

  const applyZoom = (nextZoomRaw: number) => {
    const nextZoom = clampAvatarCropZoom(nextZoomRaw);
    setZoom(nextZoom);
    if (natural) {
      setOffset((prev) => {
        const clamped = clampAvatarCropOffset({
          offsetX: prev.x,
          offsetY: prev.y,
          zoom: nextZoom,
          natural,
        });
        return { x: clamped.offsetX, y: clamped.offsetY };
      });
    }
  };

  const handleImageLoad = (el: HTMLImageElement) => {
    const nextNatural: AvatarImageDimensions = {
      width: Math.max(1, el.naturalWidth || AVATAR_CROP_CIRCLE_DIAMETER_PX),
      height: Math.max(1, el.naturalHeight || AVATAR_CROP_CIRCLE_DIAMETER_PX),
    };
    setNatural(nextNatural);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setExportError(null);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!natural || saving) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffsetX: offset.x,
      startOffsetY: offset.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId || !natural) return;
    const dx = event.clientX - origin.startClientX;
    const dy = event.clientY - origin.startClientY;
    const clamped = clampAvatarCropOffset({
      offsetX: origin.startOffsetX + dx,
      offsetY: origin.startOffsetY + dy,
      zoom,
      natural,
    });
    setOffset({ x: clamped.offsetX, y: clamped.offsetY });
  };

  const handlePointerUpOrCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragOriginRef.current = null;
    setDragging(false);
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!natural || saving) return;
    event.preventDefault();
    const step = event.deltaY < 0 ? 0.12 : -0.12;
    applyZoom(zoom + step);
  };

  const handleStageKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!natural || saving) return;
    const nudge = event.shiftKey ? 12 : 4;
    if (
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown"
    ) {
      event.preventDefault();
      const dx = event.key === "ArrowLeft" ? -nudge : event.key === "ArrowRight" ? nudge : 0;
      const dy = event.key === "ArrowUp" ? -nudge : event.key === "ArrowDown" ? nudge : 0;
      const clamped = clampAvatarCropOffset({
        offsetX: offset.x + dx,
        offsetY: offset.y + dy,
        zoom,
        natural,
      });
      setOffset({ x: clamped.offsetX, y: clamped.offsetY });
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      applyZoom(zoom + 0.15);
    } else if (event.key === "-") {
      event.preventDefault();
      applyZoom(zoom - 0.15);
    }
  };

  const handleResetFraming = () => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleConfirm = async () => {
    const imgEl = imgRef.current;
    if (!imgEl || !natural) {
      setExportError("图片尚未加载完成，请稍候重试。");
      return;
    }
    setExportError(null);
    try {
      const rect = computeAvatarSourceCropRect({
        natural,
        transform: {
          zoom,
          offsetX: offset.x,
          offsetY: offset.y,
        },
      });
      const canvas = document.createElement("canvas");
      canvas.width = AVATAR_EXPORT_SIZE_PX;
      canvas.height = AVATAR_EXPORT_SIZE_PX;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setExportError("无法创建画布上下文。");
        return;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, AVATAR_EXPORT_SIZE_PX, AVATAR_EXPORT_SIZE_PX);
      ctx.drawImage(
        imgEl,
        rect.sx,
        rect.sy,
        rect.sw,
        rect.sh,
        0,
        0,
        AVATAR_EXPORT_SIZE_PX,
        AVATAR_EXPORT_SIZE_PX,
      );
      const dataUrl = canvas.toDataURL("image/png");
      await onConfirm(dataUrl);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "裁切并保存头像失败，请重试。");
    }
  };

  const baseSize = natural
    ? computeBaseCoverSize(natural, AVATAR_CROP_CIRCLE_DIAMETER_PX)
    : { width: AVATAR_CROP_CIRCLE_DIAMETER_PX, height: AVATAR_CROP_CIRCLE_DIAMETER_PX };
  const renderedWidth = baseSize.width * zoom;
  const renderedHeight = baseSize.height * zoom;
  const displayName = secretaryName.trim() || "主秘书";

  return (
    <Dialog
      open={open && Boolean(imageSrc)}
      onOpenChange={(nextOpen) => {
        if (!saving) {
          onOpenChange(nextOpen);
        }
      }}
    >
      <DialogPopup className="max-w-lg" data-pmx-chief-avatar-crop-dialog="">
        <DialogHeader>
          <DialogTitle>划分主秘书圆形头像</DialogTitle>
          <DialogDescription>
            拖动图片或滚动缩放以划分圆形取景区域。保存后将同步应用于「{displayName}
            的工作区」、主秘书会话标签与 QQBOT 插件卡片（顶部状态栏仍保留底层引擎图标与运行状态）。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[auto_1fr] sm:items-center">
            {/* Interactive Circular Crop Stage */}
            <div className="flex flex-col items-center gap-2.5">
              <div
                role="application"
                tabIndex={0}
                aria-label="圆形头像取景画布：拖动平移，滚轮或加减键缩放，方向键微调"
                data-pmx-chief-avatar-stage=""
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUpOrCancel}
                onPointerCancel={handlePointerUpOrCancel}
                onWheel={handleWheel}
                onKeyDown={handleStageKeyDown}
                style={{
                  width: AVATAR_CROP_VIEWPORT_PX,
                  height: AVATAR_CROP_VIEWPORT_PX,
                  backgroundImage:
                    "repeating-conic-gradient(rgba(128,128,128,0.14) 0% 25%, transparent 0% 50%)",
                  backgroundSize: "16px 16px",
                }}
                className={`relative flex touch-none items-center justify-center overflow-hidden rounded-2xl border border-border/75 bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                  dragging ? "cursor-grabbing" : "cursor-grab"
                }`}
              >
                {imageSrc ? (
                  <img
                    ref={imgRef}
                    src={imageSrc}
                    alt="待裁切的主秘书头像"
                    draggable={false}
                    onLoad={(event) => handleImageLoad(event.currentTarget)}
                    style={{
                      width: renderedWidth,
                      height: renderedHeight,
                      maxWidth: "none",
                      transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
                    }}
                    className="pointer-events-none shrink-0 select-none"
                  />
                ) : null}

                {/* Circular Cutout Mask Overlay (never a square box) */}
                <div
                  aria-hidden="true"
                  style={{
                    width: AVATAR_CROP_CIRCLE_DIAMETER_PX,
                    height: AVATAR_CROP_CIRCLE_DIAMETER_PX,
                    boxShadow: "0 0 0 9999px rgba(8, 10, 16, 0.58)",
                  }}
                  className="pointer-events-none absolute rounded-full border-2 border-white/85 ring-1 ring-inset ring-black/25"
                >
                  <span className="absolute inset-x-6 top-1/2 h-px -translate-y-1/2 border-t border-dashed border-white/25" />
                  <span className="absolute inset-y-6 left-1/2 w-px -translate-x-1/2 border-l border-dashed border-white/25" />
                </div>

                <span className="pointer-events-none absolute bottom-2 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full bg-black/55 px-2.5 py-0.5 text-2xs font-medium text-white/90 backdrop-blur-sm">
                  <MoveIcon className="size-3" />
                  拖动调整圆形构图
                </span>
              </div>

              {/* Zoom slider controls */}
              <div
                style={{ maxWidth: AVATAR_CROP_VIEWPORT_PX }}
                className="flex w-full items-center gap-2"
              >
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving || zoom <= MIN_AVATAR_CROP_ZOOM}
                  aria-label="缩小"
                  onClick={() => applyZoom(zoom - 0.15)}
                >
                  <ZoomOutIcon className="size-3.5" />
                </Button>
                <input
                  type="range"
                  aria-label="头像缩放倍率"
                  data-pmx-chief-avatar-zoom=""
                  min={MIN_AVATAR_CROP_ZOOM}
                  max={MAX_AVATAR_CROP_ZOOM}
                  step={0.02}
                  value={zoom}
                  disabled={saving || !natural}
                  onChange={(event) => applyZoom(Number(event.target.value))}
                  className="h-1.5 flex-1 cursor-pointer accent-primary"
                />
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving || zoom >= MAX_AVATAR_CROP_ZOOM}
                  aria-label="放大"
                  onClick={() => applyZoom(zoom + 0.15)}
                >
                  <ZoomInIcon className="size-3.5" />
                </Button>
                <span className="w-9 text-right font-mono text-2xs tabular-nums text-muted-foreground">
                  {zoom.toFixed(1)}×
                </span>
              </div>
            </div>

            {/* Real-time multi-surface circular preview column */}
            <div className="flex flex-col gap-3 rounded-xl border border-border/65 bg-muted/25 p-3.5">
              <div className="text-2xs font-medium text-muted-foreground">实时圆框效果预览</div>

              {imageSrc ? (
                <>
                  {/* QQBOT Sidebar Footer Preview */}
                  <div className="flex items-center gap-2.5 rounded-lg border border-border/60 bg-background/70 px-2.5 py-2">
                    <span className="relative inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-background/60 ring-1 ring-inset ring-foreground/10">
                      <CircularCropLivePreview
                        diameter={28}
                        imageSrc={imageSrc}
                        natural={natural}
                        zoom={zoom}
                        offsetX={offset.x}
                        offsetY={offset.y}
                      />
                      <span
                        aria-hidden="true"
                        className="absolute right-0 bottom-0 size-2.5 rounded-full bg-success ring-2 ring-background"
                      />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <span>QQBOT</span>
                        <span className="rounded-full bg-foreground/8 px-1.5 py-0.5 text-3xs font-normal text-muted-foreground">
                          同步头像
                        </span>
                      </div>
                      <div className="truncate text-2xs text-muted-foreground">
                        底部插件卡片与控制台
                      </div>
                    </div>
                  </div>

                  {/* Sidebar Workspace Capsule Preview */}
                  <div className="space-y-1.5">
                    <div className="text-2xs text-muted-foreground">侧栏工作区胶囊</div>
                    <div className="flex h-7 items-center gap-2 rounded-lg border border-border/65 bg-background/75 px-2.5 text-xs">
                      <span className="relative inline-flex shrink-0 items-center justify-center">
                        <CircularCropLivePreview
                          diameter={16}
                          imageSrc={imageSrc}
                          natural={natural}
                          zoom={zoom}
                          offsetX={offset.x}
                          offsetY={offset.y}
                        />
                        <span
                          aria-hidden="true"
                          className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-primary ring-1 ring-background"
                        />
                      </span>
                      <span className="truncate font-semibold text-foreground/95">
                        {displayName}的工作区
                      </span>
                    </div>
                  </div>

                  {/* Top Workspace Tab Preview */}
                  <div className="space-y-1.5">
                    <div className="text-2xs text-muted-foreground">顶部主对话标签页</div>
                    <div className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-border/75 bg-background/85 px-2 text-xs font-medium text-foreground shadow-xs">
                      <CircularCropLivePreview
                        diameter={15}
                        imageSrc={imageSrc}
                        natural={natural}
                        zoom={zoom}
                        offsetX={offset.x}
                        offsetY={offset.y}
                      />
                      <span className="truncate">{displayName} · 持久主对话</span>
                    </div>
                  </div>
                </>
              ) : null}

              <div className="mt-1 flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={handleResetFraming}
                >
                  <RotateCcwIcon className="size-3" />
                  居中复位
                </Button>
                {onPickAnotherFile ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={saving}
                    onClick={onPickAnotherFile}
                  >
                    <ImagePlusIcon className="size-3" />
                    重新选图
                  </Button>
                ) : null}
              </div>
            </div>
          </div>

          {exportError ? (
            <div
              role="alert"
              className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
            >
              {exportError}
            </div>
          ) : null}
        </DialogPanel>

        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving || !natural}
            data-pmx-chief-avatar-confirm=""
            onClick={() => {
              void handleConfirm();
            }}
          >
            <CheckIcon className="size-3.5" />
            {saving ? "保存中…" : "应用圆形头像"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
