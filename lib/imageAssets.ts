"use client";

/**
 * Image-file helpers for the media library: accepted types, size limit,
 * decoding natural dimensions, and mapping MIME types to ffmpeg-friendly
 * extensions.
 */

export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

/** Normalize the supported MIME type for a file, or null if unsupported. */
export function normalizeImageMime(file: {
  type?: string;
  name?: string;
}): string | null {
  const type = (file.type ?? "").toLowerCase();
  if (EXT_BY_MIME[type]) return type;
  const ext = (file.name ?? "").toLowerCase().split(".").pop() ?? "";
  return MIME_BY_EXT[ext] ?? null;
}

/** Extension (with dot) matching a supported image MIME type. */
export function imageExtensionForMime(mime: string): string {
  return EXT_BY_MIME[mime.toLowerCase()] ?? ".png";
}

/** Read natural pixel dimensions of a decodable image blob. */
async function measureImage(blob: Blob): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    try {
      return { width: bitmap.width, height: bitmap.height };
    } finally {
      bitmap.close?.();
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () =>
        resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => reject(new Error("Image decode failed"));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface DecodedImage {
  name: string;
  mime: string;
  width: number;
  height: number;
  blob: Blob;
}

/**
 * Validate and decode an image file for the library. Returns null when the
 * type is unsupported, the file is too large, or it can't be decoded.
 */
export async function decodeImageFile(file: File): Promise<DecodedImage | null> {
  const mime = normalizeImageMime(file);
  if (!mime || file.size <= 0 || file.size > MAX_IMAGE_BYTES) return null;
  try {
    const { width, height } = await measureImage(file);
    if (!width || !height) return null;
    return { name: file.name || "image", mime, width, height, blob: file };
  } catch {
    return null;
  }
}
