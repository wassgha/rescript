"use client";

import { useEffect, useRef } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useI18n } from "./I18nProvider";

const ICON_BUTTON =
  "flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";

/** Find bar for the transcript (Ctrl/Cmd+F). */
export default function TranscriptSearchBar({
  query,
  onQueryChange,
  current,
  total,
  onStep,
  onClose,
  focusRequest,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  /** Index of the highlighted match, or -1 when there is none. */
  current: number;
  total: number;
  onStep: (direction: 1 | -1) => void;
  onClose: () => void;
  /** Bumped by each Ctrl/Cmd+F so the input refocuses and selects its text. */
  focusRequest: number;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequest]);

  return (
    <div className="absolute right-3 top-12 z-20 flex items-center gap-1 rounded-xl border border-zinc-200 bg-white p-1 shadow-lg sm:right-4 dark:border-zinc-700 dark:bg-zinc-900">
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        placeholder={t("transcript.search")}
        aria-label={t("transcript.search")}
        className="h-7 w-44 rounded-lg bg-transparent px-2 text-sm text-zinc-800 outline-none placeholder:text-zinc-400 dark:text-zinc-100"
      />
      <span className="min-w-12 px-1 text-right text-xs tabular-nums text-zinc-400 dark:text-zinc-500">
        {query.trim()
          ? total > 0
            ? t("transcript.searchCount", { current: current + 1, total })
            : t("transcript.searchNoMatches")
          : ""}
      </span>
      <button
        type="button"
        onClick={() => onStep(-1)}
        disabled={total === 0}
        title={t("transcript.searchPrevious")}
        aria-label={t("transcript.searchPrevious")}
        className={ICON_BUTTON}
      >
        <ChevronUp size={14} />
      </button>
      <button
        type="button"
        onClick={() => onStep(1)}
        disabled={total === 0}
        title={t("transcript.searchNext")}
        aria-label={t("transcript.searchNext")}
        className={ICON_BUTTON}
      >
        <ChevronDown size={14} />
      </button>
      <button
        type="button"
        onClick={onClose}
        title={t("common.close")}
        aria-label={t("common.close")}
        className={ICON_BUTTON}
      >
        <X size={14} />
      </button>
    </div>
  );
}
