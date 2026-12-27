/**
 * Create a 2D canvas in either Window (HTMLCanvasElement) or Web Worker (OffscreenCanvas).
 */
export function createCanvas(width, height) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas === 'function') {
    return new OffscreenCanvas(w, h);
  }
  throw new Error('Canvas rendering is unavailable in this environment.');
}

/** Explicitly zero canvas backing buffers to free GPU/mobile memory immediately. */
export function releaseCanvas(canvas) {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch (_) { /* ignore */ }
}

/** Convert an ImageBitmap or Canvas into an OffscreenCanvas/HTMLCanvasElement. */
export function bitmapToCanvas(bitmap) {
  if (!bitmap || !bitmap.width || !bitmap.height) {
    throw new Error('Invalid image bitmap.');
  }
  const c = createCanvas(bitmap.width, bitmap.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not acquire 2D canvas context.');
  ctx.drawImage(bitmap, 0, 0);
  return c;
}
