/**
 * Strong right-to-left letters: Hebrew, Arabic (incl. Persian/Urdu), Syriac,
 * Thaana, NKo, Samaritan, Mandaic, and the Hebrew/Arabic presentation forms.
 */
const RTL_LETTER = /[֐-ࣿיִ-﷿ﹰ-﻿]/u;
/** Any strong letter (RTL or not); digits and punctuation are direction-neutral. */
const ANY_LETTER = /\p{L}/u;

/** How many leading words with a strong letter decide the direction. */
const SAMPLE_WORDS = 50;

/**
 * Text direction of a transcript, decided by its words rather than the UI
 * locale so a Persian transcript reads right-to-left in an English UI (and an
 * imported SRT needs no language hint). Majority vote over the first words
 * that contain a letter, so a stray English name doesn't flip the panel.
 */
export function transcriptDirection(
  words: readonly { text: string }[]
): "ltr" | "rtl" {
  let rtl = 0;
  let sampled = 0;
  for (const { text } of words) {
    if (!ANY_LETTER.test(text)) continue;
    if (RTL_LETTER.test(text)) rtl++;
    if (++sampled >= SAMPLE_WORDS) break;
  }
  return sampled > 0 && rtl * 2 > sampled ? "rtl" : "ltr";
}
