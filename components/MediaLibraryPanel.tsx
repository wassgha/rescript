"use client";

import { useCallback, useRef, useState, type DragEvent } from "react";
import { Image as ImageIcon, Plus, X } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import { decodeImageFile, IMAGE_ACCEPT } from "@/lib/imageAssets";
import { useI18n } from "./I18nProvider";

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes("Files");
}

/**
 * The project's image library. Images added here can be dragged onto selected
 * transcript text to create timed overlays, or dropped as files to add them.
 */
export default function MediaLibraryPanel({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const assets = useEditorStore((s) => s.assets);
  const draggingAssetId = useEditorStore((s) => s.draggingAssetId);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);
  const canDrag = mediaKind === "video";

  const addFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || !canDrag) return;
      setBusy(true);
      let rejected = false;
      try {
        for (const file of files) {
          const decoded = await decodeImageFile(file);
          if (!decoded) {
            rejected = true;
            continue;
          }
          useEditorStore.getState().addAsset({
            name: decoded.name,
            mime: decoded.mime,
            width: decoded.width,
            height: decoded.height,
            blob: decoded.blob,
          });
        }
      } finally {
        setBusy(false);
      }
      if (rejected) alert(t("media.invalid"));
    },
    [canDrag, t]
  );

  const onAssetDragStart = useCallback(
    (e: DragEvent, assetId: number) => {
      if (!canDrag) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.effectAllowed = "copy";
      e.dataTransfer.setData("application/x-rescript-asset", String(assetId));
      useEditorStore.getState().setDraggingAsset(assetId);
    },
    [canDrag]
  );

  return (
    <section
      aria-label={t("media.title")}
      className="relative shrink-0 border-t border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
      onDragOver={(e) => {
        // Internal asset drags are handled by the transcript drop target.
        if (!canDrag) return;
        if (useEditorStore.getState().draggingAssetId != null) return;
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setFileDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFileDragOver(false);
        }
      }}
      onDrop={(e) => {
        if (!canDrag) return;
        if (useEditorStore.getState().draggingAssetId != null || !hasFiles(e)) return;
        e.preventDefault();
        setFileDragOver(false);
        void addFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div className="flex h-9 items-center gap-2 border-b border-zinc-100 px-3 dark:border-zinc-800">
        <span className="flex shrink-0 items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
          <ImageIcon size={13} />
          {t("media.title")}
        </span>
        <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-400 sm:block dark:text-zinc-500">
          {mediaKind === "video" ? t("media.hint") : t("media.audioOnlyHint")}
        </span>
        {canDrag && (
          <>
            <button
              type="button"
              title={t("media.addTitle")}
              // Keep any selected transcript text while the image picker opens.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => fileInputRef.current?.click()}
              className="ml-auto flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-zinc-900 px-2.5 text-[11px] font-medium text-white transition hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            >
              <Plus size={12} />
              <span>{t("media.add")}</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept={IMAGE_ACCEPT}
              multiple
              tabIndex={-1}
              className="sr-only"
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                void addFiles(files);
              }}
            />
          </>
        )}
        <button
          type="button"
          onClick={onClose}
          title={t("common.close")}
          aria-label={t("common.close")}
          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
        >
          <X size={14} />
        </button>
      </div>

      <div
        className={`relative flex min-h-[4.5rem] items-center gap-2 overflow-x-auto px-3 py-2 ${
          fileDragOver ? "bg-indigo-50/70 dark:bg-indigo-950/30" : ""
        }`}
      >
        {assets.length === 0 ? (
          <div className="flex w-full flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-zinc-200 px-4 py-3 text-center dark:border-zinc-700">
            <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
              {busy
                ? t("common.loading")
                : !canDrag
                  ? t("media.audioOnlyHint")
                  : fileDragOver
                    ? t("media.dropFiles")
                    : t("media.empty")}
            </p>
            {canDrag && (
              <p className="text-[11px] text-zinc-400 dark:text-zinc-500">
                {t("media.emptyHint")}
              </p>
            )}
          </div>
        ) : (
          assets.map((asset) => {
            const dragging = draggingAssetId === asset.id;
            return (
              <div
                key={asset.id}
                draggable={canDrag}
                onDragStart={(e) => onAssetDragStart(e, asset.id)}
                onDragEnd={() => useEditorStore.getState().setDraggingAsset(null)}
                title={
                  canDrag
                    ? t("media.dragHint", { name: asset.name })
                    : asset.name
                }
                className={`group relative h-14 w-24 shrink-0 overflow-hidden rounded-lg border bg-zinc-50 transition dark:bg-zinc-800 ${
                  canDrag
                    ? "cursor-grab active:cursor-grabbing"
                    : "cursor-default opacity-70"
                } ${
                  dragging
                    ? "border-indigo-400 opacity-50 ring-2 ring-indigo-400/50"
                    : "border-zinc-200 hover:border-indigo-300 dark:border-zinc-700"
                }`}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- local blob URL, no server optimizer */}
                <img
                  src={asset.url}
                  alt={asset.name}
                  draggable={false}
                  className="pointer-events-none h-full w-full select-none object-contain"
                />
                <button
                  type="button"
                  draggable={false}
                  title={t("media.removeTitle", { name: asset.name })}
                  aria-label={t("media.remove")}
                  onClick={(e) => {
                    e.stopPropagation();
                    useEditorStore.getState().removeAsset(asset.id);
                  }}
                  className="absolute right-1 top-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-md bg-zinc-900/70 text-white opacity-0 transition hover:bg-red-600 group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })
        )}
        {fileDragOver && assets.length > 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-indigo-50/80 text-xs font-medium text-indigo-700 backdrop-blur-[1px] dark:bg-indigo-950/70 dark:text-indigo-200">
            {t("media.dropFiles")}
          </div>
        )}
      </div>
    </section>
  );
}
