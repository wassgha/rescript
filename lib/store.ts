"use client";

import { create } from "zustand";
import type {
  EditSnapshot,
  EditorStatus,
  ImageAsset,
  ImageOverlay,
  ManualCut,
  ProgressInfo,
  SceneBoundary,
  SpeakerInfo,
  TimeRange,
  Word,
} from "./types";
import {
  clampOverlayBox,
  fitOverlayBox,
  pruneOrphanOverlays,
  reboxForAsset,
  selectionTimeRange,
} from "./overlays";
import {
  addManualCut,
  applyWordBounds,
  canSplitAt,
  carrySceneBoundaries,
  cutRangeAt,
  deleteWordsCoveredBy,
  getClipSegments,
  getCutRanges,
  getKeepRanges,
  PLAYHEAD_EPSILON_S,
  restoreRangesResult,
  shrinkManualCuts,
  trimEdgeResult,
} from "./edits";
import { isModelId, loadModelPreference, saveModelPreference } from "./models";
import { isTranscriptSource, type TranscriptSource } from "./source";
import { trackEvent } from "./telemetry";
import {
  DEFAULT_TRANSCRIPT_LANGUAGE,
  isTranscriptLanguage,
  loadTranscriptLanguagePreference,
  saveTranscriptLanguagePreference,
  type TranscriptLanguage,
} from "./languages";
import {
  isSpeakerCountPreference,
  loadSpeakerCountPreference,
  saveSpeakerCountPreference,
  type SpeakerCountPreference,
} from "./diarize";
import { en } from "@/lib/i18n/messages/en";
import { detectMediaKind, type MediaKind } from "./media";
import { buildWaveformPeaks, type WaveformPeaks } from "./waveform";
import {
  deleteProject,
  fileFromProject,
  getProject,
} from "./projects";
import {
  cancelNativeJobs,
  discardNativeExport,
  releaseNativeMedia,
  setSourceHint,
} from "./nativeMedia";
import {
  addSpeaker as addSpeakerEntry,
  findSpeakerByName,
  moveSpeakerBoundary,
  reassignWords,
  removeSpeaker as removeSpeakerEntry,
  renameSpeaker as renameSpeakerEntry,
  replaceSpeaker as replaceSpeakerEntry,
  speakersFromWords,
} from "./speakers";

/**
 * A finished media export. The web build holds it as a Blob URL; the desktop
 * app's native engine leaves it as a file in the main process's temp dir until
 * the user saves it (`savedName` once they have).
 */
export type ExportResult =
  | { kind: "blob"; url: string }
  | { kind: "file"; outputId: string; size: number; savedName?: string };

/** Whether two results refer to the same underlying URL / rendered file. */
function sameExportResource(a: ExportResult, b: ExportResult): boolean {
  if (a.kind === "blob") return b.kind === "blob" && a.url === b.url;
  return b.kind === "file" && a.outputId === b.outputId;
}

/** Free whatever an export result holds onto. */
function disposeExportResult(result: ExportResult | null): void {
  if (!result) return;
  if (result.kind === "blob") URL.revokeObjectURL(result.url);
  else discardNativeExport(result.outputId);
}

/**
 * Leaving a file behind: stop its native jobs, drop its render and hand back
 * its registration (deleting the staged copy, if one was made).
 */
function releaseMediaResources(file: File | null, result: ExportResult | null): void {
  cancelNativeJobs();
  disposeExportResult(result);
  releaseNativeMedia(file);
}

interface PendingTranscript {
  name: string;
  words: Word[];
  speakers?: SpeakerInfo[];
}

interface EditorState {
  // Media
  videoFile: File | null;
  mediaUrl: string | null;
  /** Whether the loaded file is video or audio-only. */
  mediaKind: MediaKind | null;
  duration: number;
  /**
   * Min/max envelope of the media's audio track, for the timeline waveform.
   *
   * The decoded PCM itself is deliberately not kept: it is hundreds of
   * megabytes on a long recording and the worker takes ownership of it (see
   * useTranscriber). Null when the file has no audio track.
   */
  waveform: WaveformPeaks | null;
  /** Whether the media has an audio track at all. */
  hasAudio: boolean;
  /** Transcript source selected on the upload screen (speech model or import). */
  source: TranscriptSource;
  /** Language hint sent to Whisper when transcribing (Parakeet auto-detects). */
  transcriptLanguage: TranscriptLanguage;
  /** Expected speaker count for diarization (`null` = Auto, `1..6` = upper bound). */
  speakerCount: SpeakerCountPreference;
  /**
   * Caption file parsed on the upload screen when source is "import".
   * Cleared when switching back to a speech model or after media loads.
   */
  pendingTranscript: PendingTranscript | null;
  /** IndexedDB project id when this session is persisted; null for a fresh upload mid-pipeline. */
  projectId: string | null;
  /**
   * When true, Editor extracts audio for the waveform but skips ASR
   * (restored projects / imported transcripts already have words).
   */
  skipTranscription: boolean;

  // Pipeline status
  status: EditorStatus;
  progress: ProgressInfo;
  /** Streaming partial transcript text while transcribing. */
  partialText: string;
  error: string | null;

  // Transcript / edits
  words: Word[];
  /** Named speakers in the project (ids match Word.speaker). */
  speakers: SpeakerInfo[];
  manualCuts: ManualCut[];
  sceneBoundaries: SceneBoundary[];
  /** Image library assets for the project (saved with the project, not undoable). */
  assets: ImageAsset[];
  /** Image overlays over the video, timed in original media seconds. */
  overlays: ImageOverlay[];
  selectedOverlayId: number | null;
  nextAssetId: number;
  nextOverlayId: number;
  /** Image library asset currently being dragged onto the transcript, or null. */
  draggingAssetId: number | null;
  showDeleted: boolean;
  past: EditSnapshot[];
  future: EditSnapshot[];
  /** Selected timeline clip index, or null. */
  selectedClipIndex: number | null;
  /**
   * Selected cut-range index (from `getCutRanges`), or null.
   * Used to restore a deleted clip / silence section from the timeline.
   */
  selectedCutIndex: number | null;
  /**
   * Words selected in the transcript or the timeline wordbar. Shared so both
   * views highlight the same selection and the same shortcuts apply.
   */
  selectedWordIds: number[];
  nextManualCutId: number;
  nextBoundaryId: number;
  /**
   * When true, subsequent edit mutations coalesce into the undo entry
   * created by `beginGesture` (one undo step per drag).
   */
  gestureActive: boolean;

  // Playback (mirrored from the <video>/<audio> element for UI rendering)
  currentTime: number;
  playing: boolean;
  /** Preview playback speed (1 = normal). Exports are unaffected. */
  playbackRate: number;
  videoEl: HTMLMediaElement | null;

  // Export
  exportResult: ExportResult | null;
  exportOpen: boolean;

  // Actions
  /** Load media for editing. Pass `words` to skip Whisper and use that transcript. */
  loadVideo: (
    file: File,
    options?: { words?: Word[]; speakers?: SpeakerInfo[] }
  ) => void;
  /** Restore a saved project from IndexedDB (no re-transcription). */
  openProject: (id: string) => Promise<void>;
  /** Delete a saved project; if it is the active one, resets to the home screen. */
  removeProject: (id: string) => Promise<void>;
  setSource: (s: TranscriptSource) => void;
  setTranscriptLanguage: (language: TranscriptLanguage) => void;
  setSpeakerCount: (count: SpeakerCountPreference) => void;
  setPendingTranscript: (t: PendingTranscript | null) => void;
  setDuration: (d: number) => void;
  /**
   * Hand the decoded PCM to the store. Only the waveform envelope is retained;
   * the caller keeps ownership of the buffer itself (and transfers it to the
   * transcription worker).
   */
  setAudio: (a: Float32Array | null) => void;
  setStatus: (s: EditorStatus) => void;
  setProgress: (p: ProgressInfo) => void;
  setPartialText: (t: string) => void;
  setError: (message: string) => void;
  setWords: (words: Word[], speakers?: SpeakerInfo[]) => void;
  /**
   * Replace the current transcript with an imported one (keeps media).
   * Used when the user brings their own SRT/VTT/JSON instead of Whisper.
   */
  importWords: (words: Word[], speakers?: SpeakerInfo[]) => void;
  /** Add an image to the library; returns its id. Not undoable (like loading media). */
  addAsset: (input: {
    name: string;
    mime: string;
    width: number;
    height: number;
    blob: Blob;
  }) => number;
  /** Remove a library image and any overlays that use it. */
  removeAsset: (id: number) => void;
  /** Set the library asset being dragged (HTML5 drag-and-drop), or null. */
  setDraggingAsset: (id: number | null) => void;
  /**
   * Create an image overlay spanning the selected (kept) transcript words.
   * Returns the new overlay id, or null when the selection/asset is invalid.
   */
  createOverlayFromSelection: (assetId: number, wordIds: number[]) => number | null;
  /** Move / resize an overlay box (normalized frame coordinates). */
  updateOverlayBox: (
    id: number,
    box: Partial<Pick<ImageOverlay, "x" | "y" | "width" | "height">>
  ) => void;
  /** Change an overlay's [start, end) timing in original media seconds. */
  setOverlayTiming: (id: number, start: number, end: number) => void;
  /** Swap an overlay's image for another library asset, refitting its box. */
  replaceOverlayAsset: (id: number, assetId: number) => void;
  /** Remove an overlay. */
  removeOverlay: (id: number) => void;
  /** Select an overlay for editing (clears word/clip/cut selection when set). */
  setSelectedOverlayId: (id: number | null) => void;
  /** Update per-word speaker ids in place while preserving edits, cuts, and splits. */
  applyDetectedSpeakers: (speakerIds: number[]) => void;
  /** Reset pipeline flags for an in-editor re-transcription run. */
  prepareRetranscribe: () => void;
  /** Rename a speaker everywhere it appears. */
  renameSpeaker: (id: number, name: string) => void;
  /** Create a new speaker; returns its id (or -1 if unchanged). */
  addSpeaker: (name?: string) => number;
  /** Reassign selected / listed words to a speaker (creating the speaker if needed). */
  reassignWordsToSpeaker: (ids: number[], toSpeaker: number) => void;
  /**
   * Change who speaks a turn. Pass `toSpeaker: "new"` to create a speaker.
   * Optional `name` renames/creates with that label.
   */
  changeTurnSpeaker: (
    wordIds: number[],
    toSpeaker: number | "new",
    name?: string
  ) => void;
  /** Move a turn's start to `targetWordId` (boundary with the previous turn). */
  moveSpeakerLabel: (turnStartWordId: number, targetWordId: number) => void;
  /** Merge all of `fromId` into `toId` across the project. */
  replaceSpeakerInProject: (fromId: number, toId: number) => void;
  /** Remove a speaker; their turns join the speaker above in the script. */
  removeSpeakerFromProject: (id: number) => void;
  deleteWords: (ids: number[]) => void;
  restoreWords: (ids: number[]) => void;
  /** Cut arbitrary time ranges (e.g. detected silences) as manual cuts. */
  cutRanges: (ranges: TimeRange[]) => void;
  /** Restore arbitrary cut ranges (manual cuts + covered deleted words). */
  restoreRanges: (ranges: TimeRange[]) => void;
  /** Cut the currently selected timeline clip out of the edited media. */
  deleteSelectedClip: () => boolean;
  /** Restore the currently selected cut range (deleted clip / silence). */
  restoreSelectedCut: () => boolean;
  /** Replace the selected (contiguous) words with corrected text. */
  correctWords: (ids: number[], text: string) => void;
  /** Nudge a word's start/end on the timeline (may steal time from neighbors). */
  adjustWordBounds: (id: number, start: number, end: number) => void;
  /** Insert a scene boundary at the playhead. */
  splitAtPlayhead: () => boolean;
  /** Remove a scene boundary by id (join adjacent clips). */
  removeSceneBoundary: (id: number) => void;
  /**
   * Move one edge of a kept region from `from` to `to` (original-media times).
   * `edge` names the side that stays kept ("in" = the clip to the right of the
   * edge, "out" = the clip to the left), which is what decides whether the move
   * cuts or reclaims. Edges are addressed by time, not clip index, because a
   * trim can merge or split clips mid-drag and renumber them.
   */
  trimEdge: (edge: "in" | "out", from: number, to: number) => void;
  setSelectedClipIndex: (index: number | null) => void;
  setSelectedCutIndex: (index: number | null) => void;
  setSelectedWords: (ids: number[]) => void;
  /** Start a drag gesture so subsequent edits share one undo entry. */
  beginGesture: () => void;
  /** End the current drag gesture. */
  endGesture: () => void;
  undo: () => void;
  redo: () => void;
  toggleShowDeleted: () => void;
  setCurrentTime: (t: number) => void;
  seekTo: (t: number) => void;
  setPlaying: (p: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  setVideoEl: (el: HTMLMediaElement | null) => void;
  /** Play/pause, skipping out of cut ranges and restarting from the start if parked at the end. */
  togglePlayback: () => void;
  /** Replace the current export result, freeing the previous one. */
  setExportResult: (result: ExportResult | null) => void;
  setExportOpen: (open: boolean) => void;
  reset: () => void;
}

function bumpAutosave() {
  // Dynamic import avoids a circular dependency with lib/autosave.ts.
  void import("./autosave").then((m) => m.scheduleProjectAutosave());
}

/**
 * How many undo steps to keep.
 *
 * Snapshots share structure with the live state, but every edit replaces the
 * words array wholesale, so each entry pins a distinct copy — on an hour-long
 * transcript that is a few megabytes per step. Unbounded, a long editing
 * session grows without limit and never gives any of it back. A hundred steps
 * is far more than anyone walks back through interactively.
 */
const MAX_UNDO_STEPS = 100;

/** Append to the undo stack, dropping the oldest entries past the cap. */
function pushHistory(past: EditSnapshot[], entry: EditSnapshot): EditSnapshot[] {
  const next = [...past, entry];
  return next.length > MAX_UNDO_STEPS ? next.slice(next.length - MAX_UNDO_STEPS) : next;
}

function snapshotOf(s: {
  words: Word[];
  speakers: SpeakerInfo[];
  manualCuts: ManualCut[];
  sceneBoundaries: SceneBoundary[];
  overlays: ImageOverlay[];
}): EditSnapshot {
  return {
    words: s.words,
    speakers: s.speakers,
    manualCuts: s.manualCuts,
    sceneBoundaries: s.sceneBoundaries,
    overlays: s.overlays,
  };
}

function snapshotsEqual(a: EditSnapshot, b: EditSnapshot): boolean {
  return (
    a.words === b.words &&
    a.speakers === b.speakers &&
    a.manualCuts === b.manualCuts &&
    a.sceneBoundaries === b.sceneBoundaries &&
    a.overlays === b.overlays
  );
}

function videoFrameSize(el: HTMLMediaElement | null): { width: number; height: number } {
  if (el && "videoWidth" in el) {
    const video = el as HTMLVideoElement;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      return { width: video.videoWidth, height: video.videoHeight };
    }
  }
  return { width: 1920, height: 1080 };
}

function createAssetUrl(blob: Blob): string {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return "";
  return URL.createObjectURL(blob);
}

function revokeAssetUrls(assets: ImageAsset[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const asset of assets) {
    if (asset.url.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(asset.url);
      } catch {
        // Already unloaded.
      }
    }
  }
}

function maxId(items: Array<{ id: number }>, fallback = 1): number {
  return items.reduce((m, x) => Math.max(m, x.id), fallback - 1) + 1;
}

function pushEdit(
  get: () => EditorState,
  set: (
    partial:
      | Partial<EditorState>
      | ((s: EditorState) => Partial<EditorState>)
  ) => void,
  next: Partial<
    Pick<
      EditorState,
      | "words"
      | "speakers"
      | "manualCuts"
      | "sceneBoundaries"
      | "overlays"
      | "selectedClipIndex"
      | "selectedCutIndex"
      | "selectedOverlayId"
      | "selectedWordIds"
      | "nextManualCutId"
      | "nextBoundaryId"
      | "nextOverlayId"
    >
  >
) {
  const s = get();
  if (s.gestureActive) {
    // Coalesce into the snapshot already pushed by beginGesture.
    set({ future: [], ...next });
  } else {
    set({
      past: pushHistory(s.past, snapshotOf(s)),
      future: [],
      ...next,
    });
  }
  bumpAutosave();
}

export const useEditorStore = create<EditorState>((set, get) => ({
  videoFile: null,
  mediaUrl: null,
  mediaKind: null,
  duration: 0,
  waveform: null,
  hasAudio: false,
  source: "base",
  transcriptLanguage: DEFAULT_TRANSCRIPT_LANGUAGE,
  speakerCount: null,
  pendingTranscript: null,
  projectId: null,
  skipTranscription: false,

  status: "idle",
  progress: { message: "", value: null },
  partialText: "",
  error: null,

  words: [],
  speakers: [],
  manualCuts: [],
  sceneBoundaries: [],
  assets: [],
  overlays: [],
  selectedOverlayId: null,
  nextAssetId: 1,
  nextOverlayId: 1,
  draggingAssetId: null,
  showDeleted: true,
  past: [],
  future: [],
  selectedClipIndex: null,
  selectedCutIndex: null,
  selectedWordIds: [],
  nextManualCutId: 1,
  nextBoundaryId: 1,
  gestureActive: false,

  currentTime: 0,
  playing: false,
  playbackRate: 1,
  videoEl: null,

  exportResult: null,
  exportOpen: false,

  loadVideo: (file, options) => {
    const kind = detectMediaKind(file);
    if (!kind) return;
    const imported = options?.words;
    if (imported && imported.length === 0) return;
    const prev = get().mediaUrl;
    if (prev) URL.revokeObjectURL(prev);
    const prevFile = get().videoFile;
    releaseMediaResources(prevFile === file ? null : prevFile, get().exportResult);
    const current = get().source;
    const speakers = imported
      ? speakersFromWords(imported, options?.speakers ?? [])
      : [];
    revokeAssetUrls(get().assets);
    set({
      videoFile: file,
      mediaUrl: URL.createObjectURL(file),
      mediaKind: kind,
      projectId: null,
      skipTranscription: Boolean(imported),
      source: imported ? "import" : isModelId(current) ? current : "base",
      pendingTranscript: null,
      status: "preparing",
      progress: {
        message: imported
          ? en["progress.loadingMedia"]
          : en["progress.loadingMediaEngine"],
        value: null,
      },
      words: imported ? imported : [],
      speakers,
      manualCuts: [],
      sceneBoundaries: [],
      assets: [],
      overlays: [],
      selectedOverlayId: null,
      nextAssetId: 1,
      nextOverlayId: 1,
      draggingAssetId: null,
      past: [],
      future: [],
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
      nextManualCutId: 1,
      nextBoundaryId: 1,
      gestureActive: false,
      partialText: "",
      error: null,
      currentTime: 0,
      exportResult: null,
      waveform: null,
      hasAudio: false,
      duration: 0,
    });
    // Funnel step between opening the app and getting a transcript. `kind` and
    // `source` are fixed vocabulary — nothing derived from the file itself.
    trackEvent("project_created", {
      kind,
      source: imported ? "import" : "asr",
    });
  },

  openProject: async (id) => {
    const record = await getProject(id);
    if (!record) throw new Error(en["error.projectMissing"]);
    const file = fileFromProject(record);
    // The bytes come back from IndexedDB, but the desktop engine would rather
    // read the original off disk than copy them out again — if it's unchanged.
    if (record.sourcePath && record.sourceSize === record.media.size) {
      setSourceHint(file, {
        path: record.sourcePath,
        size: record.sourceSize,
        mtime: record.sourceMtime ?? 0,
      });
    }
    const prev = get().mediaUrl;
    if (prev) URL.revokeObjectURL(prev);
    releaseMediaResources(get().videoFile, get().exportResult);
    revokeAssetUrls(get().assets);
    const manualCuts = record.manualCuts ?? [];
    const sceneBoundaries = record.sceneBoundaries ?? [];
    const speakers = speakersFromWords(record.words, record.speakers ?? []);
    const assets: ImageAsset[] = (record.assets ?? []).map((asset) => ({
      ...asset,
      url: createAssetUrl(asset.blob),
    }));
    const overlays = pruneOrphanOverlays(
      record.overlays ?? [],
      new Set(assets.map((asset) => asset.id))
    );
    set({
      videoFile: file,
      mediaUrl: URL.createObjectURL(file),
      mediaKind: record.mediaKind,
      duration: record.duration,
      source: isTranscriptSource(record.source) ? record.source : "base",
      transcriptLanguage: isTranscriptLanguage(record.transcriptLanguage)
        ? record.transcriptLanguage
        : DEFAULT_TRANSCRIPT_LANGUAGE,
      speakerCount: isSpeakerCountPreference(record.speakerCount)
        ? record.speakerCount
        : loadSpeakerCountPreference(),
      projectId: record.id,
      skipTranscription: true,
      pendingTranscript: null,
      status: "preparing",
      progress: { message: en["progress.loadingMediaEngine"], value: null },
      words: record.words,
      speakers,
      manualCuts,
      sceneBoundaries,
      assets,
      overlays,
      selectedOverlayId: null,
      nextAssetId: maxId(assets, 1),
      nextOverlayId: maxId(overlays, 1),
      draggingAssetId: null,
      showDeleted: record.showDeleted,
      past: [],
      future: [],
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
      nextManualCutId: maxId(manualCuts, 1),
      nextBoundaryId: maxId(sceneBoundaries, 1),
      partialText: "",
      error: null,
      currentTime: 0,
      playing: false,
      exportResult: null,
      exportOpen: false,
      waveform: null,
      hasAudio: false,
    });
  },

  removeProject: async (id) => {
    await deleteProject(id);
    if (get().projectId === id) {
      get().reset();
    }
  },

  setSource: (source) => {
    if (isModelId(source)) {
      saveModelPreference(source);
      set({ source, pendingTranscript: null });
    } else {
      set({ source });
    }
  },
  setTranscriptLanguage: (transcriptLanguage) => {
    saveTranscriptLanguagePreference(transcriptLanguage);
    set({ transcriptLanguage });
  },
  setSpeakerCount: (speakerCount) => {
    saveSpeakerCountPreference(speakerCount);
    set({ speakerCount });
    if (get().status === "ready") bumpAutosave();
  },
  setPendingTranscript: (pendingTranscript) => set({ pendingTranscript }),
  setDuration: (duration) => {
    set({ duration });
    if (get().status === "ready") bumpAutosave();
  },
  setAudio: (audio) =>
    set({
      waveform: audio && audio.length > 0 ? buildWaveformPeaks(audio) : null,
      hasAudio: audio !== null,
    }),
  setStatus: (status) => {
    set({ status });
    if (status === "ready") bumpAutosave();
  },
  setProgress: (progress) => set({ progress }),
  setPartialText: (partialText) => set({ partialText }),
  setError: (message) => set({ status: "error", error: message }),
  setWords: (words, speakers) => {
    set({
      words,
      speakers: speakersFromWords(words, speakers ?? []),
      manualCuts: [],
      sceneBoundaries: [],
      past: [],
      future: [],
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
    });
    if (get().status === "ready") bumpAutosave();
  },
  importWords: (words, speakers) => {
    if (words.length === 0) return;
    const { status } = get();
    if (
      status !== "ready" &&
      status !== "error" &&
      status !== "transcribing"
    ) {
      return;
    }
    // Stop Whisper if it was still running.
    void import("@/hooks/useTranscriber").then((m) => m.cancelTranscription());
    set({
      words,
      speakers: speakersFromWords(words, speakers ?? []),
      manualCuts: [],
      sceneBoundaries: [],
      past: [],
      future: [],
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
      partialText: "",
      error: null,
      status: "ready",
      progress: { message: "", value: null },
      skipTranscription: true,
      source: "import",
    });
    bumpAutosave();
  },

  addAsset: (input) => {
    const s = get();
    const id = s.nextAssetId;
    const asset: ImageAsset = {
      id,
      name: input.name,
      mime: input.mime,
      width: input.width,
      height: input.height,
      blob: input.blob,
      url: createAssetUrl(input.blob),
    };
    set({ assets: [...s.assets, asset], nextAssetId: id + 1 });
    bumpAutosave();
    return id;
  },

  removeAsset: (id) => {
    const s = get();
    const asset = s.assets.find((a) => a.id === id);
    if (!asset) return;
    if (asset.url.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(asset.url);
      } catch {
        // Already unloaded.
      }
    }
    // Library images are not undoable, so overlays that show this image go
    // away for good. Undo/redo also prune snapshots that still name it, so an
    // undone deletion can never bring back an overlay with no image.
    const overlays = s.overlays.filter((o) => o.assetId !== id);
    const removedSelection =
      s.selectedOverlayId != null &&
      !overlays.some((o) => o.id === s.selectedOverlayId);
    set({
      assets: s.assets.filter((a) => a.id !== id),
      overlays,
      selectedOverlayId: removedSelection ? null : s.selectedOverlayId,
      draggingAssetId: s.draggingAssetId === id ? null : s.draggingAssetId,
      future: [],
    });
    bumpAutosave();
  },

  setDraggingAsset: (draggingAssetId) => {
    if (get().draggingAssetId === draggingAssetId) return;
    set({ draggingAssetId });
  },

  createOverlayFromSelection: (assetId, wordIds) => {
    const s = get();
    if (s.mediaKind !== "video") return null;
    const asset = s.assets.find((a) => a.id === assetId);
    if (!asset) return null;
    const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
    const range = selectionTimeRange(s.words, wordIds, cuts, s.duration);
    if (!range) return null;
    const frame = videoFrameSize(s.videoEl);
    const box = fitOverlayBox(asset.width, asset.height, frame.width, frame.height);
    const id = s.nextOverlayId;
    const overlay: ImageOverlay = {
      id,
      assetId,
      start: range.start,
      end: range.end,
      ...box,
    };
    pushEdit(get, set, {
      overlays: [...s.overlays, overlay],
      nextOverlayId: id + 1,
      selectedOverlayId: id,
      selectedWordIds: [],
      selectedCutIndex: null,
      selectedClipIndex: null,
    });
    get().seekTo(range.start);
    return id;
  },

  updateOverlayBox: (id, box) => {
    const s = get();
    const current = s.overlays.find((o) => o.id === id);
    if (!current) return;
    const updated: ImageOverlay = {
      ...current,
      ...clampOverlayBox({ ...current, ...box }),
    };
    if (
      Math.abs(updated.x - current.x) < 1e-6 &&
      Math.abs(updated.y - current.y) < 1e-6 &&
      Math.abs(updated.width - current.width) < 1e-6 &&
      Math.abs(updated.height - current.height) < 1e-6
    ) {
      return;
    }
    pushEdit(get, set, {
      overlays: s.overlays.map((o) => (o.id === id ? updated : o)),
    });
  },

  setOverlayTiming: (id, start, end) => {
    const s = get();
    const current = s.overlays.find((o) => o.id === id);
    if (!current || s.duration <= 0) return;
    const nextStart = Math.max(0, Math.min(start, s.duration));
    const nextEnd = Math.max(0, Math.min(end, s.duration));
    if (nextEnd - nextStart < 1e-3) return;
    if (
      Math.abs(nextStart - current.start) < 1e-4 &&
      Math.abs(nextEnd - current.end) < 1e-4
    ) {
      return;
    }
    pushEdit(get, set, {
      overlays: s.overlays.map((o) =>
        o.id === id ? { ...o, start: nextStart, end: nextEnd } : o
      ),
    });
  },

  replaceOverlayAsset: (id, assetId) => {
    const s = get();
    const current = s.overlays.find((o) => o.id === id);
    const asset = s.assets.find((a) => a.id === assetId);
    if (!current || !asset) return;
    const frame = videoFrameSize(s.videoEl);
    const box = reboxForAsset(current, asset.width, asset.height, frame.width, frame.height);
    const next: ImageOverlay = { ...current, assetId, ...box };
    if (
      next.assetId === current.assetId &&
      Math.abs(next.width - current.width) < 1e-6 &&
      Math.abs(next.height - current.height) < 1e-6
    ) {
      return;
    }
    pushEdit(get, set, {
      overlays: s.overlays.map((o) => (o.id === id ? next : o)),
    });
  },

  removeOverlay: (id) => {
    const s = get();
    if (!s.overlays.some((o) => o.id === id)) return;
    pushEdit(get, set, {
      overlays: s.overlays.filter((o) => o.id !== id),
      selectedOverlayId: s.selectedOverlayId === id ? null : s.selectedOverlayId,
    });
  },

  setSelectedOverlayId: (selectedOverlayId) =>
    set({
      selectedOverlayId,
      ...(selectedOverlayId != null
        ? { selectedWordIds: [], selectedCutIndex: null, selectedClipIndex: null }
        : {}),
    }),

  applyDetectedSpeakers: (speakerIds) => {
    const s = get();
    if (s.words.length === 0 || speakerIds.length !== s.words.length) return;
    let changed = false;
    const nextWords = s.words.map((w, i) => {
      const nextSpeaker = speakerIds[i] >= 0 ? speakerIds[i] : 0;
      if (w.speaker !== nextSpeaker) changed = true;
      return w.speaker === nextSpeaker ? w : { ...w, speaker: nextSpeaker };
    });
    const usedIds = new Set(nextWords.map((w) => w.speaker));
    const retained = s.speakers.filter((sp) => usedIds.has(sp.id));
    const nextSpeakers = speakersFromWords(nextWords, retained);
    if (!changed && nextSpeakers.length === s.speakers.length) return;
    pushEdit(get, set, {
      words: nextWords,
      speakers: nextSpeakers,
    });
  },

  prepareRetranscribe: () => {
    set({
      skipTranscription: false,
      status: "preparing",
      progress: { message: en["progress.extractingAudio"], value: null },
      partialText: "",
      error: null,
    });
  },

  renameSpeaker: (id, name) => {
    const { speakers, words } = get();
    const next = renameSpeakerEntry(speakers, id, name);
    if (next === speakers) return;
    pushEdit(get, set, {
      speakers: speakersFromWords(words, next),
    });
  },

  addSpeaker: (name) => {
    const { speakers } = get();
    const trimmed = name?.trim();
    if (trimmed) {
      const existing = findSpeakerByName(speakers, trimmed);
      if (existing) return existing.id;
    }
    const { speakers: next, id } = addSpeakerEntry(speakers, name);
    pushEdit(get, set, { speakers: next });
    return id;
  },

  reassignWordsToSpeaker: (ids, toSpeaker) => {
    if (ids.length === 0) return;
    const s = get();
    const words = reassignWords(s.words, ids, toSpeaker);
    if (words === s.words) return;
    const speakers = speakersFromWords(words, s.speakers);
    pushEdit(get, set, { words, speakers });
  },

  changeTurnSpeaker: (wordIds, toSpeaker, name) => {
    if (wordIds.length === 0) return;
    const s = get();
    let speakers = s.speakers;
    let targetId: number;
    if (toSpeaker === "new") {
      const added = addSpeakerEntry(speakers, name);
      speakers = added.speakers;
      targetId = added.id;
    } else {
      targetId = toSpeaker;
      if (name && name.trim()) {
        speakers = renameSpeakerEntry(speakers, targetId, name);
      } else if (!speakers.some((sp) => sp.id === targetId)) {
        speakers = speakersFromWords(
          s.words,
          [...speakers, { id: targetId, name: `Speaker ${targetId + 1}` }]
        );
      }
    }
    const words = reassignWords(s.words, wordIds, targetId);
    if (words === s.words && speakers === s.speakers) return;
    pushEdit(get, set, {
      words,
      speakers: speakersFromWords(words, speakers),
    });
  },

  moveSpeakerLabel: (turnStartWordId, targetWordId) => {
    const { words } = get();
    const next = moveSpeakerBoundary(words, turnStartWordId, targetWordId);
    if (!next) return;
    pushEdit(get, set, { words: next });
  },

  replaceSpeakerInProject: (fromId, toId) => {
    const s = get();
    const result = replaceSpeakerEntry(s.words, s.speakers, fromId, toId);
    if (!result) return;
    pushEdit(get, set, {
      words: result.words,
      speakers: speakersFromWords(result.words, result.speakers),
    });
  },

  removeSpeakerFromProject: (id) => {
    const s = get();
    const result = removeSpeakerEntry(s.words, s.speakers, id);
    if (!result) return;
    pushEdit(get, set, {
      words: result.words,
      speakers: speakersFromWords(result.words, result.speakers),
    });
  },

  deleteWords: (ids) => {
    if (ids.length === 0) return;
    const { words } = get();
    const idSet = new Set(ids);
    pushEdit(get, set, {
      words: words.map((w) =>
        idSet.has(w.id) && !w.deleted ? { ...w, deleted: true } : w
      ),
      selectedCutIndex: null,
    });
  },
  cutRanges: (ranges) => {
    const usable = ranges.filter((r) => r.end - r.start > 1e-4);
    if (usable.length === 0) return;
    const s = get();
    let words = s.words;
    let manualCuts = s.manualCuts;
    let nextManualCutId = s.nextManualCutId;
    for (const r of usable) {
      const added = addManualCut(manualCuts, r.start, r.end, nextManualCutId);
      manualCuts = added.cuts;
      nextManualCutId = added.nextId;
      words = deleteWordsCoveredBy(words, r.start, r.end);
    }
    pushEdit(get, set, {
      words,
      manualCuts,
      nextManualCutId,
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
    });
  },
  restoreRanges: (ranges) => {
    const s = get();
    const result = restoreRangesResult(
      s.words,
      s.manualCuts,
      ranges,
      s.nextManualCutId
    );
    if (!result) return;
    pushEdit(get, set, {
      words: result.words,
      manualCuts: result.manualCuts,
      nextManualCutId: result.nextCutId,
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
    });
  },
  deleteSelectedClip: () => {
    const s = get();
    if (s.selectedClipIndex == null || s.duration <= 0) return false;
    const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
    const clips = getClipSegments(
      getKeepRanges(cuts, s.duration),
      s.sceneBoundaries
    );
    const clip = clips.find((c) => c.index === s.selectedClipIndex);
    if (!clip || clip.end - clip.start <= 1e-4) return false;
    get().cutRanges([{ start: clip.start, end: clip.end }]);
    return true;
  },
  restoreSelectedCut: () => {
    const s = get();
    if (s.selectedCutIndex == null || s.duration <= 0) return false;
    const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
    const cut = cuts[s.selectedCutIndex];
    if (!cut || cut.end - cut.start <= 1e-4) return false;
    get().restoreRanges([{ start: cut.start, end: cut.end }]);
    return true;
  },
  restoreWords: (ids) => {
    if (ids.length === 0) return;
    const s = get();
    const idSet = new Set(ids);
    const restored = s.words.filter((w) => idSet.has(w.id));
    if (restored.length === 0) return;

    // Pull manual cuts off the restored words so transcript restore also
    // brings the audio back (trim-created cuts would otherwise remain).
    let manualCuts = s.manualCuts;
    let nextManualCutId = s.nextManualCutId;
    for (const w of restored) {
      const shrunk = shrinkManualCuts(
        manualCuts,
        w.start,
        w.end,
        nextManualCutId
      );
      manualCuts = shrunk.cuts;
      nextManualCutId = shrunk.nextId;
    }

    const words = s.words.map((w) =>
      idSet.has(w.id) ? { ...w, deleted: false } : w
    );

    pushEdit(get, set, {
      words,
      manualCuts,
      nextManualCutId,
      selectedCutIndex: null,
    });
  },
  correctWords: (ids, text) => {
    const { words } = get();
    const tokens = text.split(/\s+/).filter(Boolean);
    if (ids.length === 0 || tokens.length === 0) return;
    const idSet = new Set(ids);
    const indices = words.reduce<number[]>((acc, w, i) => {
      if (idSet.has(w.id)) acc.push(i);
      return acc;
    }, []);
    if (indices.length === 0) return;
    // Replace the whole contiguous slice covered by the selection.
    const from = indices[0];
    const to = indices[indices.length - 1];
    const selected = words.slice(from, to + 1);
    if (selected.map((w) => w.text).join(" ") === tokens.join(" ")) return;

    // Distribute the original time span across the new words in proportion
    // to their character length.
    const spanStart = selected[0].start;
    const spanEnd = selected[selected.length - 1].end;
    const span = Math.max(0.02, spanEnd - spanStart);
    const totalChars = tokens.reduce((acc, t) => acc + t.length, 0);
    let nextId = words.reduce((m, w) => Math.max(m, w.id), 0) + 1;
    let cursor = spanStart;
    const replacement: Word[] = tokens.map((t) => {
      const dur = (span * t.length) / totalChars;
      const word: Word = {
        id: nextId++,
        text: t,
        start: cursor,
        end: Math.min(spanEnd, cursor + dur),
        speaker: selected[0].speaker,
        // A correction implies the words are wanted, unless the whole
        // selection was already cut.
        deleted: selected.every((w) => w.deleted),
      };
      cursor = word.end;
      return word;
    });
    replacement[replacement.length - 1].end = spanEnd;

    pushEdit(get, set, {
      words: [...words.slice(0, from), ...replacement, ...words.slice(to + 1)],
      // The corrected span is new words with new ids; nothing to stay selected.
      selectedWordIds: [],
    });
  },

  adjustWordBounds: (id, start, end) => {
    const { words, duration } = get();
    const next = applyWordBounds(words, id, start, end, duration);
    if (!next) return;
    pushEdit(get, set, { words: next });
  },

  splitAtPlayhead: () => {
    const s = get();
    const t = s.currentTime;
    const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
    if (!canSplitAt(t, s.duration, cuts, s.sceneBoundaries)) return false;
    const id = s.nextBoundaryId;
    pushEdit(get, set, {
      sceneBoundaries: [...s.sceneBoundaries, { id, time: t }].sort(
        (a, b) => a.time - b.time
      ),
      nextBoundaryId: id + 1,
    });
    return true;
  },

  removeSceneBoundary: (id) => {
    const { sceneBoundaries } = get();
    if (!sceneBoundaries.some((b) => b.id === id)) return;
    pushEdit(get, set, {
      sceneBoundaries: sceneBoundaries.filter((b) => b.id !== id),
      selectedClipIndex: null,
      selectedCutIndex: null,
    });
  },

  trimEdge: (edge, from, to) => {
    const s = get();
    const result = trimEdgeResult(
      s.words,
      s.manualCuts,
      edge,
      from,
      to,
      s.nextManualCutId
    );
    if (!result) return;

    // A split point sitting on the dragged edge *is* that edge — it has to move
    // with it, or the span the drag reclaims becomes an orphan clip.
    const sceneBoundaries = carrySceneBoundaries(s.sceneBoundaries, from, to);

    // Clip indices shift whenever a trim merges or splits keep ranges, so
    // re-find the clip that owns the moved edge instead of keeping an index.
    const clips = getClipSegments(
      getKeepRanges(
        getCutRanges(result.words, s.duration, result.manualCuts),
        s.duration
      ),
      sceneBoundaries
    );
    const owner =
      clips.find((c) => Math.abs((edge === "in" ? c.start : c.end) - to) < 1e-3) ??
      clips.find((c) => to >= c.start && to <= c.end);

    pushEdit(get, set, {
      words: result.words,
      manualCuts: result.manualCuts,
      sceneBoundaries,
      nextManualCutId: result.nextCutId,
      selectedClipIndex: owner?.index ?? s.selectedClipIndex,
      selectedCutIndex: null,
    });
  },

  setSelectedClipIndex: (selectedClipIndex) =>
    set({
      selectedClipIndex,
      ...(selectedClipIndex != null
        ? { selectedCutIndex: null, selectedOverlayId: null }
        : {}),
    }),

  setSelectedCutIndex: (selectedCutIndex) =>
    set({
      selectedCutIndex,
      ...(selectedCutIndex != null
        ? { selectedClipIndex: null, selectedOverlayId: null }
        : {}),
    }),

  setSelectedWords: (selectedWordIds) =>
    set({
      selectedWordIds,
      // A fresh word selection from the transcript supersedes a prior cut pick.
      // Timeline cut-word clicks re-select the cut afterward.
      ...(selectedWordIds.length > 0
        ? { selectedCutIndex: null, selectedOverlayId: null }
        : {}),
    }),

  beginGesture: () => {
    const s = get();
    if (s.gestureActive) return;
    set({
      gestureActive: true,
      past: pushHistory(s.past, snapshotOf(s)),
      future: [],
    });
  },
  endGesture: () => {
    const s = get();
    if (!s.gestureActive) return;
    const last = s.past[s.past.length - 1];
    if (last && snapshotsEqual(last, snapshotOf(s))) {
      // No net change — drop the empty undo entry.
      set({ gestureActive: false, past: s.past.slice(0, -1) });
    } else {
      set({ gestureActive: false });
      bumpAutosave();
    }
  },

  undo: () => {
    const {
      past,
      future,
      words,
      speakers,
      manualCuts,
      sceneBoundaries,
      overlays,
      assets,
    } = get();
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    set({
      words: prev.words,
      speakers: prev.speakers,
      manualCuts: prev.manualCuts,
      sceneBoundaries: prev.sceneBoundaries,
      overlays: pruneOrphanOverlays(
        prev.overlays,
        new Set(assets.map((asset) => asset.id))
      ),
      past: past.slice(0, -1),
      future: [
        { words, speakers, manualCuts, sceneBoundaries, overlays },
        ...future,
      ],
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedOverlayId: null,
      selectedWordIds: [],
      gestureActive: false,
    });
    bumpAutosave();
  },
  redo: () => {
    const {
      past,
      future,
      words,
      speakers,
      manualCuts,
      sceneBoundaries,
      overlays,
      assets,
    } = get();
    if (future.length === 0) return;
    const next = future[0];
    set({
      words: next.words,
      speakers: next.speakers,
      manualCuts: next.manualCuts,
      sceneBoundaries: next.sceneBoundaries,
      overlays: pruneOrphanOverlays(
        next.overlays,
        new Set(assets.map((asset) => asset.id))
      ),
      future: future.slice(1),
      past: pushHistory(past, {
        words,
        speakers,
        manualCuts,
        sceneBoundaries,
        overlays,
      }),
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedOverlayId: null,
      selectedWordIds: [],
      gestureActive: false,
    });
    bumpAutosave();
  },
  toggleShowDeleted: () => {
    set((s) => ({ showDeleted: !s.showDeleted }));
    bumpAutosave();
  },

  setCurrentTime: (currentTime) => set({ currentTime }),
  seekTo: (time) => {
    const media = get().videoEl;
    if (media) media.currentTime = time;
    set({ currentTime: time });
  },
  setPlaying: (playing) => set({ playing }),
  setPlaybackRate: (playbackRate) => set({ playbackRate }),
  setVideoEl: (videoEl) => set({ videoEl }),
  togglePlayback: () => {
    const s = get();
    const media = s.videoEl;
    if (!media) return;
    if (media.paused) {
      const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
      const cut = cutRangeAt(media.currentTime, cuts);
      if (cut) media.currentTime = cut.end + PLAYHEAD_EPSILON_S;
      if (media.currentTime >= media.duration - 0.05) media.currentTime = 0;
      void media.play();
    } else {
      media.pause();
    }
  },
  setExportResult: (exportResult) => {
    const prev = get().exportResult;
    // Updating a result (e.g. recording where it was saved) keeps its file.
    if (prev && !(exportResult && sameExportResource(prev, exportResult))) {
      disposeExportResult(prev);
    }
    set({ exportResult });
  },
  setExportOpen: (exportOpen) => set({ exportOpen }),

  reset: () => {
    const { mediaUrl, videoFile, exportResult, assets } = get();
    if (mediaUrl) URL.revokeObjectURL(mediaUrl);
    releaseMediaResources(videoFile, exportResult);
    revokeAssetUrls(assets);
    set({
      videoFile: null,
      mediaUrl: null,
      mediaKind: null,
      duration: 0,
      waveform: null,
      hasAudio: false,
      source: loadModelPreference(),
      transcriptLanguage: loadTranscriptLanguagePreference(),
      speakerCount: loadSpeakerCountPreference(),
      pendingTranscript: null,
      projectId: null,
      skipTranscription: false,
      status: "idle",
      progress: { message: "", value: null },
      partialText: "",
      error: null,
      words: [],
      speakers: [],
      manualCuts: [],
      sceneBoundaries: [],
      assets: [],
      overlays: [],
      selectedOverlayId: null,
      nextAssetId: 1,
      nextOverlayId: 1,
      draggingAssetId: null,
      past: [],
      future: [],
      selectedClipIndex: null,
      selectedCutIndex: null,
      selectedWordIds: [],
      nextManualCutId: 1,
      nextBoundaryId: 1,
      gestureActive: false,
      currentTime: 0,
      playing: false,
      exportResult: null,
      exportOpen: false,
    });
  },
}));

/** Apply the stored model preference after mount (avoids SSR/localStorage mismatch). */
export function hydrateModelPreference() {
  const stored = loadModelPreference();
  const current = useEditorStore.getState().source;
  // Don't clobber an in-progress import selection.
  if (current === "import" || stored === current) return;
  useEditorStore.setState({ source: stored });
}

/** Apply the stored transcript language after mount (avoids SSR/localStorage mismatch). */
export function hydrateTranscriptLanguagePreference() {
  const stored = loadTranscriptLanguagePreference();
  if (stored !== useEditorStore.getState().transcriptLanguage) {
    useEditorStore.setState({ transcriptLanguage: stored });
  }
}

/** Apply the stored speaker-count preference after mount (avoids SSR/localStorage mismatch). */
export function hydrateSpeakerCountPreference() {
  const stored = loadSpeakerCountPreference();
  if (stored !== useEditorStore.getState().speakerCount) {
    useEditorStore.setState({ speakerCount: stored });
  }
}

// DevTools / Playwright: inspect and drive the editor store from the console.
if (typeof window !== "undefined" && process.env.NODE_ENV === "development") {
  (window as unknown as { __rescriptStore?: typeof useEditorStore }).__rescriptStore =
    useEditorStore;
}
