/**
 * Model + transcript-source helpers.
 */
import {
  MODEL_ORDER,
  MODELS,
  // isCrisperModel,
  // isLocalModel,
  isModelId,
  isParakeetModel,
  isWhisperModel,
  dedicatedModelFor,
  modelSupportsLanguage,
  preferredModelFor,
  saveModelPreference,
} from "../lib/models";
import { isTranscriptSource } from "../lib/source";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

assert(isWhisperModel("base"), "base is Whisper");
assert(isWhisperModel("small"), "small is Whisper");
// assert(isWhisperModel("medium"), "medium is Whisper");
assert(!isWhisperModel("parakeet"), "parakeet is not Whisper");
assert(isParakeetModel("parakeet"), "parakeet is Parakeet");
assert(isModelId("parakeet"), "parakeet is a model id");
assert(isModelId("base"), "base is a model id");
assert(!isModelId("import"), "import is not a model id");
assert(isTranscriptSource("import"), "import is a transcript source");
assert(isTranscriptSource("parakeet"), "parakeet is a transcript source");
assert(!isTranscriptSource("tiny"), "tiny is not a transcript source");

assert(MODELS.parakeet.backend === "parakeet", "parakeet backend");
assert(MODELS.parakeet.id === "parakeet-tdt-0.6b-v3", "parakeet hub id");
assert(
  MODELS.parakeet.repoId === "ysdede/parakeet-tdt-0.6b-v3-onnx",
  "parakeet HF repo id"
);
assert(typeof MODELS.parakeet.label === "string", "parakeet label");
assert(MODELS.base.backend === "whisper", "base backend");
assert(typeof MODELS.base.id === "string", "whisper base id");
assert(typeof MODELS.small.id === "string", "whisper small id");
// assert(typeof MODELS.medium.id === "string", "whisper medium id");
assert(MODELS.base.dtype.webgpu.encoder_model === "fp32", "whisper dtype");
// Medium deviates from WHISPER_DTYPE on purpose: its fp32 encoder export is
// 1.2 GB. Pin the split so a later dtype tidy-up cannot quietly reinstate it.
// assert(
//   MODELS.medium.dtype.wasm.encoder_model === "int8",
//   "medium encoder is int8 on wasm"
// );
// assert(
//   MODELS.medium.dtype.webgpu.encoder_model === "fp16",
//   "medium encoder is fp16 on webgpu"
// );

assert(
  MODEL_ORDER.includes("parakeet") && MODEL_ORDER.includes("base"),
  "MODEL_ORDER lists whisper + parakeet"
);
for (const id of MODEL_ORDER) {
  assert(isModelId(id), `${id} in MODEL_ORDER is a model id`);
  assert(typeof MODELS[id].label === "string", `${id} has label`);
  assert(typeof MODELS[id].size === "string", `${id} has size`);
}

// Turbo runs fp16 on the merged decoder, not q4: on q4 it collapsed after the
// first VAD segment, and bisection cleared the encoder (a q4 encoder under an
// fp32 decoder reproduces the fp32 transcript exactly). fp16 is also 477 MB
// against q4's 600 MB. Pinned so a dtype tidy-up cannot fold it back into the
// Small config.
// assert(
//   MODELS.crisperTurbo.dtype.wasm.decoder_model_merged === "fp16" &&
//     MODELS.crisperTurbo.dtype.webgpu.decoder_model_merged === "fp16",
//   "crisperTurbo decodes in fp16"
// );
// assert(
//   MODELS.crisperSmall.dtype.wasm.decoder_model_merged === "q4",
//   "crisperSmall keeps the verified q4 decoder"
// );

// The tokenizer fix-up is required by CrisperWhisper's vocabulary layout: the
// extended tokens that break word collation are emitted whether or not the
// decoder is primed with anything.
// assert(isCrisperModel("crisperSmall"), "crisperSmall needs the tokenizer fix-up");
// assert(isCrisperModel("crisperTurbo"), "crisperTurbo needs the tokenizer fix-up");
// assert(!isCrisperModel("base"), "base needs no tokenizer fix-up");
// assert(!isCrisperModel("parakeet"), "parakeet needs no tokenizer fix-up");

// Only the unpublished export is served from public/models; a stray `local`
// flag on a Hub model would send transformers.js to a path that 404s.
// assert(isLocalModel("crisperSmall"), "crisperSmall is served locally");
// assert(!isLocalModel("crisperTurbo"), "crisperTurbo loads from the Hub");
// assert(!isLocalModel("base"), "base loads from the Hub");
// assert(
//   !MODELS.crisperSmall.id.includes("/"),
//   "local model id is a public/models folder name, not a Hub repo id"
// );
// assert(
//   MODELS.crisperTurbo.id === "Masterx/CrisperWhisper2.0-turbo-ONNX",
//   "crisperTurbo Hub id"
// );

// Persian: a dedicated fine-tune, pinned to the evaluated Hub commit, q4 on both
// devices (q4 matched q8 accuracy in the evaluation and is 30 % smaller).
assert(isWhisperModel("persian"), "persian is Whisper");
assert(MODEL_ORDER.includes("persian"), "persian is listed");
assert(MODELS.persian.id === "mehrshadjavid/whisper-large-v3-turbo-persian-ONNX", "persian repo");
assert(/^[0-9a-f]{40}$/.test(MODELS.persian.revision ?? ""), "persian pinned to a commit");
assert(
  MODELS.persian.dtype.wasm.encoder_model === "q4" &&
    MODELS.persian.dtype.webgpu.decoder_model_merged === "q4",
  "persian runs q4"
);
assert(modelSupportsLanguage("persian", "fa"), "persian transcribes fa");
assert(!modelSupportsLanguage("persian", "en"), "persian is Persian-only");
assert(!modelSupportsLanguage("parakeet", "fa"), "parakeet has no Persian");
assert(!modelSupportsLanguage("parakeet", "zh"), "parakeet has no Chinese");
assert(modelSupportsLanguage("parakeet", "sv"), "parakeet has Swedish");
assert(modelSupportsLanguage("small", "fa"), "small is multilingual");
assert(dedicatedModelFor("fa") === "persian", "fa has a dedicated model");
assert(dedicatedModelFor("en") === null, "en has no dedicated model");

{
  // Per-language preference, backed by a fake localStorage.
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
  };
  assert(preferredModelFor("en") === "base", "fresh install → base");
  assert(preferredModelFor("fa") === "persian", "fresh install, fa → persian");
  saveModelPreference("parakeet", "en");
  assert(preferredModelFor("en") === "parakeet", "en keeps the user's pick");
  assert(preferredModelFor("fa") === "persian", "fa still prefers persian over parakeet");
  assert(preferredModelFor("zh") === "base", "parakeet pick falls back for zh");
  saveModelPreference("persian", "fa");
  assert(store.get("rescript.model") === "parakeet", "dedicated pick leaves general pref alone");
  assert(preferredModelFor("en") === "parakeet", "back to en restores parakeet");
  saveModelPreference("small", "fa");
  assert(preferredModelFor("fa") === "small", "explicit small for fa is respected");
  assert(preferredModelFor("de") === "small", "multilingual pick becomes general");
  store.set("rescript.model.en", "persian"); // stale / hand-edited value
  assert(preferredModelFor("en") === "small", "unsupported stored pick is ignored");
  delete (globalThis as { window?: unknown }).window;
}

console.log("models-test: ok");
