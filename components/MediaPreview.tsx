"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useEditorStore } from "@/lib/store";
import { cutRangeAt, PLAYHEAD_EPSILON_S } from "@/lib/edits";
import { useCutRanges } from "@/hooks/useCutRanges";
import OverlayLayer from "./OverlayLayer";

/**
 * Owns the <video>/<audio> element and the cut-skipping playback loop.
 * In video mode this is the visual preview; in audio mode it mounts a hidden
 * <audio> so playback still works when the preview panel is omitted.
 */
export default function MediaPreview() {
  const mediaUrl = useEditorStore((s) => s.mediaUrl);
  const mediaKind = useEditorStore((s) => s.mediaKind);
  const playbackRate = useEditorStore((s) => s.playbackRate);
  const setVideoEl = useEditorStore((s) => s.setVideoEl);
  const setDuration = useEditorStore((s) => s.setDuration);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const setCurrentTime = useEditorStore((s) => s.setCurrentTime);
  const cuts = useCutRanges();

  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  /** Intrinsic video frame pixel size, known after metadata loads. */
  const [measuredFrame, setMeasuredFrame] = useState<{
    url: string;
    width: number;
    height: number;
  } | null>(null);
  // Derived so a new media source never reuses the previous frame's size.
  const frame =
    measuredFrame && measuredFrame.url === mediaUrl ? measuredFrame : null;
  const isAudio = mediaKind === "audio";
  const cutsRef = useRef(cuts);

  // Track the available stage size so the video box (and the overlay layer
  // above it) always matches the rendered frame exactly.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mediaUrl, isAudio]);
  useEffect(() => {
    cutsRef.current = cuts;
  }, [cuts]);

  // defaultPlaybackRate survives the element reloading a new source.
  useEffect(() => {
    const media = mediaRef.current;
    if (!media) return;
    media.defaultPlaybackRate = playbackRate;
    media.playbackRate = playbackRate;
  }, [playbackRate, mediaUrl, mediaKind]);

  const refCb = useCallback(
    (el: HTMLMediaElement | null) => {
      mediaRef.current = el;
      setVideoEl(el);
    },
    [setVideoEl]
  );

  // Playback loop: mirror time into the store and skip over cut ranges.
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const media = mediaRef.current;
      if (media) {
        let t = media.currentTime;
        if (!media.paused) {
          const cut = cutRangeAt(t, cutsRef.current);
          if (cut) {
            const target = cut.end + PLAYHEAD_EPSILON_S;
            if (target >= media.duration - 0.05) {
              media.pause();
              media.currentTime = cut.start;
              t = cut.start;
            } else {
              media.currentTime = target;
              t = target;
            }
          }
        }
        const prev = useEditorStore.getState().currentTime;
        if (Math.abs(prev - t) > 0.005) setCurrentTime(t);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [setCurrentTime]);

  const togglePlay = useCallback(() => {
    useEditorStore.getState().togglePlayback();
  }, []);

  if (!mediaUrl) return null;

  const aspect = frame && frame.height > 0 ? frame.width / frame.height : 16 / 9;
  const boxWidth =
    frame && stage.width > 0 && stage.height > 0
      ? Math.min(stage.width, stage.height * aspect)
      : 0;
  const boxHeight = boxWidth / aspect;

  if (isAudio) {
    return (
      <audio
        ref={refCb}
        src={mediaUrl}
        preload="metadata"
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        className="hidden"
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-zinc-50/70 p-3 sm:p-4 dark:bg-zinc-950/70">
      <div
        ref={stageRef}
        className="flex min-h-0 flex-1 items-center justify-center"
      >
        <div
          className="relative"
          style={boxWidth > 0 ? { width: boxWidth, height: boxHeight } : undefined}
        >
          <video
            ref={refCb}
            src={mediaUrl}
            playsInline
            onClick={() => {
              useEditorStore.getState().setSelectedOverlayId(null);
              togglePlay();
            }}
            onLoadedMetadata={(e) => {
              setDuration(e.currentTarget.duration);
              const video = e.currentTarget;
              if (video.videoWidth > 0 && video.videoHeight > 0) {
                setMeasuredFrame({
                  url: mediaUrl ?? "",
                  width: video.videoWidth,
                  height: video.videoHeight,
                });
              }
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            className={`block cursor-pointer rounded-sm bg-black shadow-lg shadow-zinc-900/10 dark:shadow-black/40 ${
              boxWidth > 0 ? "h-full w-full" : "max-h-full max-w-full"
            }`}
          />
          {boxWidth > 0 && frame && (
            <OverlayLayer frameWidth={frame.width} frameHeight={frame.height} />
          )}
        </div>
      </div>
    </div>
  );
}
