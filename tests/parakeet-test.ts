import {
  loadParakeetWithFallback,
  parakeetEncoderCacheKeys,
  parakeetLoadConfigs,
  type ParakeetLoadConfig,
} from "../lib/parakeet";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function run() {
  {
    const webgpuConfigs = parakeetLoadConfigs("webgpu");
    assert(webgpuConfigs.length === 3, "webgpu should have 3 attempts");
    assert(
      webgpuConfigs[0].backend === "webgpu-hybrid" &&
        webgpuConfigs[0].encoderQuant === "fp16" &&
        webgpuConfigs[0].decoderQuant === "fp32",
      "first webgpu attempt uses webgpu-hybrid fp16/fp32"
    );
    assert(
      webgpuConfigs[1].backend === "webgpu-hybrid" &&
        webgpuConfigs[1].encoderQuant === "fp32" &&
        webgpuConfigs[1].decoderQuant === "fp32",
      "second webgpu attempt falls back to webgpu-hybrid fp32/fp32"
    );
    assert(
      webgpuConfigs[2].backend === "wasm" &&
        webgpuConfigs[2].encoderQuant === "int8" &&
        webgpuConfigs[2].decoderQuant === "fp16",
      "third attempt falls back to wasm int8/fp16"
    );

    const wasmConfigs = parakeetLoadConfigs("wasm");
    assert(wasmConfigs.length === 1, "wasm should have 1 attempt");
    assert(wasmConfigs[0].backend === "wasm", "wasm attempt uses wasm backend");
  }

  {
    // fp16 fails on WebGPU -> falls back to WebGPU fp32 without marking WebGPU unavailable.
    const seen: string[] = [];
    let webgpuUnavailableCalled = false;
    const result = await loadParakeetWithFallback(
      "webgpu",
      async (cfg: ParakeetLoadConfig) => {
        seen.push(`${cfg.backend}:${cfg.encoderQuant}`);
        if (cfg.encoderQuant === "fp16") {
          throw new Error("[fromHub] FP16 compile/session load failed.");
        }
        return `loaded:${cfg.backend}:${cfg.encoderQuant}`;
      },
      {
        onWebGpuUnavailable: () => {
          webgpuUnavailableCalled = true;
        },
      }
    );
    assert(
      seen.join(",") === "webgpu-hybrid:fp16,webgpu-hybrid:fp32",
      `expected fp16 -> fp32, got ${seen.join(",")}`
    );
    assert(result.device === "webgpu", "should stay on webgpu when fp32 succeeds");
    assert(
      result.model === "loaded:webgpu-hybrid:fp32",
      "should return fp32 model"
    );
    assert(!webgpuUnavailableCalled, "should not mark webgpu unavailable on fp32 success");
  }

  {
    // Both WebGPU fp16 and fp32 fail -> falls back to WASM int8 and marks WebGPU unavailable.
    const seen: string[] = [];
    let webgpuUnavailableCalled = false;
    const result = await loadParakeetWithFallback(
      "webgpu",
      async (cfg: ParakeetLoadConfig) => {
        seen.push(`${cfg.backend}:${cfg.encoderQuant}`);
        if (cfg.device === "webgpu") {
          throw new Error("WebGPU session creation failed");
        }
        return "loaded:wasm";
      },
      {
        onWebGpuUnavailable: () => {
          webgpuUnavailableCalled = true;
        },
      }
    );
    assert(
      seen.join(",") === "webgpu-hybrid:fp16,webgpu-hybrid:fp32,wasm:int8",
      `expected full fallback chain, got ${seen.join(",")}`
    );
    assert(result.device === "wasm", "should end on wasm");
    assert(webgpuUnavailableCalled, "should mark webgpu unavailable after all GPU attempts fail");
  }

  {
    // Network failures stop immediately instead of trying larger downloads or switching to WASM.
    const seen: string[] = [];
    let webgpuUnavailableCalled = false;
    let threw = false;
    try {
      await loadParakeetWithFallback(
        "webgpu",
        async (cfg: ParakeetLoadConfig) => {
          seen.push(`${cfg.backend}:${cfg.encoderQuant}`);
          throw new Error(
            "[Hub] encoder FP16 download failed. Original error: Failed to fetch"
          );
        },
        {
          onWebGpuUnavailable: () => {
            webgpuUnavailableCalled = true;
          },
        }
      );
    } catch {
      threw = true;
    }
    assert(threw, "network error should be rethrown");
    assert(
      seen.length === 1 && seen[0] === "webgpu-hybrid:fp16",
      `network error should not trigger fallbacks, got ${seen.join(",")}`
    );
    assert(!webgpuUnavailableCalled, "network error should not disable webgpu");
  }

  {
    // Cache keys include int8, fp16, fp32, and fp32 external data.
    const keys = parakeetEncoderCacheKeys("ysdede/parakeet-tdt-0.6b-v3-onnx");
    assert(
      keys.includes("hf-ysdede/parakeet-tdt-0.6b-v3-onnx-main--encoder-model.int8.onnx") &&
        keys.includes("hf-ysdede/parakeet-tdt-0.6b-v3-onnx-main--encoder-model.fp16.onnx") &&
        keys.includes("hf-ysdede/parakeet-tdt-0.6b-v3-onnx-main--encoder-model.onnx") &&
        keys.includes("hf-ysdede/parakeet-tdt-0.6b-v3-onnx-main--encoder-model.onnx.data"),
      "cache keys cover int8, fp16, fp32, and fp32 external data"
    );
  }

  console.log("ALL PARAKEET TESTS PASSED");
}

void run();
