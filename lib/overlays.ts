/**
 * Pure geometry and timing helpers for image overlays.
 *
 * Overlays live in original-media time (like words) and store their box in
 * normalized frame coordinates (0..1), so they survive preview scaling and
 * exports at any resolution.
 */
import { isWordCutOut } from "./edits";
import type { ImageOverlay, TimeRange, Word } from "./types";

/** Smallest overlay edge as a fraction of the frame. */
export const MIN_OVERLAY_SIZE = 0.04;
/** Default overlay width as a fraction of the frame. */
export const DEFAULT_OVERLAY_WIDTH = 0.3;
/** Largest default/refit overlay dimension as a fraction of the frame. */
export const MAX_OVERLAY_FRAME = 0.9;
/** Shortest overlay timing span (seconds) when trimmed on the timeline. */
export const MIN_OVERLAY_DURATION = 0.05;

export interface OverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OverlayCorner = "nw" | "ne" | "sw" | "se";

/** Width / height of the video frame, falling back to 16:9 when unknown. */
export function frameAspect(width: number, height: number): number {
  return width > 0 && height > 0 ? width / height : 16 / 9;
}

/**
 * The time range covered by the selected words that are still in the edit.
 * Cut-out (deleted / trimmed) words are ignored, and selections spanning
 * multiple words or speaker turns span from the first kept word's start to the
 * last kept word's end. Returns null when nothing kept is selected.
 */
export function selectionTimeRange(
  words: Word[],
  wordIds: number[],
  cuts: TimeRange[],
  duration: number
): TimeRange | null {
  if (wordIds.length === 0 || duration <= 0) return null;
  const ids = new Set(wordIds);
  let start = Infinity;
  let end = -Infinity;
  for (const word of words) {
    if (!ids.has(word.id) || isWordCutOut(word, cuts)) continue;
    start = Math.min(start, word.start);
    end = Math.max(end, word.end);
  }
  if (!isFinite(start) || !isFinite(end)) return null;
  start = Math.max(0, start);
  end = Math.min(duration, end);
  if (end - start <= 1e-3) return null;
  return { start, end };
}

/** Whether an overlay is visible at `time` (original media seconds). */
export function overlayIsActiveAt(
  overlay: Pick<ImageOverlay, "start" | "end">,
  time: number
): boolean {
  return time >= overlay.start && time < overlay.end;
}

/** Overlays visible at `time`, in draw order. */
export function activeOverlaysAt<T extends Pick<ImageOverlay, "start" | "end">>(
  overlays: T[],
  time: number
): T[] {
  return overlays.filter((overlay) => overlayIsActiveAt(overlay, time));
}

/** Whether any part of [start, end) survives in the edited (kept) timeline. */
export function overlayIntersectsRange(
  overlay: Pick<ImageOverlay, "start" | "end">,
  keepRanges: TimeRange[]
): boolean {
  return keepRanges.some(
    (keep) =>
      Math.min(overlay.end, keep.end) - Math.max(overlay.start, keep.start) > 1e-4
  );
}

/**
 * Drop overlays whose image asset is gone. Undo/redo and saved projects can
 * outlive a library image; such overlays must never come back without a
 * picture to draw.
 */
export function pruneOrphanOverlays(
  overlays: ImageOverlay[],
  assetIds: Iterable<number>
): ImageOverlay[] {
  const ids = new Set(assetIds);
  let changed = false;
  const kept = overlays.filter((overlay) => {
    if (ids.has(overlay.assetId)) return true;
    changed = true;
    return false;
  });
  return changed ? kept : overlays;
}

/**
 * Normalized height that keeps the image's pixel aspect ratio when its
 * normalized width is `width`.
 */
export function overlayHeightForWidth(
  width: number,
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number
): number {
  if (imageWidth <= 0 || imageHeight <= 0) return width;
  return width * frameAspect(frameWidth, frameHeight) * (imageHeight / imageWidth);
}

/** Default centered box for an image, scaled to fit comfortably in the frame. */
export function fitOverlayBox(
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number
): OverlayBox {
  let ratio = overlayHeightForWidth(1, imageWidth, imageHeight, frameWidth, frameHeight);
  if (!isFinite(ratio) || ratio <= 0) ratio = 1;
  let width = DEFAULT_OVERLAY_WIDTH;
  let height = width * ratio;
  if (height > MAX_OVERLAY_FRAME) {
    height = MAX_OVERLAY_FRAME;
    width = height / ratio;
  }
  if (width > MAX_OVERLAY_FRAME) {
    width = MAX_OVERLAY_FRAME;
    height = width * ratio;
  }
  return { x: (1 - width) / 2, y: (1 - height) / 2, width, height };
}

function clampAxis(position: number, size: number): number {
  if (size >= 1) return Math.min(0, Math.max(1 - size, position));
  return Math.max(0, Math.min(1 - size, position));
}

/** Keep a box's position inside the frame (or covering it when oversized). */
export function clampOverlayPosition(
  x: number,
  y: number,
  width: number,
  height: number
): { x: number; y: number } {
  return { x: clampAxis(x, width), y: clampAxis(y, height) };
}

/** Clamp a box to sane normalized bounds. */
export function clampOverlayBox(box: OverlayBox): OverlayBox {
  const width = Math.max(MIN_OVERLAY_SIZE, Math.min(10, box.width));
  const height = Math.max(MIN_OVERLAY_SIZE, Math.min(10, box.height));
  const pos = clampOverlayPosition(box.x, box.y, width, height);
  return { x: pos.x, y: pos.y, width, height };
}

/**
 * Resize a box by dragging one corner, keeping the image's pixel aspect ratio.
 * `aspectNorm` is the normalized height/width ratio for that image in this
 * frame (see {@link overlayHeightForWidth} with width 1). The opposite corner
 * stays pinned and the box stays inside the frame.
 */
export function resizeOverlayBox(
  start: OverlayBox,
  corner: OverlayCorner,
  dx: number,
  dy: number,
  aspectNorm: number
): OverlayBox {
  const ratio =
    aspectNorm > 0 && isFinite(aspectNorm)
      ? aspectNorm
      : start.height / Math.max(start.width, 1e-4);
  const east = corner === "ne" || corner === "se";
  const south = corner === "se" || corner === "sw";
  const anchorX = east ? start.x : start.x + start.width;
  const anchorY = south ? start.y : start.y + start.height;

  const widthFromX = east ? start.width + dx : start.width - dx;
  const widthFromY = (start.height + (south ? dy : -dy)) / ratio;
  const proposed =
    Math.abs(widthFromX - start.width) >= Math.abs(widthFromY - start.width)
      ? widthFromX
      : widthFromY;

  const maxWidthX = east ? 1 - anchorX : anchorX;
  const maxHeightEdge = south ? 1 - anchorY : anchorY;
  const maxWidth = Math.max(
    MIN_OVERLAY_SIZE,
    Math.min(maxWidthX, maxHeightEdge / ratio)
  );
  const minWidth = Math.min(MIN_OVERLAY_SIZE, maxWidth);
  const width = Math.max(minWidth, Math.min(maxWidth, proposed));
  const height = width * ratio;
  return {
    x: east ? anchorX : anchorX - width,
    y: south ? anchorY : anchorY - height,
    width,
    height,
  };
}

/**
 * Refit a box when its image is replaced: keep the box's center and width,
 * adjust the height to the new image's aspect ratio, then clamp into frame.
 */
export function reboxForAsset(
  box: OverlayBox,
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number
): OverlayBox {
  const ratio = overlayHeightForWidth(1, imageWidth, imageHeight, frameWidth, frameHeight);
  if (!isFinite(ratio) || ratio <= 0) return box;
  let width = box.width;
  let height = width * ratio;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  if (height > MAX_OVERLAY_FRAME) {
    height = MAX_OVERLAY_FRAME;
    width = height / ratio;
  }
  if (width > MAX_OVERLAY_FRAME) {
    width = MAX_OVERLAY_FRAME;
    height = width * ratio;
  }
  const pos = clampOverlayPosition(cx - width / 2, cy - height / 2, width, height);
  return { x: pos.x, y: pos.y, width, height };
}
