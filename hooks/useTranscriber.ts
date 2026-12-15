"use client";

import { useCallback, useEffect, useRef } from "react";
import { en } from "@/lib/i18n/messages/en";
import { isModelId } from "@/lib/models";
import { reportError } from "@/lib/sentry";
import { useEditorStore } from "@/lib/store";
import { trackEvent } from "@/lib/telemetry";
import type { Word, WorkerRequest, WorkerResponse } from "@/lib/types";

let activeWorker: Worker | null = null;

/** Stop an in-flight ASR or diarization job (e.g. after importing a transcript). */
export function cancelTranscription() {
  activeWorker?.terminate();
  activeWorker = null;
}

/** Owns the transcription web worker and pipes its messages into the store. */
export function useTranscriber() {
  const workerRef = useRef<Worker | null>(null);

  useEffect(() => {
    return () => {
      cancelTranscription();
      workerRef.current = null;
    };
  }, []);

  const transcribe = useCallback((audio: Float32Array, duration: number) => {
    const store = useEditorStore.getState();
    if (!isModelId(store.source)) {
      store.setError(en["error.selectModel"]);
      return;
    }
    const model = store.source;
    const transcriptLanguage = store.transcriptLanguage;
    const speakerCount = store.speakerCount;
    store.setStatus("transcribing");
    store.setProgress({ message: en["progress.loadingSpeechModel"], value: null });

    // Always start a fresh worker so a prior cancel can't leave us without one.
    cancelTranscription();
    workerRef.current = new Worker(
      new URL("../workers/transcription.worker.ts", import.meta.url),
      { type: "module" }
    );
    activeWorker = workerRef.current;
    workerRef.current.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const s = useEditorStore.getState();
      // An imported transcript sets skipTranscription; ignore late ASR results.
      if (s.skipTranscription) return;
      const msg = event.data;
      switch (msg.type) {
        case "progress":
          s.setProgress({ message: msg.message, value: msg.value });
          break;
        case "partial":
          s.setPartialText(msg.text);
          break;
        case "complete":
          s.setWords(msg.words);
          s.setStatus("ready");
          s.setPartialText("");
          // Which model and language actually get used, to prioritise backends.
          // Nothing about the media itself — not its length, not the text.
          trackEvent("transcription_completed", {
            model,
            language: transcriptLanguage,
          });
          // Drop the worker (and its ORT heaps) before the user exports.
          // Every transcribe() already starts a fresh worker, so keeping this
          // one alive only competes with ffmpeg.wasm for renderer memory —
          // especially painful in Electron, where a second 1 GiB core load
          // after ASR is what made "ffmpeg not starting" show up on export.
          cancelTranscription();
          workerRef.current = null;
          break;
        case "error":
          s.setError(msg.message);
          // A connection that dropped mid-download is the user's network, and
          // the worker already retried it. There is no stack to act on, so
          // reporting it only spends quota on an issue we cannot fix.
          if (msg.cause !== "network") {
            // Worker errors cross a postMessage boundary, so the original stack
            // is already gone by here — send the message with a stage tag.
            reportError(new Error(msg.message), "transcription");
          }
          break;
      }
    };
    workerRef.current.onerror = (err) => {
      const s = useEditorStore.getState();
      if (s.skipTranscription) return;
      s.setError(err.message || en["error.workerCrashed"]);
      reportError(
        new Error(err.message || en["error.workerCrashed"]),
        "transcription-worker"
      );
    };

    // Transfer, not copy: the worker takes ownership of the PCM and `audio` is
    // detached here. Nothing on the main thread reads it afterwards — the
    // waveform draws from the envelope the store built in setAudio — and on a
    // long recording the copy this replaces was hundreds of megabytes held for
    // the length of the run.
    const payload: WorkerRequest = {
      mode: "transcribe",
      audio,
      duration,
      model,
      language: transcriptLanguage,
      speakerCount,
    };
    workerRef.current.postMessage(payload, [audio.buffer]);
  }, []);

  const redetectSpeakers = useCallback(
    (audio: Float32Array, duration: number, words: Word[]) => {
      const store = useEditorStore.getState();
      const speakerCount = store.speakerCount;
      const expectedWordsRef = words;
      store.setStatus("transcribing");
      store.setProgress({ message: en["progress.speakers"], value: 0 });

      cancelTranscription();
      workerRef.current = new Worker(
        new URL("../workers/transcription.worker.ts", import.meta.url),
        { type: "module" }
      );
      activeWorker = workerRef.current;

      const finishReady = () => {
        const s = useEditorStore.getState();
        s.setStatus("ready");
        s.setProgress({ message: "", value: null });
        cancelTranscription();
        workerRef.current = null;
      };

      workerRef.current.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const s = useEditorStore.getState();
        const msg = event.data;
        switch (msg.type) {
          case "progress":
            s.setProgress({ message: msg.message, value: msg.value });
            break;
          case "speakers":
            // Only apply if the transcript wasn't replaced underneath us.
            if (s.words === expectedWordsRef) {
              s.applyDetectedSpeakers(msg.speakers);
            }
            finishReady();
            break;
          case "error":
            console.warn("Speaker re-detection failed:", msg.message);
            if (msg.cause !== "network") {
              reportError(new Error(msg.message), "diarization");
            }
            finishReady();
            break;
        }
      };
      workerRef.current.onerror = (err) => {
        console.warn("Speaker re-detection worker crashed:", err.message);
        reportError(
          new Error(err.message || en["error.workerCrashed"]),
          "diarization-worker"
        );
        finishReady();
      };

      const payload: WorkerRequest = {
        mode: "diarize",
        audio,
        duration,
        words,
        speakerCount,
      };
      workerRef.current.postMessage(payload, [audio.buffer]);
    },
    []
  );

  return { transcribe, redetectSpeakers, cancel: cancelTranscription };
}
