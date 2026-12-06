/* oxlint-disable prismux/no-untranslated-copy -- Prismux Chief Secretary avatar validation messages (Chinese-only settings surface) */
export const AVATAR_CROP_VIEWPORT_PX = 264;
export const AVATAR_CROP_CIRCLE_DIAMETER_PX = 216;
export const AVATAR_EXPORT_SIZE_PX = 256;
export const MIN_AVATAR_CROP_ZOOM = 1;
export const MAX_AVATAR_CROP_ZOOM = 3.5;
export const MAX_AVATAR_UPLOAD_FILE_BYTES = 12 * 1024 * 1024;

export interface AvatarCropTransform {
  readonly zoom: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

export interface AvatarImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface AvatarSourceCropRect {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

const ALLOWED_AVATAR_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

const ALLOWED_AVATAR_EXTENSIONS = /\.(?:png|jpe?g|webp|gif)$/i;

export function validateAvatarImageFile(file: {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const mime = file.type.trim().toLowerCase();
  const hasAllowedMime = mime.length > 0 && ALLOWED_AVATAR_MIME_TYPES.has(mime);
  const hasAllowedExt = ALLOWED_AVATAR_EXTENSIONS.test(file.name.trim());
  if (!hasAllowedMime && !hasAllowedExt) {
    return {
      ok: false,
      message: "仅支持导入 PNG、JPG、WebP 或 GIF 图片作为秘书头像。",
    };
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      message: "所选图片文件为空，请重新选择有效图片。",
    };
  }
  if (file.size > MAX_AVATAR_UPLOAD_FILE_BYTES) {
    return {
      ok: false,
      message: "原始图片体积超过 12 MB，请先选择更小的图片。",
    };
  }
  return { ok: true };
}

export function clampAvatarCropZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_AVATAR_CROP_ZOOM;
  return Math.max(MIN_AVATAR_CROP_ZOOM, Math.min(MAX_AVATAR_CROP_ZOOM, zoom));
}

/**
 * Computes the rendered image width/height at zoom = 1 such that the shorter side
 * exactly fills the circular crop frame diameter.
 */
export function computeBaseCoverSize(
  natural: AvatarImageDimensions,
  circleDiameter: number = AVATAR_CROP_CIRCLE_DIAMETER_PX,
): { readonly width: number; readonly height: number } {
  const safeW = Math.max(1, natural.width);
  const safeH = Math.max(1, natural.height);
  const safeDiameter = Math.max(1, circleDiameter);
  const scale = safeDiameter / Math.min(safeW, safeH);
  return {
    width: safeW * scale,
    height: safeH * scale,
  };
}

/**
 * Clamps pan offsets (in viewport pixels relative to center) so the circular crop
 * frame is always 100% covered by the image with zero empty borders.
 */
export function clampAvatarCropOffset(input: {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly zoom: number;
  readonly natural: AvatarImageDimensions;
  readonly circleDiameter?: number;
}): { readonly offsetX: number; readonly offsetY: number } {
  const circleDiameter = input.circleDiameter ?? AVATAR_CROP_CIRCLE_DIAMETER_PX;
  const zoom = clampAvatarCropZoom(input.zoom);
  const base = computeBaseCoverSize(input.natural, circleDiameter);
  const renderedW = base.width * zoom;
  const renderedH = base.height * zoom;
  const maxOffsetX = Math.max(0, (renderedW - circleDiameter) / 2);
  const maxOffsetY = Math.max(0, (renderedH - circleDiameter) / 2);

  const safeX = Number.isFinite(input.offsetX) ? input.offsetX : 0;
  const safeY = Number.isFinite(input.offsetY) ? input.offsetY : 0;

  const clampedX = Math.max(-maxOffsetX, Math.min(maxOffsetX, safeX));
  const clampedY = Math.max(-maxOffsetY, Math.min(maxOffsetY, safeY));

  return {
    offsetX: clampedX === 0 ? 0 : clampedX,
    offsetY: clampedY === 0 ? 0 : clampedY,
  };
}

/**
 * Maps the current circular crop frame back to exact source-image pixel coordinates
 * suitable for `ctx.drawImage(img, sx, sy, sw, sh, 0, 0, exportSize, exportSize)`.
 */
export function computeAvatarSourceCropRect(input: {
  readonly natural: AvatarImageDimensions;
  readonly transform: AvatarCropTransform;
  readonly circleDiameter?: number;
}): AvatarSourceCropRect {
  const circleDiameter = input.circleDiameter ?? AVATAR_CROP_CIRCLE_DIAMETER_PX;
  const zoom = clampAvatarCropZoom(input.transform.zoom);
  const clamped = clampAvatarCropOffset({
    offsetX: input.transform.offsetX,
    offsetY: input.transform.offsetY,
    zoom,
    natural: input.natural,
    circleDiameter,
  });
  const base = computeBaseCoverSize(input.natural, circleDiameter);
  const renderedW = base.width * zoom;
  const renderedH = base.height * zoom;

  const pixelsPerDisplayX = input.natural.width / renderedW;
  const pixelsPerDisplayY = input.natural.height / renderedH;

  // Center of image in display space is at (offsetX, offsetY) relative to circle center (0, 0).
  // Therefore the circle's top-left (-D/2, -D/2) relative to the image's top-left (-renderedW/2 + offsetX, -renderedH/2 + offsetY) is:
  const cropLeftDisplay = renderedW / 2 - circleDiameter / 2 - clamped.offsetX;
  const cropTopDisplay = renderedH / 2 - circleDiameter / 2 - clamped.offsetY;

  const sw = Math.min(input.natural.width, circleDiameter * pixelsPerDisplayX);
  const sh = Math.min(input.natural.height, circleDiameter * pixelsPerDisplayY);
  const sx = Math.max(0, Math.min(input.natural.width - sw, cropLeftDisplay * pixelsPerDisplayX));
  const sy = Math.max(0, Math.min(input.natural.height - sh, cropTopDisplay * pixelsPerDisplayY));

  return { sx, sy, sw, sh };
}
