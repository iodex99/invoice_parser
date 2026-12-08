/**
 * Prepare a photo on the phone before it is sent: turned upright, at most MAX_SIDE pixels on its long side, and
 * re-encoded as JPEG. Re-encoding also drops the photo's metadata (EXIF), which on a phone often includes the GPS
 * position where it was taken; the server has no use for it.
 */

export const MAX_SIDE = 4096; // a 12 MP phone photo keeps its full resolution; iOS limits canvases to 16.7 MP
export const JPEG_QUALITY = 0.92;

export function targetSize(width: number, height: number, maxSide = MAX_SIDE): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= maxSide) return { width, height };
  const s = maxSide / long;
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('This photo could not be opened. Try taking it again.'));
    };
    img.src = url; // browsers apply the EXIF orientation when drawing (image-orientation: from-image)
  });
}

export async function preparePhoto(file: Blob): Promise<{ bytes: Uint8Array; previewUrl: string }> {
  const img = await loadImage(file);
  const { width, height } = targetSize(img.naturalWidth, img.naturalHeight);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This phone could not prepare the photo.');
  ctx.drawImage(img, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  if (!blob) throw new Error('This phone could not prepare the photo.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { bytes, previewUrl: URL.createObjectURL(blob) };
}
