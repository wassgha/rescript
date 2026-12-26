/**
 * Unit checks for image overlays: transcript selection timing, frame geometry,
 * edited-timeline mapping, export filtergraph building, and request validation.
 * Run: npx tsx tests/overlays-test.ts
 */
import {
  activeOverlaysAt,
  clampOverlayBox,
  clampOverlayPosition,
  fitOverlayBox,
  overlayHeightForWidth,
  overlayIntersectsRange,
  overlayIsActiveAt,
  pruneOrphanOverlays,
  reboxForAsset,
  resizeOverlayBox,
  selectionTimeRange,
} from "../lib/overlays";
import {
  buildVideoExport,
  exportFrameSize,
  overlayOutputRanges,
  parseExportRequest,
} from "../lib/exportArgs";
import type { ImageOverlay, ManualCut, TimeRange, Word } from "../lib/types";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

function eq(actual: unknown, expected: unknown, msg: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}\n  expected ${e}\n  actual   ${a}`);
}

function nearly(a: number, b: number, eps = 1e-6) {
  return Math.abs(a - b) < eps;
}

function word(
  id: number,
  text: string,
  start: number,
  end: number,
  deleted = false
): Word {
  return { id, text, start, end, speaker: 0, deleted };
}

function overlay(patch: Partial<ImageOverlay> = {}): ImageOverlay {
  return {
    id: 1,
    assetId: 1,
    start: 1,
    end: 2,
    x: 0.3,
    y: 0.3,
    width: 0.3,
    height: 0.2,
    ...patch,
  };
}

// --- Transcript selection → time range (single word, phrase, multi-segment) ---
{
  const words = [
    word(1, "hello", 0, 0.5),
    word(2, "big", 0.5, 0.9),
    word(3, "world", 0.9, 1.4),
    word(4, "uh", 1.4, 1.6, true),
    word(5, "again", 1.6, 2.2),
  ];
  const cuts = [{ start: 1.4, end: 1.6 }];
  const duration = 3;

  const single = selectionTimeRange(words, [2], cuts, duration);
  assert(single !== null && nearly(single.start, 0.5) && nearly(single.end, 0.9), "single word range");

  const sentence = selectionTimeRange(words, [1, 2, 3], cuts, duration);
  assert(sentence !== null && nearly(sentence.start, 0) && nearly(sentence.end, 1.4), "sentence range");

  // Spans the deleted word: the kept words on both sides bound the range.
  const multi = selectionTimeRange(words, [3, 4, 5], cuts, duration);
  assert(multi !== null && nearly(multi.start, 0.9) && nearly(multi.end, 2.2), "multi-segment range");

  // Selection starting on a deleted word uses only kept words.
  const leadingDeleted = selectionTimeRange(words, [4, 5], cuts, duration);
  assert(leadingDeleted !== null && nearly(leadingDeleted.start, 1.6), "ignores deleted leading word");

  assert(selectionTimeRange(words, [4], cuts, duration) === null, "only deleted words → no range");
  assert(selectionTimeRange(words, [], cuts, duration) === null, "empty selection → no range");
  assert(selectionTimeRange(words, [1], cuts, 0) === null, "zero duration → no range");

  // Manual cuts hide covered words too.
  const manual: ManualCut[] = [{ id: 1, start: 1.5, end: 2.5 }];
  const manualCuts = [{ start: manual[0].start, end: manual[0].end }];
  assert(selectionTimeRange(words, [5], manualCuts, duration) === null, "trimmed word is not selectable");

  // Clamp to media duration.
  const long = [word(9, "tail", 2.8, 5)];
  const clamped = selectionTimeRange(long, [9], [], 3);
  assert(clamped !== null && nearly(clamped.start, 2.8) && nearly(clamped.end, 3), "clamps to duration");
}

// --- Active window boundaries: shown at start, hidden at end ---
{
  const o = overlay({ start: 1, end: 2 });
  assert(!overlayIsActiveAt(o, 0.9999), "hidden before start");
  assert(overlayIsActiveAt(o, 1), "shown at start");
  assert(overlayIsActiveAt(o, 1.9999), "shown before end");
  assert(!overlayIsActiveAt(o, 2), "hidden at end");
  assert(!overlayIsActiveAt(o, 2.0001), "hidden after end");
  const all = [o, overlay({ id: 2, start: 3, end: 4 })];
  eq(activeOverlaysAt(all, 1.5).map((x) => x.id), [1], "filters active overlays");
}

// --- Default box: centered, aspect ratio preserved, fits in frame ---
{
  const box = fitOverlayBox(400, 200, 1920, 1080);
  assert(nearly(box.width, 0.3), "default width");
  assert(nearly(box.height, 0.3 * (1920 / 1080) * 0.5), "aspect-preserving height");
  assert(nearly(box.x, (1 - box.width) / 2), "centered x");
  assert(nearly(box.y, (1 - box.height) / 2), "centered y");
  assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1 && box.y + box.height <= 1, "inside frame");
  const pixelAspect = (box.width * 1920) / (box.height * 1080);
  assert(nearly(pixelAspect, 2, 1e-6), "pixel aspect equals image aspect");

  const portrait = fitOverlayBox(100, 400, 1920, 1080);
  assert(portrait.height <= 0.9 + 1e-9, "tall image height capped");
  const portraitAspect = (portrait.width * 1920) / (portrait.height * 1080);
  assert(nearly(portraitAspect, 0.25, 1e-6), "portrait pixel aspect preserved");

  // Unknown frame size falls back to 16:9.
  const fallback = fitOverlayBox(100, 100, 0, 0);
  const fallbackAspect = (fallback.width * 16) / (fallback.height * 9);
  assert(nearly(fallbackAspect, 1, 1e-6), "fallback frame aspect");
}

// --- Helpers: aspect-normalized height and clamping ---
{
  assert(
    nearly(overlayHeightForWidth(0.3, 400, 200, 1920, 1080), 0.3 * (1920 / 1080) * 0.5),
    "height for width"
  );
  eq(clampOverlayPosition(-1, -1, 0.3, 0.2), { x: 0, y: 0 }, "clamp negative position");
  const hi = clampOverlayPosition(0.95, 0.95, 0.3, 0.2);
  assert(nearly(hi.x, 0.7) && nearly(hi.y, 0.8), "clamp to bottom/right edge");
  const clamped = clampOverlayBox({ x: 2, y: 2, width: 0.001, height: 99 });
  assert(clamped.width >= 0.04 && clamped.height === 10, "box size bounds");
  assert(clamped.x >= 0 && clamped.y >= 0, "box position bounds");
}

// --- Corner resizing: aspect lock, pinned opposite corner, frame bounds ---
{
  const start = { x: 0.3, y: 0.3, width: 0.3, height: 0.2 };
  const aspectNorm = 0.2 / 0.3;

  const grown = resizeOverlayBox(start, "se", 0.1, 0, aspectNorm);
  assert(nearly(grown.width, 0.4) && nearly(grown.height, (0.4 * 0.2) / 0.3), "SE grows with aspect lock");
  assert(nearly(grown.x, 0.3) && nearly(grown.y, 0.3), "SE keeps top-left pinned");

  const shrunkNw = resizeOverlayBox(start, "nw", 0.05, 0, aspectNorm);
  assert(nearly(shrunkNw.width, 0.25), "NW shrinks by drag");
  assert(nearly(shrunkNw.x + shrunkNw.width, 0.6), "NW keeps right edge pinned");
  assert(nearly(shrunkNw.y + shrunkNw.height, 0.5), "NW keeps bottom edge pinned");
  // Normalized ratio × frame aspect gives the pixel ratio for a 16:9 frame.
  const pixelRatio = (shrunkNw.width * 16) / (shrunkNw.height * 9);
  assert(nearly(pixelRatio, 16 / (9 * aspectNorm)), "resize aspect math");

  const capped = resizeOverlayBox(start, "se", 10, 0, aspectNorm);
  assert(nearly(capped.width, 0.7), "SE width capped at frame edge");
  assert(capped.x + capped.width <= 1 + 1e-9 && capped.y + capped.height <= 1 + 1e-9, "resized box inside frame");

  const tiny = resizeOverlayBox(start, "se", -10, 0, aspectNorm);
  assert(nearly(tiny.width, 0.04), "minimum overlay size enforced");
}

// --- Replacing the image keeps center/width and refits height ---
{
  const start = { x: 0.35, y: 0.4, width: 0.3, height: 0.2 };
  const refit = reboxForAsset(start, 400, 200, 1920, 1080);
  assert(nearly(refit.width, 0.3), "replace keeps width");
  assert(nearly(refit.height, 0.3 * (1920 / 1080) * 0.5), "replace refits height to new aspect");
  assert(nearly(refit.x + refit.width / 2, start.x + start.width / 2), "replace keeps center x");
  assert(nearly(refit.y + refit.height / 2, start.y + start.height / 2), "replace keeps center y");
  assert(refit.x >= 0 && refit.y >= 0 && refit.x + refit.width <= 1 && refit.y + refit.height <= 1, "refit stays in frame");
}

// --- Intersection with kept ranges ---
{
  const keeps: TimeRange[] = [
    { start: 0, end: 1 },
    { start: 2, end: 4 },
  ];
  assert(overlayIntersectsRange({ start: 0.5, end: 3 }, keeps), "overlay across kept ranges intersects");
  assert(!overlayIntersectsRange({ start: 1.1, end: 1.9 }, keeps), "overlay inside a cut does not intersect");
  assert(overlayIntersectsRange({ start: 1.5, end: 2.2 }, keeps), "overlay partially kept intersects");
}

// --- Mapping overlay timing onto the edited timeline ---
{
  const keeps: TimeRange[] = [
    { start: 0, end: 1 },
    { start: 2, end: 4 },
  ];
  eq(
    overlayOutputRanges({ start: 0.5, end: 3 }, keeps),
    [
      { start: 0.5, end: 1 },
      { start: 1, end: 2 },
    ],
    "split overlay across kept ranges"
  );
  eq(overlayOutputRanges({ start: 1.1, end: 1.9 }, keeps), [], "overlay in cut maps to nothing");
  eq(
    overlayOutputRanges({ start: 0, end: 5 }, keeps),
    [
      { start: 0, end: 1 },
      { start: 1, end: 3 },
    ],
    "overlay clamped to kept media"
  );
}

// --- Output frame dimensions match the scale filter ---
{
  eq(exportFrameSize(3840, 2160, "1080"), { width: 1920, height: 1080 }, "4K → 1080p");
  eq(exportFrameSize(3840, 2160, "720"), { width: 1280, height: 720 }, "4K → 720p");
  eq(exportFrameSize(1920, 1080, "original"), { width: 1920, height: 1080 }, "original keeps size");
  eq(exportFrameSize(0, 1080, "original"), null, "invalid size returns null");
  eq(exportFrameSize(2160, 3840, "1080"), { width: 1080, height: 1920 }, "vertical 4K → 1080p");
}

// --- Filtergraph burn-in: timing, geometry, scaling, trimmed overlays ---
{
  const ranges: TimeRange[] = [
    { start: 0, end: 1.5 },
    { start: 2.25, end: 4 },
  ];
  const plan = buildVideoExport(ranges, {}, {}, {
    overlays: [{ start: 0.5, end: 3, x: 0.1, y: 0.2, width: 0.3, height: 0.25 }],
    frameWidth: 1920,
    frameHeight: 1080,
  });
  assert(
    plan.filter.endsWith(
      ";[1:v]format=rgba,scale=576:270[ovs0];" +
        "[outv][ovs0]overlay=x=192:y=216:" +
        "enable='gte(t,0.500)*lt(t,1.500)+gte(t,1.500)*lt(t,2.250)'[vov0]"
    ),
    `overlay filtergraph: ${plan.filter}`
  );
  eq(plan.streamArgs, ["-map", "[vov0]", "-map", "[outa]"], "overlay maps final video label");

  // Scaled export: overlays apply after the scale filter and use its size.
  const scaled = buildVideoExport(ranges, { resolution: "720" }, {}, {
    overlays: [{ start: 0.5, end: 1, x: 0.1, y: 0.2, width: 0.3, height: 0.25 }],
    frameWidth: 1920,
    frameHeight: 1080,
  });
  assert(
    scaled.filter.endsWith(
      ";[1:v]format=rgba,scale=384:180[ovs0];" +
        "[vout][ovs0]overlay=x=128:y=144:enable='gte(t,0.500)*lt(t,1.000)'[vov0]"
    ),
    `scaled overlay filtergraph: ${scaled.filter}`
  );
  eq(scaled.streamArgs, ["-map", "[vov0]", "-map", "[outa]"], "scaled overlay maps");

  // Overlay entirely inside a cut is not drawn at all.
  const cutAway = buildVideoExport(ranges, {}, {}, {
    overlays: [{ start: 1.6, end: 2.0, x: 0.1, y: 0.2, width: 0.3, height: 0.25 }],
    frameWidth: 1920,
    frameHeight: 1080,
  });
  assert(!cutAway.filter.includes("overlay="), "fully cut overlay produces no overlay filter");
  eq(cutAway.streamArgs, ["-map", "[outv]", "-map", "[outa]"], "fully cut overlay keeps base map");

  // Invalid frame size skips overlay burn-in instead of placing at wrong pixels.
  const unknown = buildVideoExport(ranges, {}, {}, {
    overlays: [{ start: 0.5, end: 1, x: 0.1, y: 0.2, width: 0.3, height: 0.25 }],
    frameWidth: 0,
    frameHeight: 0,
  });
  eq(unknown.streamArgs, ["-map", "[outv]", "-map", "[outa]"], "unknown frame skips overlays");
}

// --- Export request validation for overlay payloads ---
{
  const keepRanges = [{ start: 0, end: 1.5 }];
  const base = {
    kind: "video",
    keepRanges,
    editedDuration: 1.5,
    options: { withAudio: true, format: "mp4", resolution: "original" },
  };
  const data = new Uint8Array([137, 80, 78, 71]);
  const overlayGeometry = { start: 0.2, end: 1.2, x: 0.1, y: 0.1, width: 0.4, height: 0.3 };
  const valid = {
    ...base,
    overlays: [{ overlay: overlayGeometry, ext: ".png", data }],
    frameWidth: 1920,
    frameHeight: 1080,
  };
  const parsed = parseExportRequest(valid);
  assert(parsed !== null && parsed.kind === "video", "valid overlay request accepted");
  if (parsed && parsed.kind === "video") {
    assert(parsed.overlays?.length === 1, "overlay entry kept");
    eq(parsed.overlays?.[0].overlay, overlayGeometry, "overlay geometry round-trips");
    eq(parsed.overlays?.[0].ext, ".png", "overlay extension round-trips");
    assert(parsed.overlays?.[0].data === data, "overlay bytes kept");
    eq([parsed.frameWidth, parsed.frameHeight], [1920, 1080], "frame dimensions round-trip");
  }

  // Requests without overlays stay byte-for-byte the same shape as before.
  eq(parseExportRequest(base), base, "no-overlay request unchanged");
  eq(parseExportRequest({ ...base, overlays: [] }), base, "empty overlays dropped");

  const bad: unknown[] = [
    { ...valid, overlays: "png" },
    { ...valid, frameWidth: 0 },
    { ...valid, frameWidth: 1920.5 },
    { ...valid, frameHeight: undefined },
    { ...valid, frameWidth: 20000 },
    { ...valid, overlays: [{ ...valid.overlays[0], ext: ".svg" }] },
    { ...valid, overlays: [{ ...valid.overlays[0], data: new Uint8Array(0) }] },
    { ...valid, overlays: [{ ...valid.overlays[0], data: "not-bytes" }] },
    { ...valid, overlays: [{ ...valid.overlays[0], overlay: { ...overlayGeometry, end: 0.2 } }] },
    { ...valid, overlays: [{ ...valid.overlays[0], overlay: { ...overlayGeometry, x: 0.8 } }] },
    { ...valid, overlays: [{ ...valid.overlays[0], overlay: { ...overlayGeometry, y: -0.1 } }] },
    { ...valid, overlays: [{ ...valid.overlays[0], overlay: { ...overlayGeometry, width: 0 } }] },
    {
      ...valid,
      overlays: Array.from({ length: 33 }, () => valid.overlays[0]),
    },
  ];
  bad.forEach((request, i) => {
    eq(parseExportRequest(request), null, `malformed overlay request #${i} rejected`);
  });
}

// --- Orphan overlay pruning (deleted library images) ---
{
  const make = (id: number, assetId = 1): ImageOverlay => ({
    id,
    assetId,
    start: 0,
    end: 1,
    x: 0.1,
    y: 0.1,
    width: 0.2,
    height: 0.2,
  });
  const list = [make(1), make(2, 2), make(3, 3)];
  eq(
    pruneOrphanOverlays(list, [1, 2]).map((o) => o.id),
    [1, 2],
    "overlays with missing assets are dropped"
  );
  assert(
    pruneOrphanOverlays(list, new Set([1, 2, 3])) === list,
    "no orphans keeps the same array"
  );
  eq(pruneOrphanOverlays([], [1]), [], "empty overlay list");
  eq(pruneOrphanOverlays(list, []), [], "no assets drops every overlay");
}

console.log("overlays-test: all passed");
