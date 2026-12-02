import { DISFLUENCY_PLACEHOLDER } from "./disfluencies";

/** One word chunk from the transformers.js ASR pipeline. */
export interface TimedChunk {
  text: string;
  timestamp: [number | null, number | null];
}

const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;
const OPENING_ONLY = /^[«“‘„‚(\[{]+$/u;
/** `,000` / `٫۵` after a digit: the tail of a number split at its separator. */
const NUMBER_TAIL = /^[,.٫٬][0-9۰-۹٠-٩]/u;
const ENDS_WITH_DIGIT = /[0-9۰-۹٠-٩]$/u;

/**
 * Re-attach punctuation that Whisper's word timestamps split off as its own
 * "word".
 *
 * transformers.js only glues a fixed list of Latin/CJK marks onto the
 * neighbouring word, so Persian/Arabic «،» «؛» «؟», closing «» and number
 * separators («10» + «,000») come back as separate chunks. The editor renders
 * every chunk as a word with a space before it, which reads as «ببرند ، به»
 * and makes a lone comma a cuttable word. Closing marks join the previous
 * word (extending its end), opening marks join the next one (moving its
 * start). The `...` hesitation placeholder is a real, cuttable token and is
 * left alone.
 */
export function attachDetachedPunctuation(chunks: readonly TimedChunk[]): TimedChunk[] {
  const out: TimedChunk[] = [];
  let pendingOpen: TimedChunk | null = null;
  for (const chunk of chunks) {
    const text = chunk.text.trim();
    if (!text) continue;
    const prev = out[out.length - 1];
    const isPlaceholder = text === DISFLUENCY_PLACEHOLDER || text === "…";

    if (!HAS_WORD_CHAR.test(text) && !isPlaceholder && OPENING_ONLY.test(text)) {
      pendingOpen = pendingOpen
        ? { text: pendingOpen.text + text, timestamp: pendingOpen.timestamp }
        : { text, timestamp: chunk.timestamp };
      continue;
    }
    const joinsPrev =
      prev !== undefined &&
      !isDisfluency(prev.text) &&
      ((!HAS_WORD_CHAR.test(text) && !isPlaceholder) ||
        (NUMBER_TAIL.test(text) && !/^\s/.test(chunk.text) && ENDS_WITH_DIGIT.test(prev.text)));
    if (joinsPrev) {
      out[out.length - 1] = {
        text: prev.text + text,
        timestamp: [prev.timestamp[0], chunk.timestamp[1] ?? prev.timestamp[1]],
      };
      continue;
    }
    if (pendingOpen) {
      out.push({
        text: pendingOpen.text + text,
        timestamp: [pendingOpen.timestamp[0] ?? chunk.timestamp[0], chunk.timestamp[1]],
      });
      pendingOpen = null;
      continue;
    }
    out.push({ text, timestamp: chunk.timestamp });
  }
  if (pendingOpen) out.push(pendingOpen);
  return out;
}

function isDisfluency(text: string): boolean {
  const t = text.trim();
  return t === DISFLUENCY_PLACEHOLDER || t === "…";
}
