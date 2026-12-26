"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { useEditorStore } from "@/lib/store";
import { getCutRanges, isWordCutOut } from "@/lib/edits";
import { getFFmpeg, releaseFFmpeg } from "@/lib/ffmpeg";
import { activeMediaEngine, extractAudio } from "@/lib/mediaEngine";
import { VAD_SAMPLE_RATE } from "@/lib/vad";
import { isNetworkError } from "@/lib/network";
import { isElectron } from "@/lib/platform";
import { reportError } from "@/lib/sentry";
import { startSessionReporting } from "@/lib/telemetry";
import { useMediaEngineSupport } from "@/hooks/useMediaEngineSupport";
import { useDesktopMenu } from "@/hooks/useDesktopMenu";
import { useIsDesktopLayout } from "@/hooks/useIsDesktopLayout";
import { useTranscriber } from "@/hooks/useTranscriber";
import { detectMediaKind, MEDIA_ACCEPT } from "@/lib/media";
import TopBar from "./TopBar";
import DesktopAppBanner from "./DesktopAppBanner";
import UploadScreen from "./UploadScreen";
import TranscriptPanel from "./TranscriptPanel";
import MediaLibraryPanel from "./MediaLibraryPanel";
import MediaPreview from "./MediaPreview";
import Timeline from "./Timeline";
import ExportDialog from "./ExportDialog";
import { Download, Image as ImageIcon, Redo2, RefreshCw, Undo2, Users } from "lucide-react";
import LogoLoader from "./LogoLoader";
import SettingsMenu from "./SettingsMenu";
import ModelSelector, {
  LanguageSection,
  ModelActionRow,
  ModelOption,
  ModelOptionSeparator,
  SpeakersSection,
} from "./ModelSelector";
import ImportTranscriptOption from "./ImportTranscriptOption";
import { isModelId, MODEL_ORDER, MODELS } from "@/lib/models";
import { isTypingTarget } from "@/lib/keyboard";
import { en } from "@/lib/i18n/messages/en";
import { useI18n } from "./I18nProvider";

/** How long the desktop mode-change overlay stays up. Matches the macOS
 *  `setBounds(..., animate)` duration plus a small buffer so the layout
 *  underneath isn't revealed mid-resize. */
const WINDOW_MODE_OVERLAY_MS = 380;

/** Transcript and preview split, resizable in both orientations. Wide screens
 *  put the transcript first (left of the preview); stacked screens lead with
 *  the preview on top. Each orientation remembers its own sizes. */
function SplitWorkspace({ orientation }: { orientation: "horizontal" | "vertical" }) {
  const horizontal = orientation === "horizontal";
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: `editor-workspace-${orientation}`,
    storage: typeof window !== "undefined" ? localStorage : undefined,
  });

  const preview = (
    <Panel
      id="media"
      defaultSize={horizontal ? "44%" : "34vh"}
      minSize={horizontal ? 320 : 140}
      className="flex min-h-0 min-w-0 flex-col"
    >
      <MediaPreview />
    </Panel>
  );
  const transcript = (
    <Panel
      id="transcript"
      defaultSize={horizontal ? "56%" : "66%"}
      minSize={horizontal ? "20%" : 160}
      className="flex min-h-0 min-w-0 flex-col"
    >
      <TranscriptPanel />
    </Panel>
  );
  const separator = (
    <Separator
      className={`${horizontal ? "w-px" : "h-px"} bg-zinc-200 outline-none transition-colors hover:bg-zinc-300 data-[separator=active]:bg-zinc-300 data-[separator=focus]:bg-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:data-[separator=active]:bg-zinc-700 dark:data-[separator=focus]:bg-zinc-700`}
    />
  );

  return (
    <Group
      orientation={orientation}
      className="min-h-0 flex-1"
      defaultLayout={defaultLayout}
      onLayoutChanged={onLayoutChanged}
      // The hairline divider is too small to hit with a finger; widen the
      // touch target well past its visual size.
      resizeTargetMinimumSize={{ coarse: 32, fine: 10 }}
    >
      {horizontal ? (
        <>
          {transcript}
          {separator}
          {preview}
        </>
      ) : (
        <>
          {preview}
          {separator}
          {transcript}
        </>
      )}
    </Group>
  );
}

function EditorWorkspace() {
  const isDesktop = useIsDesktopLayout();
  const mediaKind = useEditorStore((s) => s.mediaKind);
  // Audio has no visual preview — give the transcript the full workspace and
  // mount MediaPreview off-layout so the hidden <audio> element still drives
  // playback / spacebar / timeline controls.
  if (mediaKind === "audio") {
    return (
      <>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <TranscriptPanel />
        </div>
        <MediaPreview />
      </>
    );
  }
  // Keyed so crossing the breakpoint remounts the group and restores that
  // orientation's saved layout instead of carrying sizes across.
  return isDesktop ? (
    <SplitWorkspace key="horizontal" orientation="horizontal" />
  ) : (
    <SplitWorkspace key="vertical" orientation="vertical" />
  );
}

export default function Editor() {
  const { t } = useI18n();
  const status = useEditorStore((s) => s.status);
  const videoFile = useEditorStore((s) => s.videoFile);
  const hasAudio = useEditorStore((s) => s.hasAudio);
  const hasWords = useEditorStore((s) => s.words.length > 0);
  const source = useEditorStore((s) => s.source);
  const skipTranscription = useEditorStore((s) => s.skipTranscription);
  const loadVideo = useEditorStore((s) => s.loadVideo);
  const { transcribe, redetectSpeakers } = useTranscriber();

  const canUndo = useEditorStore((s) => s.past.length > 0);
  const canRedo = useEditorStore((s) => s.future.length > 0);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const setExportOpen = useEditorStore((s) => s.setExportOpen);
  const assetCount = useEditorStore((s) => s.assets.length);

  const [mediaOpen, setMediaOpen] = useState(false);
  const [modeTransitioning, setModeTransitioning] = useState(false);
  const wasIdle = useRef(status === "idle");

  // File › Open Project… reaches the same picker the upload screen uses, from
  // anywhere in the app.
  const menuInputRef = useRef<HTMLInputElement>(null);
  const engineReady = useMediaEngineSupport() === "ready";
  const openFilePicker = useCallback(() => menuInputRef.current?.click(), []);
  useDesktopMenu(openFilePicker, engineReady);

  const startMenuFile = useCallback(
    (file: File) => {
      const { source, pendingTranscript } = useEditorStore.getState();
      if (source === "import") {
        if (!pendingTranscript) {
          alert(t("editor.chooseTranscript"));
          return;
        }
        loadVideo(file, {
          words: pendingTranscript.words,
          speakers: pendingTranscript.speakers,
        });
        return;
      }
      loadVideo(file);
    },
    [loadVideo, t]
  );

  // A file picked before the media engine is known to be usable waits here
  // instead of failing on load.
  const deferredFile = useRef<File | null>(null);
  const startMenuFileRef = useRef(startMenuFile);
  useEffect(() => {
    startMenuFileRef.current = startMenuFile;
  }, [startMenuFile]);
  useEffect(() => {
    if (!engineReady || !deferredFile.current) return;
    const file = deferredFile.current;
    deferredFile.current = null;
    startMenuFileRef.current(file);
  }, [engineReady]);

  const handleMenuFile = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      if (!detectMediaKind(file)) {
        alert(t("editor.chooseMedia"));
        return;
      }
      if (!engineReady) {
        deferredFile.current = file;
        return;
      }
      startMenuFile(file);
    },
    [engineReady, startMenuFile, t]
  );

  // Daily-active signal: reports the launch, then again on each day rollover so
  // a long-running window doesn't look churned.
  useEffect(() => startSessionReporting(), []);

  const extractMediaAudio = useCallback(async (file: File) => {
    const s = useEditorStore.getState();
    // The desktop app extracts with native ffmpeg in the main process, so
    // there is no wasm core to load (or to release afterwards).
    if ((await activeMediaEngine()) === "wasm") {
      s.setProgress({ message: en["progress.loadingMediaEngine"], value: null });
      await getFFmpeg();
    }
    s.setProgress({ message: en["progress.extractingAudio"], value: null });
    const audio = await extractAudio(file, (staging) => {
      // A restored project whose original moved: its saved bytes are
      // copied out for ffmpeg first, which takes a moment on big files.
      s.setProgress({
        message: en[staging ? "progress.preparingMedia" : "progress.extractingAudio"],
        value: null,
      });
    });
    // ffmpeg's gigabyte is pure overhead from here until the user exports,
    // and holding it through model instantiation is what makes WebKit kill
    // the tab. Export re-initialises it lazily from the HTTP cache. A no-op
    // when nothing was loaded.
    await releaseFFmpeg();
    return audio;
  }, []);

  const handleRedetectSpeakers = useCallback(() => {
    const s = useEditorStore.getState();
    if (s.status !== "ready" || !s.videoFile || !s.hasAudio || s.words.length === 0) {
      return;
    }
    if (s.speakerCount === 1) {
      s.applyDetectedSpeakers(s.words.map(() => 0));
      return;
    }
    const file = s.videoFile;
    const words = s.words;
    s.setStatus("preparing");
    s.setProgress({ message: en["progress.extractingAudio"], value: null });
    void (async () => {
      try {
        const audio = await extractMediaAudio(file);
        if (!audio) {
          useEditorStore.getState().setStatus("ready");
          useEditorStore.getState().setProgress({ message: "", value: null });
          return;
        }
        redetectSpeakers(audio, audio.length / VAD_SAMPLE_RATE, words);
      } catch (err) {
        console.error("Speaker re-detection failed:", err);
        reportError(err, "diarization-pipeline");
        const cur = useEditorStore.getState();
        cur.setStatus("ready");
        cur.setProgress({ message: "", value: null });
      }
    })();
  }, [extractMediaAudio, redetectSpeakers]);

  const handleRetranscribe = useCallback(() => {
    const s = useEditorStore.getState();
    if (
      (s.status !== "ready" && s.status !== "error") ||
      !s.videoFile ||
      !s.hasAudio ||
      !isModelId(s.source)
    ) {
      return;
    }
    if (
      s.words.length > 0 &&
      !confirm(t("model.retranscribeConfirm", { model: MODELS[s.source].label }))
    ) {
      return;
    }
    const file = s.videoFile;
    s.prepareRetranscribe();
    void (async () => {
      try {
        const audio = await extractMediaAudio(file);
        if (!audio) {
          const cur = useEditorStore.getState();
          cur.setStatus("ready");
          cur.setProgress({ message: "", value: null });
          return;
        }
        transcribe(audio, audio.length / VAD_SAMPLE_RATE);
      } catch (err) {
        console.error("Re-transcription pipeline failed:", err);
        const cur = useEditorStore.getState();
        if (isNetworkError(err)) {
          cur.setError(en["error.mediaEngineNetwork"]);
          return;
        }
        reportError(err, "media-pipeline");
        cur.setError(
          err instanceof Error ? err.message : en["error.processFile"]
        );
      }
    })();
  }, [extractMediaAudio, t, transcribe]);

  // Processing pipeline: load ffmpeg -> extract audio -> (maybe) transcribe.
  // Restored projects already have words; they only need PCM for the waveform.
  const startedFor = useRef<File | null>(null);
  useEffect(() => {
    if (!videoFile || startedFor.current === videoFile) return;
    startedFor.current = videoFile;
    const restoreOnly = useEditorStore.getState().skipTranscription;
    (async () => {
      const s = useEditorStore.getState();
      try {
        const audio = await extractMediaAudio(videoFile);
        s.setAudio(audio);
        if (restoreOnly || !audio) {
          s.setStatus("ready");
          s.setProgress({ message: "", value: null });
        } else {
          transcribe(audio, audio.length / VAD_SAMPLE_RATE);
        }
      } catch (err) {
        console.error("Processing pipeline failed:", err);
        // Same reasoning as the worker's error path: a dropped connection while
        // pulling the media engine is the user's network, not a bug, and
        // "Failed to fetch" tells them nothing about what to do next.
        if (isNetworkError(err)) {
          s.setError(en["error.mediaEngineNetwork"]);
          return;
        }
        reportError(err, "media-pipeline");
        s.setError(
          err instanceof Error ? err.message : en["error.processFile"]
        );
      }
    })();
  }, [videoFile, skipTranscription, extractMediaAudio, transcribe]);

  // The desktop shell opens as a small upload window and grows once the
  // three-pane editor takes over (and shrinks back on "start over").
  // Cover the swap with a brief overlay so the layout reflow isn't visible
  // while the window animates between sizes.
  const idle = status === "idle";
  useEffect(() => {
    window.rescriptDesktop?.setWindowMode(idle ? "compact" : "expanded");
    if (!isElectron || wasIdle.current === idle) return;
    wasIdle.current = idle;
    setModeTransitioning(true);
    const timer = window.setTimeout(
      () => setModeTransitioning(false),
      WINDOW_MODE_OVERLAY_MS
    );
    return () => {
      window.clearTimeout(timer);
      setModeTransitioning(false);
    };
  }, [idle]);

  // Global shortcuts: space = play/pause, ⌘Z / ⇧⌘Z = undo / redo, S = split,
  // Delete/Backspace = delete selected clip or restore selected cut / cut words.
  // Capture phase so Space is ours before a focused <button> synthesizes a click
  // (which would double-toggle playback and look like the hotkey "didn't work").
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;
      const s = useEditorStore.getState();
      if (e.key === "Escape" && s.selectedOverlayId != null) {
        e.preventDefault();
        s.setSelectedOverlayId(null);
        return;
      }
      if (e.code === "Space" && s.videoEl && !s.exportOpen) {
        e.preventDefault();
        e.stopPropagation();
        s.togglePlayback();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) s.redo();
        else s.undo();
      } else if (
        e.key.toLowerCase() === "s" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        s.status === "ready" &&
        !s.exportOpen
      ) {
        e.preventDefault();
        s.splitAtPlayhead();
      } else if (
        (e.key === "Delete" || e.key === "Backspace") &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        s.status === "ready" &&
        !s.exportOpen
      ) {
        // Image overlay selected → remove it. Cut region selected → restore it
        // (also covers cut words clicked on the timeline, which select their
        // cut). Kept words → cut them. Clip selected with no words → delete it.
        if (s.selectedOverlayId != null) {
          e.preventDefault();
          e.stopPropagation();
          s.removeOverlay(s.selectedOverlayId);
          return;
        }
        if (s.selectedCutIndex != null) {
          e.preventDefault();
          e.stopPropagation();
          s.restoreSelectedCut();
          return;
        }
        if (s.selectedWordIds.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          const cuts = getCutRanges(s.words, s.duration, s.manualCuts);
          const selected = s.words.filter((w) => s.selectedWordIds.includes(w.id));
          const allCutOut =
            selected.length > 0 && selected.every((w) => isWordCutOut(w, cuts));
          if (allCutOut) s.restoreWords(s.selectedWordIds);
          else s.deleteWords(s.selectedWordIds);
          s.setSelectedWords([]);
          return;
        }
        if (s.selectedClipIndex != null) {
          e.preventDefault();
          e.stopPropagation();
          s.deleteSelectedClip();
        }
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, []);

  // Flush pending autosave when the tab hides or unloads.
  useEffect(() => {
    const flush = () => {
      void import("@/lib/autosave").then((m) => m.flushProjectAutosave());
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  return (
    <div
      className="relative flex h-dvh flex-col overflow-hidden bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100"
      onDragOver={(e) => {
        // Never let the browser navigate away to a file dropped outside a
        // real drop zone (the upload screen and the media library).
        if (
          !e.defaultPrevented &&
          Array.from(e.dataTransfer.types).includes("Files")
        ) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "none";
        }
      }}
      onDrop={(e) => {
        if (
          !e.defaultPrevented &&
          Array.from(e.dataTransfer.types).includes("Files")
        ) {
          e.preventDefault();
        }
      }}
    >
      <DesktopAppBanner />
      {status === "idle" ? (
        <>
          {isElectron && <TopBar>
            <ModelSelector groupLabel={t("model.transcriptSource")}>
              {MODEL_ORDER.map((id) => (
                <ModelOption key={id} id={id} />
              ))}
              <ModelOptionSeparator />
              <LanguageSection />
              <ModelOptionSeparator />
              <SpeakersSection />
              <ModelOptionSeparator />
              <ImportTranscriptOption />
            </ModelSelector>
            <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
            <SettingsMenu />
          </TopBar>}
          <UploadScreen onFile={loadVideo} />
        </>
      ) : (
        <>
          <TopBar>
            <button
              onClick={undo}
              disabled={!canUndo}
              title={t("editor.undo")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <Undo2 size={16} />
            </button>
            <button
              onClick={redo}
              disabled={!canRedo}
              title={t("editor.redo")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <Redo2 size={16} />
            </button>
            <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
            <ModelSelector groupLabel={t("model.transcriptSource")}>
              {MODEL_ORDER.map((id) => (
                <ModelOption key={id} id={id} keepOpenOnSelect />
              ))}
              <ModelOptionSeparator />
              <LanguageSection />
              <ModelOptionSeparator />
              <SpeakersSection />
              <ModelOptionSeparator />
              <ModelActionRow
                icon={Users}
                label={t("model.redetectSpeakers")}
                meta={t("model.redetectSpeakersMeta")}
                disabled={status !== "ready" || !hasAudio || !hasWords}
                onClick={handleRedetectSpeakers}
              />
              <ModelActionRow
                icon={RefreshCw}
                label={t("model.retranscribe")}
                meta={t("model.retranscribeMeta")}
                disabled={
                  (status !== "ready" && status !== "error") ||
                  !hasAudio ||
                  !isModelId(source)
                }
                onClick={handleRetranscribe}
              />
            </ModelSelector>
            <button
              onClick={() => setMediaOpen((open) => !open)}
              // Keep any selected transcript text so it can receive a drop.
              onMouseDown={(e) => e.preventDefault()}
              title={t("media.openTitle")}
              aria-pressed={mediaOpen}
              className={`ml-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium transition ${
                mediaOpen
                  ? "bg-indigo-50 text-indigo-700 hover:bg-indigo-100 dark:bg-indigo-950/50 dark:text-indigo-300 dark:hover:bg-indigo-950"
                  : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              }`}
            >
              <ImageIcon size={14} />
              <span className="hidden sm:inline">{t("media.open")}</span>
              {assetCount > 0 && (
                <span className="rounded-full bg-zinc-200 px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200">
                  {assetCount}
                </span>
              )}
            </button>
            <button
              onClick={() => setExportOpen(true)}
              disabled={status !== "ready" && status !== "exporting"}
              className="flex ml-1 h-8 items-center gap-1.5 rounded-full bg-zinc-900 px-4 text-[13px] font-medium text-white transition hover:bg-zinc-700 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            >
              <Download size={14} />
              {t("editor.export")}
            </button>
            <div className="mx-1 h-5 w-px bg-zinc-200 dark:bg-zinc-700" />
            <SettingsMenu />
          </TopBar>
          <EditorWorkspace />
          {mediaOpen && (
            <MediaLibraryPanel onClose={() => setMediaOpen(false)} />
          )}
          <Timeline />
        </>
      )}
      {modeTransitioning && (
        <div
          className="absolute inset-0 z-50 flex items-center justify-center bg-zinc-50 dark:bg-zinc-950"
          aria-busy="true"
          aria-live="polite"
        >
          <LogoLoader size={44} />
        </div>
      )}
      {isElectron && (
        // Present in the layout tree (not display:none) so the native menu's
        // click() reliably opens the picker.
        <input
          ref={menuInputRef}
          type="file"
          accept={MEDIA_ACCEPT}
          className="sr-only"
          onChange={(e) => {
            handleMenuFile(e.target.files?.[0]);
            // Allow re-picking the same file after a "start over".
            e.target.value = "";
          }}
        />
      )}
      <ExportDialog />
    </div>
  );
}
