"use client";

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpFromLine,
  ChevronLast,
  Eye,
  EyeOff,
  ImagePlus,
  Merge,
  Pencil,
  RotateCcw,
  Scissors,
  VolumeOff,
  X,
} from "lucide-react";
import { FloatingPortal } from "@floating-ui/react";
import { useEditorStore } from "@/lib/store";
import { isDisfluencyPlaceholder } from "@/lib/disfluencies";
import TranscriptToolsMenu from "./TranscriptToolsMenu";
import {
  isTranscriptFile,
  parseTranscriptFile,
  TRANSCRIPT_ACCEPT,
} from "@/lib/parseTranscript";
import type { Word } from "@/lib/types";
import TranscriptScrollIndicator from "./TranscriptScrollIndicator";
import TranscriptTextLayer from "./TranscriptTextLayer";
import TranscriptSearchBar from "./TranscriptSearchBar";
import { findTranscriptMatches } from "@/lib/transcriptSearch";
import SpeakerLabel, {
  SelectionSpeakerButton,
  SelectionSpeakerPopover,
} from "./SpeakerLabel";
import {
  formatTime,
  getActiveSceneBoundaries,
  getKeepRanges,
  isWordCutOut,
  mapSplitsToWords,
} from "@/lib/edits";
import { selectionTimeRange } from "@/lib/overlays";
import { decodeImageFile } from "@/lib/imageAssets";
import { useTranscriptSelection } from "@/hooks/useTranscriptSelection";
import { useTranscriptPlayheadFollow } from "@/hooks/useTranscriptPlayheadFollow";
import { useWordAnchorFloating } from "@/hooks/useWordAnchorFloating";
import { useCutRanges } from "@/hooks/useCutRanges";
import { findActiveWordId, groupWordsBySpeaker } from "@/lib/transcript";
import { isTypingTarget } from "@/lib/keyboard";
import { useI18n } from "./I18nProvider";
import { localizeRuntimeMessage } from "@/lib/i18n";

function hasDraggedFiles(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes("Files");
}

const WordSpan = memo(function WordSpan({
  word,
  cutOut,
  active,
  match,
  onClick,
}: {
  word: Word;
  /** True when the word is removed from the edited media (deleted or covered by a cut). */
  cutOut: boolean;
  active: boolean;
  /** Part of a transcript search hit: the highlighted one, or any other. */
  match?: "current" | "other";
  onClick: (word: Word, el: HTMLElement) => void;
}) {
  const { t } = useI18n();
  const placeholder = isDisfluencyPlaceholder(word.text);
  // The trailing space lives inside the span so that selection and deletion
  // highlights are continuous across words instead of breaking at each gap.
  return (
    <span
      data-wid={word.id}
      data-cut={cutOut ? "" : undefined}
      data-placeholder={placeholder ? "" : undefined}
      title={placeholder ? t("transcript.hesitation") : undefined}
      onClick={(e) => onClick(word, e.currentTarget)}
      className={`py-0.5 cursor-pointer transition-colors duration-75 ${match
        ? `${match === "current" ? "bg-amber-300 text-zinc-900 dark:bg-amber-500 dark:text-zinc-950" : "bg-amber-100 text-zinc-900 dark:bg-amber-900/60 dark:text-amber-50"} ${cutOut ? "word-deleted line-through" : ""}`
        : cutOut
        ? "word-deleted bg-red-50 text-red-600 line-through decoration-red-300 dark:bg-red-950/40 dark:text-red-400 dark:decoration-red-800"
        : active
          ? "bg-neutral-200/80 text-zinc-900 dark:bg-neutral-700/80 dark:text-zinc-50"
          : placeholder
            ? "font-medium text-amber-700/90 hover:bg-amber-50 dark:text-amber-400/90 dark:hover:bg-amber-950/40"
            : "text-zinc-800 hover:bg-neutral-50 dark:text-zinc-200 dark:hover:bg-neutral-800/60"
        }`}
    >
      {word.text}{" "}
    </span>
  );
});

/**
 * Descript-style edit boundary: the "|" between two clips created by a split.
 * Click it to join them back together (the inverse of Split / S).
 */
const SplitMarker = memo(function SplitMarker({
  boundaryId,
  onJoin,
}: {
  boundaryId: number;
  onJoin: (id: number) => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      title={t("transcript.joinSplit")}
      aria-label={t("transcript.joinClips")}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onJoin(boundaryId)}
      className="group relative mx-0.5 inline-flex h-4 w-2 cursor-pointer select-none items-center justify-center align-middle"
    >
      <span className="h-4 w-0.5 rounded-full bg-zinc-300 transition-colors group-hover:bg-zinc-600 dark:bg-zinc-600 dark:group-hover:bg-zinc-300" />
      <span className="pointer-events-none absolute -top-5 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-white opacity-0 transition-opacity group-hover:opacity-100 dark:bg-zinc-100 dark:text-zinc-900">
        <Merge size={9} />
        {t("transcript.joinClips")}
      </span>
    </button>
  );
});

export default function TranscriptPanel() {
  const { t } = useI18n();
  const words = useEditorStore((s) => s.words);
  const sceneBoundaries = useEditorStore((s) => s.sceneBoundaries);
  const duration = useEditorStore((s) => s.duration);
  const status = useEditorStore((s) => s.status);
  const progress = useEditorStore((s) => s.progress);
  const partialText = useEditorStore((s) => s.partialText);
  const error = useEditorStore((s) => s.error);
  const showDeleted = useEditorStore((s) => s.showDeleted);
  const toggleShowDeleted = useEditorStore((s) => s.toggleShowDeleted);
  const deleteWords = useEditorStore((s) => s.deleteWords);
  const restoreWords = useEditorStore((s) => s.restoreWords);
  const correctWords = useEditorStore((s) => s.correctWords);
  const importWords = useEditorStore((s) => s.importWords);
  const removeSceneBoundary = useEditorStore((s) => s.removeSceneBoundary);
  const selectedWordIds = useEditorStore((s) => s.selectedWordIds);
  const draggingAssetId = useEditorStore((s) => s.draggingAssetId);
  const playing = useEditorStore((s) => s.playing);
  const activeWordId = useEditorStore((s) => findActiveWordId(s.words, s.currentTime));

  const cuts = useCutRanges();
  const cutOutIds = useMemo(() => {
    const ids = new Set<number>();
    for (const w of words) {
      if (isWordCutOut(w, cuts)) ids.add(w.id);
    }
    return ids;
  }, [words, cuts]);

  // Splits get a joinable edit boundary in the transcript, like the timeline's
  // marker. Splits at the edge of a skipped region are inert and hidden in both.
  const splitBeforeWordId = useMemo(
    () =>
      mapSplitsToWords(
        words,
        getActiveSceneBoundaries(sceneBoundaries, getKeepRanges(cuts, duration))
      ),
    [sceneBoundaries, cuts, duration, words]
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [correcting, setCorrecting] = useState<{ ids: number[] } | null>(null);
  const [correctText, setCorrectText] = useState("");
  const [assigningSpeaker, setAssigningSpeaker] = useState<{
    ids: number[];
  } | null>(null);
  // Mirrors Correct / Speaker pickers so selection handlers freeze highlights.
  const freezeSelectionRef = useRef(false);
  // Correct opened from the screen-reader textarea hands focus back on close.
  const correctReturnFocusRef = useRef<HTMLElement | null>(null);

  const {
    selection,
    clearSelection,
    clearMarks,
    handleWordClick,
    releaseToolbar,
  } = useTranscriptSelection({
    containerRef,
    scrollRef,
    cutOutIds,
    freezeSelectionRef,
  });

  // Image overlays are created by dropping onto the selected transcript words:
  // either a library image dragged from the Media panel, or image files dragged
  // in from Finder / Explorer. Only selected words accept the drop; anything
  // else leaves the drag unaccepted.
  const [dropActive, setDropActiveState] = useState(false);
  const dropActiveRef = useRef(false);
  const [fileDragArmed, setFileDragArmed] = useState(false);
  const selectionRange = useMemo(
    () => selectionTimeRange(words, selectedWordIds, cuts, duration),
    [words, selectedWordIds, cuts, duration]
  );
  const setDropActive = useCallback((active: boolean) => {
    if (dropActiveRef.current === active) return;
    dropActiveRef.current = active;
    setDropActiveState(active);
  }, []);
  useEffect(() => {
    if (draggingAssetId == null) setDropActive(false);
  }, [draggingAssetId, setDropActive]);
  // A cancelled OS drag (Esc, or a drop outside the window) may never send
  // dragleave here; clear the drag highlight on any drag end or drop.
  useEffect(() => {
    const reset = () => {
      setDropActive(false);
      setFileDragArmed(false);
    };
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
    };
  }, [setDropActive]);
  const selectedWordTargetOk = useCallback(
    (target: EventTarget | null): boolean => {
      if (selectionRange == null) return false;
      const el = target instanceof Element ? target : null;
      const wordEl = el?.closest<HTMLElement>("[data-wid]");
      if (!wordEl) return false;
      const id = Number(wordEl.dataset.wid);
      if (!Number.isFinite(id)) return false;
      const s = useEditorStore.getState();
      return s.mediaKind === "video" && s.selectedWordIds.includes(id);
    },
    [selectionRange]
  );
  const addDroppedImageFiles = useCallback(
    async (files: File[], wordIds: number[]) => {
      if (files.length === 0 || wordIds.length === 0) return;
      const projectFile = useEditorStore.getState().videoFile;
      let firstAssetId: number | null = null;
      let rejected = false;
      for (const file of files) {
        const decoded = await decodeImageFile(file);
        // Decoding is async: a project switch must not receive the image.
        if (useEditorStore.getState().videoFile !== projectFile) return;
        if (!decoded) {
          rejected = true;
          continue;
        }
        const id = useEditorStore.getState().addAsset({
          name: decoded.name,
          mime: decoded.mime,
          width: decoded.width,
          height: decoded.height,
          blob: decoded.blob,
        });
        if (firstAssetId == null) firstAssetId = id;
      }
      if (firstAssetId != null) {
        // Every valid image joins the Media library; the first one becomes the
        // overlay for the dropped selection (use Replace to swap it).
        useEditorStore.getState().createOverlayFromSelection(firstAssetId, wordIds);
      } else if (rejected) {
        alert(t("media.invalid"));
      }
    },
    [t]
  );
  const handleTranscriptDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const s = useEditorStore.getState();
      if (s.draggingAssetId != null) {
        if (!selectedWordTargetOk(e.target)) {
          setDropActive(false);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDropActive(true);
        return;
      }
      if (!hasDraggedFiles(e)) return;
      if (selectionRange == null || s.mediaKind !== "video") {
        setFileDragArmed(false);
        setDropActive(false);
        return;
      }
      setFileDragArmed(true);
      if (!selectedWordTargetOk(e.target)) {
        setDropActive(false);
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDropActive(true);
    },
    [selectedWordTargetOk, selectionRange, setDropActive]
  );
  const handleTranscriptDragLeave = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setDropActive(false);
        setFileDragArmed(false);
      }
    },
    [setDropActive]
  );
  const handleTranscriptDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const s = useEditorStore.getState();
      const valid = selectedWordTargetOk(e.target);
      setDropActive(false);
      setFileDragArmed(false);
      if (s.draggingAssetId != null) {
        if (!valid) return;
        e.preventDefault();
        e.stopPropagation();
        const assetId = s.draggingAssetId;
        s.setDraggingAsset(null);
        s.createOverlayFromSelection(assetId, s.selectedWordIds);
        return;
      }
      if (!hasDraggedFiles(e) || !valid) return;
      e.preventDefault();
      e.stopPropagation();
      const wordIds = [...s.selectedWordIds];
      const files = Array.from(e.dataTransfer.files);
      void addDroppedImageFiles(files, wordIds);
    },
    [addDroppedImageFiles, selectedWordTargetOk, setDropActive]
  );

  const {
    showFollowControl,
    followDirection,
    resumeFollowPlayhead,
    markUserScrollGesture,
  } = useTranscriptPlayheadFollow({
    scrollRef,
    containerRef,
    playing,
    activeWordId,
  });

  // Clicking a word seeks — resume following so playback stays in view.
  const onWordClick = useCallback(
    (word: Word, el: HTMLElement) => {
      resumeFollowPlayhead();
      handleWordClick(word, el);
    },
    [handleWordClick, resumeFollowPlayhead]
  );

  // While dragging a library image, the drop hint replaces the selection toolbar.
  const toolbarOpen = !!(
    selection &&
    !correcting &&
    !assigningSpeaker &&
    draggingAssetId == null &&
    !fileDragArmed
  );
  const { setFloating: setToolbarFloating, floatingStyles: toolbarStyles } =
    useWordAnchorFloating({
      open: toolbarOpen,
      wordIds: selection?.ids,
      containerRef,
      placement: "top",
      offsetMain: 8,
    });

  const { setFloating: setCorrectFloating, floatingStyles: correctStyles } =
    useWordAnchorFloating({
      open: !!correcting,
      wordIds: correcting?.ids,
      containerRef,
      placement: "top",
      offsetMain: 12,
    });

  const { setFloating: setDropFloating, floatingStyles: dropStyles } =
    useWordAnchorFloating({
      open: dropActive && !!selectionRange,
      wordIds: selectedWordIds,
      containerRef,
      placement: "top",
      offsetMain: 12,
    });

  const turns = useMemo(() => groupWordsBySpeaker(words), [words]);

  // Transcript search (Ctrl/Cmd+F) covers every word, including cut and muted.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const searchMatches = useMemo(
    () => (searchOpen ? findTranscriptMatches(words, searchQuery) : []),
    [searchOpen, words, searchQuery]
  );
  const currentMatch =
    searchMatches.length > 0 ? searchIndex % searchMatches.length : -1;
  const matchKinds = useMemo(() => {
    const kinds = new Map<number, "current" | "other">();
    searchMatches.forEach((ids, i) => {
      for (const id of ids) {
        if (i === currentMatch) kinds.set(id, "current");
        else if (!kinds.has(id)) kinds.set(id, "other");
      }
    });
    return kinds;
  }, [searchMatches, currentMatch]);

  // Bring the highlighted match into view, showing deleted words if it is one.
  // Only when the query or match changes — not on every edit while it's open.
  const currentMatchIds = currentMatch >= 0 ? searchMatches[currentMatch] : null;
  const scrolledMatchRef = useRef("");
  useEffect(() => {
    if (!currentMatchIds) return;
    if (!showDeleted && currentMatchIds.some((id) => cutOutIds.has(id))) {
      toggleShowDeleted();
      return; // runs again once the deleted words are rendered
    }
    const key = `${searchQuery}\u0000${currentMatch}\u0000${showDeleted}`;
    if (scrolledMatchRef.current === key) return;
    scrolledMatchRef.current = key;
    const el = containerRef.current?.querySelector(`[data-wid="${currentMatchIds[0]}"]`);
    // Counts as the user scrolling, so playhead follow stops pulling it away.
    markUserScrollGesture();
    el?.scrollIntoView({ block: "center" });
  }, [
    currentMatchIds,
    currentMatch,
    searchQuery,
    showDeleted,
    cutOutIds,
    toggleShowDeleted,
    markUserScrollGesture,
  ]);

  const stepSearch = useCallback(
    (direction: 1 | -1) => {
      if (searchMatches.length === 0) return;
      setSearchIndex(
        (currentMatch + direction + searchMatches.length) % searchMatches.length
      );
    },
    [searchMatches.length, currentMatch]
  );

  const deletedCount = useMemo(() => cutOutIds.size, [cutOutIds]);
  const handleImportTranscript = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      if (!isTranscriptFile(file)) {
        alert(t("transcript.invalidFile"));
        return;
      }
      if (
        words.length > 0 &&
        !confirm(t("transcript.replaceConfirm"))
      ) {
        return;
      }
      try {
        const imported = await parseTranscriptFile(file);
        importWords(imported.words, imported.speakers);
      } catch (err) {
        console.error(err);
        alert(
          err instanceof Error
            ? localizeRuntimeMessage(err.message, t)
            : t("error.readTranscript")
        );
      }
    },
    [words.length, importWords, t]
  );

  const cutSelection = useCallback(() => {
    if (!selection) return;
    deleteWords(selection.ids);
    clearSelection();
  }, [selection, deleteWords, clearSelection]);

  const restoreSelection = useCallback(() => {
    if (!selection) return;
    restoreWords(selection.ids);
    clearSelection();
  }, [selection, restoreWords, clearSelection]);

  const openCorrect = useCallback(
    (ids: number[]) => {
      const idSet = new Set(ids);
      const text = words
        .filter((w) => idSet.has(w.id))
        .map((w) => w.text)
        .join(" ");
      freezeSelectionRef.current = true;
      setCorrectText(text);
      setCorrecting({ ids });
      releaseToolbar();
    },
    [words, releaseToolbar]
  );

  const openCorrectFromText = useCallback(
    (ids: number[], returnFocus: HTMLElement) => {
      correctReturnFocusRef.current = returnFocus;
      openCorrect(ids);
    },
    [openCorrect]
  );

  const closeCorrect = useCallback(() => {
    freezeSelectionRef.current = false;
    clearMarks();
    setCorrecting(null);
    correctReturnFocusRef.current?.focus();
    correctReturnFocusRef.current = null;
  }, [clearMarks]);

  const openSpeakerAssign = useCallback(() => {
    if (!selection) return;
    freezeSelectionRef.current = true;
    setAssigningSpeaker({ ids: selection.ids });
    releaseToolbar();
  }, [selection, releaseToolbar]);

  const closeSpeakerAssign = useCallback(() => {
    freezeSelectionRef.current = false;
    clearMarks();
    setAssigningSpeaker(null);
    clearSelection();
  }, [clearMarks, clearSelection]);

  const applyCorrection = useCallback(() => {
    if (!correcting) return;
    correctWords(correcting.ids, correctText);
    closeCorrect();
  }, [correcting, correctText, correctWords, closeCorrect]);

  // Close the correction popover when clicking outside of it.
  const popoverRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!correcting) return;
    const handler = (e: MouseEvent) => {
      if (!popoverRef.current?.contains(e.target as Node)) closeCorrect();
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [correcting, closeCorrect]);

  // Escape clears the transcript selection chrome. Delete / Backspace are handled
  // globally in Editor (cut words restore; kept words / clips delete).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (isTypingTarget(e.target)) return;
      if (selectedWordIds.length === 0) return;
      e.preventDefault();
      clearSelection();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [selectedWordIds, clearSelection]);

  // "@" opens the speaker picker for the current selection.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "@" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      if (!selection || assigningSpeaker || correcting) return;
      e.preventDefault();
      openSpeakerAssign();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [selection, assigningSpeaker, correcting, openSpeakerAssign]);

  // Ctrl/Cmd+F opens transcript search once there is a transcript.
  useEffect(() => {
    if (status !== "ready" || words.length === 0) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "f" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) {
        return;
      }
      e.preventDefault();
      setSearchOpen(true);
      setSearchFocusRequest((n) => n + 1);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [status, words.length]);

  const assetDragState: "armed" | "over" | undefined =
    selectionRange == null
      ? undefined
      : dropActive
        ? "over"
        : draggingAssetId != null || fileDragArmed
          ? "armed"
          : undefined;

  const busy = status === "preparing" || status === "transcribing";

  return (
    // min-h-0 keeps this pane from growing to the transcript's full height —
    // without it the panel wrapper scrolls instead of the list below.
    <section className="relative flex min-h-0 min-w-0 overflow-y-hidden flex-1 flex-col bg-white dark:bg-zinc-900">
      {/* Floats above the scroller rather than sticking inside it, so the
          rubber-band overscroll only carries the transcript, not the bar. */}
      <div className="absolute inset-x-0 top-0 z-10 flex h-10 items-center gap-2 border-b border-zinc-100/80 bg-white/75 px-3 backdrop-blur-md sm:px-4 dark:border-zinc-800/80 dark:bg-zinc-900/75">
        <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
          {t("transcript.header")}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {deletedCount > 0 && (
            <span className="rounded-md bg-red-50 px-2 py-0.5 text-[9px] font-medium text-red-600 line-clamp-1 line-through dark:bg-red-950/40 dark:text-red-400">
              {t(
                deletedCount === 1
                  ? "transcript.wordDeleted"
                  : "transcript.wordsDeleted",
                { count: deletedCount }
              )}
            </span>
          )}
          {status === "ready" && <TranscriptToolsMenu />}
          {(status === "ready" || status === "error" || status === "transcribing") && (
            <>
              <label
                title={t("transcript.replace")}
                className="flex cursor-pointer h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-500 transition hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
              >
                <ArrowUpFromLine size={14} />
                <span className="hidden sm:inline">{t("common.import")}</span>
                <input
                  ref={importInputRef}
                  type="file"
                  accept={TRANSCRIPT_ACCEPT}
                  // Keep in the layout tree — display:none can block the OS picker.
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    void handleImportTranscript(file);
                  }}
                />
              </label>
            </>
          )}
          <button
            onClick={toggleShowDeleted}
            title={showDeleted ? t("transcript.hideDeleted") : t("transcript.showDeleted")}
            className="flex cursor-pointer h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-500 transition hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            {showDeleted ? <Eye size={14} /> : <EyeOff size={14} />}
          </button>
        </div>
      </div>

      {searchOpen && status === "ready" && words.length > 0 && (
        <TranscriptSearchBar
          query={searchQuery}
          onQueryChange={(query) => {
            setSearchQuery(query);
            setSearchIndex(0);
          }}
          current={currentMatch}
          total={searchMatches.length}
          onStep={stepSearch}
          onClose={() => {
            setSearchOpen(false);
            scrolledMatchRef.current = "";
          }}
          focusRequest={searchFocusRequest}
        />
      )}

      {status === "ready" && words.length > 0 && (
        <TranscriptTextLayer cutOutIds={cutOutIds} onCorrect={openCorrectFromText} />
      )}

      <div
        ref={scrollRef}
        className="scrollbar-none relative min-h-0 flex-1 overflow-y-auto pt-10 scroll-pt-10"
      >
        <div ref={containerRef} className="relative mx-auto max-w-2xl px-4 py-6 sm:px-8 sm:py-8">
          {busy && (
            <div className="flex flex-col items-start gap-4">
              <div className="w-full bg-zinc-50 p-2 dark:bg-zinc-800/60">
                <div className="flex items-center gap-2">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-500 border-t-transparent dark:border-neutral-400" />
                  <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{localizeRuntimeMessage(progress.message, t)}</p>
                  {progress.value !== null && (
                    <>
                      <div className="ml-auto w-[100px] h-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
                        <div
                          className="h-full rounded-full bg-neutral-500 transition-[width] duration-300 dark:bg-neutral-400"
                          style={{ width: `${progress.value * 100}%` }}
                        />
                      </div>
                      <span className="text-xs tabular-nums text-zinc-400 dark:text-zinc-500">
                        {Math.round(progress.value * 100)}%
                      </span>
                    </>
                  )}
                </div>
              </div>
              {partialText && (
                <p className="text-[15px] leading-8 text-zinc-400 dark:text-zinc-500">
                  {partialText}
                  <span className="ml-0.5 inline-block h-4 w-0.5 animate-pulse bg-neutral-500 align-middle" />
                </p>
              )}
            </div>
          )}

          {status === "error" && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-600 dark:border-red-900/30 dark:bg-red-950/30 dark:text-red-900">
              {localizeRuntimeMessage(error, t)}
            </div>
          )}

          {status === "ready" && words.length === 0 && (
              <p className="mt-2 flex items-center gap-1 text-sm font-medium text-zinc-500 dark:text-zinc-500">
                <VolumeOff size={16} /> {t("transcript.noSpeech")}
              </p>
          )}

          {status === "ready" && (
            <div
              className="transcript-words selection:bg-transparent"
              data-asset-drag={assetDragState}
              onDragOver={handleTranscriptDragOver}
              onDragLeave={handleTranscriptDragLeave}
              onDrop={handleTranscriptDrop}
            >
              {turns.map((turn) => {
                const visible = showDeleted
                  ? turn.words
                  : turn.words.filter((w) => !cutOutIds.has(w.id));
                if (visible.length === 0) return null;
                // First turn in the full word list has no previous speaker to borrow from.
                const canMove = turn.words[0].id !== words[0]?.id;
                return (
                  <div key={`${turn.speaker}-${turn.words[0].id}`} className="mb-7">
                    <SpeakerLabel
                      speakerId={turn.speaker}
                      turnWordIds={turn.words.map((w) => w.id)}
                      turnStartWordId={turn.words[0].id}
                      canMove={canMove}
                    />
                    <p className="select-text text-[15px] leading-8">
                      {visible.map((w) => {
                        const split = splitBeforeWordId.get(w.id);
                        return (
                          <React.Fragment key={w.id}>
                            {split && (
                              <SplitMarker boundaryId={split.id} onJoin={removeSceneBoundary} />
                            )}
                            <WordSpan
                              word={w}
                              cutOut={cutOutIds.has(w.id)}
                              active={w.id === activeWordId}
                              match={matchKinds.get(w.id)}
                              onClick={onWordClick}
                            />
                          </React.Fragment>
                        );
                      })}
                    </p>
                  </div>
                );
              })}
            </div>
          )}

          {toolbarOpen && selection && (
            <FloatingPortal>
              <div
                ref={setToolbarFloating}
                data-transcript-toolbar
                className="z-40 flex items-center gap-0.5 rounded-xl border border-zinc-200 bg-white p-1 shadow-lg shadow-zinc-900/10 dark:border-zinc-700 dark:bg-zinc-800 dark:shadow-black/30"
                style={toolbarStyles}
                onMouseDown={(e) => e.preventDefault()}
              >
                {selection.anyKept && (
                  <button
                    onClick={cutSelection}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-red-50 hover:text-red-600 dark:text-zinc-200 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                  >
                    <Scissors size={13} />
                    {t("transcript.cut")}
                  </button>
                )}
                {selection.anyDeleted && (
                  <button
                    onClick={restoreSelection}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-emerald-50 hover:text-emerald-600 dark:text-zinc-200 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-400"
                  >
                    <RotateCcw size={13} />
                    {t("common.restore")}
                  </button>
                )}
                <button
                  onClick={() => openCorrect(selection.ids)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:text-zinc-200 dark:hover:bg-zinc-700"
                >
                  <Pencil size={13} />
                  {t("transcript.correct")}
                </button>
                <SelectionSpeakerButton onClick={openSpeakerAssign} />
              </div>
            </FloatingPortal>
          )}

          {dropActive && selectionRange && (
            <FloatingPortal>
              <div
                ref={setDropFloating}
                data-transcript-drop-hint
                style={dropStyles}
                className="pointer-events-none z-50 flex items-center gap-1.5 rounded-full bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-lg shadow-indigo-900/20"
              >
                <ImagePlus size={13} />
                {t("overlay.dropHintRange", {
                  range: `${formatTime(selectionRange.start)} – ${formatTime(selectionRange.end)}`,
                })}
              </div>
            </FloatingPortal>
          )}

          {assigningSpeaker && (
            <SelectionSpeakerPopover
              wordIds={assigningSpeaker.ids}
              containerRef={containerRef}
              onClose={closeSpeakerAssign}
            />
          )}

          {correcting && (
            <FloatingPortal>
              <div
                ref={(node: HTMLDivElement | null) => {
                  popoverRef.current = node;
                  setCorrectFloating(node);
                }}
                className="z-40 w-80 max-w-[calc(100vw-16px)] rounded-2xl border border-zinc-200 bg-white p-3 shadow-xl shadow-zinc-900/10 dark:border-zinc-700 dark:bg-zinc-800 dark:shadow-black/40"
                style={correctStyles}
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{t("transcript.correct")}</span>
                  <button
                    onClick={closeCorrect}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
                  >
                    <X size={13} />
                  </button>
                </div>
                <input
                  autoFocus
                  value={correctText}
                  onChange={(e) => setCorrectText(e.target.value)}
                  onFocus={(e) => e.currentTarget.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyCorrection();
                    else if (e.key === "Escape") closeCorrect();
                  }}
                  className="w-full rounded-lg border border-zinc-300 bg-zinc-50 px-2.5 py-1.5 text-sm text-zinc-800 outline-none focus:border-zinc-500 focus:bg-white dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:border-zinc-400 dark:focus:bg-zinc-950"
                />
                <div className="mt-2.5 flex justify-end">
                  <button
                    onClick={applyCorrection}
                    disabled={correctText.trim().length === 0}
                    className="cursor-pointer flex h-8 items-center rounded-full bg-zinc-900 px-4 text-[13px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                  >
                    {t("transcript.correct")}
                  </button>
                </div>
              </div>
            </FloatingPortal>
          )}
        </div>
      </div>
      {/* Gradient overlay — must match the transcript panel surface */}
      <div className="absolute z-10 pointer-events-none inset-x-0 bottom-0 w-full h-20 bg-gradient-to-t from-white to-transparent dark:from-zinc-900" />
      {showFollowControl && (
        <button
          type="button"
          onClick={resumeFollowPlayhead}
          title={t("transcript.scrollWithPlayhead")}
          className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border border-zinc-200 bg-white/95 px-3 py-1.5 text-xs font-medium text-zinc-700 backdrop-blur-sm transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800/95 dark:text-zinc-200 dark:hover:bg-zinc-700"
        >
          {followDirection === "up" && <ArrowUp size={13} />}
          {followDirection === "down" && <ArrowDown size={13} />}
          {followDirection === null && <ChevronLast size={13} />}
          {t("transcript.follow")}
        </button>
      )}
      <TranscriptScrollIndicator
        scrollRef={scrollRef}
        contentRef={containerRef}
        onUserScroll={markUserScrollGesture}
      />
    </section>
  );
}
