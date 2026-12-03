import { SPLIT_EPSILON } from "./edits";
import type { ClipListItem, SceneBoundary, TimeRange } from "./types";

/** Shortest clip-list item, so an edge can't be dragged past the other one. */
export const MIN_CLIP_S = 0.1;

/** Keep a clip-list range inside the media and at least `MIN_CLIP_S` long. */
export function clampClipRange(start: number, end: number, duration: number): TimeRange | null {
  const s = Math.max(0, Math.min(start, end));
  const e = Math.min(duration, Math.max(start, end));
  return e - s >= MIN_CLIP_S ? { start: s, end: e } : null;
}

/**
 * The audio each clip-list item exports: its range intersected with what the
 * edit keeps, so words deleted inside it stay deleted. Aligned with `items`;
 * an item whose whole range is cut comes back empty.
 */
export function getClipListParts(
  keepRanges: readonly TimeRange[],
  items: readonly ClipListItem[]
): TimeRange[][] {
  return items.map((item) => {
    const part: TimeRange[] = [];
    for (const keep of keepRanges) {
      const start = Math.max(keep.start, item.start);
      const end = Math.min(keep.end, item.end);
      if (end - start > SPLIT_EPSILON) part.push({ start, end });
    }
    return part;
  });
}

/**
 * `interview-cut-01-Speaker 2.m4a`: numbered like parts, with the item's
 * label made safe for a file name (dropped when nothing usable is left).
 */
export function clipFileName(
  baseName: string,
  index: number,
  count: number,
  label: string,
  ext: string
): string {
  const width = Math.max(2, String(count).length);
  const safe = label
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 60)
    .trim();
  const number = String(index + 1).padStart(width, "0");
  return `${baseName}-cut-${number}${safe ? `-${safe}` : ""}.${ext}`;
}

/**
 * Divide the edit into parts at its split markers, for exporting each part as
 * its own file. A part is everything kept between two neighbouring splits
 * (cuts inside it still apply), so `keepRanges` of the whole edit come back
 * grouped per part, in order. Splits inside a cut, or that leave a part with
 * nothing kept, don't make an empty file.
 */
export function getExportParts(
  keepRanges: readonly TimeRange[],
  boundaries: readonly SceneBoundary[]
): TimeRange[][] {
  const splits = [...new Set(boundaries.map((b) => b.time))].sort((a, b) => a - b);
  const edges = [-Infinity, ...splits, Infinity];
  const parts: TimeRange[][] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const from = edges[i];
    const to = edges[i + 1];
    const part: TimeRange[] = [];
    for (const keep of keepRanges) {
      const start = Math.max(keep.start, from);
      const end = Math.min(keep.end, to);
      if (end - start > SPLIT_EPSILON) part.push({ start, end });
    }
    if (part.length > 0) parts.push(part);
  }
  return parts;
}

/** Total kept seconds in one part. */
export function partDuration(part: readonly TimeRange[]): number {
  return part.reduce((sum, r) => sum + (r.end - r.start), 0);
}

/**
 * `interview-part-01.m4a`: numbered from 1, zero-padded so the files sort in
 * order (at least two digits, more for 100+ parts).
 */
export function partFileName(baseName: string, index: number, count: number, ext: string): string {
  const width = Math.max(2, String(count).length);
  return `${baseName}-part-${String(index + 1).padStart(width, "0")}.${ext}`;
}
