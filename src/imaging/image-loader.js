import { measureCanvasQuality } from '../vision/quality.js';
import { releaseCanvas } from '../vision/canvas-helper.js';

export { releaseCanvas };
export const MAX_MASTER_SIDE = 4096;
export const THUMB_MAX_SIDE = 320;

/** Dynamically cap master canvas size to avoid mobile Safari / low-RAM OOM crashes. */
export function getSafeMaxMasterSide() {
  let maxSide = MAX_MASTER_SIDE;
  try {
    const mem = typeof navigator !== 'undefined' ? Number(navigator.deviceMemory) : 0;
    if (Number.isFinite(mem) && mem > 0) {
      if (mem <= 2) maxSide = Math.min(maxSide, 2560);
      else if (mem <= 4) maxSide = Math.min(maxSide, 3200);
    }
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    if (/iPhone|iPad|iPod/i.test(ua)) maxSide = Math.min(maxSide, 3072);
  } catch (_) { /* ignore */ }
  return maxSide;
}

export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.92) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('The browser could not encode this image.'));
      }, type, quality);
    } catch (err) {
      reject(err);
    }
  });
}

async function decodeToBitmap(source) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(source, { imageOrientation: 'from-image' });
    } catch (_) {
      try { return await createImageBitmap(source); } catch (_) { /* fall through */ }
    }
  }
  const url = URL.createObjectURL(source);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return {
      width: img.naturalWidth,
      height: img.naturalHeight,
      drawable: img,
      close: () => URL.revokeObjectURL(url)
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/**
 * Decode any photo/blob to an oriented, EXIF-clean native canvas.
 * Long side is capped dynamically for mobile canvas memory safety.
 */
export async function blobToMasterCanvas(blob, options = {}) {
  const maxSide = options.maxSide || getSafeMaxMasterSide();
  const bitmap = await decodeToBitmap(blob);
  const srcW = bitmap.width || bitmap.naturalWidth;
  const srcH = bitmap.height || bitmap.naturalHeight;
  if (!srcW || !srcH) {
    try { bitmap.close?.(); } catch (_) { /* ignore */ }
    throw new Error('That image could not be decoded. Try a JPEG or PNG photo.');
  }
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseCanvas(canvas);
    try { bitmap.close?.(); } catch (_) { /* ignore */ }
    throw new Error('Your browser ran out of canvas memory while opening this photo. Close other tabs and retry.');
  }
  // Neutral backdrop for PNGs with transparency; opaque photos are unchanged.
  ctx.fillStyle = '#0f1117';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap.drawable || bitmap, 0, 0, w, h);
  try { bitmap.close?.(); } catch (_) { /* ignore */ }
  return canvas;
}

export async function makeThumbnailBlob(sourceCanvas, maxSide = THUMB_MAX_SIDE) {
  const scale = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
  const w = Math.max(1, Math.round(sourceCanvas.width * scale));
  const h = Math.max(1, Math.round(sourceCanvas.height * scale));
  const c = makeCanvas(w, h);
  try {
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Could not create thumbnail canvas context.');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    return await canvasToBlob(c, 'image/jpeg', 0.78);
  } finally {
    releaseCanvas(c);
  }
}

/**
 * Load a user photo into a tray:
 *  - honors EXIF orientation
 *  - re-encodes to JPEG via canvas (strips GPS/EXIF/camera metadata)
 *  - builds a thumbnail and quality check
 */
export async function loadPhotoFile(file) {
  if (!(file instanceof Blob)) throw new Error('Please choose an image file.');
  const canvas = await blobToMasterCanvas(file);
  const originalPhoto = await canvasToBlob(canvas, 'image/jpeg', 0.92);
  const thumbnail = await makeThumbnailBlob(canvas);
  const quality = measureCanvasQuality(canvas);
  return {
    canvas,
    width: canvas.width,
    height: canvas.height,
    originalPhoto,
    thumbnail,
    quality,
    name: file.name || 'photo'
  };
}

/** Rebuild a canvas from a stored blob (used when reopening history scans). */
export async function blobToCanvas(blob) {
  return blobToMasterCanvas(blob);
}

/** Render the current photo+overlay to a metadata-free PNG blob. */
export async function canvasToPngBlob(canvas) {
  return canvasToBlob(canvas, 'image/png', 1);
}
