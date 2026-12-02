"use client";

import { useMemo, useState } from "react";
import { Download, Pause, Play, Scissors, X } from "lucide-react";
import Popover, { PopoverContent, PopoverTrigger } from "./Popover";
import { useEditorStore } from "@/lib/store";
import { formatTime, getKeepRanges, PLAYHEAD_EPSILON_S } from "@/lib/edits";
import { getClipListParts, partDuration } from "@/lib/exportParts";
import { useCutRanges } from "@/hooks/useCutRanges";
import { useI18n } from "./I18nProvider";

/**
 * Timeline toolbar button for the clip list: the pieces queued to export as
 * separate files. Lists them with play / remove, and opens the export dialog
 * set to one file per clip.
 */
export default function ClipListMenu({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const clipList = useEditorStore((s) => s.clipList);
  const selectedId = useEditorStore((s) => s.selectedClipListId);
  const playSource = useEditorStore((s) => (s.playing ? s.playSource : null));
  const duration = useEditorStore((s) => s.duration);
  const cuts = useCutRanges();
  const [open, setOpen] = useState(false);

  // Seconds each item actually exports once deletions inside it are skipped.
  const kept = useMemo(
    () => getClipListParts(getKeepRanges(cuts, duration), clipList).map(partDuration),
    [cuts, duration, clipList]
  );
  const exportable = kept.filter((d) => d > 0).length;

  const count = clipList.length;
  return (
    <Popover open={open} onOpenChange={setOpen} placement="top-end" backdrop>
      <div className="relative">
        <PopoverTrigger>
          <button
            type="button"
            disabled={disabled}
            onClick={() => setOpen((o) => !o)}
            title={t("clips.title")}
            aria-haspopup="dialog"
            aria-expanded={open}
            className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition ${
              disabled
                ? "cursor-not-allowed text-zinc-300 dark:text-zinc-600"
                : count > 0
                  ? "cursor-pointer text-emerald-700 hover:bg-emerald-50 dark:text-emerald-300 dark:hover:bg-emerald-950/50"
                  : "cursor-pointer text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            }`}
          >
            <Scissors size={13} />
            <span className="hidden sm:inline">{t("clips.title")}</span>
            {count > 0 && (
              <span className="rounded-full bg-emerald-100 px-1.5 py-px text-[10px] font-semibold tabular-nums text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-200">
                {count}
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent className="z-40 w-80 p-2" role="dialog" aria-label={t("clips.title")}>
          <p className="px-1.5 pb-1.5 pt-0.5 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
            {t("clips.title")}
          </p>
          {count === 0 ? (
            <p className="px-1.5 pb-1.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t("clips.empty")}
            </p>
          ) : (
            <ul className="max-h-64 space-y-0.5 overflow-y-auto">
              {clipList.map((item, i) => {
                const source = `clip:${item.id}`;
                const playing = playSource === source;
                const empty = kept[i] <= 0;
                return (
                  <li
                    key={item.id}
                    className={`flex items-center gap-1.5 rounded-lg px-1.5 py-1 ${
                      item.id === selectedId
                        ? "bg-emerald-50 dark:bg-emerald-950/40"
                        : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                    }`}
                  >
                    <button
                      type="button"
                      disabled={empty}
                      title={t(playing ? "clips.pause" : "clips.play")}
                      aria-label={t(playing ? "clips.pause" : "clips.play")}
                      onClick={() => {
                        const store = useEditorStore.getState();
                        store.setSelectedClipListId(item.id);
                        if (playing) store.pausePlayback();
                        else
                          store.playFrom(item.start + PLAYHEAD_EPSILON_S, {
                            source,
                            stopAt: item.end,
                          });
                      }}
                      className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
                    >
                      {playing ? <Pause size={12} /> : <Play size={12} />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const store = useEditorStore.getState();
                        store.setSelectedClipListId(item.id);
                        store.seekTo(item.start);
                      }}
                      className="min-w-0 flex-1 cursor-pointer text-start"
                    >
                      <span className="block truncate text-xs font-medium text-zinc-800 dark:text-zinc-100">
                        <span className="text-zinc-400 tabular-nums dark:text-zinc-500">{i + 1}. </span>
                        {item.label}
                      </span>
                      <span className="block truncate text-[10px] text-zinc-500 dark:text-zinc-400">
                        {empty ? (
                          <span className="text-red-500 dark:text-red-400">{t("clips.allCut")}</span>
                        ) : (
                          <span dir="ltr" className="font-mono tabular-nums">
                            {formatTime(item.start)} – {formatTime(item.end)} · {formatTime(kept[i])}
                          </span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      title={t("clips.remove")}
                      aria-label={t("clips.remove")}
                      onClick={() => useEditorStore.getState().removeFromClipList(item.id)}
                      className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-200/70 hover:text-zinc-800 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
                    >
                      <X size={12} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="px-1.5 pt-2 text-[10px] leading-relaxed text-zinc-400 dark:text-zinc-500">
            {t("clips.adjustHint")}
          </p>
          {count > 0 && (
            <div className="mt-2 flex items-center gap-2 border-t border-zinc-100 px-0.5 pt-2 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => useEditorStore.getState().clearClipList()}
                className="h-8 cursor-pointer rounded-lg px-2.5 text-xs font-medium text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                {t("clips.clear")}
              </button>
              <button
                type="button"
                disabled={exportable === 0}
                onClick={() => {
                  const store = useEditorStore.getState();
                  // A render from earlier (other files, or the list as it was)
                  // would otherwise greet them; saved files stay where they are.
                  store.setExportResult(null);
                  store.setExportFileMode("clips");
                  store.setExportOpen(true);
                  setOpen(false);
                }}
                className="ms-auto flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-zinc-900 px-3 text-xs font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
              >
                <Download size={13} />
                {t("clips.export")}
              </button>
            </div>
          )}
        </PopoverContent>
      </div>
    </Popover>
  );
}
