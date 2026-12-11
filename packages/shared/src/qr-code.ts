import { encode } from "uqr";
import jsQR from "jsqr";

export interface QrSvgGeometry {
  readonly size: number;
  readonly path: string;
}

/** 将文本编码为单 path SVG 几何，含 2 格静默边，避免大矩阵生成数千 DOM 节点。 */
export function encodeQrSvgGeometry(text: string): QrSvgGeometry | null {
  if (!text) return null;
  try {
    const result = encode(text, { ecc: "M", border: 2 });
    const { data, size } = result;
    const chunks: string[] = [];
    for (let y = 0; y < size; y++) {
      const row = data[y];
      if (!row) continue;
      let x = 0;
      while (x < size) {
        if (!row[x]) {
          x++;
          continue;
        }
        let run = 1;
        while (x + run < size && row[x + run]) run++;
        chunks.push(`M${x} ${y}h${run}v1h-${run}z`);
        x += run;
      }
    }
    return { size, path: chunks.join("") };
  } catch {
    return null;
  }
}

export function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number
): string | null {
  if (!width || !height || data.length < width * height * 4) return null;
  const decoded = jsQR(data, width, height, { inversionAttempts: "attemptBoth" });
  return decoded?.data ?? null;
}

interface NativeBarcodeDetector {
  detect(
    source: ImageBitmap | HTMLCanvasElement | HTMLVideoElement
  ): Promise<Array<{ rawValue?: string }>>;
}

function createNativeQrDetector(): NativeBarcodeDetector | null {
  const ctor = (
    globalThis as unknown as {
      BarcodeDetector?: new (options?: { formats?: string[] }) => NativeBarcodeDetector;
    }
  ).BarcodeDetector;
  if (typeof ctor !== "function") return null;
  try {
    return new ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

export async function decodeQrFromCanvas(canvas: HTMLCanvasElement): Promise<string | null> {
  const detector = createNativeQrDetector();
  if (detector) {
    try {
      const codes = await detector.detect(canvas);
      const found = codes.find(
        item => typeof item.rawValue === "string" && item.rawValue.length > 0
      );
      if (found?.rawValue) return found.rawValue;
    } catch {
      // 某些 WebView 声明了 BarcodeDetector 但实现不可用，回退纯 JS 解码。
    }
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return decodeQrFromImageData(image.data, image.width, image.height);
}

const MAX_DECODE_EDGE = 1440;

export async function decodeQrFromImageFile(file: Blob): Promise<string | null> {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, MAX_DECODE_EDGE / Math.max(bitmap.width, bitmap.height, 1));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return await decodeQrFromCanvas(canvas);
    } finally {
      bitmap.close();
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("IMAGE_DECODE_FAILED"));
      element.src = url;
    });
    const scale = Math.min(1, MAX_DECODE_EDGE / Math.max(img.naturalWidth, img.naturalHeight, 1));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await decodeQrFromCanvas(canvas);
  } finally {
    URL.revokeObjectURL(url);
  }
}
