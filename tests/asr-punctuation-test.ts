/**
 * Run: npx tsx tests/asr-punctuation-test.ts
 */
import { attachDetachedPunctuation, type TimedChunk } from "../lib/asrPunctuation";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}
const c = (text: string, start: number, end: number | null): TimedChunk => ({ text, timestamp: [start, end] });
const texts = (xs: TimedChunk[]) => xs.map((x) => x.text).join("|");

{
  // Real chunks from the Persian model on FLEURS (Rescript, WebGPU run).
  const out = attachDetachedPunctuation([
    c(" ببرند", 4.0, 4.32), c("،", 4.32, 4.34), c(" به‌ویژه", 4.4, 4.9),
    c(" حدود", 29.4, 29.7), c(" 10", 29.7, 30.08), c(",000", 30.08, 30.36), c(" سال", 30.4, 30.7),
    c(" دارد", 53.2, 53.66), c(".»", 53.66, 53.68),
  ]);
  assert(texts(out) === "ببرند،|به‌ویژه|حدود|10,000|سال|دارد.»", `persian joins: ${texts(out)}`);
  assert(out[0].timestamp[1] === 4.34, "comma extends the word end");
  assert(out[3].timestamp[0] === 29.7 && out[3].timestamp[1] === 30.36, "number spans both parts");
}

{
  // Opening marks join the next word; «؟» and «؛» join the previous one.
  const out = attachDetachedPunctuation([
    c(" او", 1, 1.2), c(" «", 1.2, 1.22), c("حماقت", 1.22, 1.6), c(" چرا", 2, 2.3), c("؟", 2.3, 2.32), c(" بله", 3, 3.2), c("؛", 3.2, 3.21),
  ]);
  assert(texts(out) === "او|«حماقت|چرا؟|بله؛", `open/close marks: ${texts(out)}`);
  assert(out[1].timestamp[0] === 1.2, "opening mark keeps its start");
}

{
  // The hesitation placeholder stays its own cuttable word, and nothing glues onto it.
  const out = attachDetachedPunctuation([c(" So", 0, 0.3), c(" ...", 0.3, 1.0), c(",", 1.0, 1.01), c(" yes.", 1.1, 1.4)]);
  assert(texts(out) === "So|...|,|yes.", `placeholder untouched: ${texts(out)}`);
}

{
  // English output is unchanged; a space-led number is a new word; empties drop.
  const out = attachDetachedPunctuation([c(" Hello,", 0, 0.4), c(" world.", 0.4, 0.8), c("  ", 0.8, 0.8), c(" 1", 1, 1.1), c(" ,5", 1.1, 1.2)]);
  assert(texts(out) === "Hello,|world.|1|,5", `english: ${texts(out)}`);
  const lead = attachDetachedPunctuation([c("،", 0, 0.02), c(" سلام", 0.1, 0.5)]);
  assert(texts(lead) === "،|سلام", `leading punctuation kept: ${texts(lead)}`);
}

console.log("ALL ASR PUNCTUATION TESTS PASSED");
