import type { Word } from "./types";

/**
 * Find `query` in the transcript, case-insensitively. Words are joined with
 * single spaces, so a phrase can span several words and a match can start or
 * end partway through one. Every word is searched — deleted, cut or muted —
 * using its current text, so corrected words match what they were corrected to.
 *
 * Returns one array of word ids per match, in transcript order.
 */
export function findTranscriptMatches(words: Word[], query: string): number[][] {
  const needle = query.trim().replace(/\s+/g, " ").toLowerCase();
  if (!needle || words.length === 0) return [];
  // Start offset of each word in the joined text.
  const starts: number[] = [];
  let text = "";
  for (const w of words) {
    if (text) text += " ";
    starts.push(text.length);
    text += w.text.toLowerCase();
  }
  const matches: number[][] = [];
  let wi = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
    const end = at + needle.length;
    while (wi + 1 < starts.length && starts[wi + 1] <= at) wi++;
    const ids: number[] = [];
    for (let j = wi; j < words.length && starts[j] < end; j++) ids.push(words[j].id);
    matches.push(ids);
  }
  return matches;
}
