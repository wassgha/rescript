import { isNetworkError } from "./network";

export type ParakeetQuant = "fp16" | "fp32" | "int8";
export type ParakeetBackend = "webgpu-hybrid" | "wasm";

export interface ParakeetLoadConfig {
  device: "webgpu" | "wasm";
  backend: ParakeetBackend;
  encoderQuant: ParakeetQuant;
  decoderQuant: ParakeetQuant;
}

/**
 * IndexedDB cache keys (under `parakeet-cache-db` / `file-store`) for any
 * Parakeet encoder variant this app can load: WASM int8, WebGPU fp16, or
 * WebGPU fp32 (single-file or external-data sidecar).
 */
export function parakeetEncoderCacheKeys(repoId: string): string[] {
  return [
    `hf-${repoId}-main--encoder-model.int8.onnx`,
    `hf-${repoId}-main--encoder-model.fp16.onnx`,
    `hf-${repoId}-main--encoder-model.onnx`,
    `hf-${repoId}-main--encoder-model.onnx.data`,
  ];
}

/**
 * Ordered Parakeet load configurations for a preferred device.
 *
 * `parakeet.js` requires `"webgpu-hybrid"` to populate WebGPU execution
 * providers (passing `"webgpu"` leaves `executionProviders` empty and silently
 * runs the encoder on WASM). On WebGPU, try fp16 first for lower download and
 * VRAM usage, fall back to fp32 on WebGPU when fp16 fails to load or compile,
 * and drop to WASM int8 only if WebGPU fails completely.
 */
export function parakeetLoadConfigs(
  preferredDevice: "webgpu" | "wasm"
): ParakeetLoadConfig[] {
  const wasmFallback: ParakeetLoadConfig = {
    device: "wasm",
    backend: "wasm",
    encoderQuant: "int8",
    decoderQuant: "fp16",
  };
  if (preferredDevice !== "webgpu") {
    return [wasmFallback];
  }
  return [
    {
      device: "webgpu",
      backend: "webgpu-hybrid",
      encoderQuant: "fp16",
      decoderQuant: "fp32",
    },
    {
      device: "webgpu",
      backend: "webgpu-hybrid",
      encoderQuant: "fp32",
      decoderQuant: "fp32",
    },
    wasmFallback,
  ];
}

function isDownloadNetworkError(err: unknown): boolean {
  if (isNetworkError(err)) return true;
  if (err instanceof Error && "cause" in err && err.cause !== undefined) {
    return isNetworkError(err.cause);
  }
  return false;
}

/**
 * Try each Parakeet load configuration in order until one succeeds.
 *
 * Transport-layer network failures are rethrown immediately rather than
 * triggering a fallback to a larger quantization or WASM, so the caller can
 * surface the offline download error and preserve already-cached files.
 */
export async function loadParakeetWithFallback<T>(
  preferredDevice: "webgpu" | "wasm",
  loadAttempt: (config: ParakeetLoadConfig) => Promise<T>,
  options: {
    onWebGpuUnavailable?: () => void;
    onFallback?: (
      failed: ParakeetLoadConfig,
      next: ParakeetLoadConfig,
      err: unknown
    ) => void;
  } = {}
): Promise<{
  model: T;
  device: "webgpu" | "wasm";
  config: ParakeetLoadConfig;
}> {
  const configs = parakeetLoadConfigs(preferredDevice);
  for (let i = 0; i < configs.length; i++) {
    const config = configs[i];
    try {
      const model = await loadAttempt(config);
      return { model, device: config.device, config };
    } catch (err) {
      const next = configs[i + 1];
      if (!next || isDownloadNetworkError(err)) {
        throw err;
      }
      options.onFallback?.(config, next, err);
      if (config.device === "webgpu" && next.device === "wasm") {
        options.onWebGpuUnavailable?.();
      }
    }
  }
  throw new Error("No Parakeet load configurations available.");
}
