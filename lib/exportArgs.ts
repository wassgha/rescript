/**
 * ffmpeg argument building shared by both media engines: ffmpeg.wasm in the
 * renderer (`lib/ffmpeg.ts`) and the bundled native binary the desktop app runs
 * from its main process (`electron/media.ts`).
 *
 * Kept free of imports (not even ./types, which pulls in browser-only modules)
 * so the Electron bundle can compile it unchanged — the main process builds its
 * own argv from a validated request rather than running whatever the renderer
 * sends.
 */

/** Same shape as `TimeRange` in ./types: [start, end) in original media seconds. */
export interface TimeRange {
  start: number;
  end: number;
}

/** Container / codec presets for video export. */
export type VideoExportFormat = "mp4" | "webm";

/**
 * Target size, as the length of the frame's short side — so "1080" is
 * 1920×1080 for landscape and 1080×1920 for a vertical phone video.
 * `"original"` keeps the source resolution. Never upscales.
 */
export type VideoExportResolution = "original" | "720" | "1080" | "2160";

/** Container / codec presets for audio-only export. */
export type AudioExportFormat = "m4a" | "mp3" | "wav";

export interface VideoExportOptions {
  /** When false, render a silent video (source has no audio track). */
  withAudio?: boolean;
  format?: VideoExportFormat;
  resolution?: VideoExportResolution;
}

export interface AudioExportOptions {
  format?: AudioExportFormat;
}

/** H.264 encoders an MP4 export can use. */
export type H264Encoder = "libx264" | "h264_videotoolbox";

/** Engine-specific encoder tuning. */
export interface EncoderTuning {
  /**
   * libx264 preset. The wasm core is single-threaded and memory-bound, so it
   * keeps `ultrafast`; a native encoder can afford a smaller file.
   */
  x264Preset?: "ultrafast" | "superfast" | "veryfast" | "faster" | "fast" | "medium";
  /**
   * MP4 video encoder. `h264_videotoolbox` is the Mac's hardware encoder: as
   * fast as libx264 on an 8-core M1 Pro, 1.5–2.2× faster on 4-core machines,
   * and it leaves the CPU free. Only the desktop app's native engine uses it.
   */
  h264Encoder?: H264Encoder;
}

/**
 * VideoToolbox constant-quality level matched to libx264 `-crf 22`: on a
 * 16 Mb/s 1080p source both land at ~32 MB / 30 s with SSIM 0.982. Constant
 * quality needs Apple Silicon; Intel Macs fail the probe and use libx264.
 */
export const VIDEOTOOLBOX_QUALITY = 65;

/** An image overlay to burn into a video export; times are original-media seconds. */
export interface ExportImageOverlay {
  start: number;
  end: number;
  /** Normalized frame-space box (0..1). */
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One overlay image input for a video export, in filtergraph input order. */
export interface ExportOverlayInput {
  overlay: ExportImageOverlay;
  /** File extension with dot (".png", ".jpg", ".jpeg", ".webp", ".gif"). */
  ext: string;
  data: Uint8Array;
}

/** Overlay burn-in inputs for a video export. */
export interface VideoOverlayExport {
  overlays: ExportImageOverlay[];
  /** Source video pixel dimensions, used to scale and place overlays. */
  frameWidth: number;
  frameHeight: number;
}

/** Everything about an export except where its input and output live. */
export interface ExportPlan {
  /** `-filter_complex` graph. */
  filter: string;
  /** `-map` / `-an` arguments selecting the graph's outputs. */
  streamArgs: string[];
  codecArgs: string[];
  /** Output file extension, without the dot. */
  ext: string;
  mime: string;
}

export const VIDEO_FORMATS: readonly VideoExportFormat[] = ["mp4", "webm"];
export const VIDEO_RESOLUTIONS: readonly VideoExportResolution[] = [
  "original",
  "720",
  "1080",
  "2160",
];
export const AUDIO_FORMATS: readonly AudioExportFormat[] = ["m4a", "mp3", "wav"];

/** Image extensions the export pipeline can decode on both engines. */
const OVERLAY_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif"] as const;

/** Limits for overlay data crossing the renderer → main process boundary. */
export const MAX_EXPORT_OVERLAYS = 32;
export const MAX_OVERLAY_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_OVERLAY_TOTAL_BYTES = 100 * 1024 * 1024;

const SHORT_SIDE: Record<Exclude<VideoExportResolution, "original">, number> = {
  "720": 720,
  "1080": 1080,
  "2160": 2160,
};

/** Matches the stream line ffmpeg logs for an input audio track. */
export const AUDIO_STREAM_RE = /Stream #\d+:\d+.*: Audio:/;

export interface FrameRate {
  num: number;
  den: number;
}

/** Matches the stream line ffmpeg logs for an input video track (not cover art). */
const VIDEO_STREAM_RE = /Stream #\d+:\d+.*: Video:/;

/** NTSC rates ffmpeg prints rounded to two decimals. */
const NTSC_BASES = [24, 30, 48, 60, 120, 240];

function rateFromPrinted(value: string): FrameRate | null {
  const kilo = value.endsWith("k");
  const n = Number(kilo ? value.slice(0, -1) : value) * (kilo ? 1000 : 1);
  if (!Number.isFinite(n) || n <= 0) return null;
  for (const base of NTSC_BASES) {
    if (Math.abs(n - (base * 1000) / 1001) < 0.006) return { num: base * 1000, den: 1001 };
  }
  if (Number.isInteger(n)) return { num: n, den: 1 };
  return { num: Math.round(n * 100), den: 100 };
}

/**
 * Frame rate from an ffmpeg input stream line. Prefers `tbr` (the stream's
 * nominal rate, which Blender also uses) over the average `fps`, which drifts
 * for variable-frame-rate phone video.
 */
export function parseVideoFrameRate(line: string): FrameRate | null {
  if (!VIDEO_STREAM_RE.test(line) || line.includes("attached pic")) return null;
  const tbr = line.match(/, ([\d.]+k?) tbr\b/);
  const fps = line.match(/, ([\d.]+k?) fps\b/);
  return rateFromPrinted((tbr ?? fps)?.[1] ?? "");
}

/**
 * Scale filter that brings the frame's short side down to the target, keeping
 * the aspect ratio and even dimensions (required by libx264 / libvpx). Sources
 * already at or below the target pass through unscaled.
 *
 * Capping the short side rather than the height is what keeps "1080p" of a
 * vertical 2160×3840 phone video at 1080×1920 instead of 608×1080. Plain
 * arithmetic (no `-2` sentinels inside expressions), so the wasm core's
 * ffmpeg 5.1 evaluates it exactly like the native 6.x–7.x builds.
 */
export function scaleFilter(resolution: VideoExportResolution): string | null {
  if (resolution === "original") return null;
  const k = `min(1,${SHORT_SIDE[resolution]}/min(iw,ih))`;
  return `scale=w='trunc(iw*${k}/2)*2':h='trunc(ih*${k}/2)*2'`;
}

/**
 * Resolution an export starts at: 1080p for anything larger, the source size
 * otherwise. Most exports end up on screens and social feeds where 4K buys
 * nothing, and rendering 4K is 4× the pixels — about 3.7× slower in practice.
 * Unknown dimensions (0×0) default to 1080p, which never upscales anyway.
 */
export function defaultExportResolution(
  width: number,
  height: number
): VideoExportResolution {
  const shortSide = Math.min(width, height);
  return shortSide > 0 && shortSide <= SHORT_SIDE["1080"] ? "original" : "1080";
}

/**
 * Output pixel dimensions for a source size and resolution option, matching
 * the scale filter's `trunc(iw*k/2)*2` rounding. Null for invalid input.
 */
export function exportFrameSize(
  width: number,
  height: number,
  resolution: VideoExportResolution
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  if (resolution === "original") {
    return { width: Math.round(width), height: Math.round(height) };
  }
  const k = Math.min(1, SHORT_SIDE[resolution] / Math.min(width, height));
  return {
    width: Math.max(2, Math.trunc((width * k) / 2) * 2),
    height: Math.max(2, Math.trunc((height * k) / 2) * 2),
  };
}

/**
 * Map an overlay's original-media [start, end) onto the edited timeline: the
 * union of its intersections with each keep range, shifted past removed media.
 */
export function overlayOutputRanges(
  overlay: Pick<ExportImageOverlay, "start" | "end">,
  keepRanges: TimeRange[]
): TimeRange[] {
  const out: TimeRange[] = [];
  let offset = 0;
  for (const keep of keepRanges) {
    const start = Math.max(overlay.start, keep.start);
    const end = Math.min(overlay.end, keep.end);
    if (end - start > 1e-4) {
      out.push({
        start: offset + (start - keep.start),
        end: offset + (end - keep.start),
      });
    }
    offset += Math.max(0, keep.end - keep.start);
  }
  return out;
}

function overlayEnableExpression(ranges: TimeRange[]): string {
  return ranges
    .map((r) => `gte(t,${r.start.toFixed(3)})*lt(t,${r.end.toFixed(3)})`)
    .join("+");
}

/**
 * Keep only `keepRanges` of the original media and concatenate them.
 * Re-encodes so cuts land exactly on word boundaries rather than keyframes.
 * `withAudio: false` renders a silent source, whose missing [0:a] would
 * otherwise fail the whole filtergraph.
 *
 * `overlayExport` burns image overlays onto the final video: each overlay is
 * supplied as an extra input (`[1:v]`, `[2:v]`, …) in the same order.
 */
export function buildVideoExport(
  keepRanges: TimeRange[],
  { withAudio = true, format = "mp4", resolution = "original" }: VideoExportOptions = {},
  { x264Preset = "ultrafast", h264Encoder = "libx264" }: EncoderTuning = {},
  overlayExport?: VideoOverlayExport
): ExportPlan {
  const scale = scaleFilter(resolution);
  const parts: string[] = [];
  const labels: string[] = [];
  keepRanges.forEach((r, i) => {
    const s = r.start.toFixed(3);
    const e = r.end.toFixed(3);
    parts.push(`[0:v]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${i}]`);
    labels.push(`[v${i}]`);
    if (withAudio) {
      parts.push(`[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[a${i}]`);
      labels[labels.length - 1] += `[a${i}]`;
    }
  });
  let filter =
    parts.join(";") +
    `;${labels.join("")}concat=n=${keepRanges.length}:v=1:a=${
      withAudio ? 1 : 0
    }[outv]${withAudio ? "[outa]" : ""}`;
  let videoMap = scale ? "[vout]" : "[outv]";
  if (scale) {
    filter += `;[outv]${scale}[vout]`;
  }

  if (overlayExport && overlayExport.overlays.length > 0) {
    const frame = exportFrameSize(
      overlayExport.frameWidth,
      overlayExport.frameHeight,
      resolution
    );
    if (frame) {
      overlayExport.overlays.forEach((overlay, i) => {
        const ranges = overlayOutputRanges(overlay, keepRanges);
        if (ranges.length === 0) return;
        const w = Math.max(1, Math.round(frame.width * overlay.width));
        const h = Math.max(1, Math.round(frame.height * overlay.height));
        const x = Math.round(frame.width * overlay.x);
        const y = Math.round(frame.height * overlay.y);
        filter +=
          `;[${i + 1}:v]format=rgba,scale=${w}:${h}[ovs${i}]` +
          `;${videoMap}[ovs${i}]overlay=x=${x}:y=${y}:enable='${overlayEnableExpression(ranges)}'[vov${i}]`;
        videoMap = `[vov${i}]`;
      });
    }
  }

  // yuv420p: a 10-bit or 4:2:2 source (HEVC from a phone, ProRes) otherwise
  // carries its pixel format through, and High10 / 4:2:2 H.264 or VP9 profile 2
  // doesn't play in QuickTime or most browsers.
  const codecArgs =
    format === "webm"
      ? [
          "-c:v", "libvpx-vp9",
          "-crf", "35",
          "-b:v", "0",
          "-row-mt", "1",
          "-cpu-used", "8",
          "-pix_fmt", "yuv420p",
          ...(withAudio ? ["-c:a", "libopus", "-b:a", "128k"] : []),
        ]
      : [
          ...(h264Encoder === "h264_videotoolbox"
            ? ["-c:v", "h264_videotoolbox", "-q:v", String(VIDEOTOOLBOX_QUALITY)]
            : ["-c:v", "libx264", "-preset", x264Preset, "-crf", "22"]),
          "-pix_fmt", "yuv420p",
          ...(withAudio ? ["-c:a", "aac", "-b:a", "192k"] : []),
          "-movflags", "+faststart",
        ];

  return {
    filter,
    streamArgs: ["-map", videoMap, ...(withAudio ? ["-map", "[outa]"] : ["-an"])],
    codecArgs,
    ext: format === "webm" ? "webm" : "mp4",
    mime: format === "webm" ? "video/webm" : "video/mp4",
  };
}

/**
 * Keep only `keepRanges` of the audio track and concatenate them. Works for
 * both audio projects and the audio track of a video file.
 */
export function buildAudioExport(
  keepRanges: TimeRange[],
  { format = "m4a" }: AudioExportOptions = {}
): ExportPlan {
  const parts: string[] = [];
  const labels: string[] = [];
  keepRanges.forEach((r, i) => {
    const s = r.start.toFixed(3);
    const e = r.end.toFixed(3);
    parts.push(`[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[a${i}]`);
    labels.push(`[a${i}]`);
  });
  const filter =
    parts.join(";") +
    `;${labels.join("")}concat=n=${keepRanges.length}:v=0:a=1[outa]`;

  const codecArgs =
    format === "mp3"
      ? ["-c:a", "libmp3lame", "-b:a", "192k"]
      : format === "wav"
        ? ["-c:a", "pcm_s16le"]
        : ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"];

  return {
    filter,
    streamArgs: ["-map", "[outa]"],
    codecArgs,
    ext: format,
    mime:
      format === "mp3" ? "audio/mpeg" : format === "wav" ? "audio/wav" : "audio/mp4",
  };
}

/** Mono 16 kHz float PCM — what Whisper expects and the waveform is drawn from. */
export function extractAudioArgs(input: string, out: string): string[] {
  return ["-i", input, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-y", out];
}

/** A media export the desktop main process is asked to render. */
export type ExportRequest =
  | {
      kind: "video";
      keepRanges: TimeRange[];
      editedDuration: number;
      options: Required<VideoExportOptions>;
      /** Image overlays to burn in, one extra input each (in this order). */
      overlays?: ExportOverlayInput[];
      /** Source video pixel dimensions for overlay placement. */
      frameWidth?: number;
      frameHeight?: number;
    }
  | {
      kind: "audio";
      keepRanges: TimeRange[];
      editedDuration: number;
      options: Required<AudioExportOptions>;
    };

/**
 * More ranges than anyone produces by hand, and still far below what the
 * filtergraph (one trim branch per range) can be asked to parse.
 */
export const MAX_EXPORT_RANGES = 20_000;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isUint8Array(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (typeof value === "object" &&
      value !== null &&
      Object.prototype.toString.call(value) === "[object Uint8Array]")
  );
}

function parseExportImageOverlay(value: unknown): ExportImageOverlay | null {
  if (!value || typeof value !== "object") return null;
  const { start, end, x, y, width, height } = value as Record<string, unknown>;
  if (!isFiniteNonNegative(start) || !isFiniteNonNegative(end) || end <= start) return null;
  if (!isFiniteNonNegative(x) || !isFiniteNonNegative(y)) return null;
  if (x > 1 || y > 1) return null;
  if (!isFiniteNonNegative(width) || !isFiniteNonNegative(height)) return null;
  if (width <= 0 || height <= 0 || width > 1 || height > 1) return null;
  if (x + width > 1.0001 || y + height > 1.0001) return null;
  return { start, end, x, y, width, height };
}

/**
 * Validate an export request that crossed a process boundary. Returns null for
 * anything malformed, so the main process never builds a filtergraph out of
 * values it hasn't checked.
 */
export function parseExportRequest(value: unknown): ExportRequest | null {
  if (!value || typeof value !== "object") return null;
  const { kind, keepRanges, editedDuration, options } = value as Record<
    string,
    unknown
  >;
  if (kind !== "video" && kind !== "audio") return null;
  if (!isFiniteNonNegative(editedDuration)) return null;
  if (!Array.isArray(keepRanges)) return null;
  if (keepRanges.length === 0 || keepRanges.length > MAX_EXPORT_RANGES) return null;
  const ranges: TimeRange[] = [];
  let previousEnd = 0;
  for (const range of keepRanges) {
    if (!range || typeof range !== "object") return null;
    const { start, end } = range as Record<string, unknown>;
    if (!isFiniteNonNegative(start) || !isFiniteNonNegative(end)) return null;
    if (end <= start || start < previousEnd) return null;
    previousEnd = end;
    ranges.push({ start, end });
  }
  if (!options || typeof options !== "object") return null;
  const opts = options as Record<string, unknown>;
  if (kind === "video") {
    const { withAudio, format, resolution } = opts;
    if (typeof withAudio !== "boolean") return null;
    if (!VIDEO_FORMATS.includes(format as VideoExportFormat)) return null;
    if (!VIDEO_RESOLUTIONS.includes(resolution as VideoExportResolution)) return null;
    const base: ExportRequest = {
      kind,
      keepRanges: ranges,
      editedDuration,
      options: {
        withAudio,
        format: format as VideoExportFormat,
        resolution: resolution as VideoExportResolution,
      },
    };
    const raw = value as Record<string, unknown>;
    if (raw.overlays === undefined || raw.overlays === null) return base;
    if (!Array.isArray(raw.overlays)) return null;
    if (raw.overlays.length === 0) return base;
    if (raw.overlays.length > MAX_EXPORT_OVERLAYS) return null;
    const { frameWidth, frameHeight } = raw;
    if (
      typeof frameWidth !== "number" ||
      !Number.isInteger(frameWidth) ||
      frameWidth <= 0 ||
      frameWidth > 16384 ||
      typeof frameHeight !== "number" ||
      !Number.isInteger(frameHeight) ||
      frameHeight <= 0 ||
      frameHeight > 16384
    ) {
      return null;
    }
    let totalBytes = 0;
    const overlays: ExportOverlayInput[] = [];
    for (const entry of raw.overlays) {
      if (!entry || typeof entry !== "object") return null;
      const candidate = entry as Record<string, unknown>;
      const ext = candidate.ext;
      if (
        typeof ext !== "string" ||
        !(OVERLAY_EXTENSIONS as readonly string[]).includes(ext)
      ) {
        return null;
      }
      const data = candidate.data;
      if (
        !isUint8Array(data) ||
        data.byteLength === 0 ||
        data.byteLength > MAX_OVERLAY_INPUT_BYTES
      ) {
        return null;
      }
      totalBytes += data.byteLength;
      if (totalBytes > MAX_OVERLAY_TOTAL_BYTES) return null;
      const overlay = parseExportImageOverlay(candidate.overlay);
      if (!overlay) return null;
      overlays.push({ overlay, ext, data });
    }
    return { ...base, overlays, frameWidth, frameHeight };
  }
  if (!AUDIO_FORMATS.includes(opts.format as AudioExportFormat)) return null;
  return {
    kind,
    keepRanges: ranges,
    editedDuration,
    options: { format: opts.format as AudioExportFormat },
  };
}

/**
 * Incremental parser for `-progress pipe:1` output: `key=value` lines, one
 * block per update, each closed by `progress=continue` (or `progress=end` once
 * the encode is done). Calls `onTime` with the output timestamp in seconds.
 *
 * `out_time_us` reads `N/A` before the first frame and can be negative while
 * the muxer settles its start time; both are ignored rather than reported as 0.
 */
export function createProgressParser(
  onTime: (seconds: number) => void,
  onEnd?: () => void
): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (key === "out_time_us" || key === "out_time_ms") {
        // Despite the name, out_time_ms is also microseconds (an old ffmpeg
        // bug kept for compatibility); prefer _us but accept either.
        const us = Number(value);
        if (Number.isFinite(us) && us >= 0) onTime(us / 1e6);
      } else if (key === "progress" && value === "end") {
        onEnd?.();
      }
    }
  };
}

/** Progress ratio for an output timestamp, clamped to [0, 1]. */
export function progressRatio(seconds: number, editedDuration: number): number {
  return Math.max(0, Math.min(1, seconds / Math.max(0.001, editedDuration)));
}
