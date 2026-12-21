/**
 * Run: npx tsx tests/transcript-search-test.ts
 */
import { findTranscriptMatches } from "../lib/transcriptSearch";
import type { Word } from "../lib/types";

function eq(actual: unknown, expected: unknown, msg: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
  }
}

const words: Word[] = ["The", "quick", "brown", "fox.", "The", "QUICK", "dog"].map(
  (text, i) => ({ id: i + 1, text, start: i, end: i + 0.5, speaker: 0, deleted: i === 5 })
);

eq(findTranscriptMatches(words, "quick"), [[2], [6]], "case-insensitive, deleted words included");
eq(findTranscriptMatches(words, "brown  fox"), [[3, 4]], "phrase spans words; whitespace collapsed");
eq(findTranscriptMatches(words, "ick bro"), [[2, 3]], "match can start and end mid-word");
eq(findTranscriptMatches(words, "fox. the"), [[4, 5]], "punctuation is literal");
eq(findTranscriptMatches(words, "the"), [[1], [5]], "repeated matches in order");
eq(findTranscriptMatches(words, "   "), [], "blank query");
eq(findTranscriptMatches(words, "cat"), [], "no match");
eq(findTranscriptMatches([], "the"), [], "empty transcript");

console.log("transcript-search-test: ok");
