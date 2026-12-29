import { clamp, uid } from '../utils/format.js';

export const CONFIDENCE_MIN = 0.25;
export const CONFIDENCE_MAX = 0.75;
export const CONFIDENCE_DEFAULT = 0.50;
export const UNCERTAIN_SCORE_BAND = 0.18;

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function makeDetection(x1, y1, x2, y2, opts = {}) {
  const ax = Math.min(x1, x2);
  const ay = Math.min(y1, y2);
  const bx = Math.max(x1, x2);
  const by = Math.max(y1, y2);
  return {
    id: opts.id || uid('det'),
    x1: ax,
    y1: ay,
    x2: bx,
    y2: by,
    score: Number.isFinite(opts.score) ? opts.score : 1,
    manual: Boolean(opts.manual),
    removed: Boolean(opts.removed),
    outlier: Boolean(opts.outlier),
    outlierArea: Boolean(opts.outlierArea),
    outlierColor: Boolean(opts.outlierColor),
    broken: Boolean(opts.broken),
    halfOverride: opts.halfOverride === true ? true : opts.halfOverride === false ? false : null,
    reviewed: Boolean(opts.reviewed)
  };
}

export function detectionWidth(d) { return Math.max(0, d.x2 - d.x1); }
export function detectionHeight(d) { return Math.max(0, d.y2 - d.y1); }
export function detectionArea(d) { return detectionWidth(d) * detectionHeight(d); }
export function detectionCenter(d) { return [(d.x1 + d.x2) / 2, (d.y1 + d.y2) / 2]; }

/** Normalize an optional ROI counting zone to clamped integer bounds, or null. */
export function normalizeRoiRect(roi, imageW, imageH) {
  if (!roi || typeof roi !== 'object') return null;
  const rawX1 = Number(roi.x1);
  const rawY1 = Number(roi.y1);
  const rawX2 = Number(roi.x2);
  const rawY2 = Number(roi.y2);
  if (![rawX1, rawY1, rawX2, rawY2].every(Number.isFinite)) return null;
  const maxW = Math.max(0, Number(imageW) || 0);
  const maxH = Math.max(0, Number(imageH) || 0);
  if (maxW < 16 || maxH < 16) return null;
  const x1 = Math.round(clamp(Math.min(rawX1, rawX2), 0, maxW));
  const y1 = Math.round(clamp(Math.min(rawY1, rawY2), 0, maxH));
  const x2 = Math.round(clamp(Math.max(rawX1, rawX2), 0, maxW));
  const y2 = Math.round(clamp(Math.max(rawY1, rawY2), 0, maxH));
  if (x2 - x1 < 16 || y2 - y1 < 16) return null;
  return { x1, y1, x2, y2 };
}

/** Normalize a pixel ROI rect into resolution-independent [0..1] fractions. */
export function roiToNormalized(roi, imageW, imageH) {
  const clean = normalizeRoiRect(roi, imageW, imageH);
  if (!clean) return null;
  const maxW = Math.max(1, Number(imageW) || 1);
  const maxH = Math.max(1, Number(imageH) || 1);
  return {
    x1: Number(clamp(clean.x1 / maxW, 0, 1).toFixed(5)),
    y1: Number(clamp(clean.y1 / maxH, 0, 1).toFixed(5)),
    x2: Number(clamp(clean.x2 / maxW, 0, 1).toFixed(5)),
    y2: Number(clamp(clean.y2 / maxH, 0, 1).toFixed(5))
  };
}

/** Convert a normalized [0..1] ROI rect back into pixel coordinates for the target image. */
export function normalizedToRoi(norm, imageW, imageH) {
  if (!norm || typeof norm !== 'object') return null;
  const x1 = Number(norm.x1);
  const y1 = Number(norm.y1);
  const x2 = Number(norm.x2);
  const y2 = Number(norm.y2);
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  if (x1 < 0 || y1 < 0 || x2 > 1 || y2 > 1) return null;
  const maxW = Math.max(0, Number(imageW) || 0);
  const maxH = Math.max(0, Number(imageH) || 0);
  return normalizeRoiRect(
    { x1: x1 * maxW, y1: y1 * maxH, x2: x2 * maxW, y2: y2 * maxH },
    maxW,
    maxH
  );
}

export function isInsideRoi(d, roi) {
  if (!roi) return true;
  const [cx, cy] = detectionCenter(d);
  return cx >= roi.x1 && cx <= roi.x2 && cy >= roi.y1 && cy <= roi.y2;
}

/** Explicit half-tablet status (manual override wins over auto-broken detection). */
export function isHalfDetection(d) {
  if (!d) return false;
  if (d.halfOverride === true) return true;
  if (d.halfOverride === false) return false;
  return Boolean(d.broken);
}

/** Toggle a single detection explicitly between whole (1.0) and half (0.5). */
export function toggleHalfDetection(raw, id) {
  return raw.map((d) => (d.id === id ? { ...d, halfOverride: !isHalfDetection(d), reviewed: true } : d));
}

export function isUncertainDetection(d, threshold = CONFIDENCE_DEFAULT) {
  if (!d || d.manual || d.removed || d.reviewed) return false;
  const ceiling = Math.min(0.82, Math.max(0.65, threshold + UNCERTAIN_SCORE_BAND));
  return d.score >= threshold && d.score < ceiling;
}

export function listUncertainDetections(visible, threshold = CONFIDENCE_DEFAULT) {
  if (!Array.isArray(visible)) return [];
  return visible
    .filter((d) => isUncertainDetection(d, threshold))
    .sort((a, b) => a.score - b.score);
}

/** Mark one uncertain detection (or all when id === null) as human-reviewed. */
export function confirmUncertainDetection(raw, id = null) {
  return raw.map((d) => (id === null || d.id === id ? { ...d, reviewed: true } : d));
}

/** Exact unrounded whole/half breakdown (never auto-rounding .5 totals). */
export function summarizeTabletCounts(visible) {
  if (!Array.isArray(visible)) return { count: 0, wholeCount: 0, halfCount: 0, tabletTotal: 0 };
  let halfCount = 0;
  for (const d of visible) {
    if (isHalfDetection(d)) halfCount += 1;
  }
  const count = visible.length;
  const wholeCount = count - halfCount;
  const tabletTotal = Number((wholeCount + halfCount * 0.5).toFixed(1));
  return { count, wholeCount, halfCount, tabletTotal };
}

export function formatTabletNumber(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Number.isInteger(v) ? String(v) : Number(v.toFixed(1)).toString();
}

/** Compute live target-count delta guidance (Exact / Add X / Remove X). */
export function computeTargetDelta(currentTotal, targetCount) {
  const t = Number(targetCount);
  if (!Number.isFinite(t) || t <= 0) return null;
  const target = Number(t.toFixed(1));
  const current = Number((Number(currentTotal) || 0).toFixed(1));
  const diff = Number((current - target).toFixed(1));
  if (Math.abs(diff) < 1e-6) {
    return {
      status: 'exact',
      delta: 0,
      current,
      target,
      shortLabel: 'Exact',
      label: `Exact (${formatTabletNumber(current)} / ${formatTabletNumber(target)})`
    };
  }
  if (diff < 0) {
    const need = formatTabletNumber(Math.abs(diff));
    return {
      status: 'under',
      delta: Math.abs(diff),
      current,
      target,
      shortLabel: `Add ${need}`,
      label: `Add ${need} (${formatTabletNumber(current)} / ${formatTabletNumber(target)})`
    };
  }
  const extra = formatTabletNumber(diff);
  return {
    status: 'over',
    delta: diff,
    current,
    target,
    shortLabel: `Remove ${extra}`,
    label: `Remove ${extra} (${formatTabletNumber(current)} / ${formatTabletNumber(target)})`
  };
}

/** Filter by confidence (manual boxes always pass) and optional ROI, drop removed, number row-major. */
export function visibleDetections(raw, threshold = CONFIDENCE_DEFAULT, roi = null) {
  const filtered = raw.filter((d) => !d.removed && (d.manual || d.score >= threshold) && isInsideRoi(d, roi));
  if (filtered.length < 2) return filtered.map((d, i) => ({ ...d, number: i + 1 }));
  const bandSize = Math.max(1, median(filtered.map(detectionHeight)) * 0.45);
  const ordered = filtered
    .map((d, index) => ({ d, index, band: Math.round(detectionCenter(d)[1] / bandSize) }))
    .sort((a, b) => {
      if (a.band !== b.band) return a.band - b.band;
      const [acx, acy] = detectionCenter(a.d);
      const [bcx, bcy] = detectionCenter(b.d);
      if (Math.abs(acx - bcx) > 1e-6) return acx - bcx;
      if (Math.abs(acy - bcy) > 1e-6) return acy - bcy;
      return a.index - b.index;
    })
    .map((entry) => entry.d);
  return ordered.map((d, i) => ({ ...d, number: i + 1 }));
}

export function countVisible(raw, threshold = CONFIDENCE_DEFAULT, roi = null) {
  return raw.reduce((n, d) => n + (!d.removed && (d.manual || d.score >= threshold) && isInsideRoi(d, roi) ? 1 : 0), 0);
}

/** Return the smallest visible box containing the point (or null). */
export function hitTest(visible, x, y) {
  let best = null;
  let bestArea = Infinity;
  for (const d of visible) {
    if (x >= d.x1 && x <= d.x2 && y >= d.y1 && y <= d.y2) {
      const area = detectionArea(d);
      if (area < bestArea) { best = d; bestArea = area; }
    }
  }
  return best;
}

export function removeDetection(raw, id) {
  return raw.map((d) => (d.id === id ? { ...d, removed: true } : d));
}

/** Shift a detection by (dx, dy) in native image coordinates, clamped inside image bounds. */
export function moveDetection(raw, id, dx, dy, imageW, imageH) {
  const shiftX = Number(dx) || 0;
  const shiftY = Number(dy) || 0;
  const maxW = Math.max(1, Number(imageW) || 1);
  const maxH = Math.max(1, Number(imageH) || 1);
  return raw.map((d) => {
    if (d.id !== id) return d;
    const w = Math.max(1, d.x2 - d.x1);
    const h = Math.max(1, d.y2 - d.y1);
    const nx1 = clamp(d.x1 + shiftX, 0, Math.max(0, maxW - w));
    const ny1 = clamp(d.y1 + shiftY, 0, Math.max(0, maxH - h));
    return {
      ...d,
      x1: nx1,
      y1: ny1,
      x2: nx1 + w,
      y2: ny1 + h,
      reviewed: true
    };
  });
}

export function defaultBoxSize(visible, imageW, imageH) {
  if (visible.length >= 3) {
    const w = median(visible.map(detectionWidth));
    const h = median(visible.map(detectionHeight));
    if (w > 0 && h > 0) return { w, h };
  }
  const base = Math.min(imageW, imageH) * 0.085;
  return { w: base, h: base };
}

export function addManualDetection(raw, x, y, imageW, imageH, threshold = CONFIDENCE_DEFAULT) {
  const visible = visibleDetections(raw, threshold);
  const { w, h } = defaultBoxSize(visible, imageW, imageH);
  const bw = clamp(w, 8, imageW * 0.5);
  const bh = clamp(h, 8, imageH * 0.5);
  const cx = clamp(x, bw / 2, imageW - bw / 2);
  const cy = clamp(y, bh / 2, imageH - bh / 2);
  const det = makeDetection(cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, {
    score: 1,
    manual: true
  });
  return [...raw, det];
}

/** Square crop around a box with padding, clamped to the native image. */
export function cropRectWithPadding(box, imageW, imageH, padding = 0.15) {
  const w = detectionWidth(box);
  const h = detectionHeight(box);
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  let side = Math.max(w, h) * (1 + padding * 2);
  side = Math.max(1, Math.min(side, imageW, imageH));
  const sw = Math.max(1, Math.round(side));
  const sh = sw;
  const sx = Math.round(clamp(cx - sw / 2, 0, Math.max(0, imageW - sw)));
  const sy = Math.round(clamp(cy - sh / 2, 0, Math.max(0, imageH - sh)));
  return { sx, sy, sw, sh };
}

/**
 * Robust mixed-pill / broken-tablet heuristic.
 * - Uses upper-mode (75th percentile) foreground `maskArea` when `trayMetrics` is
 *   provided so even 20–40% broken halves cannot hide via MAD inflation.
 * - Flags 2-class detector `d.broken === true` directly into `brokenIds`.
 */
export function computeOutliers(visible, colorSampler = null, trayMetrics = null) {
  const flagged = new Set();
  const brokenIds = new Set();
  for (const d of visible) {
    if (d.broken) {
      brokenIds.add(d.id);
      flagged.add(d.id);
    }
  }
  if (visible.length < 3) {
    return { flagged, brokenIds, areaThreshold: 0, colorThreshold: 0 };
  }

  let areaThreshold = 0;
  let usedMaskArea = false;
  if (trayMetrics && typeof trayMetrics.get === 'function') {
    const measured = [];
    for (const d of visible) {
      const m = trayMetrics.get(d.id);
      if (m && Number.isFinite(m.maskArea) && m.maskArea > 0 && (m.maskConfidence ?? 0) >= 0.22) {
        measured.push({ id: d.id, maskArea: m.maskArea });
      }
    }
    if (measured.length >= 3) {
      usedMaskArea = true;
      const sortedAreas = measured.map((x) => x.maskArea).sort((a, b) => a - b);
      const q75Idx = Math.min(sortedAreas.length - 1, Math.floor(sortedAreas.length * 0.75));
      const refArea = sortedAreas[q75Idx];
      // Also anchor to the 75th-percentile bounding-box diagonal so an intact
      // capsule whose foreground mask was clipped by neighbor masking is not
      // falsely flagged as broken.
      const sortedDiags = visible
        .map((d) => Math.hypot(detectionWidth(d), detectionHeight(d)))
        .sort((a, b) => a - b);
      const refDiag = sortedDiags[Math.min(sortedDiags.length - 1, Math.floor(sortedDiags.length * 0.75))];
      const byId = new Map(visible.map((d) => [d.id, d]));
      areaThreshold = refArea * 0.64;
      for (const x of measured) {
        const det = byId.get(x.id);
        const diag = det ? Math.hypot(detectionWidth(det), detectionHeight(det)) : 0;
        if (x.maskArea <= areaThreshold && diag <= refDiag * 0.86) {
          brokenIds.add(x.id);
          flagged.add(x.id);
        } else if (x.maskArea >= refArea * 1.55) {
          flagged.add(x.id);
        }
      }
    }
  }

  if (!usedMaskArea) {
    const logAreas = visible.map((d) => Math.log(Math.max(1, detectionArea(d))));
    const areaMed = median(logAreas);
    const areaMad = median(logAreas.map((v) => Math.abs(v - areaMed)));
    areaThreshold = Math.max(0.42, 3 * 1.4826 * areaMad);
    for (let i = 0; i < visible.length; i++) {
      if (Math.abs(logAreas[i] - areaMed) > areaThreshold) flagged.add(visible[i].id);
    }
  }

  let colorThreshold = 0;
  if (colorSampler) {
    const colors = visible.map((d) => colorSampler(d));
    const valid = [];
    for (let i = 0; i < visible.length; i++) {
      if (colors[i]) valid.push({ idx: i, id: visible[i].id, rgb: colors[i] });
    }
    if (valid.length >= 3) {
      const rgbDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      const med = [0, 1, 2].map((c) => median(valid.map((v) => v.rgb[c])));

      // Check whether the tray is bimodal/multi-modal (e.g., intentional 2-drug tray
      // with two well-populated pill groups) vs. a single dominant medication with a
      // stray foreign pill. Only split into 2 clusters when both clusters have >= 3 pills
      // (and >= 20% of the tray) and are genuinely distinct in RGB (>= 55).
      let clusters = [{ center: med, items: valid }];
      if (valid.length >= 8) {
        let seedA = valid[0].rgb;
        let maxD = -1;
        for (const v of valid) {
          const d = rgbDist(v.rgb, med);
          if (d > maxD) { maxD = d; seedA = v.rgb; }
        }
        let seedB = valid[0].rgb;
        let maxPair = -1;
        for (const v of valid) {
          const d = rgbDist(v.rgb, seedA);
          if (d > maxPair) { maxPair = d; seedB = v.rgb; }
        }
        if (maxPair >= 65) {
          let cA = seedA.slice();
          let cB = seedB.slice();
          let gA = [];
          let gB = [];
          for (let iter = 0; iter < 5; iter++) {
            gA = []; gB = [];
            for (const v of valid) {
              if (rgbDist(v.rgb, cA) <= rgbDist(v.rgb, cB)) gA.push(v);
              else gB.push(v);
            }
            if (!gA.length || !gB.length) break;
            cA = [0, 1, 2].map((c) => median(gA.map((v) => v.rgb[c])));
            cB = [0, 1, 2].map((c) => median(gB.map((v) => v.rgb[c])));
          }
          const minCluster = Math.max(3, Math.floor(valid.length * 0.2));
          if (gA.length >= minCluster && gB.length >= minCluster && rgbDist(cA, cB) >= 55) {
            clusters = [
              { center: cA, items: gA },
              { center: cB, items: gB }
            ];
          }
        }
      }

      for (const cl of clusters) {
        const dists = cl.items.map((v) => rgbDist(v.rgb, cl.center));
        const distMed = median(dists);
        const distMad = median(dists.map((v) => Math.abs(v - distMed)));
        const thr = Math.max(52, distMed + 3 * 1.4826 * distMad);
        if (thr > colorThreshold) colorThreshold = thr;
        for (let i = 0; i < cl.items.length; i++) {
          if (dists[i] > thr) flagged.add(cl.items[i].id);
        }
      }
    }
  }
  return { flagged, brokenIds, areaThreshold, colorThreshold };
}

/** Apply outlier flags to raw detections from the current visible set. */
export function applyOutlierFlags(raw, visible, colorSampler = null) {
  const { flagged } = computeOutliers(visible, colorSampler);
  return raw.map((d) => ({ ...d, outlier: flagged.has(d.id) }));
}

/**
 * Deterministic demo boxes for UI testing when no detector is loaded.
 * A handful score below the default threshold so the slider has a visible effect.
 */
export function demoDetections(width, height) {
  const W = Math.max(1, width);
  const H = Math.max(1, height);
  const targetCount = W > H ? 24 : 20;
  const cols = Math.max(3, Math.round(Math.sqrt(targetCount * (W / H))));
  const rows = Math.max(3, Math.ceil(targetCount / cols));
  const padX = W * 0.09;
  const padY = H * 0.09;
  const cellW = (W - padX * 2) / cols;
  const cellH = (H - padY * 2) / rows;
  const base = Math.min(cellW, cellH) * 0.62;

  // Small deterministic PRNG seeded from image dimensions.
  let seed = (W * 73856093) ^ (H * 19349663) ^ 0x9e3779b9;
  const rand = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return ((seed >>> 0) / 4294967296);
  };

  const dets = [];
  let created = 0;
  for (let r = 0; r < rows && created < targetCount; r++) {
    for (let c = 0; c < cols && created < targetCount; c++) {
      if (targetCount - created < (rows - r - 1) * cols && rand() < 0.35) continue;
      const cx = padX + (c + 0.5) * cellW + (rand() - 0.5) * cellW * 0.28;
      const cy = padY + (r + 0.5) * cellH + (rand() - 0.5) * cellH * 0.28;
      const aspect = 0.72 + rand() * 0.55;
      const scale = 0.88 + rand() * 0.24;
      const bw = base * aspect * scale;
      const bh = base * (1 / Math.sqrt(aspect)) * scale;
      let score = 0.56 + rand() * 0.38;
      if (created % 7 === 3) score = 0.3 + rand() * 0.13;
      dets.push(makeDetection(cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, {
        id: `demo_${created}`,
        score: Math.round(score * 1000) / 1000,
        manual: false
      }));
      created += 1;
    }
  }
  return dets;
}

/**
 * Suppress inner sub-part duplicate detections (e.g. a box tightly wrapping just
 * one color half of a two-tone capsule that is already boxed in full) AND
 * phantom straddle-bridge boxes lying across two already-boxed neighbors.
 * Touching parallel diagonal capsules are preserved because neither is contained
 * inside the other and their pairwise IoUs stay below straddle thresholds.
 */
export function suppressContainedSubDetections(
  detections,
  {
    containmentThreshold = 0.82,
    maxAreaRatio = 0.60,
    straddleUnionThreshold = 0.88,
    straddleTop1Iou = 0.45,
    straddleTop2Iou = 0.35,
    reverseMinScoreRatio = 0.75,
    reverseMaxOtherIou = 0.25
  } = {}
) {
  if (!Array.isArray(detections) || detections.length < 2) return detections;
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept = [];
  const GRID = 8;
  for (const cand of sorted) {
    const areaB = detectionArea(cand);
    if (areaB <= 0) continue;
    let suppressed = false;
    let top1Iou = 0;
    let top2Iou = 0;
    let centerInCore = false;
    const bcx = (cand.x1 + cand.x2) / 2;
    const bcy = (cand.y1 + cand.y2) / 2;

    for (const parent of kept) {
      const areaA = detectionArea(parent);
      const ix1 = Math.max(parent.x1, cand.x1);
      const iy1 = Math.max(parent.y1, cand.y1);
      const ix2 = Math.min(parent.x2, cand.x2);
      const iy2 = Math.min(parent.y2, cand.y2);
      const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
      if (inter <= 0) continue;

      if (areaB <= areaA * maxAreaRatio && inter / areaB >= containmentThreshold) {
        suppressed = true;
        break;
      }

      const union = areaA + areaB - inter;
      const boxIou = union > 0 ? inter / union : 0;
      if (boxIou > top1Iou) {
        top2Iou = top1Iou;
        top1Iou = boxIou;
      } else if (boxIou > top2Iou) {
        top2Iou = boxIou;
      }

      const pw = parent.x2 - parent.x1;
      const ph = parent.y2 - parent.y1;
      if (
        bcx >= parent.x1 + 0.15 * pw &&
        bcx <= parent.x2 - 0.15 * pw &&
        bcy >= parent.y1 + 0.15 * ph &&
        bcy <= parent.y2 - 0.15 * ph
      ) {
        centerInCore = true;
      }
    }

    if (!suppressed && top1Iou >= straddleTop1Iou && (centerInCore || top2Iou >= straddleTop2Iou)) {
      // Check analytical 8x8 sample-grid union coverage by already-kept boxes (zero allocations).
      const bw = cand.x2 - cand.x1;
      const bh = cand.y2 - cand.y1;
      let covered = 0;
      const totalPts = GRID * GRID;
      for (let gy = 0; gy < GRID; gy++) {
        const py = cand.y1 + ((gy + 0.5) / GRID) * bh;
        for (let gx = 0; gx < GRID; gx++) {
          const px = cand.x1 + ((gx + 0.5) / GRID) * bw;
          for (let k = 0; k < kept.length; k++) {
            const p = kept[k];
            if (px >= p.x1 && px <= p.x2 && py >= p.y1 && py <= p.y2) {
              covered += 1;
              break;
            }
          }
        }
      }
      if (covered / totalPts >= straddleUnionThreshold) {
        suppressed = true;
      }
    }

    if (!suppressed) {
      // Safe reverse-containment for two-tone capsules where a single inner half-box
      // scored slightly higher than the enclosing full-capsule box. Never remove kept
      // boxes if >= 2 are contained (that indicates a phantom straddle box).
      const containedIndices = [];
      let otherOverlap = false;
      for (let k = 0; k < kept.length; k++) {
        const existing = kept[k];
        const areaK = detectionArea(existing);
        const ix1 = Math.max(existing.x1, cand.x1);
        const iy1 = Math.max(existing.y1, cand.y1);
        const ix2 = Math.min(existing.x2, cand.x2);
        const iy2 = Math.min(existing.y2, cand.y2);
        const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
        if (inter <= 0) continue;
        if (areaK <= areaB * maxAreaRatio && inter / areaK >= containmentThreshold) {
          containedIndices.push(k);
        } else {
          const union = areaK + areaB - inter;
          const boxIou = union > 0 ? inter / union : 0;
          if (boxIou >= reverseMaxOtherIou) otherOverlap = true;
        }
      }
      if (containedIndices.length >= 2) {
        // Phantom box wrapping two or more distinct pills.
        suppressed = true;
      } else if (
        containedIndices.length === 1 &&
        !otherOverlap &&
        cand.score >= kept[containedIndices[0]].score * reverseMinScoreRatio
      ) {
        kept.splice(containedIndices[0], 1);
      }
      if (!suppressed) kept.push(cand);
    }
  }
  return kept;
}

/**
 * Compute high-resolution ROI zoom windows around compact spatial clusters of
 * Pass-1 detections on larger photos (e.g. dual-pile zoomed-out shots).
 */
export function computeClusterRoiWindows(
  detections,
  imageW,
  imageH,
  inputSize,
  { minGain = 1.40, maxClusters = 3, minClusterSize = 3 } = {}
) {
  if (!Array.isArray(detections) || !imageW || !imageH || !inputSize) return [];
  if (Math.max(imageW, imageH) <= inputSize * 1.25) return [];

  const seeds = detections.filter((d) => d && !d.removed && d.score >= 0.20);
  if (seeds.length < minClusterSize) return [];

  const fullScale = Math.min(inputSize / imageW, inputSize / imageH);
  const diags = seeds.map((d) => Math.hypot(detectionWidth(d), detectionHeight(d)));
  const medDiag = median(diags);
  if (!(medDiag > 0)) return [];

  const linkDist = medDiag * 1.85;
  const edgeDist = (a, b) => {
    const dx = Math.max(0, a.x1 - b.x2, b.x1 - a.x2);
    const dy = Math.max(0, a.y1 - b.y2, b.y1 - a.y2);
    return Math.hypot(dx, dy);
  };

  // Connected-component clustering by edge-to-edge distance.
  const visited = new Uint8Array(seeds.length);
  let clusters = [];
  for (let i = 0; i < seeds.length; i++) {
    if (visited[i]) continue;
    const queue = [i];
    visited[i] = 1;
    const members = [];
    while (queue.length) {
      const cur = queue.pop();
      members.push(seeds[cur]);
      for (let j = 0; j < seeds.length; j++) {
        if (!visited[j] && edgeDist(seeds[cur], seeds[j]) <= linkDist) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const m of members) {
      if (m.x1 < minX) minX = m.x1;
      if (m.y1 < minY) minY = m.y1;
      if (m.x2 > maxX) maxX = m.x2;
      if (m.y2 > maxY) maxY = m.y2;
    }
    clusters.push({ minX, minY, maxX, maxY, count: members.length });
  }

  // Merge any clusters whose unpadded bounding boxes overlap noticeably.
  let mergedAny = true;
  while (mergedAny) {
    mergedAny = false;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        const boxA = { x1: a.minX, y1: a.minY, x2: a.maxX, y2: a.maxY };
        const boxB = { x1: b.minX, y1: b.minY, x2: b.maxX, y2: b.maxY };
        if (iou(boxA, boxB) > 0.25) {
          a.minX = Math.min(a.minX, b.minX);
          a.minY = Math.min(a.minY, b.minY);
          a.maxX = Math.max(a.maxX, b.maxX);
          a.maxY = Math.max(a.maxY, b.maxY);
          a.count += b.count;
          clusters.splice(j, 1);
          mergedAny = true;
          break;
        }
      }
      if (mergedAny) break;
    }
  }

  clusters = clusters
    .filter((c) => c.count >= minClusterSize)
    .sort((a, b) => b.count - a.count)
    .slice(0, maxClusters);

  const windows = [];
  const innerMargin = medDiag * 0.45;
  for (const c of clusters) {
    const cw = c.maxX - c.minX;
    const ch = c.maxY - c.minY;
    const pad = Math.max(medDiag * 1.15, Math.max(cw, ch) * 0.14);
    const rx1 = Math.max(0, Math.floor(c.minX - pad));
    const ry1 = Math.max(0, Math.floor(c.minY - pad));
    const rx2 = Math.min(imageW, Math.ceil(c.maxX + pad));
    const ry2 = Math.min(imageH, Math.ceil(c.maxY + pad));
    const rw = rx2 - rx1;
    const rh = ry2 - ry1;
    if (rw < 32 || rh < 32) continue;

    const roiScale = Math.min(inputSize / rw, inputSize / rh);
    if (roiScale / fullScale < minGain) continue;

    const inner = {
      x1: rx1 === 0 ? 0 : rx1 + innerMargin,
      y1: ry1 === 0 ? 0 : ry1 + innerMargin,
      x2: rx2 >= imageW ? imageW : rx2 - innerMargin,
      y2: ry2 >= imageH ? imageH : ry2 - innerMargin
    };
    windows.push({ rx1, ry1, rx2, ry2, rw, rh, inner, count: c.count, zoomFactor: Number((roiScale / fullScale).toFixed(2)) });
  }
  return windows;
}

/**
 * Decide whether a photo merits adaptive 2x2 overlapping tile inference
 * (100-500+ pills or tiny pills relative to frame dimensions) reusing the
 * single unified detector model.
 */
export function shouldUseHighDensityTiling(
  detections,
  imageW,
  imageH,
  { minDenseCount = 60, tinyRatioThreshold = 0.035, minTinySeeds = 18 } = {}
) {
  if (!Array.isArray(detections) || !imageW || !imageH) return false;
  const seeds = detections.filter((d) => d && !d.removed && d.score >= 0.20);
  if (seeds.length < minTinySeeds) return false;
  if (seeds.length >= minDenseCount) return true;
  const medSpan = median(seeds.map((d) => Math.max(detectionWidth(d), detectionHeight(d))));
  return medSpan > 0 && (medSpan / Math.max(imageW, imageH)) < tinyRatioThreshold;
}

/** Compute overlapping grid tile windows covering the entire image. */
export function computeOverlappingTileWindows(
  imageW,
  imageH,
  { grid = 2, overlapRatio = 0.18 } = {}
) {
  if (!imageW || !imageH || imageW < 64 || imageH < 64) return [];
  const g = Math.max(2, Math.floor(grid));
  const cellW = imageW / g;
  const cellH = imageH / g;
  const ovX = Math.round(cellW * overlapRatio);
  const ovY = Math.round(cellH * overlapRatio);
  const tiles = [];
  for (let gy = 0; gy < g; gy++) {
    for (let gx = 0; gx < g; gx++) {
      const tx1 = Math.max(0, Math.floor(gx * cellW - (gx > 0 ? ovX : 0)));
      const ty1 = Math.max(0, Math.floor(gy * cellH - (gy > 0 ? ovY : 0)));
      const tx2 = Math.min(imageW, Math.ceil((gx + 1) * cellW + (gx < g - 1 ? ovX : 0)));
      const ty2 = Math.min(imageH, Math.ceil((gy + 1) * cellH + (gy < g - 1 ? ovY : 0)));
      tiles.push({ gx, gy, tx1, ty1, tx2, ty2, tw: tx2 - tx1, th: ty2 - ty1 });
    }
  }
  return tiles;
}

/**
 * Merge overlapping tile detections with Pass-1 detections. Drops boxes clipped
 * against internal tile seams so neighboring tiles provide the uncut pill box.
 */
export function mergeTiledDetections(
  pass1Detections,
  tileBatches,
  imageW,
  imageH,
  { iouThreshold = 0.58, maxDetections = 1000, edgeMargin = null } = {}
) {
  const combined = [];
  for (const batch of tileBatches || []) {
    const tile = batch?.tile;
    const dets = batch?.detections || [];
    if (!tile) continue;
    const margin = Number.isFinite(edgeMargin)
      ? edgeMargin
      : Math.max(4, Math.round(Math.min(tile.tw, tile.th) * 0.006));
    for (const d of dets) {
      if (!d || d.removed) continue;
      const clippedLeft = tile.tx1 > 0 && d.x1 <= tile.tx1 + margin;
      const clippedRight = tile.tx2 < imageW && d.x2 >= tile.tx2 - margin;
      const clippedTop = tile.ty1 > 0 && d.y1 <= tile.ty1 + margin;
      const clippedBottom = tile.ty2 < imageH && d.y2 >= tile.ty2 - margin;
      if (clippedLeft || clippedRight || clippedTop || clippedBottom) continue;
      combined.push(d);
    }
  }
  for (const d of pass1Detections || []) {
    if (!d || d.removed) continue;
    combined.push({ ...d, score: Number((d.score * 0.96).toFixed(4)) });
  }
  return suppressContainedSubDetections(nms(combined, iouThreshold, maxDetections));
}

/** Flexible YOLO output decoder. Supports [1,N,6] end-to-end NMS and raw [1,4+nc,N] output. */
export function decodeYoloOutput(data, dims, opts = {}) {
  const {
    scale = 1,
    padX = 0,
    padY = 0,
    confThreshold = CONFIDENCE_DEFAULT,
    iouThreshold = 0.45,
    maxDetections = 1000,
    classCount = 1
  } = opts;

  const shape = Array.from(dims || []);
  let rows = [];
  const isEndToEnd = shape.length === 3 && shape[2] === 6;
  const isRaw = shape.length === 3 && shape[2] !== 6 && shape[1] === 4 + classCount;

  const mapBox = (x1, y1, x2, y2, score, classId = 0) => {
    const a = (Math.min(x1, x2) - padX) / scale;
    const b = (Math.min(y1, y2) - padY) / scale;
    const c = (Math.max(x1, x2) - padX) / scale;
    const d = (Math.max(y1, y2) - padY) / scale;
    return makeDetection(a, b, c, d, { score, broken: Math.round(classId) === 1 });
  };

  if (isEndToEnd) {
    const n = shape[1];
    for (let i = 0; i < n; i++) {
      const off = i * 6;
      const score = Number(data[off + 4]);
      if (!Number.isFinite(score) || score < confThreshold) continue;
      const classId = Number(data[off + 5]) || 0;
      const det = mapBox(data[off], data[off + 1], data[off + 2], data[off + 3], Number(score), classId);
      if (detectionArea(det) > 0) rows.push(det);
      if (rows.length >= maxDetections) break;
    }
    return suppressContainedSubDetections(rows);
  }

  if (isRaw) {
    const numAnchors = shape[2];
    const numClasses = shape[1] - 4;
    const candidates = [];
    for (let i = 0; i < numAnchors; i++) {
      let bestScore = 0;
      let bestClass = 0;
      for (let c = 0; c < numClasses; c++) {
        const s = Number(data[(4 + c) * numAnchors + i]);
        if (s > bestScore) { bestScore = s; bestClass = c; }
      }
      if (!Number.isFinite(bestScore) || bestScore < confThreshold) continue;
      const cx = Number(data[i]);
      const cy = Number(data[numAnchors + i]);
      const w = Number(data[2 * numAnchors + i]);
      const h = Number(data[3 * numAnchors + i]);
      const det = mapBox(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, bestScore, bestClass);
      if (detectionArea(det) > 0) candidates.push(det);
    }
    return suppressContainedSubDetections(nms(candidates, iouThreshold, maxDetections));
  }

  // Unknown layout: try to interpret as [1, N, 6] flattened.
  if (shape.length === 3 && shape[2] >= 6) {
    const n = shape[1];
    const stride = shape[2];
    for (let i = 0; i < n; i++) {
      const off = i * stride;
      const score = Number(data[off + 4]);
      if (!Number.isFinite(score) || score < confThreshold) continue;
      const det = mapBox(data[off], data[off + 1], data[off + 2], data[off + 3], score);
      if (detectionArea(det) > 0) rows.push(det);
      if (rows.length >= maxDetections) break;
    }
  }
  return rows;
}

export function iou(a, b) {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = detectionArea(a) + detectionArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

export function nms(dets, iouThreshold = 0.45, maxDetections = 1000) {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const cand of sorted) {
    let suppressed = false;
    for (const k of kept) {
      if (iou(cand, k) > iouThreshold) { suppressed = true; break; }
    }
    if (!suppressed) {
      kept.push(cand);
      if (kept.length >= maxDetections) break;
    }
  }
  return kept;
}

/** Spec-shaped arrays: [x1, y1, x2, y2, score, manual]. */
export function toSpecDetections(visible) {
  return visible.map((d) => [
    Math.round(d.x1), Math.round(d.y1), Math.round(d.x2), Math.round(d.y2),
    Number(d.score.toFixed(4)), d.manual ? 1 : 0
  ]);
}

export function fromSpecDetections(arrays, opts = {}) {
  if (!Array.isArray(arrays)) return [];
  return arrays
    .filter((a) => Array.isArray(a) && a.length >= 5 && a.slice(0, 5).every((v) => Number.isFinite(Number(v))))
    .map((a) => makeDetection(Number(a[0]), Number(a[1]), Number(a[2]), Number(a[3]), {
      score: Number(a[4]),
      manual: Boolean(a[5]),
      removed: Boolean(opts.includeRemoved && a[6]),
      id: a[7] || undefined,
      outlier: Boolean(a[8])
    }));
}

/** Full raw serialisation (keeps filtered-out, removed, outlier, broken, halfOverride & reviewed flags). */
export function serializeRawDetections(raw) {
  return raw.map((d) => [
    Math.round(d.x1), Math.round(d.y1), Math.round(d.x2), Math.round(d.y2),
    Number(d.score.toFixed(4)), d.manual ? 1 : 0, d.removed ? 1 : 0, d.id, d.outlier ? 1 : 0, d.broken ? 1 : 0,
    d.halfOverride === true ? 1 : d.halfOverride === false ? 0 : -1,
    d.reviewed ? 1 : 0
  ]);
}

export function deserializeRawDetections(arrays, opts = {}) {
  if (!Array.isArray(arrays)) return [];
  return arrays
    .filter((a) => Array.isArray(a) && a.length >= 5 && a.slice(0, 5).every((v) => Number.isFinite(Number(v))))
    .map((a, idx) => makeDetection(Number(a[0]), Number(a[1]), Number(a[2]), Number(a[3]), {
      score: Number(a[4]),
      manual: Boolean(a[5]),
      removed: Boolean(a[6]),
      id: typeof a[7] === 'string' && a[7] ? a[7] : `${opts.prefix || 'det'}_${idx}`,
      outlier: Boolean(a[8]),
      broken: Boolean(a[9]),
      halfOverride: a[10] === 1 ? true : a[10] === 0 ? false : null,
      reviewed: Boolean(a[11])
    }));
}
