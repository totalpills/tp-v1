import { clamp } from '../utils/format.js';
import { createCanvas, releaseCanvas } from './canvas-helper.js';

export const COLOR_OPTIONS = [
  'white', 'yellow', 'orange', 'pink', 'red', 'brown',
  'green', 'blue', 'purple', 'gray', 'black'
];

export const SHAPE_OPTIONS = ['round', 'oval', 'capsule'];

function srgbToLinear(c) {
  const v = clamp(c / 255, 0, 1);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** Convert sRGB [0..255] to CIELAB [L*, a*, b*] using D65 illuminant. */
export function rgbToLab(r, g, b) {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);

  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1795400 * bl) / 0.95047;
  const y = (0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl) / 1.00000;
  const z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;

  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787037 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);

  return [
    116 * fy - 16,
    500 * (fx - fy),
    200 * (fy - fz)
  ];
}

export function labDistance(a, b) {
  if (!a || !b || a.length < 3 || b.length < 3) return 100;
  const dl = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dl * dl + da * da + db * db);
}

function rgbToHex(r, g, b) {
  const h = (v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** Map a CIELAB color to a standard pill color bucket. */
export function classifyColorName(lab) {
  if (!lab || lab.length < 3) return 'gray';
  const [L, a, b] = lab;
  const chroma = Math.hypot(a, b);
  const hue = (Math.atan2(b, a) * 180) / Math.PI; // -180..180

  if (L < 22 && chroma < 18) return 'black';
  if (chroma < 11) {
    if (L >= 74) return 'white';
    if (L < 26) return 'black';
    return 'gray';
  }
  if (chroma < 16 && L >= 85) return 'white';

  // Chromatic colors by CIELAB hue angle in a*b* plane.
  // Typical pill hues: yellow ~75..115, orange ~38..75, red ~-15..38 (high chroma),
  // pink ~-22..38 (high L), purple ~-56..-22, blue ~-155..-56, green ~115..180 / <-155.
  if (hue >= 74 && hue < 115) {
    if (L < 55 && b > 10 && chroma < 48) return 'brown';
    return 'yellow';
  }
  if (hue >= 38 && hue < 74) {
    if (L < 50 && chroma < 42) return 'brown';
    if (L > 72 && b > a * 1.2) return 'yellow';
    return 'orange';
  }
  if (hue >= -15 && hue < 38) {
    if (L < 45 && chroma < 38 && b > 8) return 'brown';
    if (L >= 60 && a > 12) return 'pink';
    if (hue >= 28 && a <= b * 1.05 && chroma < 48) return 'orange';
    return 'red';
  }
  if (hue >= -56 && hue < -15) {
    if (hue >= -26 && L >= 60 && a > 15) return 'pink';
    return 'purple';
  }
  if (hue >= -155 && hue < -56) {
    return 'blue';
  }
  if (hue >= 115 || hue < -155) {
    if (hue < -155 && b < -15) return 'blue';
    return 'green';
  }
  return L >= 74 ? 'white' : 'gray';
}

function medianValue(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

function shapeFromAspectRatio(ar) {
  if (ar < 1.22) return 'round';
  if (ar < 1.75) return 'oval';
  return 'capsule';
}

/** Deterministic 2-cluster k-means in CIELAB space. */
function extractDominantColors(samples) {
  if (!samples.length) {
    return {
      labColors: [[80, 0, 0]],
      rgbColors: [[200, 200, 200]],
      weights: [1],
      isTwoTone: false
    };
  }

  let meanL = 0; let meanA = 0; let meanB = 0;
  let meanR = 0; let meanG = 0; let meanBl = 0;
  for (const s of samples) {
    meanL += s.lab[0]; meanA += s.lab[1]; meanB += s.lab[2];
    meanR += s.r; meanG += s.g; meanBl += s.b;
  }
  const n = samples.length;
  meanL /= n; meanA /= n; meanB /= n;
  meanR /= n; meanG /= n; meanBl /= n;

  // Measure spread to decide whether to try a 2-tone split.
  let maxDist = 0;
  let seedA = samples[0];
  for (const s of samples) {
    const d = labDistance(s.lab, [meanL, meanA, meanB]);
    if (d > maxDist) { maxDist = d; seedA = s; }
  }
  if (n < 12 || maxDist < 12) {
    return {
      labColors: [[meanL, meanA, meanB]],
      rgbColors: [[meanR, meanG, meanBl]],
      weights: [1],
      isTwoTone: false
    };
  }

  // Pick farthest point from seedA as seedB (deterministic k-means++ style).
  let maxPair = 0;
  let seedB = samples[0];
  for (const s of samples) {
    const d = labDistance(s.lab, seedA.lab);
    if (d > maxPair) { maxPair = d; seedB = s; }
  }

  let c0 = [...seedA.lab];
  let c1 = [...seedB.lab];
  let g0 = [];
  let g1 = [];
  for (let iter = 0; iter < 5; iter++) {
    g0 = []; g1 = [];
    for (const s of samples) {
      if (labDistance(s.lab, c0) <= labDistance(s.lab, c1)) g0.push(s);
      else g1.push(s);
    }
    if (!g0.length || !g1.length) break;
    c0 = [
      g0.reduce((t, s) => t + s.lab[0], 0) / g0.length,
      g0.reduce((t, s) => t + s.lab[1], 0) / g0.length,
      g0.reduce((t, s) => t + s.lab[2], 0) / g0.length
    ];
    c1 = [
      g1.reduce((t, s) => t + s.lab[0], 0) / g1.length,
      g1.reduce((t, s) => t + s.lab[1], 0) / g1.length,
      g1.reduce((t, s) => t + s.lab[2], 0) / g1.length
    ];
  }

  if (!g0.length || !g1.length) {
    return {
      labColors: [[meanL, meanA, meanB]],
      rgbColors: [[meanR, meanG, meanBl]],
      weights: [1],
      isTwoTone: false
    };
  }

  const separation = labDistance(c0, c1);
  const w0 = g0.length / n;
  const w1 = g1.length / n;
  if (separation >= 22 && w0 >= 0.2 && w1 >= 0.2) {
    const rgb0 = [
      g0.reduce((t, s) => t + s.r, 0) / g0.length,
      g0.reduce((t, s) => t + s.g, 0) / g0.length,
      g0.reduce((t, s) => t + s.b, 0) / g0.length
    ];
    const rgb1 = [
      g1.reduce((t, s) => t + s.r, 0) / g1.length,
      g1.reduce((t, s) => t + s.g, 0) / g1.length,
      g1.reduce((t, s) => t + s.b, 0) / g1.length
    ];
    // Order dominant cluster first.
    if (w1 > w0) {
      return { labColors: [c1, c0], rgbColors: [rgb1, rgb0], weights: [w1, w0], isTwoTone: true };
    }
    return { labColors: [c0, c1], rgbColors: [rgb0, rgb1], weights: [w0, w1], isTwoTone: true };
  }

  // Return the larger cluster as primary if the smaller one is likely shadow/glare.
  const dom = w0 >= w1 ? g0 : g1;
  const domLab = w0 >= w1 ? c0 : c1;
  const domRgb = [
    dom.reduce((t, s) => t + s.r, 0) / dom.length,
    dom.reduce((t, s) => t + s.g, 0) / dom.length,
    dom.reduce((t, s) => t + s.b, 0) / dom.length
  ];
  return { labColors: [domLab], rgbColors: [domRgb], weights: [1], isTwoTone: false };
}

/** Apply per-channel Von Kries white-balance gains safely clamped to [0..255]. */
export function applyWhiteBalanceRgb(r, g, b, wbGains = null) {
  if (!wbGains || wbGains.length < 3) return [r, g, b];
  return [
    clamp(r * wbGains[0], 0, 255),
    clamp(g * wbGains[1], 0, 255),
    clamp(b * wbGains[2], 0, 255)
  ];
}

/**
 * Estimate tray background color and conservative white-balance gains from
 * pixels OUTSIDE all detection bounding boxes across the full tray image.
 */
export function estimateTrayContext(rgba, width, height, detections = [], sourceWidth = width, sourceHeight = height) {
  const W = Math.max(1, Math.round(width));
  const H = Math.max(1, Math.round(height));
  if (!rgba || rgba.length < W * H * 4 || W < 4 || H < 4) {
    return {
      bgRgb: [128, 128, 128],
      bgLab: rgbToLab(128, 128, 128),
      bgSpread: 0,
      wbGains: [1, 1, 1],
      wbApplied: false
    };
  }
  const sx = W / Math.max(1, sourceWidth || W);
  const sy = H / Math.max(1, sourceHeight || H);
  const insideDet = new Uint8Array(W * H);
  for (const d of detections || []) {
    const bw = d.x2 - d.x1;
    const bh = d.y2 - d.y1;
    const mx = bw * 0.04;
    const my = bh * 0.04;
    const x0 = Math.max(0, Math.floor((d.x1 - mx) * sx));
    const y0 = Math.max(0, Math.floor((d.y1 - my) * sy));
    const x1 = Math.min(W - 1, Math.ceil((d.x2 + mx) * sx));
    const y1 = Math.min(H - 1, Math.ceil((d.y2 + my) * sy));
    for (let y = y0; y <= y1; y++) {
      const row = y * W;
      for (let x = x0; x <= x1; x++) insideDet[row + x] = 1;
    }
  }

  const bgRs = [];
  const bgGs = [];
  const bgBs = [];
  const step = Math.max(1, Math.floor((W * H) / 4000));
  for (let i = 0; i < W * H; i += step) {
    if (insideDet[i]) continue;
    const p = i * 4;
    bgRs.push(rgba[p]);
    bgGs.push(rgba[p + 1]);
    bgBs.push(rgba[p + 2]);
  }
  // Fall back to outer border ring if detections cover >85% of the frame.
  if (bgRs.length < 24) {
    bgRs.length = 0; bgGs.length = 0; bgBs.length = 0;
    const ring = Math.max(1, Math.round(Math.min(W, H) * 0.08));
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (x < ring || x >= W - ring || y < ring || y >= H - ring) {
          const p = (y * W + x) * 4;
          bgRs.push(rgba[p]);
          bgGs.push(rgba[p + 1]);
          bgBs.push(rgba[p + 2]);
        }
      }
    }
  }

  const bgRgb = [medianValue(bgRs), medianValue(bgGs), medianValue(bgBs)];
  const bgLab = rgbToLab(bgRgb[0], bgRgb[1], bgRgb[2]);
  const dists = [];
  const dStep = Math.max(1, Math.floor(bgRs.length / 400));
  for (let i = 0; i < bgRs.length; i += dStep) {
    dists.push(labDistance(rgbToLab(bgRs[i], bgGs[i], bgBs[i]), bgLab));
  }
  const bgSpread = medianValue(dists);

  // Conservative Von Kries white-balance from bright pixels inside detections
  // (or top 2% brightest overall if no detections exist) to undo strong AWB casts
  // caused by warm wood/tabletop backgrounds.
  const lumas = [];
  const detPixels = [];
  for (let i = 0; i < W * H; i += Math.max(1, Math.floor((W * H) / 12000))) {
    const p = i * 4;
    const r = rgba[p]; const g = rgba[p + 1]; const b = rgba[p + 2];
    if (detections && detections.length) {
      if (!insideDet[i]) continue;
      // Only consider foreground-ish pixels that differ clearly from background.
      if (labDistance(rgbToLab(r, g, b), bgLab) < Math.max(12, bgSpread * 2)) continue;
    }
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lumas.push(l);
    detPixels.push([r, g, b, l]);
  }

  let wbGains = [1, 1, 1];
  let wbApplied = false;
  if (detPixels.length >= 20) {
    lumas.sort((a, b) => a - b);
    const hiCut = lumas[Math.max(0, Math.floor(lumas.length * 0.85))];
    const top = detPixels.filter((px) => px[3] >= hiCut);
    if (top.length >= 10) {
      const wpR = medianValue(top.map((px) => px[0]));
      const wpG = medianValue(top.map((px) => px[1]));
      const wpB = medianValue(top.map((px) => px[2]));
      const minW = Math.min(wpR, wpG, wpB);
      const maxW = Math.max(wpR, wpG, wpB);
      const bgChroma = Math.hypot(bgLab[1], bgLab[2]);
      const wpSpread = maxW / Math.max(1, minW);
      // Apply only when there's a tinted bright reference (and either warm/strong
      // background tint or clear cyan/amber cast), preserving truly saturated pills
      // on neutral trays.
      if (minW >= 95 && wpSpread >= 1.12 && wpSpread <= 2.0 && bgChroma >= 8) {
        const grayTarget = (wpR + wpG + wpB) / 3;
        const blend = 0.85;
        const rawGains = [
          1 + (grayTarget / Math.max(1, wpR) - 1) * blend,
          1 + (grayTarget / Math.max(1, wpG) - 1) * blend,
          1 + (grayTarget / Math.max(1, wpB) - 1) * blend
        ];
        wbGains = rawGains.map((g) => Number(clamp(g, 0.72, 1.48).toFixed(4)));
        wbApplied = true;
      }
    }
  }

  return {
    bgRgb: bgRgb.map((v) => Math.round(v)),
    bgLab: bgLab.map((v) => Number(v.toFixed(2))),
    bgSpread: Number(bgSpread.toFixed(2)),
    wbGains,
    wbApplied
  };
}

/** Downscale the full tray image and estimate shared background + white balance. */
export function estimateTrayContextFromCanvas(sourceCanvas, detections = [], maxSide = 256) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) {
    return estimateTrayContext(null, 0, 0, []);
  }
  let small = null;
  try {
    const scale = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(4, Math.round(sourceCanvas.width * scale));
    const h = Math.max(4, Math.round(sourceCanvas.height * scale));
    small = createCanvas(w, h);
    const ctx = small.getContext('2d', { willReadFrequently: true });
    if (!ctx) return estimateTrayContext(null, 0, 0, []);
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    return estimateTrayContext(data, w, h, detections, sourceCanvas.width, sourceCanvas.height);
  } catch (_) {
    return estimateTrayContext(null, 0, 0, []);
  } finally {
    releaseCanvas(small);
  }
}

/**
 * Mask pixels in a crop canvas that belong to overlapping neighbor detection boxes,
 * replacing them with the tray background RGB so clusters keep true pill shape/color.
 */
export function maskCropNeighbors(cropCanvas, cropRect, det, allDetections = [], fillRgb = [128, 128, 128]) {
  if (!cropCanvas || !cropRect || !det || !Array.isArray(allDetections) || allDetections.length < 2) {
    return cropCanvas;
  }
  const cw = cropCanvas.width;
  const ch = cropCanvas.height;
  const sx = cw / Math.max(1, cropRect.sw);
  const sy = ch / Math.max(1, cropRect.sh);
  const fill = `rgb(${Math.round(fillRgb[0])},${Math.round(fillRgb[1])},${Math.round(fillRgb[2])})`;
  const ctx = cropCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return cropCanvas;

  // Target pill ellipse in crop coordinates – never erase the inner 68% core of the target pill.
  const dcx = ((det.x1 + det.x2) / 2 - cropRect.sx) * sx;
  const dcy = ((det.y1 + det.y2) / 2 - cropRect.sy) * sy;
  const drx = Math.max(2, ((det.x2 - det.x1) * 0.42) * sx);
  const dry = Math.max(2, ((det.y2 - det.y1) * 0.42) * sy);

  let touched = false;
  const img = ctx.getImageData(0, 0, cw, ch);
  const data = img.data;
  const fr = Math.round(fillRgb[0]);
  const fg = Math.round(fillRgb[1]);
  const fb = Math.round(fillRgb[2]);

  for (const other of allDetections) {
    if (!other || other.id === det.id) continue;
    const ow = other.x2 - other.x1;
    const oh = other.y2 - other.y1;
    const ox0 = Math.max(0, Math.floor((other.x1 + ow * 0.04 - cropRect.sx) * sx));
    const oy0 = Math.max(0, Math.floor((other.y1 + oh * 0.04 - cropRect.sy) * sy));
    const ox1 = Math.min(cw - 1, Math.ceil((other.x2 - ow * 0.04 - cropRect.sx) * sx));
    const oy1 = Math.min(ch - 1, Math.ceil((other.y2 - oh * 0.04 - cropRect.sy) * sy));
    if (ox1 < ox0 || oy1 < oy0) continue;

    // Also preserve the neighbor's mask exclusion outside target pill core.
    for (let y = oy0; y <= oy1; y++) {
      const dy = (y - dcy) / dry;
      const dy2 = dy * dy;
      const row = y * cw;
      for (let x = ox0; x <= ox1; x++) {
        const dx = (x - dcx) / drx;
        if (dx * dx + dy2 <= 0.72) continue;
        const p = (row + x) * 4;
        data[p] = fr;
        data[p + 1] = fg;
        data[p + 2] = fb;
        touched = true;
      }
    }
  }
  if (touched) ctx.putImageData(img, 0, 0);
  void fill;
  return cropCanvas;
}

/** Detect a bisecting score bar across the center of an elongated/round pill mask. */
function detectScoreLine(rgba, mask, W, H, mx, my, angleRad, maskCount) {
  if (maskCount < 35) return false;
  const ca = Math.cos(-angleRad);
  const sa = Math.sin(-angleRad);
  const projMin = [];
  let minU = Infinity;
  let maxU = -Infinity;
  for (let y = 0; y < H; y++) {
    const dy = y - my;
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (mask[idx] < 0.35) continue;
      const dx = x - mx;
      const u = dx * ca - dy * sa;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      const p = idx * 4;
      const luma = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      projMin.push([u, luma]);
    }
  }
  const span = maxU - minU;
  if (span < 10) return false;
  const bins = 15;
  const sums = new Float64Array(bins);
  const counts = new Uint32Array(bins);
  for (const [u, l] of projMin) {
    const b = Math.min(bins - 1, Math.max(0, Math.floor(((u - minU) / span) * bins)));
    sums[b] += l;
    counts[b] += 1;
  }
  const means = new Float64Array(bins);
  for (let b = 0; b < bins; b++) means[b] = counts[b] ? sums[b] / counts[b] : 0;
  // Compare center bins (6..8) against flanking plateaus (3..4 and 10..11).
  const centerMin = Math.min(means[6], means[7], means[8]);
  const leftAvg = (means[3] + means[4]) / 2;
  const rightAvg = (means[10] + means[11]) / 2;
  if (!leftAvg || !rightAvg || !counts[7]) return false;
  const flank = Math.min(leftAvg, rightAvg);
  return flank - centerMin >= 10 && (flank - centerMin) / Math.max(1, flank) >= 0.055;
}

/**
 * Analyze an RGBA pill crop to extract background estimate, foreground mask,
 * white-balanced CIELAB dominant colors, two-tone detection, orientation,
 * aspect ratio, shape, score-line flag, and mask area.
 */
export function analyzePillPixels(rgba, width, height, options = {}) {
  const W = Math.max(1, Math.round(width));
  const H = Math.max(1, Math.round(height));
  if (!rgba || rgba.length < W * H * 4 || W < 4 || H < 4) {
    return {
      bgRgb: [128, 128, 128],
      bgLab: rgbToLab(128, 128, 128),
      bgSpread: 0,
      wbGains: [1, 1, 1],
      labColors: [[80, 0, 0]],
      colorHexes: ['#cccccc'],
      colors: ['white'],
      primaryColor: 'white',
      isTwoTone: false,
      hasScoreLine: false,
      angleRad: 0,
      aspectRatio: 1,
      shape: 'round',
      maskConfidence: 0,
      foregroundRatio: 0
    };
  }

  const trayCtx = options?.trayContext || null;
  let bgRgb;
  let bgLab;
  let bgSpread;
  const wbGains = trayCtx?.wbGains || [1, 1, 1];

  if (trayCtx && Array.isArray(trayCtx.bgRgb) && Array.isArray(trayCtx.bgLab)) {
    bgRgb = trayCtx.bgRgb;
    bgLab = trayCtx.bgLab;
    bgSpread = Number(trayCtx.bgSpread) || 0;
  } else {
    const ring = Math.max(1, Math.round(Math.min(W, H) * 0.12));
    const bgRs = [];
    const bgGs = [];
    const bgBs = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (x < ring || x >= W - ring || y < ring || y >= H - ring) {
          const p = (y * W + x) * 4;
          bgRs.push(rgba[p]);
          bgGs.push(rgba[p + 1]);
          bgBs.push(rgba[p + 2]);
        }
      }
    }
    bgRgb = [medianValue(bgRs), medianValue(bgGs), medianValue(bgBs)];
    bgLab = rgbToLab(bgRgb[0], bgRgb[1], bgRgb[2]);
    const borderDists = [];
    for (let i = 0; i < bgRs.length; i++) {
      borderDists.push(labDistance(rgbToLab(bgRs[i], bgGs[i], bgBs[i]), bgLab));
    }
    bgSpread = medianValue(borderDists);
  }
  const fgThreshold = Math.max(11, Math.min(34, bgSpread * 2.3 + 10));

  const cx = (W - 1) / 2;
  const cy = (H - 1) / 2;
  const rx = W * 0.46;
  const ry = H * 0.46;
  const mask = new Float32Array(W * H);
  const fgSamples = [];
  let fgCount = 0;

  for (let y = 0; y < H; y++) {
    const dy = (y - cy) / ry;
    for (let x = 0; x < W; x++) {
      const dx = (x - cx) / rx;
      const ell = dx * dx + dy * dy;
      if (ell > 1.28) continue; // suppress corners where neighboring pills often intrude
      const p = (y * W + x) * 4;
      const r0 = rgba[p];
      const g0 = rgba[p + 1];
      const b0 = rgba[p + 2];
      // Segment against raw (non-white-balanced) tray background.
      const rawLab = rgbToLab(r0, g0, b0);
      const dist = labDistance(rawLab, bgLab);
      const prior = ell <= 0.7 ? 1 : clamp(1 - (ell - 0.7) / 0.58, 0, 1);
      if (dist > fgThreshold && prior > 0.15) {
        const w = clamp((dist - fgThreshold) / Math.max(10, fgThreshold * 0.8), 0.2, 1) * prior;
        mask[y * W + x] = w;
        fgCount += 1;
        if (ell <= 0.88) {
          const [r, g, b] = applyWhiteBalanceRgb(r0, g0, b0, wbGains);
          fgSamples.push({ r, g, b, lab: rgbToLab(r, g, b) });
        }
      }
    }
  }

  const totalPixels = W * H;
  const foregroundRatio = fgCount / totalPixels;
  const reliable = foregroundRatio >= 0.06 && foregroundRatio <= 0.88 && fgSamples.length >= 10;

  // Fallback color sampling from inner 50% ellipse if background separation is weak.
  let colorSamples = fgSamples;
  if (colorSamples.length < 10) {
    colorSamples = [];
    for (let y = 0; y < H; y++) {
      const dy = (y - cy) / (H * 0.28);
      for (let x = 0; x < W; x++) {
        const dx = (x - cx) / (W * 0.28);
        if (dx * dx + dy * dy <= 1) {
          const p = (y * W + x) * 4;
          const [r, g, b] = applyWhiteBalanceRgb(rgba[p], rgba[p + 1], rgba[p + 2], wbGains);
          colorSamples.push({ r, g, b, lab: rgbToLab(r, g, b) });
        }
      }
    }
  }

  // Trim extreme shadows/specular glare when enough samples exist.
  let trimmedSamples = colorSamples;
  if (colorSamples.length >= 24) {
    const sortedByL = [...colorSamples].sort((a, b) => a.lab[0] - b.lab[0]);
    const lo = Math.floor(sortedByL.length * 0.08);
    const hi = Math.ceil(sortedByL.length * 0.92);
    trimmedSamples = sortedByL.slice(lo, hi);
  }

  const dom = extractDominantColors(trimmedSamples);
  const colors = [];
  for (const lab of dom.labColors) {
    const name = classifyColorName(lab);
    if (!colors.includes(name)) colors.push(name);
  }
  const colorHexes = dom.rgbColors.map((rgb) => rgbToHex(rgb[0], rgb[1], rgb[2]));

  // Compute 2nd-order central moments of the foreground mask for orientation & aspect ratio.
  let angleRad = 0;
  let aspectRatio = 1;
  let maskConfidence = 0;
  let hasScoreLine = false;

  if (reliable) {
    let m00 = 0; let m10 = 0; let m01 = 0;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const w = mask[row + x];
        if (w <= 0) continue;
        m00 += w;
        m10 += x * w;
        m01 += y * w;
      }
    }
    if (m00 > 1e-3) {
      const mx = m10 / m00;
      const my = m01 / m00;
      let mu20 = 0; let mu02 = 0; let mu11 = 0;
      for (let y = 0; y < H; y++) {
        const row = y * W;
        const dy = y - my;
        for (let x = 0; x < W; x++) {
          const w = mask[row + x];
          if (w <= 0) continue;
          const dx = x - mx;
          mu20 += dx * dx * w;
          mu02 += dy * dy * w;
          mu11 += dx * dy * w;
        }
      }
      mu20 /= m00;
      mu02 /= m00;
      mu11 /= m00;

      const diff = mu20 - mu02;
      const root = Math.sqrt(Math.max(0, diff * diff + 4 * mu11 * mu11));
      const lam1 = Math.max(1e-6, 0.5 * (mu20 + mu02 + root));
      const lam2 = Math.max(1e-6, 0.5 * (mu20 + mu02 - root));
      aspectRatio = clamp(Math.sqrt(lam1 / lam2), 1.0, 5.0);
      angleRad = 0.5 * Math.atan2(2 * mu11, diff);
      hasScoreLine = detectScoreLine(rgba, mask, W, H, mx, my, angleRad, fgCount);
      const fillScore = foregroundRatio < 0.12 ? foregroundRatio / 0.12 : foregroundRatio > 0.72 ? (0.88 - foregroundRatio) / 0.16 : 1;
      const contrastScore = clamp((maxForegroundDist(colorSamples, bgLab) - fgThreshold) / 35, 0.2, 1);
      maskConfidence = clamp(fillScore * contrastScore, 0, 1);
    }
  }

  return {
    bgRgb: bgRgb.map((v) => Math.round(v)),
    bgLab: bgLab.map((v) => Number(v.toFixed(2))),
    bgSpread: Number(bgSpread.toFixed(2)),
    wbGains,
    labColors: dom.labColors.map((lab) => lab.map((v) => Number(v.toFixed(2)))),
    colorHexes,
    colors: colors.length ? colors : ['gray'],
    primaryColor: colors[0] || 'gray',
    isTwoTone: dom.isTwoTone,
    hasScoreLine,
    angleRad: Number(angleRad.toFixed(4)),
    aspectRatio: Number(aspectRatio.toFixed(3)),
    shape: shapeFromAspectRatio(aspectRatio),
    maskConfidence: Number(maskConfidence.toFixed(3)),
    foregroundRatio: Number(foregroundRatio.toFixed(3))
  };
}

function maxForegroundDist(samples, bgLab) {
  let maxD = 0;
  for (let i = 0; i < samples.length; i += Math.max(1, Math.floor(samples.length / 40))) {
    const d = labDistance(samples[i].lab, bgLab);
    if (d > maxD) maxD = d;
  }
  return maxD;
}

/** Downscale a crop canvas to `sampleSide` and analyze physical pill traits. */
export function analyzePillCanvas(cropCanvas, sampleSide = 64, options = {}) {
  if (!cropCanvas || !cropCanvas.width || !cropCanvas.height) {
    return analyzePillPixels(null, 0, 0, options);
  }
  let small = null;
  try {
    const scale = Math.min(1, sampleSide / Math.max(cropCanvas.width, cropCanvas.height));
    const w = Math.max(4, Math.round(cropCanvas.width * scale));
    const h = Math.max(4, Math.round(cropCanvas.height * scale));
    small = createCanvas(w, h);
    const ctx = small.getContext('2d', { willReadFrequently: true });
    if (!ctx) return analyzePillPixels(null, 0, 0, options);
    ctx.drawImage(cropCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    return analyzePillPixels(data, w, h, options);
  } catch (_) {
    return analyzePillPixels(null, 0, 0, options);
  } finally {
    releaseCanvas(small);
  }
}

/**
 * Canonicalize a pill crop onto a neutral #808080 studio-gray canvas:
 * - Softly neutralizes tray background pixels toward #808080 so background tint
 *   does not bias MobileNetV3 embeddings.
 * - Rotates elongated pills horizontally using their principal axis angle.
 * - Preserves aspect ratio inside the square `outputSize` frame.
 */
export function canonicalizePillCrop(cropCanvas, features = null, outputSize = 224) {
  const S = Math.max(32, Math.round(outputSize));
  const out = createCanvas(S, S);
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) return out;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, S, S);
  if (!cropCanvas || !cropCanvas.width || !cropCanvas.height) return out;

  const srcW = cropCanvas.width;
  const srcH = cropCanvas.height;
  const fit = Math.min(S / srcW, S / srcH);
  const drawW = Math.max(1, Math.round(srcW * fit));
  const drawH = Math.max(1, Math.round(srcH * fit));

  // Prepare softly background-neutralized source canvas.
  const prep = createCanvas(drawW, drawH);
  try {
    const pctx = prep.getContext('2d', { willReadFrequently: true });
    if (!pctx) return out;
    pctx.imageSmoothingEnabled = true;
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(cropCanvas, 0, 0, drawW, drawH);

    if (features && features.bgLab && features.maskConfidence > 0.22 && (features.bgSpread ?? 0) < 32) {
      try {
        const img = pctx.getImageData(0, 0, drawW, drawH);
        const data = img.data;
        const bgLab = features.bgLab;
        const lo = Math.max(8, (features.bgSpread || 0) * 1.4 + 6);
        const hi = lo + 16;
        const cx = (drawW - 1) / 2;
        const cy = (drawH - 1) / 2;
        const rx = drawW * 0.48;
        const ry = drawH * 0.48;
        for (let y = 0; y < drawH; y++) {
          const dy = (y - cy) / ry;
          for (let x = 0; x < drawW; x++) {
            const dx = (x - cx) / rx;
            const ell = dx * dx + dy * dy;
            const p = (y * drawW + x) * 4;
            const dist = labDistance(rgbToLab(data[p], data[p + 1], data[p + 2]), bgLab);
            // Outside the pill center ellipse or very close to background color -> blend to #808080.
            if (ell > 1.05 || dist < hi) {
              const alpha = ell > 1.18
                ? 0.9
                : dist <= lo
                  ? 0.92
                  : dist < hi
                    ? 0.92 * (1 - (dist - lo) / (hi - lo))
                    : 0;
              if (alpha > 0.01) {
                data[p] = Math.round(data[p] * (1 - alpha) + 128 * alpha);
                data[p + 1] = Math.round(data[p + 1] * (1 - alpha) + 128 * alpha);
                data[p + 2] = Math.round(data[p + 2] * (1 - alpha) + 128 * alpha);
              } else if (features.wbGains) {
                const [wr, wg, wb] = applyWhiteBalanceRgb(data[p], data[p + 1], data[p + 2], features.wbGains);
                data[p] = Math.round(wr);
                data[p + 1] = Math.round(wg);
                data[p + 2] = Math.round(wb);
              }
            } else if (features.wbGains) {
              const [wr, wg, wb] = applyWhiteBalanceRgb(data[p], data[p + 1], data[p + 2], features.wbGains);
              data[p] = Math.round(wr);
              data[p + 1] = Math.round(wg);
              data[p + 2] = Math.round(wb);
            }
          }
        }
        pctx.putImageData(img, 0, 0);
      } catch (_) { /* ignore pixel-read issues */ }
    }

    const shouldRotate = Boolean(
      features &&
      features.maskConfidence > 0.25 &&
      features.aspectRatio >= 1.18 &&
      Number.isFinite(features.angleRad) &&
      Math.abs(features.angleRad) > 0.06
    );

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(S / 2, S / 2);
    if (shouldRotate) {
      ctx.rotate(-features.angleRad);
      // Keep rotated content fitting safely within the square frame.
      const c = Math.abs(Math.cos(features.angleRad));
      const s = Math.abs(Math.sin(features.angleRad));
      const rotScale = Math.min(1, S / Math.max(1, drawW * c + drawH * s), S / Math.max(1, drawW * s + drawH * c));
      // Give slightly more breathing room when rotating so rounded ends stay unclipped.
      const safeScale = rotScale * 0.96;
      ctx.scale(safeScale, safeScale);
    }
    ctx.drawImage(prep, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
    return out;
  } finally {
    releaseCanvas(prep);
  }
}

const RELATED_COLOR_PAIRS = new Set([
  'white:gray', 'gray:white',
  'yellow:orange', 'orange:yellow',
  'orange:brown', 'brown:orange',
  'orange:red', 'red:orange',
  'red:pink', 'pink:red',
  'red:brown', 'brown:red',
  'pink:purple', 'purple:pink',
  'blue:purple', 'purple:blue',
  'blue:green', 'green:blue',
  'gray:black', 'black:gray',
  'yellow:white', 'white:yellow'
]);

function refColors(ref) {
  const out = [];
  if (Array.isArray(ref?.colors)) {
    for (const c of ref.colors) {
      const n = String(c || '').trim().toLowerCase();
      if (n && !out.includes(n)) out.push(n);
    }
  }
  if (ref?.color) {
    for (const part of String(ref.color).toLowerCase().split(/[;,/|]+/)) {
      const n = part.trim();
      if (n && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

/**
 * Compatibility score in [0, 1] between query visual color features and a reference.
 * Combines CIELAB ΔE when available with categorical color-bucket fallback.
 */
export function colorCompatibility(queryFeatures, ref) {
  if (!queryFeatures || !ref) return 0.5;
  const qLabs = Array.isArray(queryFeatures.labColors) ? queryFeatures.labColors : [];
  const rLabs = Array.isArray(ref.labColors) ? ref.labColors : [];

  let labScore = null;
  if (qLabs.length && rLabs.length) {
    // Symmetric nearest-color ΔE average so two-tone capsules align cleanly.
    const qToR = qLabs.map((q) => Math.min(...rLabs.map((r) => labDistance(q, r))));
    const rToQ = rLabs.map((r) => Math.min(...qLabs.map((q) => labDistance(q, r))));
    const meanDe = (qToR.reduce((a, b) => a + b, 0) / qToR.length + rToQ.reduce((a, b) => a + b, 0) / rToQ.length) / 2;
    // ΔE <= 8 -> ~1.0, ΔE = 25 -> ~0.58, ΔE >= 55 -> ~0.05
    labScore = clamp(1 - (meanDe - 6) / 52, 0, 1);
  }

  const qColors = Array.isArray(queryFeatures.colors) && queryFeatures.colors.length
    ? queryFeatures.colors.map((c) => String(c).toLowerCase())
    : (queryFeatures.primaryColor ? [String(queryFeatures.primaryColor).toLowerCase()] : []);
  const rColors = refColors(ref);

  let catScore = null;
  if (qColors.length && rColors.length) {
    const overlap = qColors.filter((c) => rColors.includes(c)).length;
    if (overlap > 0) {
      catScore = overlap >= Math.min(qColors.length, rColors.length) ? 1.0 : 0.78;
    } else {
      let related = false;
      for (const qc of qColors) {
        for (const rc of rColors) {
          if (RELATED_COLOR_PAIRS.has(`${qc}:${rc}`)) { related = true; break; }
        }
        if (related) break;
      }
      catScore = related ? 0.52 : 0.12;
    }
  }

  if (labScore !== null && catScore !== null) return clamp(labScore * 0.7 + catScore * 0.3, 0, 1);
  if (labScore !== null) return labScore;
  if (catScore !== null) return catScore;
  return 0.5;
}

function normalizeShapeBucket(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('round') || s.includes('circle') || s.includes('square') || s.includes('octagon') || s.includes('hexagon') || s.includes('pentagon') || s.includes('diamond') || s.includes('triangle')) {
    return 'round';
  }
  if (s.includes('capsule') || s.includes('oblong') || s.includes('bullet') || s.includes('freeform')) {
    return 'capsule';
  }
  if (s.includes('oval') || s.includes('ellip') || s.includes('teardrop')) {
    return 'oval';
  }
  return s;
}

/**
 * Compatibility score in [0, 1] between query shape/aspect ratio and a reference.
 */
export function shapeCompatibility(queryFeatures, ref) {
  if (!queryFeatures || !ref) return 0.5;
  const qAr = Number(queryFeatures.aspectRatio);
  const rAr = Number(ref.aspectRatio);
  let arScore = null;
  if (Number.isFinite(qAr) && qAr >= 1 && Number.isFinite(rAr) && rAr >= 1) {
    const ratioDiff = Math.abs(Math.log(qAr / rAr));
    // log-ratio 0 -> 1.0, 0.3 -> ~0.62, >= 0.75 -> 0
    arScore = clamp(1 - ratioDiff / 0.78, 0, 1);
  }

  const qShape = normalizeShapeBucket(queryFeatures.shape);
  const rShape = normalizeShapeBucket(ref.shape);
  let catScore = null;
  if (qShape && rShape) {
    if (qShape === rShape) catScore = 1.0;
    else if ((qShape === 'oval' && rShape === 'capsule') || (qShape === 'capsule' && rShape === 'oval')) catScore = 0.62;
    else if ((qShape === 'round' && rShape === 'oval') || (qShape === 'oval' && rShape === 'round')) catScore = 0.5;
    else catScore = 0.12;
  }

  // Discount shape signal when foreground segmentation wasn't confident.
  const conf = Number.isFinite(Number(queryFeatures.maskConfidence)) ? clamp(Number(queryFeatures.maskConfidence), 0, 1) : 0.5;
  const raw = (arScore !== null && catScore !== null)
    ? clamp(arScore * 0.65 + catScore * 0.35, 0, 1)
    : (arScore !== null ? arScore : (catScore !== null ? catScore : 0.5));
  return 0.5 + (raw - 0.5) * clamp(conf * 1.25, 0.15, 1);
}

/** Combine features from up to 3 pills on the same tray into a consensus profile. */
export function averagePillFeatures(featureList) {
  const valid = (featureList || []).filter(Boolean);
  if (!valid.length) return null;
  if (valid.length === 1) return valid[0];

  const avgAr = medianValue(valid.map((f) => Number(f.aspectRatio) || 1));
  const avgConf = medianValue(valid.map((f) => Number(f.maskConfidence) || 0));
  const primaries = valid.map((f) => f.labColors?.[0]).filter(Boolean);
  let labColors = valid[0].labColors || [[80, 0, 0]];
  let colorHexes = valid[0].colorHexes || ['#cccccc'];
  if (primaries.length) {
    const meanLab = [
      primaries.reduce((t, c) => t + c[0], 0) / primaries.length,
      primaries.reduce((t, c) => t + c[1], 0) / primaries.length,
      primaries.reduce((t, c) => t + c[2], 0) / primaries.length
    ].map((v) => Number(v.toFixed(2)));
    const twoToneRef = valid.find((f) => f.isTwoTone && f.labColors?.length > 1);
    labColors = twoToneRef ? [meanLab, twoToneRef.labColors[1]] : [meanLab];
  }
  const colorCounts = new Map();
  for (const f of valid) {
    for (const c of f.colors || []) colorCounts.set(c, (colorCounts.get(c) || 0) + 1);
  }
  const colors = [...colorCounts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c).slice(0, 2);
  return {
    ...valid[0],
    labColors,
    colorHexes,
    colors: colors.length ? colors : ['gray'],
    primaryColor: colors[0] || classifyColorName(labColors[0]),
    isTwoTone: valid.filter((f) => f.isTwoTone).length >= Math.ceil(valid.length / 2),
    aspectRatio: Number(avgAr.toFixed(3)),
    shape: shapeFromAspectRatio(avgAr),
    maskConfidence: Number(avgConf.toFixed(3))
  };
}
