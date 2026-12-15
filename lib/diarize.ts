/**
 * Windowing, powerset overlap resolution, acoustic voice profiling, and global
 * speaker clustering for pyannote segmentation.
 *
 * pyannote-segmentation-3.0 is a *local* model: it was trained on 10 s windows
 * and emits 7 powerset classes per frame:
 *   0 = silence
 *   1, 2, 3 = single speakers S1, S2, S3
 *   4 = overlap {S1, S2}, 5 = overlap {S1, S3}, 6 = overlap {S2, S3}
 *
 * Running it over a whole recording in one pass is the largest allocation in
 * the app (see earlier windowing notes), so the audio is processed in bounded
 * overlapping 30 s windows. Within each window:
 *   1. Powerset overlap classes (4, 5, 6) are resolved onto their constituent
 *      single speaker instead of creating phantom speakers.
 *   2. An acoustic voice profile (MFCCs + pitch/spectral descriptors) is
 *      extracted per local speaker track.
 *
 * Across windows, consecutive-window overlap links continuous turns into
 * tracklets, and recording-centered cosine similarity clusters tracklets
 * globally so a speaker who returns after a long pause keeps the same identity
 * instead of spawning a new speaker ID. When the user specifies an expected
 * speaker count (1..6), clustering converges to at most that many speakers.
 */

import type { Word } from "./types";

/** User-selected speaker count: `null` means Auto, `1..6` caps speaker count. */
export type SpeakerCountPreference = null | 1 | 2 | 3 | 4 | 5 | 6;

export const SPEAKER_COUNT_OPTIONS = [null, 1, 2, 3, 4, 5, 6] as const;

const SPEAKER_COUNT_STORAGE_KEY = "rescript.speaker-count";

export function isSpeakerCountPreference(
  value: unknown
): value is SpeakerCountPreference {
  return (
    value === null ||
    value === 1 ||
    value === 2 ||
    value === 3 ||
    value === 4 ||
    value === 5 ||
    value === 6
  );
}

/** Read the stored speaker-count preference from localStorage (defaults to null / Auto). */
export function loadSpeakerCountPreference(): SpeakerCountPreference {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(SPEAKER_COUNT_STORAGE_KEY);
    if (!raw || raw === "auto") return null;
    const n = Number(raw);
    if (isSpeakerCountPreference(n)) return n;
  } catch {
    // private mode / disabled storage
  }
  return null;
}

/** Persist the selected speaker-count preference for the next visit. */
export function saveSpeakerCountPreference(count: SpeakerCountPreference) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      SPEAKER_COUNT_STORAGE_KEY,
      count === null ? "auto" : String(count)
    );
  } catch {
    // private mode / disabled storage
  }
}

/** One contiguous run of a single pyannote powerset class. */
export interface DiarizationSegment {
  /** Powerset class index. 0 is "no speaker"; 1..3 single speakers; 4..6 overlaps. */
  id: number;
  start: number;
  end: number;
  confidence: number;
}

/** Compact acoustic voice descriptor extracted from speech intervals. */
export interface VoiceProfile {
  /** Raw acoustic feature vector (16 MFCCs c1..c16 + 4 pitch/spectral descriptors). */
  mean: Float32Array;
  /** Active speech duration in seconds represented by this profile. */
  durationS: number;
  /** Number of voiced frames averaged into `mean`. */
  frameCount: number;
}

/** One window's raw result, with times relative to the window start. */
export interface DiarizationWindow {
  /** Media-time offset of this window's first sample. */
  offsetS: number;
  /** Length of the audio actually fed to the model. */
  durationS: number;
  segments: DiarizationSegment[];
  /** Optional acoustic voice profiles keyed by resolved local speaker id (1..3). */
  profiles?: Record<number, VoiceProfile>;
}

export interface WindowSpan {
  startSample: number;
  endSample: number;
}

export interface StitchDiarizationOptions {
  /** Optional speaker count cap (`null` / `undefined` = Auto, `1..6` = target count). */
  speakerCount?: SpeakerCountPreference;
}

/**
 * Window length in seconds.
 *
 * Well above the model's 10 s training window (longer context segments more
 * consistently) but short enough that one forward pass stays small: 30 s is
 * 480k samples, ~2 MB of input against 230 MB for an hour.
 */
export const DIARIZE_WINDOW_S = 30;

/**
 * Overlap between consecutive windows, in seconds.
 *
 * Five seconds covers a normal conversational turn across the window boundary
 * while adding modest recomputation (a sixth of each window).
 */
export const DIARIZE_OVERLAP_S = 5;

/** Minimum shared activity in a window overlap to link two local tracks directly. */
const MIN_MATCH_S = 0.25;

/** Minimum local speech duration in a window for two tracks to form a cannot-link pair. */
const MIN_CANNOT_LINK_S = 0.5;

/** Dimension of the acoustic voice profile vector (16 MFCCs + 4 pitch/spectral stats). */
export const VOICE_FEATURE_DIM = 20;

/**
 * Typical per-dimension standard deviations in raw feature space.
 * Used to measure raw acoustic distance before recording-level centering so a
 * single speaker split across a silence gap is not artificially pulled apart.
 */
const RAW_FEATURE_SCALES = new Float32Array([
  3.5, 2.8, 2.4, 2.0, 1.8, 1.6, 1.5, 1.4,
  1.3, 1.2, 1.1, 1.1, 1.0, 1.0, 1.0, 1.0,
  0.35, 0.35, 2.5, 2.5,
]);

/**
 * pyannote-segmentation-3.0 powerset mapping for overlap classes (4..6).
 * Classes 1, 2, 3 are single speakers; 4={1,2}, 5={1,3}, 6={2,3}.
 */
const POWERSET_OVERLAP_PAIRS: Readonly<Record<number, readonly [number, number]>> = {
  4: [1, 2],
  5: [1, 3],
  6: [2, 3],
};

/**
 * Resolve pyannote powerset overlap classes (4, 5, 6) onto their constituent
 * single speakers (1, 2, 3) so simultaneous speech does not invent phantom
 * speakers.
 */
export function resolvePowersetOverlaps(
  segments: DiarizationSegment[]
): DiarizationSegment[] {
  const speech = segments.filter((s) => s.id !== 0 && s.end > s.start);
  if (speech.length === 0) return [];

  const totals = new Map<number, number>();
  for (const s of speech) {
    if (!(s.id in POWERSET_OVERLAP_PAIRS)) {
      totals.set(s.id, (totals.get(s.id) ?? 0) + (s.end - s.start));
    }
  }

  const resolved: DiarizationSegment[] = [];
  for (let i = 0; i < speech.length; i++) {
    const seg = speech[i];
    const pair = POWERSET_OVERLAP_PAIRS[seg.id];
    if (!pair) {
      resolved.push({ ...seg });
      continue;
    }

    const [a, b] = pair;
    let chosen: number | null = null;

    // Prefer the immediately preceding continuing single speaker.
    for (let j = resolved.length - 1; j >= 0; j--) {
      const prevId = resolved[j].id;
      if (prevId === a || prevId === b) {
        chosen = prevId;
        break;
      }
      if (seg.start - resolved[j].end > 1.5) break;
    }

    // Otherwise look ahead to the next single speaker.
    if (chosen === null) {
      for (let j = i + 1; j < speech.length; j++) {
        const nextId = speech[j].id;
        if (nextId === a || nextId === b) {
          chosen = nextId;
          break;
        }
        if (speech[j].start - seg.end > 1.5) break;
      }
    }

    if (chosen === null) {
      chosen = (totals.get(a) ?? 0) >= (totals.get(b) ?? 0) ? a : b;
    }

    resolved.push({ ...seg, id: chosen });
  }

  return mergeAdjacent(resolved);
}

/**
 * Split `totalSamples` into overlapping windows.
 *
 * The final window is snapped back so it ends exactly at the audio end rather
 * than being short — a runt window carries too little context for the model to
 * segment well, and stitching it is exactly where a short window fails.
 */
export function diarizationWindows(
  totalSamples: number,
  sampleRate: number,
  { windowS = DIARIZE_WINDOW_S, overlapS = DIARIZE_OVERLAP_S } = {}
): WindowSpan[] {
  if (totalSamples <= 0) return [];
  const windowSamples = Math.max(1, Math.round(windowS * sampleRate));
  const overlapSamples = Math.max(0, Math.round(overlapS * sampleRate));
  if (totalSamples <= windowSamples) {
    return [{ startSample: 0, endSample: totalSamples }];
  }

  const step = Math.max(1, windowSamples - overlapSamples);
  const spans: WindowSpan[] = [];
  for (let start = 0; start < totalSamples; start += step) {
    const end = Math.min(totalSamples, start + windowSamples);
    // Snap the tail window back so it is full length instead of a runt.
    const snappedStart = end === totalSamples ? Math.max(0, end - windowSamples) : start;
    spans.push({ startSample: snappedStart, endSample: end });
    if (end === totalSamples) break;
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Acoustic voice feature extraction (pure TS, 16 kHz mono PCM)
// ---------------------------------------------------------------------------

const FFT_SIZE = 512;
const FFT_BINS = FFT_SIZE / 2 + 1;
const FRAME_LEN = 400; // 25 ms @ 16 kHz
const FRAME_HOP = 160; // 10 ms @ 16 kHz
const NUM_MEL_BANDS = 26;
const NUM_MFCC = 16; // c1..c16 (c0 loudness excluded)
const MAX_PROFILE_FRAMES = 150;

interface AcousticTables {
  sampleRate: number;
  hamming: Float32Array;
  melFilters: Float32Array[]; // NUM_MEL_BANDS x FFT_BINS
  dct: Float32Array[]; // NUM_MFCC x NUM_MEL_BANDS (rows 1..NUM_MFCC)
  binFreqs: Float32Array;
  cosTable: Float32Array;
  sinTable: Float32Array;
  bitRev: Uint16Array;
}

let cachedTables: AcousticTables | null = null;

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

function getAcousticTables(sampleRate: number): AcousticTables {
  if (cachedTables && cachedTables.sampleRate === sampleRate) {
    return cachedTables;
  }

  const hamming = new Float32Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i++) {
    hamming[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1));
  }

  const lowMel = hzToMel(80);
  const highMel = hzToMel(Math.min(7600, sampleRate / 2));
  const melPoints = new Float32Array(NUM_MEL_BANDS + 2);
  for (let i = 0; i < NUM_MEL_BANDS + 2; i++) {
    melPoints[i] = lowMel + ((highMel - lowMel) * i) / (NUM_MEL_BANDS + 1);
  }
  const binPoints = Array.from(melPoints, (m) =>
    Math.floor(((FFT_SIZE + 1) * melToHz(m)) / sampleRate)
  );

  const melFilters: Float32Array[] = [];
  for (let m = 1; m <= NUM_MEL_BANDS; m++) {
    const filter = new Float32Array(FFT_BINS);
    const left = binPoints[m - 1];
    const center = binPoints[m];
    const right = binPoints[m + 1];
    for (let k = Math.max(0, left); k < Math.min(FFT_BINS, center); k++) {
      if (center > left) filter[k] = (k - left) / (center - left);
    }
    for (let k = Math.max(0, center); k < Math.min(FFT_BINS, right); k++) {
      if (right > center) filter[k] = (right - k) / (right - center);
    }
    melFilters.push(filter);
  }

  // Orthogonal DCT-II rows k = 1..NUM_MFCC (skipping k = 0 overall energy).
  const dct: Float32Array[] = [];
  const scale = Math.sqrt(2 / NUM_MEL_BANDS);
  for (let k = 1; k <= NUM_MFCC; k++) {
    const row = new Float32Array(NUM_MEL_BANDS);
    for (let n = 0; n < NUM_MEL_BANDS; n++) {
      row[n] = scale * Math.cos((Math.PI * k * (n + 0.5)) / NUM_MEL_BANDS);
    }
    dct.push(row);
  }

  const binFreqs = new Float32Array(FFT_BINS);
  for (let k = 0; k < FFT_BINS; k++) {
    binFreqs[k] = (k * sampleRate) / FFT_SIZE;
  }

  // Radix-2 FFT twiddles and bit-reversal indices.
  const cosTable = new Float32Array(FFT_SIZE / 2);
  const sinTable = new Float32Array(FFT_SIZE / 2);
  for (let i = 0; i < FFT_SIZE / 2; i++) {
    const angle = (-2 * Math.PI * i) / FFT_SIZE;
    cosTable[i] = Math.cos(angle);
    sinTable[i] = Math.sin(angle);
  }
  const bitRev = new Uint16Array(FFT_SIZE);
  const bits = Math.round(Math.log2(FFT_SIZE));
  for (let i = 0; i < FFT_SIZE; i++) {
    let x = i;
    let rev = 0;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = rev;
  }

  cachedTables = {
    sampleRate,
    hamming,
    melFilters,
    dct,
    binFreqs,
    cosTable,
    sinTable,
    bitRev,
  };
  return cachedTables;
}

function fftInPlace(
  re: Float32Array,
  im: Float32Array,
  tables: AcousticTables
): void {
  const n = FFT_SIZE;
  const { bitRev, cosTable, sinTable } = tables;
  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0; j < half; j++) {
        const idx = j * step;
        const wr = cosTable[idx];
        const wi = sinTable[idx];
        const k = i + j;
        const l = k + half;
        const tr = wr * re[l] - wi * im[l];
        const ti = wr * im[l] + wi * re[l];
        re[l] = re[k] - tr;
        im[l] = im[k] - ti;
        re[k] += tr;
        im[k] += ti;
      }
    }
  }
}

/**
 * Estimate fundamental pitch (Hz) on a single speech frame via normalized
 * autocorrelation over 70–350 Hz. Returns 0 when the frame is unvoiced.
 */
function estimateFramePitchHz(
  audio: Float32Array,
  offset: number,
  sampleRate: number
): number {
  const minLag = Math.max(8, Math.floor(sampleRate / 350));
  const maxLag = Math.min(FRAME_LEN - 16, Math.ceil(sampleRate / 70));
  if (maxLag <= minLag) return 0;

  let energy = 0;
  for (let i = 0; i < FRAME_LEN; i++) {
    const s = audio[offset + i];
    energy += s * s;
  }
  if (energy < 1e-7) return 0;

  let bestCorr = 0;
  let bestLag = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    const len = FRAME_LEN - lag;
    for (let i = 0; i < len; i++) {
      const a = audio[offset + i];
      const b = audio[offset + i + lag];
      dot += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    if (denom > 1e-9) {
      const corr = dot / denom;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLag = lag;
      }
    }
  }
  return bestCorr >= 0.35 && bestLag > 0 ? sampleRate / bestLag : 0;
}

/**
 * Extract a compact 20-dimensional acoustic voice profile from mono PCM audio
 * over the specified `[startS, endS]` intervals (relative to `audio`).
 */
export function extractVoiceProfile(
  audio: Float32Array,
  sampleRate: number,
  intervals: Array<[number, number]>
): VoiceProfile | null {
  if (audio.length < FRAME_LEN || intervals.length === 0) return null;

  let totalDurationS = 0;
  const candidateOffsets: number[] = [];
  for (const [startS, endS] of intervals) {
    if (endS <= startS) continue;
    totalDurationS += endS - startS;
    const s0 = Math.max(0, Math.floor(startS * sampleRate));
    const s1 = Math.min(audio.length - FRAME_LEN, Math.floor(endS * sampleRate) - FRAME_LEN);
    for (let pos = s0; pos <= s1; pos += FRAME_HOP) {
      candidateOffsets.push(pos);
    }
  }
  if (candidateOffsets.length < 3) return null;

  // Subsample evenly so long turns stay fast and O(1) per window.
  const stride = Math.max(1, Math.floor(candidateOffsets.length / MAX_PROFILE_FRAMES));
  const offsets: number[] = [];
  const rmsList: number[] = [];
  let maxRms = 0;
  for (let i = 0; i < candidateOffsets.length; i += stride) {
    const pos = candidateOffsets[i];
    let sumSq = 0;
    for (let j = 0; j < FRAME_LEN; j++) {
      const v = audio[pos + j];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / FRAME_LEN);
    offsets.push(pos);
    rmsList.push(rms);
    if (rms > maxRms) maxRms = rms;
  }
  if (maxRms < 1e-4) return null;

  const rmsFloor = Math.max(1e-4, maxRms * 0.12);
  const tables = getAcousticTables(sampleRate);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(FFT_BINS);
  const logMel = new Float32Array(NUM_MEL_BANDS);
  const accum = new Float64Array(VOICE_FEATURE_DIM);

  let usedFrames = 0;
  let pitchFrames = 0;
  let logPitchSum = 0;

  for (let f = 0; f < offsets.length; f++) {
    if (rmsList[f] < rmsFloor) continue;
    const pos = offsets[f];

    // Pre-emphasis (0.97) + Hamming window into FFT buffer.
    re.fill(0);
    im.fill(0);
    let prev = pos > 0 ? audio[pos - 1] : 0;
    for (let j = 0; j < FRAME_LEN; j++) {
      const cur = audio[pos + j];
      re[j] = (cur - 0.97 * prev) * tables.hamming[j];
      prev = cur;
    }

    fftInPlace(re, im, tables);

    let totalPower = 0;
    let weightedLogFreq = 0;
    for (let k = 0; k < FFT_BINS; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      power[k] = p;
      if (k > 0) {
        totalPower += p;
        weightedLogFreq += p * Math.log2(tables.binFreqs[k] + 1);
      }
    }
    if (totalPower <= 1e-12) continue;

    for (let m = 0; m < NUM_MEL_BANDS; m++) {
      const filter = tables.melFilters[m];
      let e = 0;
      for (let k = 0; k < FFT_BINS; k++) {
        if (filter[k] > 0) e += power[k] * filter[k];
      }
      logMel[m] = Math.log(Math.max(e, 1e-10));
    }

    for (let c = 0; c < NUM_MFCC; c++) {
      const row = tables.dct[c];
      let sum = 0;
      for (let m = 0; m < NUM_MEL_BANDS; m++) sum += row[m] * logMel[m];
      accum[c] += sum;
    }

    const pitch = estimateFramePitchHz(audio, pos, sampleRate);
    if (pitch > 0) {
      logPitchSum += Math.log2(pitch / 100);
      pitchFrames++;
    }

    // Spectral centroid in log2 Hz (centered around 1 kHz).
    accum[16] += weightedLogFreq / totalPower - Math.log2(1000);

    // Spectral tilt: upper-half log-mel energy minus lower-half log-mel energy.
    let lowE = 0;
    let midE = 0;
    let highE = 0;
    for (let m = 0; m < 8; m++) lowE += logMel[m];
    for (let m = 8; m < 17; m++) midE += logMel[m];
    for (let m = 17; m < NUM_MEL_BANDS; m++) highE += logMel[m];
    lowE /= 8;
    midE /= 9;
    highE /= NUM_MEL_BANDS - 17;
    accum[18] += highE - lowE;
    accum[19] += midE - lowE;

    usedFrames++;
  }

  if (usedFrames < 3) return null;

  const mean = new Float32Array(VOICE_FEATURE_DIM);
  for (let d = 0; d < VOICE_FEATURE_DIM; d++) {
    mean[d] = accum[d] / usedFrames;
  }
  // Dimension 17 holds voiced log-pitch mean (defaults to 0 when unvoiced).
  mean[17] = pitchFrames > 0 ? logPitchSum / pitchFrames : 0;

  return {
    mean,
    durationS: totalDurationS,
    frameCount: usedFrames,
  };
}

/**
 * Extract voice profiles for every resolved local speaker id inside one window
 * slice of audio.
 */
export function extractWindowVoiceProfiles(
  audioSlice: Float32Array,
  sampleRate: number,
  segments: DiarizationSegment[]
): Record<number, VoiceProfile> {
  const byId = new Map<number, Array<[number, number]>>();
  for (const s of segments) {
    if (s.id === 0 || s.end <= s.start) continue;
    let list = byId.get(s.id);
    if (!list) {
      list = [];
      byId.set(s.id, list);
    }
    list.push([s.start, s.end]);
  }
  const out: Record<number, VoiceProfile> = {};
  for (const [id, intervals] of byId) {
    const profile = extractVoiceProfile(audioSlice, sampleRate, intervals);
    if (profile) out[id] = profile;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Window stitching + global voice clustering
// ---------------------------------------------------------------------------

type Interval = [number, number];

/** Total length of the intersection of two interval lists. */
function overlapDuration(a: Interval[], b: Interval[]): number {
  let total = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]);
    const hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) total += hi - lo;
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return total;
}

/** Intervals of `segments` belonging to `id`, clipped to [lo, hi]. */
function intervalsFor(
  segments: DiarizationSegment[],
  id: number,
  lo: number,
  hi: number
): Interval[] {
  const out: Interval[] = [];
  for (const s of segments) {
    if (s.id !== id) continue;
    const start = Math.max(s.start, lo);
    const end = Math.min(s.end, hi);
    if (end > start) out.push([start, end]);
  }
  return out;
}

interface TrackCluster {
  id: number;
  durationS: number;
  firstStart: number;
  /** Weighted sum of raw profile vectors (divided by `profileWeight` to get mean). */
  profileSum: Float64Array | null;
  profileWeight: number;
  cannotLink: Set<number>;
  members: Set<number>;
}

function mergeVoiceMean(cluster: TrackCluster, profile: VoiceProfile): void {
  const dim = profile.mean.length;
  const w = Math.max(0.05, profile.durationS);
  if (!cluster.profileSum) {
    cluster.profileSum = new Float64Array(dim);
  }
  for (let d = 0; d < dim; d++) {
    cluster.profileSum[d] += profile.mean[d] * w;
  }
  cluster.profileWeight += w;
}

function clusterMean(cluster: TrackCluster): Float32Array | null {
  if (!cluster.profileSum || cluster.profileWeight <= 0) return null;
  const dim = cluster.profileSum.length;
  const out = new Float32Array(dim);
  for (let d = 0; d < dim; d++) {
    out[d] = cluster.profileSum[d] / cluster.profileWeight;
  }
  return out;
}

/** Scale-normalized Euclidean distance in raw acoustic feature space. */
function rawAcousticDistance(a: Float32Array, b: Float32Array): number {
  const dim = Math.min(a.length, b.length);
  if (dim === 0) return Infinity;
  let sum = 0;
  for (let d = 0; d < dim; d++) {
    const scale = d < RAW_FEATURE_SCALES.length ? RAW_FEATURE_SCALES[d] : 1;
    const diff = (a[d] - b[d]) / scale;
    sum += diff * diff;
  }
  return Math.sqrt(sum / dim);
}

/** Cosine similarity of two vectors after recording-level z-normalization. */
function centeredCosineSimilarity(
  a: Float32Array,
  b: Float32Array,
  globalMean: Float64Array,
  globalStd: Float64Array
): number {
  const dim = Math.min(a.length, b.length, globalMean.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let d = 0; d < dim; d++) {
    const inv = 1 / globalStd[d];
    const za = (a[d] - globalMean[d]) * inv;
    const zb = (b[d] - globalMean[d]) * inv;
    dot += za * zb;
    normA += za * za;
    normB += zb * zb;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 1e-9 ? dot / denom : 0;
}

function computeGlobalProfileStats(clusters: TrackCluster[]): {
  mean: Float64Array;
  std: Float64Array;
} | null {
  let dim = 0;
  let totalWeight = 0;
  for (const c of clusters) {
    if (c.profileSum && c.profileWeight > 0) {
      dim = c.profileSum.length;
      totalWeight += c.profileWeight;
    }
  }
  if (dim === 0 || totalWeight <= 0) return null;

  const mean = new Float64Array(dim);
  for (const c of clusters) {
    if (!c.profileSum || c.profileWeight <= 0) continue;
    for (let d = 0; d < dim; d++) mean[d] += c.profileSum[d];
  }
  for (let d = 0; d < dim; d++) mean[d] /= totalWeight;

  const variance = new Float64Array(dim);
  for (const c of clusters) {
    if (!c.profileSum || c.profileWeight <= 0) continue;
    const invW = 1 / c.profileWeight;
    for (let d = 0; d < dim; d++) {
      const diff = c.profileSum[d] * invW - mean[d];
      variance[d] += c.profileWeight * diff * diff;
    }
  }
  const std = new Float64Array(dim);
  for (let d = 0; d < dim; d++) {
    const floor = d < RAW_FEATURE_SCALES.length ? RAW_FEATURE_SCALES[d] * 0.25 : 0.25;
    std[d] = Math.max(Math.sqrt(variance[d] / totalWeight), floor);
  }
  return { mean, std };
}

function clustersConflict(a: TrackCluster, b: TrackCluster): boolean {
  for (const m of b.members) {
    if (a.cannotLink.has(m)) return true;
  }
  return false;
}

function mergeTwoClusters(
  clusters: TrackCluster[],
  keepIdx: number,
  dropIdx: number
): void {
  const keep = clusters[keepIdx];
  const drop = clusters[dropIdx];
  keep.durationS += drop.durationS;
  keep.firstStart = Math.min(keep.firstStart, drop.firstStart);
  if (drop.profileSum && drop.profileWeight > 0) {
    if (!keep.profileSum) {
      keep.profileSum = new Float64Array(drop.profileSum.length);
    }
    for (let d = 0; d < drop.profileSum.length; d++) {
      keep.profileSum[d] += drop.profileSum[d];
    }
    keep.profileWeight += drop.profileWeight;
  }
  for (const m of drop.members) keep.members.add(m);
  for (const cl of drop.cannotLink) keep.cannotLink.add(cl);
  clusters.splice(dropIdx, 1);
}

/**
 * Stitch per-window results into one timeline with globally consistent ids.
 *
 * 1. Resolves pyannote powerset overlap classes (4..6) onto single speakers.
 * 2. Matches consecutive windows across their shared overlap region into
 *    continuous tracklets.
 * 3. Clusters tracklets globally using acoustic voice profiles (when provided)
 *    so speakers returning after pauses keep the same identity, and respects an
 *    optional `speakerCount` target (1..6) when specified.
 */
export function stitchDiarizationWindows(
  windows: DiarizationWindow[],
  options: StitchDiarizationOptions = {}
): DiarizationSegment[] {
  const targetSpeakers = options.speakerCount ?? null;
  const emitted: DiarizationSegment[] = [];
  const clusters = new Map<number, TrackCluster>();
  let nextTrackletId = 1;
  let prevWindowEnd = -Infinity;

  for (let k = 0; k < windows.length; k++) {
    const w = windows[k];
    const winStart = w.offsetS;
    const winEnd = w.offsetS + w.durationS;

    const resolvedLocal = resolvePowersetOverlaps(w.segments);

    // Absolute-time, single-speaker segments for this window.
    const local = resolvedLocal
      .map((s) => ({
        ...s,
        start: s.start + winStart,
        end: Math.min(s.end + winStart, winEnd),
      }))
      .filter((s) => s.end > s.start);

    if (targetSpeakers === 1) {
      const shareLo = winStart;
      const shareHi = Math.min(prevWindowEnd, winEnd);
      const hasShared = k > 0 && shareHi > shareLo;
      const emitFrom = hasShared ? (shareLo + shareHi) / 2 : winStart;
      for (const s of local) {
        const start = Math.max(s.start, emitFrom);
        if (s.end <= start) continue;
        emitted.push({ ...s, id: 1, start, end: s.end });
      }
      prevWindowEnd = winEnd;
      continue;
    }

    const shareLo = winStart;
    const shareHi = Math.min(prevWindowEnd, winEnd);
    const hasShared = k > 0 && shareHi > shareLo;
    const emitFrom = hasShared ? (shareLo + shareHi) / 2 : winStart;

    const localIds = [...new Set(local.map((s) => s.id))];
    const mapping = new Map<number, number>();

    if (hasShared) {
      const globalIds = [...new Set(emitted.map((s) => s.id))];
      const localIntervals = new Map(
        localIds.map((id) => [id, intervalsFor(local, id, shareLo, shareHi)])
      );
      const globalIntervals = new Map(
        globalIds.map((id) => [id, intervalsFor(emitted, id, shareLo, shareHi)])
      );

      const candidates: Array<{ local: number; global: number; score: number }> = [];
      for (const localId of localIds) {
        for (const globalId of globalIds) {
          const score = overlapDuration(
            localIntervals.get(localId)!,
            globalIntervals.get(globalId)!
          );
          if (score >= MIN_MATCH_S) {
            candidates.push({ local: localId, global: globalId, score });
          }
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      const takenGlobal = new Set<number>();
      for (const c of candidates) {
        if (mapping.has(c.local) || takenGlobal.has(c.global)) continue;
        mapping.set(c.local, c.global);
        takenGlobal.add(c.global);
      }
    }

    const localDurations = new Map<number, number>();
    const localFirstStart = new Map<number, number>();
    for (const s of local) {
      localDurations.set(s.id, (localDurations.get(s.id) ?? 0) + (s.end - s.start));
      if (!localFirstStart.has(s.id)) localFirstStart.set(s.id, s.start);
    }

    for (const id of localIds) {
      if (!mapping.has(id)) {
        const tid = nextTrackletId++;
        mapping.set(id, tid);
        clusters.set(tid, {
          id: tid,
          durationS: 0,
          firstStart: localFirstStart.get(id) ?? winStart,
          profileSum: null,
          profileWeight: 0,
          cannotLink: new Set<number>(),
          members: new Set<number>([tid]),
        });
      }
      const tid = mapping.get(id)!;
      const cluster = clusters.get(tid)!;
      const profile = w.profiles?.[id];
      if (profile) mergeVoiceMean(cluster, profile);
    }

    // Distinct local speakers with substantial speech inside the same window
    // are different voices — record cannot-link pairs between their tracklets.
    const substantialTracklets = localIds
      .filter((id) => (localDurations.get(id) ?? 0) >= MIN_CANNOT_LINK_S)
      .map((id) => mapping.get(id)!);
    for (let i = 0; i < substantialTracklets.length; i++) {
      for (let j = i + 1; j < substantialTracklets.length; j++) {
        const a = substantialTracklets[i];
        const b = substantialTracklets[j];
        if (a === b) continue;
        clusters.get(a)!.cannotLink.add(b);
        clusters.get(b)!.cannotLink.add(a);
      }
    }

    for (const s of local) {
      const start = Math.max(s.start, emitFrom);
      if (s.end <= start) continue;
      const tid = mapping.get(s.id)!;
      emitted.push({ ...s, id: tid, start, end: s.end });
      const c = clusters.get(tid)!;
      c.durationS += s.end - start;
      c.firstStart = Math.min(c.firstStart, start);
    }
    prevWindowEnd = winEnd;
  }

  if (targetSpeakers === 1) {
    emitted.sort((a, b) => a.start - b.start || a.end - b.end);
    return mergeAdjacent(emitted);
  }

  const activeClusters = [...clusters.values()].filter((c) => c.durationS > 0);
  const stats = computeGlobalProfileStats(activeClusters);

  // Phase 1: Automatic voice-similarity merges across non-overlapping tracklets.
  // Skipped when no voice profiles were attached (preserves pure overlap behavior).
  if (stats && activeClusters.length > 1) {
    while (activeClusters.length > (targetSpeakers ?? 1)) {
      let bestI = -1;
      let bestJ = -1;
      let bestScore = -Infinity;

      for (let i = 0; i < activeClusters.length; i++) {
        const mi = clusterMean(activeClusters[i]);
        if (!mi) continue;
        for (let j = i + 1; j < activeClusters.length; j++) {
          if (clustersConflict(activeClusters[i], activeClusters[j])) continue;
          const mj = clusterMean(activeClusters[j]);
          if (!mj) continue;

          const rawDist = rawAcousticDistance(mi, mj);
          const centeredCos = centeredCosineSimilarity(
            mi,
            mj,
            stats.mean,
            stats.std
          );
          const minDur = Math.min(
            activeClusters[i].durationS,
            activeClusters[j].durationS
          );

          // Same-voice criteria:
          // - very close in raw acoustic space (prevents splitting 1-speaker files),
          // - clearly aligned in recording-centered voice space (matches returning
          //   speakers across long pauses even when voices are similar), or
          // - short orphan fragment with non-negative centered alignment.
          const isSameVoice =
            rawDist < 0.45 ||
            centeredCos >= 0.25 ||
            (minDur < 1.5 && centeredCos >= -0.05);
          if (!isSameVoice) continue;

          // Rank merges by centered cosine, boosted when raw distance is tiny.
          const score = centeredCos + (rawDist < 0.45 ? 1 - rawDist : 0);
          if (score > bestScore) {
            bestScore = score;
            bestI = i;
            bestJ = j;
          }
        }
      }

      if (bestI < 0) break;
      mergeTwoClusters(activeClusters, bestI, bestJ);
    }
  }

  // Phase 2: Enforce an explicit user speaker count (2..6) via agglomerative merges.
  if (targetSpeakers !== null && targetSpeakers >= 2) {
    while (activeClusters.length > targetSpeakers) {
      let bestI = -1;
      let bestJ = -1;
      let bestScore = -Infinity;

      // Prefer merging pairs without cannot-link conflicts first.
      for (const allowConflict of [false, true]) {
        for (let i = 0; i < activeClusters.length; i++) {
          const mi = clusterMean(activeClusters[i]);
          for (let j = i + 1; j < activeClusters.length; j++) {
            const conflict = clustersConflict(activeClusters[i], activeClusters[j]);
            if (conflict && !allowConflict) continue;

            const mj = clusterMean(activeClusters[j]);
            let score: number;
            if (stats && mi && mj) {
              const centeredCos = centeredCosineSimilarity(
                mi,
                mj,
                stats.mean,
                stats.std
              );
              const rawDist = rawAcousticDistance(mi, mj);
              // Favor acoustic closeness; lightly prefer folding tiny fragments first.
              const minDur = Math.min(
                activeClusters[i].durationS,
                activeClusters[j].durationS
              );
              score = centeredCos - rawDist * 0.25 + (minDur < 2 ? 0.15 : 0);
            } else {
              // Without voice profiles, fold the shortest excess cluster into the
              // largest compatible speaker.
              const minDur = Math.min(
                activeClusters[i].durationS,
                activeClusters[j].durationS
              );
              score = -minDur;
            }
            if (score > bestScore) {
              bestScore = score;
              bestI = i;
              bestJ = j;
            }
          }
        }
        if (bestI >= 0) break;
      }

      if (bestI < 0) break;
      mergeTwoClusters(activeClusters, bestI, bestJ);
    }
  }

  // Renumber surviving clusters sequentially (1, 2, …) in order of first appearance.
  activeClusters.sort((a, b) => a.firstStart - b.firstStart);
  const trackletToGlobal = new Map<number, number>();
  activeClusters.forEach((cluster, idx) => {
    const globalId = idx + 1;
    for (const member of cluster.members) {
      trackletToGlobal.set(member, globalId);
    }
  });

  const remapped = emitted.map((s) => ({
    ...s,
    id: trackletToGlobal.get(s.id) ?? 1,
  }));
  remapped.sort((a, b) => a.start - b.start || a.end - b.end);
  return mergeAdjacent(remapped);
}

/**
 * Smooth isolated 1-word speaker blips (e.g. a brief <0.35 s flicker mid-sentence
 * surrounded by the same speaker with no pause) and renumber speakers sequentially
 * starting at 0 in order of first appearance.
 */
export function smoothWordSpeakers(words: Word[]): void {
  if (words.length >= 3) {
    for (let i = 1; i < words.length - 1; i++) {
      const prev = words[i - 1];
      const cur = words[i];
      const next = words[i + 1];
      if (
        prev.speaker === next.speaker &&
        cur.speaker !== prev.speaker &&
        cur.end - cur.start < 0.35 &&
        cur.start - prev.end < 0.4 &&
        next.start - cur.end < 0.4
      ) {
        cur.speaker = prev.speaker;
      }
    }
  }

  const remap = new Map<number, number>();
  for (const w of words) {
    if (w.speaker < 0) continue;
    if (!remap.has(w.speaker)) remap.set(w.speaker, remap.size);
    w.speaker = remap.get(w.speaker)!;
  }
}

/**
 * Join runs of the same speaker split only by a window boundary. Confidence is
 * averaged by duration so a merged run reports the confidence of the whole span
 * rather than of whichever piece happened to come last.
 */
function mergeAdjacent(segments: DiarizationSegment[]): DiarizationSegment[] {
  const out: DiarizationSegment[] = [];
  for (const s of segments) {
    const prev = out[out.length - 1];
    if (prev && prev.id === s.id && s.start - prev.end <= 1e-6) {
      const prevLen = prev.end - prev.start;
      const thisLen = s.end - s.start;
      const total = prevLen + thisLen;
      prev.confidence =
        total > 0
          ? (prev.confidence * prevLen + s.confidence * thisLen) / total
          : prev.confidence;
      prev.end = Math.max(prev.end, s.end);
    } else {
      out.push({ ...s });
    }
  }
  return out;
}
