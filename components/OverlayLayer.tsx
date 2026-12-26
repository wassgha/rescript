"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { ImageUp, Trash2 } from "lucide-react";
import { useEditorStore } from "@/lib/store";
import {
  activeOverlaysAt,
  overlayHeightForWidth,
  resizeOverlayBox,
  type OverlayBox,
  type OverlayCorner,
} from "@/lib/overlays";
import { decodeImageFile, IMAGE_ACCEPT } from "@/lib/imageAssets";
import { useI18n } from "./I18nProvider";

interface DragState {
  pointerId: number;
  mode: "move" | "resize";
  overlayId: number;
  corner?: OverlayCorner;
  startX: number;
  startY: number;
  box: OverlayBox;
  renderedWidth: number;
  renderedHeight: number;
}

const CORNERS: { corner: OverlayCorner; className: string }[] = [
  { corner: "nw", className: "-left-1 -top-1 cursor-nwse-resize" },
  { corner: "ne", className: "-right-1 -top-1 cursor-nesw-resize" },
  { corner: "sw", className: "-left-1 -bottom-1 cursor-nesw-resize" },
  { corner: "se", className: "-right-1 -bottom-1 cursor-nwse-resize" },
];

/**
 * Image overlays drawn on top of the video frame. Only overlays whose time
 * range contains the current media time are rendered. Clicking an overlay
 * selects it; dragging moves it, corner handles resize it, and its small
 * toolbar replaces or removes it.
 */
export default function OverlayLayer({
  frameWidth,
  frameHeight,
}: {
  /** Intrinsic video pixel dimensions (used to keep image aspect on resize). */
  frameWidth: number;
  frameHeight: number;
}) {
  const { t } = useI18n();
  const overlays = useEditorStore((s) => s.overlays);
  const assets = useEditorStore((s) => s.assets);
  const currentTime = useEditorStore((s) => s.currentTime);
  const selectedOverlayId = useEditorStore((s) => s.selectedOverlayId);

  const layerRef = useRef<HTMLDivElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replaceTargetRef = useRef<number | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [interactingId, setInteractingId] = useState<number | null>(null);

  // A dragged overlay can unmount mid-gesture (for example, when playback
  // passes its end). Finish on the window so the undo gesture and drag state
  // cannot stay stuck when the layer never receives pointerup.
  useEffect(() => {
    const finish = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      setInteractingId(null);
      useEditorStore.getState().endGesture();
    };
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, []);

  const assetsById = useMemo(
    () => new Map(assets.map((asset) => [asset.id, asset])),
    [assets]
  );
  const active = useMemo(
    () => activeOverlaysAt(overlays, currentTime),
    [overlays, currentTime]
  );
  // Draw the selected overlay last so its handles and toolbar sit above others.
  const ordered = useMemo(() => {
    if (selectedOverlayId == null) return active;
    return [...active].sort(
      (a, b) =>
        Number(a.id === selectedOverlayId) - Number(b.id === selectedOverlayId)
    );
  }, [active, selectedOverlayId]);

  const beginInteraction = useCallback(
    (
      e: ReactPointerEvent,
      overlayId: number,
      box: OverlayBox,
      mode: "move" | "resize",
      corner?: OverlayCorner
    ) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      const rect = layerRef.current?.getBoundingClientRect();
      const store = useEditorStore.getState();
      store.setSelectedOverlayId(overlayId);
      store.beginGesture();
      dragRef.current = {
        pointerId: e.pointerId,
        mode,
        overlayId,
        corner,
        startX: e.clientX,
        startY: e.clientY,
        box,
        renderedWidth: rect && rect.width > 0 ? rect.width : frameWidth || 1,
        renderedHeight: rect && rect.height > 0 ? rect.height : frameHeight || 1,
      };
      setInteractingId(overlayId);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [frameWidth, frameHeight]
  );

  const onLayerPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      // Button was released outside any element we listen on: end the drag.
      if (e.pointerType === "mouse" && e.buttons === 0) {
        dragRef.current = null;
        setInteractingId(null);
        useEditorStore.getState().endGesture();
        return;
      }
      const dx = (e.clientX - drag.startX) / Math.max(1, drag.renderedWidth);
      const dy = (e.clientY - drag.startY) / Math.max(1, drag.renderedHeight);
      const store = useEditorStore.getState();
      if (drag.mode === "move") {
        store.updateOverlayBox(drag.overlayId, {
          x: drag.box.x + dx,
          y: drag.box.y + dy,
        });
        return;
      }
      if (!drag.corner) return;
      const overlay = store.overlays.find((o) => o.id === drag.overlayId);
      const asset = overlay
        ? store.assets.find((a) => a.id === overlay.assetId)
        : undefined;
      const aspectNorm = asset
        ? overlayHeightForWidth(
            1,
            asset.width,
            asset.height,
            frameWidth,
            frameHeight
          )
        : drag.box.height / Math.max(drag.box.width, 1e-4);
      const next = resizeOverlayBox(drag.box, drag.corner, dx, dy, aspectNorm);
      store.updateOverlayBox(drag.overlayId, next);
    },
    [frameWidth, frameHeight]
  );

  const finishInteraction = useCallback((e: ReactPointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setInteractingId(null);
    useEditorStore.getState().endGesture();
  }, []);

  const requestReplace = useCallback((overlayId: number) => {
    replaceTargetRef.current = overlayId;
    replaceInputRef.current?.click();
  }, []);

  const onReplaceFile = useCallback(
    async (file: File | undefined) => {
      const overlayId = replaceTargetRef.current;
      replaceTargetRef.current = null;
      if (!file || overlayId == null) return;
      const decoded = await decodeImageFile(file);
      if (!decoded) {
        alert(t("media.invalid"));
        return;
      }
      const store = useEditorStore.getState();
      const assetId = store.addAsset({
        name: decoded.name,
        mime: decoded.mime,
        width: decoded.width,
        height: decoded.height,
        blob: decoded.blob,
      });
      store.replaceOverlayAsset(overlayId, assetId);
    },
    [t]
  );

  return (
    <div
      ref={layerRef}
      className="pointer-events-none absolute inset-0 overflow-visible"
      onPointerMove={onLayerPointerMove}
      onPointerUp={finishInteraction}
      onPointerCancel={finishInteraction}
    >
      <input
        ref={replaceInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        className="sr-only"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          void onReplaceFile(file);
        }}
      />
      {ordered.map((overlay) => {
        const asset = assetsById.get(overlay.assetId);
        if (!asset) return null;
        const selected = overlay.id === selectedOverlayId;
        const box: OverlayBox = {
          x: overlay.x,
          y: overlay.y,
          width: overlay.width,
          height: overlay.height,
        };
        return (
          <div
            key={overlay.id}
            data-overlay-id={overlay.id}
            className={`pointer-events-auto absolute touch-none select-none ${
              selected ? "z-20 cursor-move" : "z-10 cursor-pointer"
            }`}
            style={{
              left: `${overlay.x * 100}%`,
              top: `${overlay.y * 100}%`,
              width: `${overlay.width * 100}%`,
              height: `${overlay.height * 100}%`,
            }}
            title={selected ? t("overlay.move") : asset.name}
            onPointerDown={(e) => beginInteraction(e, overlay.id, box, "move")}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- local blob URL, no server optimizer */}
            <img
              src={asset.url}
              alt={asset.name}
              draggable={false}
              className="pointer-events-none h-full w-full select-none object-fill"
            />
            {selected && (
              <>
                <div className="pointer-events-none absolute inset-0 rounded-[2px] ring-2 ring-indigo-500" />
                <div
                  className="absolute right-1 top-1 flex items-center gap-0.5 rounded-lg bg-zinc-900/85 p-0.5 text-white shadow-sm backdrop-blur-sm"
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    title={t("overlay.replace")}
                    aria-label={t("overlay.replace")}
                    onClick={(e) => {
                      e.stopPropagation();
                      requestReplace(overlay.id);
                    }}
                    className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition hover:bg-white/20"
                  >
                    <ImageUp size={12} />
                  </button>
                  <button
                    type="button"
                    title={t("overlay.remove")}
                    aria-label={t("overlay.remove")}
                    onClick={(e) => {
                      e.stopPropagation();
                      useEditorStore.getState().removeOverlay(overlay.id);
                    }}
                    className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md transition hover:bg-red-500/80"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                {CORNERS.map(({ corner, className }) => (
                  <span
                    key={corner}
                    role="button"
                    aria-label={t("overlay.resize")}
                    title={t("overlay.resize")}
                    onPointerDown={(e) =>
                      beginInteraction(e, overlay.id, box, "resize", corner)
                    }
                    className={`absolute h-2.5 w-2.5 rounded-sm border border-indigo-500 bg-white shadow-sm ${className}`}
                  />
                ))}
                {interactingId === overlay.id && (
                  <div className="pointer-events-none absolute inset-0 rounded-[2px] shadow-[0_0_0_4px_rgba(99,102,241,0.15)]" />
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
