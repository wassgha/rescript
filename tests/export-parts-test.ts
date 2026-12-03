/**
 * Run: npx tsx tests/export-parts-test.ts
 */
import {
  clampClipRange,
  clipFileName,
  getClipListParts,
  getExportParts,
  partDuration,
  partFileName,
} from "../lib/exportParts";
import { zipStore } from "../lib/zipStore";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const r = (start: number, end: number) => ({ start, end });
const split = (time: number, id = time) => ({ id, time });
const show = (parts: { start: number; end: number }[][]) =>
  JSON.stringify(parts.map((p) => p.map((x) => [x.start, x.end])));

// No splits: the whole edit is one part.
assert(
  show(getExportParts([r(0, 10)], [])) === "[[[0,10]]]",
  "no splits → one part"
);

// Two splits divide a continuous recording into three parts.
assert(
  show(getExportParts([r(0, 30)], [split(10), split(20)])) === "[[[0,10]],[[10,20]],[[20,30]]]",
  "two splits → three parts"
);

// Cuts inside a part still apply: the part keeps both of its pieces.
assert(
  show(getExportParts([r(0, 4), r(6, 12), r(14, 20)], [split(9)])) ===
    "[[[0,4],[6,9]],[[9,12],[14,20]]]",
  "cuts inside parts are kept as separate ranges of the same part"
);

// Splits are ordered and de-duplicated whatever order they were added in.
assert(
  show(getExportParts([r(0, 30)], [split(20, 1), split(10, 2), split(10, 3)])) ===
    "[[[0,10]],[[10,20]],[[20,30]]]",
  "splits sorted and de-duplicated"
);

// A split inside a cut, or one leaving nothing kept on a side, makes no empty file.
assert(
  show(getExportParts([r(0, 5), r(10, 15)], [split(7)])) === "[[[0,5]],[[10,15]]]",
  "split inside a cut still separates the two kept ranges"
);
assert(
  show(getExportParts([r(0, 10)], [split(0), split(10)])) === "[[[0,10]]]",
  "splits at the very edges make no empty parts"
);
assert(
  show(getExportParts([r(0, 10)], [split(5), split(5.01)])) === "[[[0,5]],[[5.01,10]]]",
  "a sliver shorter than the split tolerance is dropped"
);

assert(partDuration([r(0, 4), r(6, 9)]) === 7, "part duration sums its ranges");

assert(partFileName("talk", 0, 3, "m4a") === "talk-part-01.m4a", "two-digit numbering");
assert(partFileName("talk", 11, 12, "mp3") === "talk-part-12.mp3", "last part");
assert(partFileName("talk", 4, 150, "wav") === "talk-part-005.wav", "wider numbering for 100+ parts");
assert(partFileName("گفتگو", 0, 2, "m4a") === "گفتگو-part-01.m4a", "persian base name kept");

// The web build's ZIP keeps every part's bytes and its UTF-8 name.
const zip = zipStore([
  { path: "گفتگو-part-01.m4a", data: new Uint8Array([1, 2, 3]) },
  { path: "گفتگو-part-02.m4a", data: new Uint8Array([4, 5]) },
]);
const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
const eocd = zip.length - 22;
assert(view.getUint32(eocd, true) === 0x06054b50, "zip ends with an end-of-central-directory record");
assert(view.getUint16(eocd + 10, true) === 2, "zip holds both parts");
const firstName = new TextDecoder().decode(zip.subarray(30, 30 + view.getUint16(26, true)));
assert(firstName === "گفتگو-part-01.m4a", "zip entry name round-trips as UTF-8");

// Export list: each item keeps only what the edit keeps inside its range.
const item = (id: number, start: number, end: number, label = "") => ({ id, start, end, label });
assert(
  JSON.stringify(
    getClipListParts([r(0, 4), r(6, 20)], [item(1, 2, 8), item(2, 4.5, 5.5), item(3, 10, 12)]).map(
      (p) => p.map((x) => [x.start, x.end])
    )
  ) === "[[[2,4],[6,8]],[],[[10,12]]]",
  "export-list items skip deletions inside them; a fully deleted item is empty"
);
assert(
  getClipListParts([r(0, 10)], [item(1, 2, 6), item(2, 4, 8)]).every((p) => p.length === 1),
  "overlapping items each export their own range"
);

assert(JSON.stringify(clampClipRange(-1, 5, 10)) === '{"start":0,"end":5}', "range clamped to media start");
assert(JSON.stringify(clampClipRange(8, 3, 10)) === '{"start":3,"end":8}', "reversed range is ordered");
assert(JSON.stringify(clampClipRange(9, 12, 10)) === '{"start":9,"end":10}', "range clamped to media end");
assert(clampClipRange(5, 5.05, 10) === null, "too-short range rejected");

assert(
  clipFileName("talk", 0, 3, "Speaker 2", "m4a") === "talk-cut-01-Speaker 2.m4a",
  "export-list file keeps the speaker label"
);
assert(clipFileName("talk", 2, 3, "", "wav") === "talk-cut-03.wav", "no label → number only");
assert(
  clipFileName("talk", 0, 1, 'a/b:c*"d"', "mp3") === "talk-cut-01-a b c d.mp3",
  "unsafe filename characters replaced"
);
assert(clipFileName("talk", 0, 1, "..", "mp3") === "talk-cut-01.mp3", "dots-only label dropped");
assert(
  clipFileName("گفتگو", 1, 2, "گوینده 2", "m4a") === "گفتگو-cut-02-گوینده 2.m4a",
  "persian label kept"
);

console.log("export-parts tests passed");
