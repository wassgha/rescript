import {
  diarizationWindows,
  extractVoiceProfile,
  extractWindowVoiceProfiles,
  resolvePowersetOverlaps,
  smoothWordSpeakers,
  stitchDiarizationWindows,
  DIARIZE_WINDOW_S,
  DIARIZE_OVERLAP_S,
  VOICE_FEATURE_DIM,
  type DiarizationSegment,
  type DiarizationWindow,
  type VoiceProfile,
} from "../lib/diarize";
import type { Word } from "../lib/types";

const SR = 16_000;

function seg(id: number, start: number, end: number): DiarizationSegment {
  return { id, start, end, confidence: 0.9 };
}

/** Which global id covers `t`, or 0 for none. */
function speakerAt(segments: DiarizationSegment[], t: number): number {
  const hit = segments.find((s) => t >= s.start && t < s.end);
  return hit ? hit.id : 0;
}

function makeProfile(values: number[], durationS = 10): VoiceProfile {
  const mean = new Float32Array(VOICE_FEATURE_DIM);
  for (let i = 0; i < VOICE_FEATURE_DIM; i++) {
    mean[i] = values[i % values.length];
  }
  return { mean, durationS, frameCount: 80 };
}

/** Synthesize a formant-like periodic voice signal at fundamental `f0` Hz. */
function synthesizeVoice(
  durationS: number,
  f0: number,
  formantTilt: number,
  phaseOffset = 0
): Float32Array {
  const n = Math.floor(durationS * SR);
  const out = new Float32Array(n);
  const harmonics = 10;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let s = 0;
    for (let h = 1; h <= harmonics; h++) {
      const freq = f0 * h;
      if (freq >= SR / 2) break;
      const amp = Math.pow(h, -formantTilt) * (1 + 0.3 * Math.cos(h * formantTilt));
      s += amp * Math.sin(2 * Math.PI * freq * t + phaseOffset + h * 0.4);
    }
    out[i] = s * 0.15;
  }
  return out;
}

{
  // Windows tile the audio with the requested overlap and no gaps.
  const spans = diarizationWindows(SR * 100, SR);
  console.log("windows for 100s:", spans.map((s) => `${s.startSample / SR}-${s.endSample / SR}`).join(" "));
  if (spans[0].startSample !== 0) throw new Error("first window must start at 0");
  if (spans[spans.length - 1].endSample !== SR * 100) {
    throw new Error("last window must reach the end of the audio");
  }
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].startSample > spans[i - 1].endSample) {
      throw new Error(`gap between window ${i - 1} and ${i}`);
    }
  }
  for (const s of spans) {
    const len = (s.endSample - s.startSample) / SR;
    if (len > DIARIZE_WINDOW_S + 1e-6) throw new Error(`window too long: ${len}s`);
  }
}

{
  // Audio shorter than one window is a single pass.
  const spans = diarizationWindows(SR * 5, SR);
  if (spans.length !== 1 || spans[0].endSample !== SR * 5) {
    throw new Error("short audio should produce exactly one full-length window");
  }
}

{
  // Every window is bounded, whatever the file length — this is the property
  // that keeps peak memory flat instead of scaling with duration.
  const spans = diarizationWindows(SR * 3600, SR);
  const longest = Math.max(...spans.map((s) => (s.endSample - s.startSample) / SR));
  console.log("1h ->", spans.length, "windows, longest", longest, "s");
  if (longest > DIARIZE_WINDOW_S + 1e-6) throw new Error("window grew with duration");
}

{
  // The core stitch: pyannote's class indices are arbitrary per window, so the
  // same person is class 1 in the first window and class 2 in the second.
  // Both windows are 30 s with 5 s of overlap (25..30).
  const windows: DiarizationWindow[] = [
    {
      offsetS: 0,
      durationS: 30,
      segments: [seg(1, 0, 12), seg(2, 12, 24), seg(1, 24, 30)],
    },
    {
      // Local time 0 == media time 25. Alice (global 1) holds 25..35,
      // then Bob (global 2) takes over — but the model labelled them 2 and 1.
      offsetS: 25,
      durationS: 30,
      segments: [seg(2, 0, 10), seg(1, 10, 30)],
    },
  ];
  const out = stitchDiarizationWindows(windows);
  console.log(
    "stitched:",
    out.map((s) => `${s.id}@${s.start.toFixed(1)}-${s.end.toFixed(1)}`).join(" ")
  );

  // Alice speaks at 26 s (window 1 class 1) and at 33 s (window 2 class 2).
  // The stitch must call those the same person.
  if (speakerAt(out, 26) !== speakerAt(out, 33)) {
    throw new Error("speaker identity was not carried across the window boundary");
  }
  // And the speaker who takes over at 35 s must be someone else.
  if (speakerAt(out, 40) === speakerAt(out, 33)) {
    throw new Error("distinct speakers were merged across the boundary");
  }
  // The timeline is covered exactly once, in order.
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].end - 1e-6) {
      throw new Error("stitched segments overlap");
    }
  }
  if (out.some((s) => s.end <= s.start)) throw new Error("empty segment emitted");
  const last = out[out.length - 1];
  if (Math.abs(last.end - 55) > 1e-6) throw new Error(`timeline ends at ${last.end}, want 55`);
}

{
  // A speaker who only appears in the later window gets a new id rather than
  // being folded into whoever was talking before.
  const windows: DiarizationWindow[] = [
    { offsetS: 0, durationS: 30, segments: [seg(1, 0, 30)] },
    { offsetS: 25, durationS: 30, segments: [seg(1, 0, 5), seg(3, 5, 30)] },
  ];
  const out = stitchDiarizationWindows(windows);
  const ids = new Set(out.map((s) => s.id));
  console.log("new speaker:", [...ids].join(","), out.length, "segments");
  if (ids.size !== 2) throw new Error(`expected 2 speakers, got ${ids.size}`);
  if (speakerAt(out, 10) === speakerAt(out, 50)) {
    throw new Error("a genuinely new speaker was merged into the previous one");
  }
}

{
  // Same speaker straight through: the boundary must not show up as a split,
  // and must not invent a second speaker.
  const windows: DiarizationWindow[] = [
    { offsetS: 0, durationS: 30, segments: [seg(1, 0, 30)] },
    { offsetS: 25, durationS: 30, segments: [seg(1, 0, 30)] },
    { offsetS: 50, durationS: 30, segments: [seg(2, 0, 30)] },
  ];
  const out = stitchDiarizationWindows(windows);
  console.log("continuous speaker ->", out.length, "segment(s)");
  if (out.length !== 1) throw new Error(`boundary leaked into output: ${out.length} segments`);
  if (Math.abs(out[0].end - 80) > 1e-6) throw new Error("continuous run truncated");
}

{
  // Silence-only windows contribute nothing and break nothing.
  const windows: DiarizationWindow[] = [
    { offsetS: 0, durationS: 30, segments: [seg(0, 0, 30)] },
    { offsetS: 25, durationS: 30, segments: [] },
  ];
  const out = stitchDiarizationWindows(windows);
  if (out.length !== 0) throw new Error("silence produced speaker segments");
}

{
  // Pyannote powerset overlap classes (4={1,2}, 5={1,3}, 6={2,3}) must be
  // resolved onto constituent single speakers instead of inventing speakers 4..6.
  const resolved = resolvePowersetOverlaps([
    seg(1, 0, 5),
    seg(4, 5, 6), // overlap {1,2} continuing from 1 -> 1
    seg(2, 6, 12),
    seg(6, 12, 13), // overlap {2,3} continuing from 2 -> 2
    seg(3, 13, 18),
    seg(5, 18, 19), // overlap {1,3} continuing from 3 -> 3
  ]);
  const ids = new Set(resolved.map((s) => s.id));
  if ([...ids].some((id) => id > 3)) {
    throw new Error(`powerset overlap leaked phantom speaker id: ${[...ids].join(",")}`);
  }
  if (speakerAt(resolved, 5.5) !== 1) throw new Error("overlap 4 should continue speaker 1");
  if (speakerAt(resolved, 12.5) !== 2) throw new Error("overlap 6 should continue speaker 2");
  if (speakerAt(resolved, 18.5) !== 3) throw new Error("overlap 5 should continue speaker 3");
}

{
  // Two-person podcast with very similar voices alternating across 6 windows
  // (where speakers don't always appear inside the 5 s boundary overlap).
  // Previously this spawned 5-7 speakers; recording-centered voice clustering
  // must keep it at 2 speakers in Auto mode.
  const base = [10, -4, 3, -2, 1.5, -1, 0.8, -0.5, 0.4, -0.3];
  const delta = [1.2, -0.9, 0.7, -0.6, 0.5, -0.4, 0.4, -0.3, 0.3, -0.2];
  const voiceA = (jitter: number) =>
    makeProfile(base.map((b, i) => b + delta[i] + jitter * (i % 2 ? 0.05 : -0.05)), 15);
  const voiceB = (jitter: number) =>
    makeProfile(base.map((b, i) => b - delta[i] + jitter * (i % 2 ? -0.05 : 0.05)), 15);

  const windows: DiarizationWindow[] = [
    // Window 0: A then B
    { offsetS: 0, durationS: 30, segments: [seg(1, 0, 14), seg(2, 14, 30)], profiles: { 1: voiceA(0), 2: voiceB(0) } },
    // Window 1: B continues, A returns late (A wasn't in 25..30 overlap)
    { offsetS: 25, durationS: 30, segments: [seg(1, 0, 12), seg(2, 12, 30)], profiles: { 1: voiceB(1), 2: voiceA(1) } },
    // Window 2: A continues, B returns late (B wasn't in 50..55 overlap)
    { offsetS: 50, durationS: 30, segments: [seg(2, 0, 15), seg(1, 15, 30)], profiles: { 2: voiceA(2), 1: voiceB(2) } },
    // Window 3: B continues, A returns late
    { offsetS: 75, durationS: 30, segments: [seg(1, 0, 10), seg(2, 10, 30)], profiles: { 1: voiceB(3), 2: voiceA(3) } },
    // Window 4: A continues, B returns late
    { offsetS: 100, durationS: 30, segments: [seg(1, 0, 14), seg(2, 14, 30)], profiles: { 1: voiceA(4), 2: voiceB(4) } },
    // Window 5: B continues, A returns late
    { offsetS: 125, durationS: 30, segments: [seg(2, 0, 12), seg(1, 12, 30)], profiles: { 2: voiceB(5), 1: voiceA(5) } },
  ];

  const out = stitchDiarizationWindows(windows);
  const ids = new Set(out.map((s) => s.id));
  console.log("6-window 2-person similar voices ->", ids.size, "speaker(s)");
  if (ids.size !== 2) {
    throw new Error(`expected 2 speakers across 6 windows, got ${ids.size}`);
  }
  const idA = speakerAt(out, 5);
  const idB = speakerAt(out, 20);
  if (idA === idB) throw new Error("Alice and Bob collapsed into one speaker");
  if (speakerAt(out, 45) !== idA) throw new Error("Alice in window 1 did not match Alice in window 0");
  if (speakerAt(out, 70) !== idB) throw new Error("Bob in window 2 did not match Bob in window 0");
  if (speakerAt(out, 145) !== idA) throw new Error("Alice in window 5 did not match Alice in window 0");
}

{
  // Single speaker separated by a long silence across a window boundary must
  // stay 1 speaker in Auto mode (not get split by recording-level centering).
  const base = [8, -3, 2.5, -1.5, 1.0, -0.8, 0.5, -0.4, 0.3, -0.2];
  const windows: DiarizationWindow[] = [
    {
      offsetS: 0,
      durationS: 30,
      segments: [seg(1, 0, 20)],
      profiles: { 1: makeProfile(base, 20) },
    },
    {
      offsetS: 25,
      durationS: 30,
      segments: [seg(2, 10, 30)], // silence from 20..35, so 0 overlap!
      profiles: { 2: makeProfile(base.map((v, i) => v + (i % 2 ? 0.08 : -0.08)), 20) },
    },
  ];
  const out = stitchDiarizationWindows(windows);
  const ids = new Set(out.map((s) => s.id));
  console.log("single speaker across silence ->", ids.size, "speaker(s)");
  if (ids.size !== 1) {
    throw new Error(`single speaker across silence split into ${ids.size} speakers`);
  }
}

{
  // Explicit speakerCount = 1 collapses all segments into a single speaker.
  const windows: DiarizationWindow[] = [
    { offsetS: 0, durationS: 30, segments: [seg(1, 0, 15), seg(2, 15, 30)] },
  ];
  const out = stitchDiarizationWindows(windows, { speakerCount: 1 });
  const ids = new Set(out.map((s) => s.id));
  if (ids.size !== 1) throw new Error(`speakerCount=1 produced ${ids.size} speakers`);
}

{
  // Explicit speakerCount = 2 caps noisy multi-fragment diarization to 2 speakers.
  const windows: DiarizationWindow[] = [
    {
      offsetS: 0,
      durationS: 30,
      segments: [seg(1, 0, 10), seg(2, 10, 20), seg(3, 20, 30)],
      profiles: {
        1: makeProfile([5, -2, 1, -1]),
        2: makeProfile([-5, 2, -1, 1]),
        3: makeProfile([4.2, -1.7, 0.8, -0.8]),
      },
    },
    {
      offsetS: 25,
      durationS: 30,
      segments: [seg(1, 8, 18), seg(2, 18, 30)],
      profiles: {
        1: makeProfile([-4.5, 1.8, -0.9, 0.9]),
        2: makeProfile([5.3, -2.1, 1.1, -1.1]),
      },
    },
  ];
  const out = stitchDiarizationWindows(windows, { speakerCount: 2 });
  const ids = new Set(out.map((s) => s.id));
  console.log("speakerCount=2 cap ->", ids.size, "speaker(s)");
  if (ids.size !== 2) throw new Error(`expected 2 speakers with speakerCount=2, got ${ids.size}`);
  // Track 1 (5,-2) and track 3 (4.2,-1.7) should cluster together, separate from track 2 (-5,2).
  if (speakerAt(out, 5) !== speakerAt(out, 25)) {
    throw new Error("speakerCount=2 did not merge the two closest voices");
  }
  if (speakerAt(out, 5) === speakerAt(out, 15)) {
    throw new Error("speakerCount=2 merged opposite voices");
  }
}

{
  // End-to-end synthetic PCM acoustic feature extraction + cross-window clustering.
  // Voice A (120 Hz, warmer tilt) vs Voice B (220 Hz, brighter tilt).
  const win0 = new Float32Array(30 * SR);
  win0.set(synthesizeVoice(14, 120, 1.6, 0.1), 0);
  win0.set(synthesizeVoice(14, 220, 0.7, 0.2), 16 * SR);
  const segs0 = [seg(1, 0, 14), seg(2, 16, 30)];

  const win1 = new Float32Array(30 * SR);
  // Silence in overlap 0..5, then Voice B at 6..18 and Voice A at 19..30
  win1.set(synthesizeVoice(12, 222, 0.72, 0.5), 6 * SR);
  win1.set(synthesizeVoice(11, 118, 1.58, 0.9), 19 * SR);
  const segs1 = [seg(1, 6, 18), seg(2, 19, 30)];

  const prof0 = extractWindowVoiceProfiles(win0, SR, segs0);
  const prof1 = extractWindowVoiceProfiles(win1, SR, segs1);
  if (!prof0[1] || !prof0[2] || !prof1[1] || !prof1[2]) {
    throw new Error("extractWindowVoiceProfiles failed on synthetic speech");
  }
  if (extractVoiceProfile(new Float32Array(SR), SR, [[0, 1]]) !== null) {
    throw new Error("silent audio should return null voice profile");
  }

  const out = stitchDiarizationWindows([
    { offsetS: 0, durationS: 30, segments: segs0, profiles: prof0 },
    { offsetS: 25, durationS: 30, segments: segs1, profiles: prof1 },
  ]);
  const ids = new Set(out.map((s) => s.id));
  console.log("synthetic PCM clustering ->", ids.size, "speaker(s)");
  if (ids.size !== 2) {
    throw new Error(`expected 2 speakers from synthetic PCM, got ${ids.size}`);
  }
  if (speakerAt(out, 5) !== speakerAt(out, 48)) {
    throw new Error("Voice A did not cluster together across silence gap");
  }
  if (speakerAt(out, 20) !== speakerAt(out, 35)) {
    throw new Error("Voice B did not cluster together across silence gap");
  }
}

{
  // smoothWordSpeakers removes an isolated 1-word micro-blip and compacts IDs.
  const words: Word[] = [
    { id: 0, text: "Hello", start: 0.0, end: 0.4, speaker: 2, deleted: false },
    { id: 1, text: "there", start: 0.45, end: 0.65, speaker: 5, deleted: false }, // 0.2s blip
    { id: 2, text: "friend", start: 0.7, end: 1.1, speaker: 2, deleted: false },
    { id: 3, text: "Thanks", start: 1.6, end: 2.1, speaker: 4, deleted: false },
  ];
  smoothWordSpeakers(words);
  const seq = words.map((w) => w.speaker).join(",");
  if (seq !== "0,0,0,1") {
    throw new Error(`expected smoothed compacted speakers 0,0,0,1, got ${seq}`);
  }
}

{
  if (DIARIZE_OVERLAP_S >= DIARIZE_WINDOW_S) {
    throw new Error("overlap must be shorter than the window or windows cannot advance");
  }
}

console.log("ALL DIARIZE TESTS PASSED");
