export interface ProcessedImage {
  blob: Blob;
  width: number;
  height: number;
}

const MAX_DIMENSION = 1600;
const MAX_ENCODED_BYTES = 1_850_000;

interface LoadedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

async function loadImage(file: Blob): Promise<LoadedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement for browsers/codecs createImageBitmap cannot decode.
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Could not decode image"));
      image.src = url;
    });
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("Image has no dimensions");
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export async function processImageFile(file: File | Blob): Promise<ProcessedImage> {
  if (file.size > 30 * 1024 * 1024) {
    throw new Error("Image is too large (max 30 MB before compression)");
  }

  const image = await loadImage(file);
  try {
    let width = image.width;
    let height = image.height;
    const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is not available");

    let quality = 0.82;
    let blob: Blob | null = null;

    for (let attempt = 0; attempt < 7; attempt++) {
      canvas.width = width;
      canvas.height = height;
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(image.source, 0, 0, width, height);
      blob = await canvasToBlob(canvas, "image/jpeg", quality);
      if (blob && blob.size <= MAX_ENCODED_BYTES) break;
      if (quality > 0.56) {
        quality = Math.max(0.5, quality - 0.12);
      } else {
        width = Math.max(1, Math.round(width * 0.8));
        height = Math.max(1, Math.round(height * 0.8));
        quality = 0.7;
      }
    }

    if (!blob) throw new Error("Could not encode image");
    if (blob.size > MAX_ENCODED_BYTES) throw new Error("Image is too large after compression");
    return { blob, width, height };
  } finally {
    image.close();
  }
}

export async function blobToPng(blob: Blob): Promise<Blob> {
  const image = await loadImage(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is not available");
    context.drawImage(image.source, 0, 0, image.width, image.height);
    const png = await canvasToBlob(canvas, "image/png", 1);
    if (!png) throw new Error("Could not prepare image");
    return png;
  } finally {
    image.close();
  }
}
