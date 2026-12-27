import { detectionWidth, detectionHeight, cropRectWithPadding } from './detections.js';

function countCropNeighborOverlaps(det, allDetections, imageW, imageH) {
  const crop = cropRectWithPadding(det, imageW, imageH, 0.15);
  const cx1 = crop.sx;
  const cy1 = crop.sy;
  const cx2 = crop.sx + crop.sw;
  const cy2 = crop.sy + crop.sh;
  let overlaps = 0;
  for (const other of allDetections) {
    if (!other || other.id === det.id) continue;
    const ix1 = Math.max(cx1, other.x1);
    const iy1 = Math.max(cy1, other.y1);
    const ix2 = Math.min(cx2, other.x2);
    const iy2 = Math.min(cy2, other.y2);
    if (ix2 > ix1 + 2 && iy2 > iy1 + 2) overlaps += 1;
  }
  return overlaps;
}

/**
 * Choose the best initial crop candidate for Identify mode:
 * intact (non-broken) × isolated × largest × sharpest × most centered pill.
 * `sharpnessFn(detection)` returns a non-negative sharpness estimate (Laplacian variance).
 */
export function pickBestDetection(detections, imageW, imageH, sharpnessFn = null) {
  if (!detections || !detections.length) return null;
  const W = Math.max(1, imageW);
  const H = Math.max(1, imageH);
  let best = null;
  let bestScore = -Infinity;
  for (const d of detections) {
    const w = detectionWidth(d);
    const h = detectionHeight(d);
    if (w <= 0 || h <= 0) continue;
    const cx = (d.x1 + d.x2) / 2;
    const cy = (d.y1 + d.y2) / 2;
    const areaNorm = (w * h) / (W * H);
    const centerDist = Math.hypot((cx - W / 2) / (W / 2), (cy - H / 2) / (H / 2));
    const centrality = Math.max(0.18, 1 - centerDist / 1.7);
    let sharp = 0.65;
    if (typeof sharpnessFn === 'function') {
      const v = Number(sharpnessFn(d));
      if (Number.isFinite(v)) sharp = Math.max(0.05, Math.min(1.6, v / 260));
    }
    const intactFactor = (d.broken || d.outlier) ? 0.15 : 1.0;
    const overlaps = countCropNeighborOverlaps(d, detections, W, H);
    const isolationFactor = overlaps === 0 ? 1.25 : overlaps === 1 ? 0.9 : 0.55;
    const score = Math.pow(Math.max(areaNorm, 1e-9), 0.38)
      * (0.35 + sharp)
      * (0.45 + 0.55 * centrality)
      * intactFactor
      * isolationFactor;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

/** Laplacian variance over the inner 70% of each detection, sampled on a small canvas. */
export function createSharpnessSampler(sourceCanvas, sampleSide = 128) {
  if (!sourceCanvas) return null;
  try {
    const scale = Math.min(1, sampleSide / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(4, Math.round(sourceCanvas.width * scale));
    const h = Math.max(4, Math.round(sourceCanvas.height * scale));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const gray = new Float32Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = 0.299 * img.data[p] + 0.587 * img.data[p + 1] + 0.114 * img.data[p + 2];
    }
    const sx = w / sourceCanvas.width;
    const sy = h / sourceCanvas.height;
    return (det) => {
      let x0 = Math.floor((det.x1 + detectionWidth(det) * 0.15) * sx);
      let x1 = Math.ceil((det.x2 - detectionWidth(det) * 0.15) * sx);
      let y0 = Math.floor((det.y1 + detectionHeight(det) * 0.15) * sy);
      let y1 = Math.ceil((det.y2 - detectionHeight(det) * 0.15) * sy);
      x0 = Math.max(1, Math.min(w - 2, x0));
      x1 = Math.max(x0 + 1, Math.min(w - 1, x1));
      y0 = Math.max(1, Math.min(h - 2, y0));
      y1 = Math.max(y0 + 1, Math.min(h - 1, y1));
      let sum = 0;
      let sq = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = y * w + x;
          const lap = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
          sum += lap;
          sq += lap * lap;
          n += 1;
        }
      }
      if (!n) return 0;
      const mean = sum / n;
      return Math.max(0, sq / n - mean * mean);
    };
  } catch (_) {
    return null;
  }
}
