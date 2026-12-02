/**
 * Run: npx tsx tests/text-direction-test.ts
 */
import { transcriptDirection } from "../lib/textDirection";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const words = (text: string) => text.split(" ").map((t) => ({ text: t }));

assert(transcriptDirection([]) === "ltr", "empty → ltr");
assert(transcriptDirection(words("Hello world")) === "ltr", "english → ltr");
assert(transcriptDirection(words("سلام دنیا، حالت چطوره؟")) === "rtl", "persian → rtl");
assert(transcriptDirection(words("می‌خواهم")) === "rtl", "ZWNJ word → rtl");
assert(transcriptDirection(words("שלום עולם")) === "rtl", "hebrew → rtl");
assert(
  transcriptDirection(words("امروز با Rescript و Whisper کار کردیم")) === "rtl",
  "persian with a few latin names stays rtl"
);
assert(
  transcriptDirection(words("We visited تهران and Shiraz last year")) === "ltr",
  "english with a persian name stays ltr"
);
assert(transcriptDirection(words("۱۲۳ 2026 ... ؟")) === "ltr", "no letters → ltr");

console.log("ALL TEXT DIRECTION TESTS PASSED");
