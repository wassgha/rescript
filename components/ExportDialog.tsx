"use client";

import { useCallback, useMemo, useState } from "react";
import {
  Clapperboard,
  Download,
  FileText,
  Film,
  FolderOpen,
  Music,
  X,
} from "lucide-react";
import { useEditorStore, type ExportResult } from "@/lib/store";
import { reportError } from "@/lib/sentry";
import { trackEvent } from "@/lib/telemetry";
import { formatTime, getCutRanges, getEditedDuration, getKeepRanges } from "@/lib/edits";
import {
  defaultExportResolution,
  type AudioExportFormat,
  type VideoExportFormat,
  type VideoExportResolution,
} from "@/lib/exportArgs";
import {
  activeMediaEngine,
  exportMedia,
  type MediaEngine,
  type MediaExportOptions,
  type MediaExportResult,
} from "@/lib/mediaEngine";
import {
  discardNativeExport,
  revealNativeExport,
  saveNativeExport,
  saveNativeExports,
} from "@/lib/nativeMedia";
import {
  clipFileName,
  getClipListParts,
  getExportParts,
  partDuration,
  partFileName,
} from "@/lib/exportParts";
import type { ExportFileMode } from "@/lib/store";
import { zipStore } from "@/lib/zipStore";
import {
  downloadTranscript,
  type TranscriptFormat,
} from "@/lib/serializeTranscript";
import { speakersFromWords } from "@/lib/speakers";
import {
  downloadTimelineExport,
  TIMELINE_FORMATS,
  TIMELINE_FRAME_RATES,
  type TimelineExportFormat,
  type TimelineFrameRate,
} from "@/lib/serializeTimeline";
import { AAF_MAX_CLIPS } from "@/lib/aaf/patchAaf";
import { videoFrameRateFor } from "@/lib/media";
import { useCutRanges } from "@/hooks/useCutRanges";
import { useI18n } from "./I18nProvider";
import { localizeRuntimeMessage } from "@/lib/i18n";
import { en } from "@/lib/i18n/messages/en";

type ExportTab = "video" | "audio" | "transcript" | "timeline";

/** "Show in Finder" / "Show in Explorer" / "Show in folder", by desktop OS. */
function revealLabelKey():
  | "export.showInFinder"
  | "export.showInExplorer"
  | "export.showInFolder" {
  const platform =
    typeof window === "undefined" ? undefined : window.rescriptDesktop?.platform;
  if (platform === "darwin") return "export.showInFinder";
  if (platform === "win32") return "export.showInExplorer";
  return "export.showInFolder";
}

/** Document formats that support an optional timestamps toggle. */
const DOC_FORMATS = new Set<TranscriptFormat>(["txt", "md", "docx", "pdf"]);
/** Caption formats that support the short-cues toggle. */
const SUBTITLE_FORMATS = new Set<TranscriptFormat>(["srt", "vtt"]);

const VIDEO_FORMATS: { value: VideoExportFormat; label: string }[] = [
  { value: "mp4", label: "MP4" },
  { value: "webm", label: "WebM" },
];

const VIDEO_RESOLUTIONS: { value: VideoExportResolution; label: string }[] = [
  { value: "original", label: "Original" },
  { value: "720", label: "720p" },
  { value: "1080", label: "1080p" },
  { value: "2160", label: "4K" },
];

const AUDIO_FORMATS: { value: AudioExportFormat; label: string }[] = [
  { value: "m4a", label: "M4A" },
  { value: "mp3", label: "MP3" },
  { value: "wav", label: "WAV" },
];

/** Transcript + subtitle formats in one list (timestamps optional on docs). */
const TEXT_FORMATS: { value: TranscriptFormat; label: string }[] = [
  { value: "txt", label: "TXT" },
  { value: "md", label: "MD" },
  { value: "docx", label: "DOCX" },
  { value: "pdf", label: "PDF" },
  { value: "srt", label: "SRT" },
  { value: "vtt", label: "VTT" },
  { value: "json", label: "JSON" },
];

const TIMELINE_HELP_KEY: Record<
  TimelineExportFormat,
  | "export.timelineHelpResolve"
  | "export.timelineHelpPremiere"
  | "export.timelineHelpFcpx"
  | "export.timelineHelpAaf"
  | "export.timelineHelpReaper"
  | "export.timelineHelpSamplitude"
  | "export.timelineHelpBlender"
> = {
  resolve: "export.timelineHelpResolve",
  premiere: "export.timelineHelpPremiere",
  fcpx: "export.timelineHelpFcpx",
  aaf: "export.timelineHelpAaf",
  reaper: "export.timelineHelpReaper",
  samplitude: "export.timelineHelpSamplitude",
  blender: "export.timelineHelpBlender",
};

export default function ExportDialog() {
  const { t } = useI18n();
  const open = useEditorStore((s) => s.exportOpen);
  const setOpen = useEditorStore((s) => s.setExportOpen);
  const videoFile = useEditorStore((s) => s.videoFile);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const duration = useEditorStore((s) => s.duration);
  const words = useEditorStore((s) => s.words);
  const hasAudioTrack = useEditorStore((s) => s.hasAudio);
  const status = useEditorStore((s) => s.status);
  const setStatus = useEditorStore((s) => s.setStatus);
  const exportResult = useEditorStore((s) => s.exportResult);
  const setExportResult = useEditorStore((s) => s.setExportResult);
  const sceneBoundaries = useEditorStore((s) => s.sceneBoundaries);
  const clipList = useEditorStore((s) => s.clipList);
  const exportFileMode = useEditorStore((s) => s.exportFileMode);
  const setExportFileMode = useEditorStore((s) => s.setExportFileMode);

  const isAudioProject = mediaKind === "audio";
  const [tab, setTab] = useState<ExportTab>("video");
  const [videoFormat, setVideoFormat] = useState<VideoExportFormat>("mp4");
  // null until the user picks one: then the default follows the source, 1080p
  // for anything bigger (4K renders ~3.7× slower) and the source size otherwise.
  const [pickedResolution, setResolution] = useState<VideoExportResolution | null>(null);
  const videoEl = useEditorStore((s) => s.videoEl);
  const sourceVideo = videoEl && "videoWidth" in videoEl ? (videoEl as HTMLVideoElement) : null;
  const resolution =
    pickedResolution ??
    defaultExportResolution(sourceVideo?.videoWidth ?? 0, sourceVideo?.videoHeight ?? 0);
  const [audioFormat, setAudioFormat] = useState<AudioExportFormat>("m4a");
  const [textFormat, setTextFormat] = useState<TranscriptFormat>("txt");
  const [includeTimestamps, setIncludeTimestamps] = useState(false);
  const [shortCues, setShortCues] = useState(true);
  const [speakerLabels, setSpeakerLabels] = useState(true);
  const [timelineFormat, setTimelineFormat] =
    useState<TimelineExportFormat>("resolve");
  const [timelineFrameRate, setTimelineFrameRate] =
    useState<TimelineFrameRate>("30");
  const [timelineBusy, setTimelineBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** Engine of the current / last render — native renders say so in the copy. */
  const [renderEngine, setRenderEngine] = useState<MediaEngine | null>(null);
  const [saving, setSaving] = useState(false);
  /** Part being rendered in a parts export, for the progress label. */
  const [partProgress, setPartProgress] = useState<{ index: number; count: number } | null>(
    null
  );

  const cuts = useCutRanges();
  const editedDuration = useMemo(
    () => getEditedDuration(cuts, duration),
    [cuts, duration]
  );
  const keepRangeCount = useMemo(
    () => getKeepRanges(cuts, duration).length,
    [cuts, duration]
  );
  const keepRanges = useMemo(() => getKeepRanges(cuts, duration), [cuts, duration]);
  const parts = useMemo(
    () => getExportParts(keepRanges, sceneBoundaries),
    [keepRanges, sceneBoundaries]
  );
  /** Clip-list items with something left to export, with their list index. */
  const clipJobs = useMemo(() => {
    const ranges = getClipListParts(keepRanges, clipList);
    return clipList
      .map((item, index) => ({ item, index, ranges: ranges[index] }))
      .filter((job) => job.ranges.length > 0);
  }, [keepRanges, clipList]);
  // A mode that has nothing to divide by any more falls back to one file.
  const fileMode: ExportFileMode =
    (exportFileMode === "parts" && parts.length < 2) ||
    (exportFileMode === "clips" && clipJobs.length === 0)
      ? "single"
      : exportFileMode;
  const splitIntoParts = fileMode !== "single";
  const filesCount = (count: number) =>
    count === 1 ? t("export.filesCountOne") : t("export.filesCount", { count });
  const aafOverCap =
    timelineFormat === "aaf" && keepRangeCount > AAF_MAX_CLIPS;
  const timelineMeta = TIMELINE_FORMATS.find((f) => f.value === timelineFormat);
  const sourceFrameRate = videoFile ? videoFrameRateFor(videoFile) : null;
  const showTimelineFrameRate =
    (timelineMeta?.needsFrameRate ?? true) ||
    (timelineFormat === "blender" && !isAudioProject && !sourceFrameRate);
  const exporting = status === "exporting";
  const dialogBusy = exporting || timelineBusy || saving;
  const hasWords = words.length > 0;

  // Fall back when the remembered tab isn't valid for this project.
  const activeTab: ExportTab =
    tab === "video" && isAudioProject
      ? "audio"
      : tab === "audio" && !hasAudioTrack
        ? isAudioProject
          ? "timeline"
          : "video"
        : tab === "transcript" && !hasWords
          ? isAudioProject
            ? hasAudioTrack
              ? "audio"
              : "timeline"
            : "video"
          : tab;

  const baseName = videoFile
    ? videoFile.name.replace(/\.[^.]+$/, "")
    : "edited";

  const mediaExt =
    activeTab === "audio"
      ? audioFormat
      : videoFormat === "webm"
        ? "webm"
        : "mp4";
  const mediaFileName = `${baseName}.edited.${mediaExt}`;

  /** One render per file in a multi-file export: what to keep and its name. */
  const fileJobs = useMemo(() => {
    if (fileMode === "parts") {
      return parts.map((ranges, i) => ({
        ranges,
        name: partFileName(baseName, i, parts.length, mediaExt),
      }));
    }
    if (fileMode === "clips") {
      return clipJobs.map((job) => ({
        ranges: job.ranges,
        name: clipFileName(baseName, job.index, clipList.length, job.item.label, mediaExt),
      }));
    }
    return [];
  }, [fileMode, parts, clipJobs, clipList.length, baseName, mediaExt]);

  const clearMediaExport = useCallback(() => {
    setExportResult(null);
    setProgress(0);
  }, [setExportResult]);

  const selectTab = useCallback(
    (next: ExportTab) => {
      setTab((prev) => {
        if (prev === next) return prev;
        clearMediaExport();
        setError(null);
        return next;
      });
    },
    [clearMediaExport]
  );

  const setVideoFormatOption = useCallback(
    (value: VideoExportFormat) => {
      setVideoFormat((prev) => {
        if (prev === value) return prev;
        clearMediaExport();
        return value;
      });
    },
    [clearMediaExport]
  );

  const setResolutionOption = useCallback(
    (value: VideoExportResolution) => {
      if (value === resolution) return;
      clearMediaExport();
      setResolution(value);
    },
    [resolution, clearMediaExport]
  );

  const setFileModeOption = useCallback(
    (value: ExportFileMode) => {
      if (value === fileMode) return;
      clearMediaExport();
      setExportFileMode(value);
    },
    [fileMode, clearMediaExport, setExportFileMode]
  );

  const setAudioFormatOption = useCallback(
    (value: AudioExportFormat) => {
      setAudioFormat((prev) => {
        if (prev === value) return prev;
        clearMediaExport();
        return value;
      });
    },
    [clearMediaExport]
  );

  /**
   * Render every part as its own file, one after another, with one progress
   * bar across them all. The web build zips the files into one download; the
   * desktop app keeps them as native renders until they're saved to a folder.
   */
  const exportPartsFiles = useCallback(
    async (options: MediaExportOptions, stillCurrent: () => boolean) => {
      if (!videoFile) return;
      const count = fileJobs.length;
      const total = fileJobs.reduce((sum, job) => sum + partDuration(job.ranges), 0) || 1;
      const names = fileJobs.map((job) => job.name);
      const results: MediaExportResult[] = [];
      const discardNative = () => {
        for (const r of results) if (r.engine === "native") discardNativeExport(r.outputId);
      };
      let done = 0;
      const render = async (i: number) => {
        setPartProgress({ index: i, count });
        const seconds = partDuration(fileJobs[i].ranges);
        const result = await exportMedia(
          videoFile,
          fileJobs[i].ranges,
          seconds,
          (ratio) => setProgress(Math.min(1, (done + ratio * seconds) / total)),
          options
        );
        done += seconds;
        setRenderEngine(result.engine);
        return result;
      };
      try {
        setRenderEngine(await activeMediaEngine());
        for (let i = 0; i < count; i++) {
          results[i] = await render(i);
          if (!stillCurrent()) {
            discardNative();
            return;
          }
        }
        // The native engine fell back to wasm partway: render the parts it had
        // made again so every file ends up in the same download.
        if (results.some((r) => r.engine === "wasm")) {
          for (let i = 0; i < count; i++) {
            const r = results[i];
            if (r.engine !== "native") continue;
            discardNativeExport(r.outputId);
            results[i] = await render(i);
          }
          if (!stillCurrent()) return;
        }
        const engine = results[0].engine;
        if (engine === "native") {
          setExportResult({
            kind: "parts-files",
            outputIds: results.map((r) => (r.engine === "native" ? r.outputId : "")),
            names,
          });
        } else {
          const entries = await Promise.all(
            results.map(async (r, i) => ({
              path: names[i],
              data: new Uint8Array(await (r as { blob: Blob }).blob.arrayBuffer()),
            }))
          );
          if (!stillCurrent()) return;
          const zip = zipStore(entries);
          setExportResult({
            kind: "parts-blob",
            url: URL.createObjectURL(new Blob([zip as BlobPart], { type: "application/zip" })),
            fileName: `${baseName}-${fileMode === "clips" ? "cuts" : "parts"}.zip`,
            count,
          });
        }
        trackEvent("export_completed", {
          kind: activeTab,
          format: activeTab === "audio" ? audioFormat : videoFormat,
          engine,
        });
      } catch (err) {
        discardNative();
        if (!stillCurrent()) return;
        reportError(err, `export-${activeTab}-parts`);
        setError(err instanceof Error ? err.message : en["error.export"]);
      } finally {
        setPartProgress(null);
        if (stillCurrent()) setStatus("ready");
      }
    },
    [
      videoFile,
      fileJobs,
      fileMode,
      baseName,
      activeTab,
      audioFormat,
      videoFormat,
      setExportResult,
      setStatus,
    ]
  );

  const startMediaExport = useCallback(async () => {
    if (!videoFile) return;
    if (activeTab === "video" && isAudioProject) return;
    if (activeTab === "audio" && !hasAudioTrack) return;

    setError(null);
    setProgress(0);
    // Free the previous render (a temp file on desktop) before making another.
    setExportResult(null);
    setStatus("exporting");
    // Closing the window mid-render swaps the project out from under us; a
    // result (or failure) that lands afterwards belongs to nothing on screen.
    const stillCurrent = () => useEditorStore.getState().videoFile === videoFile;
    const options: MediaExportOptions =
      activeTab === "audio"
        ? { kind: "audio", format: audioFormat }
        : {
            kind: "video",
            withAudio: hasAudioTrack,
            format: videoFormat,
            resolution,
          };
    if (splitIntoParts) {
      await exportPartsFiles(options, stillCurrent);
      return;
    }
    try {
      setRenderEngine(await activeMediaEngine());
      const keeps = getKeepRanges(cuts, duration);
      const result = await exportMedia(
        videoFile,
        keeps,
        editedDuration,
        setProgress,
        options
      );
      setRenderEngine(result.engine);
      if (!stillCurrent()) {
        if (result.engine === "native") discardNativeExport(result.outputId);
        return;
      }
      const next: ExportResult =
        result.engine === "native"
          ? { kind: "file", outputId: result.outputId, size: result.size }
          : { kind: "blob", url: URL.createObjectURL(result.blob) };
      setExportResult(next);
      trackEvent("export_completed", {
        kind: activeTab,
        format: activeTab === "audio" ? audioFormat : videoFormat,
        engine: result.engine,
        ...(activeTab === "audio" ? {} : { resolution }),
        ...(result.engine === "native" && activeTab !== "audio"
          ? {
              hardwareDecode: result.hardwareDecode,
              hardwareEncode: result.hardwareEncode,
            }
          : {}),
      });
    } catch (err) {
      if (!stillCurrent()) return;
      // The message we show is friendly and lossy — "Export failed while
      // rendering the video" says nothing about which of ffmpeg's failure modes
      // it was. Send the original so the export path is visible in Sentry at
      // all; until now only the crashes that escaped this catch were.
      reportError(err, `export-${activeTab}`);
      setError(err instanceof Error ? err.message : en["error.export"]);
    } finally {
      if (stillCurrent()) setStatus("ready");
    }
  }, [
    videoFile,
    activeTab,
    isAudioProject,
    hasAudioTrack,
    cuts,
    duration,
    editedDuration,
    audioFormat,
    videoFormat,
    resolution,
    setStatus,
    setExportResult,
    splitIntoParts,
    exportPartsFiles,
  ]);

  /** Desktop: pick a folder once, then move every part's render into it. */
  const savePartsExport = useCallback(async () => {
    const current = useEditorStore.getState().exportResult;
    if (current?.kind !== "parts-files") return;
    setSaving(true);
    setError(null);
    try {
      const saved = await saveNativeExports(
        current.outputIds,
        current.names,
        t("export.partsFolderTitle")
      );
      if (saved && useEditorStore.getState().exportResult === current) {
        setExportResult({ ...current, names: saved.names, savedDir: saved.dir });
      }
    } catch (err) {
      reportError(err, "export-save");
      setError(err instanceof Error ? err.message : en["error.exportSave"]);
    } finally {
      setSaving(false);
    }
  }, [setExportResult, t]);

  /** Desktop: native Save dialog, then move the render to where the user chose. */
  const saveFileExport = useCallback(async () => {
    const current = useEditorStore.getState().exportResult;
    if (current?.kind !== "file") return;
    setSaving(true);
    setError(null);
    try {
      const savedName = await saveNativeExport(
        current.outputId,
        mediaFileName,
        t("export.saveDialogTitle")
      );
      if (savedName && useEditorStore.getState().exportResult === current) {
        setExportResult({ ...current, savedName });
      }
    } catch (err) {
      reportError(err, "export-save");
      setError(err instanceof Error ? err.message : en["error.exportSave"]);
    } finally {
      setSaving(false);
    }
  }, [mediaFileName, setExportResult, t]);

  const textSupportsTimestamps = DOC_FORMATS.has(textFormat);
  const textSupportsShortCues = SUBTITLE_FORMATS.has(textFormat);
  const textSupportsSpeakerLabels = textFormat !== "json";

  const exportText = useCallback(() => {
    // Read live store state at click time so a rename / replace-in-project
    // that landed while this dialog was mounted can't export a stale snapshot.
    const s = useEditorStore.getState();
    if (s.words.length === 0) return;
    const liveCuts = getCutRanges(s.words, s.duration, s.manualCuts);
    try {
      downloadTranscript(s.words, textFormat, baseName, {
        duration: s.duration,
        cuts: liveCuts,
        speakers: speakersFromWords(s.words, s.speakers),
        ...(textSupportsTimestamps ? { timestamps: includeTimestamps } : {}),
        ...(textSupportsShortCues ? { shortCues } : {}),
        ...(textSupportsSpeakerLabels ? { speakerLabels } : {}),
      });
      setError(null);
      trackEvent("export_completed", {
        kind: "transcript",
        format: textFormat,
        ...(textSupportsTimestamps ? { timestamps: includeTimestamps } : {}),
        ...(textSupportsShortCues ? { shortCues } : {}),
        ...(textSupportsSpeakerLabels ? { speakerLabels } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : en["error.export"]);
    }
  }, [
    textFormat,
    textSupportsTimestamps,
    textSupportsShortCues,
    textSupportsSpeakerLabels,
    includeTimestamps,
    shortCues,
    speakerLabels,
    baseName,
  ]);

  const exportTimeline = useCallback(async () => {
    if (!videoFile) return;
    setTimelineBusy(true);
    setError(null);
    try {
      const keeps = getKeepRanges(cuts, duration);
      const videoEl = useEditorStore.getState().videoEl;
      const width =
        videoEl && "videoWidth" in videoEl
          ? (videoEl as HTMLVideoElement).videoWidth || 1920
          : 1920;
      const height =
        videoEl && "videoHeight" in videoEl
          ? (videoEl as HTMLVideoElement).videoHeight || 1080
          : 1080;
      await downloadTimelineExport(timelineFormat, {
        keepRanges: keeps,
        duration,
        mediaFileName: videoFile.name,
        projectName: baseName,
        frameRate: timelineFrameRate,
        withVideo: !isAudioProject,
        withAudio: hasAudioTrack,
        width,
        height,
        sourceFrameRate,
      });
      trackEvent("export_completed", { kind: "timeline", format: timelineFormat });
    } catch (err) {
      setError(err instanceof Error ? err.message : en["error.timelineExport"]);
    } finally {
      setTimelineBusy(false);
    }
  }, [
    videoFile,
    cuts,
    duration,
    timelineFormat,
    timelineFrameRate,
    baseName,
    isAudioProject,
    hasAudioTrack,
    sourceFrameRate,
  ]);

  if (!open) return null;

  const tabs: {
    id: ExportTab;
    label: string;
    icon: typeof Film;
    disabled?: boolean;
    title?: string;
  }[] = [
    {
      id: "video",
      label: t("export.video"),
      icon: Film,
      disabled: isAudioProject,
      title: isAudioProject
        ? t("export.videoUnavailable")
        : undefined,
    },
    {
      id: "audio",
      label: t("export.audio"),
      icon: Music,
      disabled: !hasAudioTrack,
      title: !hasAudioTrack ? t("export.noAudio") : undefined,
    },
    {
      id: "transcript",
      label: t("export.transcript"),
      icon: FileText,
      disabled: !hasWords,
      title: !hasWords ? t("export.noWordsFirst") : undefined,
    },
    {
      id: "timeline",
      label: t("export.timeline"),
      icon: Clapperboard,
      title: t("export.timelineTitle"),
    },
  ];

  // app-no-drag: the backdrop covers the draggable top bar, so it needs to take
  // clicks (dismiss) rather than letting them move the window.
  return (
    <div
      className="app-no-drag fixed inset-0 z-50 flex items-center justify-center bg-zinc-900/40 p-4 backdrop-blur-sm dark:bg-black/60"
      onClick={() => !dialogBusy && setOpen(false)}
    >
      <div
        className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl dark:bg-zinc-900 dark:shadow-black/50"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">
            {t("export.title")}
          </h2>
          <button
            onClick={() => setOpen(false)}
            disabled={dialogBusy}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-30 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <X size={16} />
          </button>
        </div>

        <div
          className="mb-5 grid grid-cols-4 gap-0.5 rounded-xl bg-zinc-100 p-0.5 dark:bg-zinc-800"
          role="tablist"
          aria-label={t("export.type")}
        >
          {tabs.map(({ id, label, icon: Icon, disabled, title }) => {
            const selected = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={selected}
                disabled={disabled || dialogBusy}
                title={title}
                onClick={() => selectTab(id)}
                className={`flex h-9 items-center justify-center gap-1.5 rounded-[0.625rem] text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  selected
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
                    : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                <Icon size={13} className="shrink-0 opacity-70" />
                <span className="hidden sm:inline">{label}</span>
              </button>
            );
          })}
        </div>

        {(activeTab === "video" ||
          activeTab === "audio" ||
          activeTab === "timeline") && (
          <div className="mb-5 grid grid-cols-3 gap-2 text-center">
            <Stat label={t("export.statOriginal")} value={formatTime(duration)} />
            <Stat label={t("export.statCuts")} value={String(cuts.length)} />
            <Stat label={t("export.statEdited")} value={formatTime(editedDuration)} accent />
          </div>
        )}

        {activeTab === "video" && (
          <div className="mb-5 space-y-4">
            <OptionGroup
              label={t("export.format")}
              value={videoFormat}
              options={VIDEO_FORMATS}
              disabled={exporting}
              onChange={setVideoFormatOption}
            />
            <OptionGroup
              label={t("export.resolution")}
              value={resolution}
              options={VIDEO_RESOLUTIONS.map((option) =>
                option.value === "original"
                  ? { ...option, label: t("export.original") }
                  : option
              )}
              disabled={exporting}
              onChange={setResolutionOption}
            />
          </div>
        )}

        {activeTab === "audio" && (
          <div className="mb-5">
            <OptionGroup
              label={t("export.format")}
              value={audioFormat}
              options={AUDIO_FORMATS}
              disabled={exporting}
              onChange={setAudioFormatOption}
            />
          </div>
        )}

        {(activeTab === "video" || activeTab === "audio") && (
          <div className="mb-5">
            <OptionGroup
              label={t("export.files")}
              value={fileMode}
              disabled={exporting}
              onChange={setFileModeOption}
              options={[
                { value: "single", label: t("export.filesSingle") },
                {
                  value: "parts",
                  label: t("export.filesParts"),
                  hint: parts.length > 1 ? filesCount(parts.length) : undefined,
                  disabled: parts.length < 2,
                },
                {
                  value: "clips",
                  label: t("export.filesClips"),
                  hint: clipJobs.length > 0 ? filesCount(clipJobs.length) : undefined,
                  disabled: clipJobs.length === 0,
                },
              ]}
            />
            <p className="mt-2 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {fileMode === "parts"
                ? t("export.separatePartsCount", { count: parts.length })
                : fileMode === "clips"
                  ? t("export.clipsCount", { count: clipJobs.length })
                  : parts.length < 2 && clipJobs.length === 0
                    ? t("export.filesHint")
                    : null}
            </p>
          </div>
        )}

        {activeTab === "transcript" && (
          <div className="mb-5 space-y-3">
            <OptionGroup
              label={t("export.format")}
              value={textFormat}
              options={TEXT_FORMATS.map((option) =>
                option.value === "txt"
                  ? { ...option, label: t("export.plainText") }
                  : option.value === "md"
                    ? { ...option, label: t("export.markdown") }
                    : option
              )}
              columns={4}
              onChange={setTextFormat}
            />
            {textSupportsTimestamps && (
              <label className="flex cursor-pointer items-center gap-2.5 rounded-lg bg-zinc-50 px-3 py-2.5 text-sm text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={includeTimestamps}
                  onChange={(e) => setIncludeTimestamps(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 dark:border-zinc-600 dark:bg-zinc-900"
                />
                <span>{t("export.includeTimestamps")}</span>
              </label>
            )}
            {textSupportsSpeakerLabels && (
              <label className="flex cursor-pointer items-center gap-2.5 rounded-lg bg-zinc-50 px-3 py-2.5 text-sm text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={speakerLabels}
                  onChange={(e) => setSpeakerLabels(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 dark:border-zinc-600 dark:bg-zinc-900"
                />
                <span>{t("export.speakerLabels")}</span>
              </label>
            )}
            {textSupportsShortCues && (
              <label className="flex cursor-pointer items-center gap-2.5 rounded-lg bg-zinc-50 px-3 py-2.5 text-sm text-zinc-700 dark:bg-zinc-800/60 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={shortCues}
                  onChange={(e) => setShortCues(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-zinc-300 text-zinc-900 focus:ring-zinc-400 dark:border-zinc-600 dark:bg-zinc-900"
                />
                <span>{t("export.shortCues")}</span>
              </label>
            )}
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {textFormat === "srt" || textFormat === "vtt"
                ? shortCues
                  ? t("export.subtitlesHelpShortCues")
                  : t("export.subtitlesHelp")
                : textFormat === "json"
                  ? t("export.subtitlesHelp")
                : includeTimestamps
                  ? t("export.transcriptHelpTimestamps")
                  : t("export.transcriptHelp")}
              {textFormat === "pdf" ? ` ${t("export.transcriptHelpPdf")}` : ""}
            </p>
          </div>
        )}

        {activeTab === "timeline" && (
          <div className="mb-5 space-y-4">
            <div>
              <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
                {t("export.nle")}
              </p>
              <select
                value={timelineFormat}
                disabled={timelineBusy}
                onChange={(e) =>
                  setTimelineFormat(e.target.value as TimelineExportFormat)
                }
                aria-label={t("export.nle")}
                className="h-10 w-full appearance-none rounded-lg border border-zinc-200 bg-white bg-[length:12px] bg-[right_0.75rem_center] rtl:bg-[left_0.75rem_center] bg-no-repeat px-3 pe-9 text-sm text-zinc-900 outline-none transition focus:border-zinc-400 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-50 dark:focus:border-zinc-500"
                style={{
                  backgroundImage:
                    "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2371717a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E\")",
                }}
              >
                {TIMELINE_FORMATS.map(({ value, label, ext }) => (
                  <option key={value} value={value}>
                    {label} (.{ext})
                  </option>
                ))}
              </select>
            </div>
            {showTimelineFrameRate && (
              <div>
                <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
                  {t("export.frameRate")}
                </p>
                <div
                  className="grid grid-cols-4 gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800"
                  role="radiogroup"
                  aria-label={t("export.frameRate")}
                >
                  {TIMELINE_FRAME_RATES.map((opt) => {
                    const selected = timelineFrameRate === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={timelineBusy}
                        onClick={() => setTimelineFrameRate(opt.value)}
                        className={`flex h-8 items-center justify-center rounded-md px-1 text-[11px] font-medium tabular-nums transition disabled:opacity-40 ${
                          selected
                            ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
                            : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {t("export.timelineHelp")} {t(TIMELINE_HELP_KEY[timelineFormat])}
            </p>
            {aafOverCap && (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                {t("export.aafOverCap", {
                  count: keepRangeCount,
                  max: AAF_MAX_CLIPS,
                })}
              </p>
            )}
          </div>
        )}

        {error && (
          <p className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600 dark:border-red-900/30 dark:bg-red-950/30 dark:text-red-900">
            {localizeRuntimeMessage(error, t)}
          </p>
        )}

        {(activeTab === "video" || activeTab === "audio") &&
          (exporting ? (
            <div>
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="font-medium text-zinc-700 dark:text-zinc-200">
                  {partProgress
                    ? t("export.renderingPart", {
                        index: partProgress.index + 1,
                        count: partProgress.count,
                      })
                    : t(renderEngine === "native" ? "export.renderingNative" : "export.rendering")}
                </span>
                <span className="tabular-nums text-zinc-400 dark:text-zinc-500">
                  {Math.round(progress * 100)}%
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                <div
                  className="h-full rounded-full bg-neutral-500 transition-[width] duration-300 dark:bg-neutral-400"
                  style={{ width: `${progress * 100}%` }}
                />
              </div>
              <p className="mt-3 text-xs text-zinc-400 dark:text-zinc-500">
                {t(
                  renderEngine === "native"
                    ? "export.encodingHelpNative"
                    : "export.encodingHelp"
                )}
              </p>
            </div>
          ) : exportResult?.kind === "parts-blob" ? (
            <div className="flex flex-col gap-2">
              <a
                href={exportResult.url}
                download={exportResult.fileName}
                className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400"
              >
                <Download size={15} className="shrink-0" />
                <span className="truncate">
                  {t("export.downloadFile", { name: exportResult.fileName })}
                </span>
              </a>
              <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">
                {t("export.partsZipHelp", { count: exportResult.count })}
              </p>
              <button
                onClick={startMediaExport}
                className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                {t("export.reexport")}
              </button>
            </div>
          ) : exportResult?.kind === "parts-files" ? (
            <div className="flex flex-col gap-2">
              {exportResult.savedDir ? (
                <>
                  <p className="truncate text-center text-xs text-zinc-500 dark:text-zinc-400">
                    {t("export.savedParts", {
                      count: exportResult.outputIds.length,
                      name: exportResult.savedDir,
                    })}
                  </p>
                  <button
                    onClick={() => void revealNativeExport(exportResult.outputIds[0])}
                    className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400"
                  >
                    <FolderOpen size={15} className="shrink-0" />
                    <span className="truncate">{t(revealLabelKey())}</span>
                  </button>
                </>
              ) : (
                <button
                  onClick={savePartsExport}
                  disabled={saving}
                  className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 disabled:opacity-60 dark:bg-neutral-500 dark:hover:bg-neutral-400"
                >
                  <Download size={15} className="shrink-0" />
                  <span className="truncate">
                    {saving
                      ? t("export.saving")
                      : t("export.saveParts", { count: exportResult.outputIds.length })}
                  </span>
                </button>
              )}
              <button
                onClick={startMediaExport}
                disabled={saving}
                className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                {t("export.reexport")}
              </button>
            </div>
          ) : exportResult?.kind === "blob" ? (
            <div className="flex flex-col gap-2">
              <a
                href={exportResult.url}
                download={mediaFileName}
                className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400"
              >
                <Download size={15} className="shrink-0" />
                <span className="truncate">{t("export.downloadFile", { name: mediaFileName })}</span>
              </a>
              <button
                onClick={startMediaExport}
                className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                {t("export.reexport")}
              </button>
            </div>
          ) : exportResult?.kind === "file" ? (
            <div className="flex flex-col gap-2">
              {exportResult.savedName ? (
                <>
                  <p className="truncate text-center text-xs text-zinc-500 dark:text-zinc-400">
                    {t("export.savedAs", { name: exportResult.savedName })}
                  </p>
                  <button
                    onClick={() => void revealNativeExport(exportResult.outputId)}
                    className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 dark:bg-neutral-500 dark:hover:bg-neutral-400"
                  >
                    <FolderOpen size={15} className="shrink-0" />
                    <span className="truncate">{t(revealLabelKey())}</span>
                  </button>
                  <button
                    onClick={saveFileExport}
                    disabled={saving}
                    className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-800"
                  >
                    {saving
                      ? t("export.saving")
                      : t("export.saveFile", { name: mediaFileName })}
                  </button>
                </>
              ) : (
                <button
                  onClick={saveFileExport}
                  disabled={saving}
                  className="flex h-10 items-center justify-center gap-2 rounded-xl bg-neutral-600 px-4 text-sm font-medium text-white transition hover:bg-neutral-500 disabled:opacity-60 dark:bg-neutral-500 dark:hover:bg-neutral-400"
                >
                  <Download size={15} className="shrink-0" />
                  <span className="truncate">
                    {saving
                      ? t("export.saving")
                      : t("export.saveFile", { name: mediaFileName })}
                  </span>
                </button>
              )}
              <button
                onClick={startMediaExport}
                disabled={saving}
                className="h-10 rounded-xl text-sm font-medium text-zinc-500 transition hover:bg-zinc-50 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                {t("export.reexport")}
              </button>
            </div>
          ) : (
            <button
              onClick={startMediaExport}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 text-sm font-medium text-white transition hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            >
              <Download size={15} />
              {t(fileJobs.length > 1 ? "export.exportParts" : "export.exportFormat", {
                format:
                  activeTab === "audio"
                    ? audioFormat.toUpperCase()
                    : videoFormat.toUpperCase(),
                count: fileJobs.length,
              })}
            </button>
          ))}

        {activeTab === "transcript" && (
          <button
            onClick={exportText}
            disabled={!hasWords}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
          >
            <Download size={15} />
            {t("export.downloadFormat", { format: textFormat })}
          </button>
        )}

        {activeTab === "timeline" && (
          <button
            onClick={exportTimeline}
            disabled={timelineBusy || !videoFile || aafOverCap}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-zinc-900 text-sm font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
          >
            <Download size={15} />
            {timelineBusy
              ? t("export.preparing")
              : t("export.downloadFormat", {
                  format: timelineMeta?.ext ?? "xml",
                })}
          </button>
        )}
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-xl p-3 ${
        accent
          ? "bg-neutral-50 dark:bg-neutral-800/60"
          : "bg-zinc-50 dark:bg-zinc-800/60"
      }`}
    >
      <p
        className={`text-xs ${
          accent
            ? "text-neutral-400 dark:text-neutral-500"
            : "text-zinc-400 dark:text-zinc-500"
        }`}
      >
        {label}
      </p>
      <p
        className={`mt-0.5 text-sm font-semibold tabular-nums ${
          accent
            ? "text-neutral-700 dark:text-neutral-200"
            : "text-zinc-800 dark:text-zinc-100"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function OptionGroup<T extends string>({
  label,
  value,
  options,
  columns,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; hint?: string; disabled?: boolean }[];
  /** Cap columns so longer lists wrap instead of crushing labels. */
  columns?: number;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const cols = Math.min(columns ?? options.length, options.length);
  return (
    <div>
      <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
        {label}
      </p>
      <div
        className="grid gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        role="radiogroup"
        aria-label={label}
      >
        {options.map((opt) => {
          const selected = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled || opt.disabled}
              onClick={() => onChange(opt.value)}
              className={`flex min-h-8 flex-col items-center justify-center rounded-md px-1 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
                selected
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <span className="leading-tight">{opt.label}</span>
              {opt.hint && (
                <span
                  className={`text-[10px] font-normal leading-tight ${
                    selected
                      ? "text-zinc-400 dark:text-zinc-300"
                      : "text-zinc-400 dark:text-zinc-500"
                  }`}
                >
                  {opt.hint}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
