/**
 * Pure-JS contrast-enhanced imprint relief filter, lightweight procedural
 * template imprint reader, and front/back face clustering for tray consensus.
 * 100% offline, zero external dependencies, zero extra binary model weight.
 */
import { createCanvas, releaseCanvas } from './canvas-helper.js';

// Compact 5x7 bitmap glyphs scaled to 7x9 templates for on-device imprint OCR.
const GLYPH_5X7 = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111']
};

const TW = 7;
const TH = 9;
const TEMPLATES = Object.entries(GLYPH_5X7).map(([char, rows]) => {
  const grid = new Float32Array(TW * TH);
  for (let y = 0; y < TH; y++) {
    const sy = Math.min(6, Math.floor((y * 7) / TH));
    for (let x = 0; x < TW; x++) {
      const sx = Math.min(4, Math.floor((x * 5) / TW));
      grid[y * TW + x] = rows[sy][sx] === '1' ? 1 : 0;
    }
  }
  return { char, grid };
});

function boxBlurGray(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const win = radius * 2 + 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) {
      sum += src[row + Math.max(0, Math.min(w - 1, x))];
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / win;
      const outX = Math.max(0, Math.min(w - 1, x - radius));
      const inX = Math.max(0, Math.min(w - 1, x + radius + 1));
      sum += src[row + inX] - src[row + outX];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) {
      sum += tmp[Math.max(0, Math.min(h - 1, y)) * w + x];
    }
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / win;
      const outY = Math.max(0, Math.min(h - 1, y - radius));
      const inY = Math.max(0, Math.min(h - 1, y + radius + 1));
      sum += tmp[inY * w + x] - tmp[outY * w + x];
    }
  }
  return dst;
}

/**
 * Difference-of-Gaussians contrast relief filter isolating debossed/printed
 * imprint strokes while removing smooth 3D lighting curvature across the pill.
 */
export function enhanceImprintReliefRgba(rgba, width, height) {
  const total = width * height;
  if (!rgba || width < 16 || height < 16) {
    return {
      rgba: new Uint8ClampedArray(total * 4),
      reliefEnergy: 0,
      darkMask: new Uint8Array(total),
      lightMask: new Uint8Array(total)
    };
  }
  const gray = new Float32Array(total);
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }
  const blurS = boxBlurGray(gray, width, height, 1);
  const blurL = boxBlurGray(gray, width, height, 5);
  const dog = new Float32Array(total);

  const cx = width / 2;
  const cy = height / 2;
  const rx = width * 0.39;
  const ry = height * 0.39;
  let absSum = 0;
  let absSq = 0;
  let coreCount = 0;

  for (let y = 0; y < height; y++) {
    const dy = (y - cy) / ry;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const d = blurS[i] - blurL[i];
      dog[i] = d;
      const dx = (x - cx) / rx;
      if (dx * dx + dy * dy <= 1.0) {
        const ad = Math.abs(d);
        absSum += ad;
        absSq += ad * ad;
        coreCount += 1;
      }
    }
  }

  const meanAbs = coreCount ? absSum / coreCount : 0;
  const stdDog = coreCount ? Math.sqrt(Math.max(1e-6, absSq / coreCount)) : 1;
  const gain = Math.min(18, Math.max(4.5, 58 / stdDog));
  const thresh = Math.max(4.5, stdDog * 1.45);

  const out = new Uint8ClampedArray(total * 4);
  const darkMask = new Uint8Array(total);
  const lightMask = new Uint8Array(total);

  for (let y = 0; y < height; y++) {
    const dy = (y - cy) / ry;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const p = i * 4;
      const dx = (x - cx) / rx;
      const inCore = dx * dx + dy * dy <= 1.0;
      const val = Math.max(0, Math.min(255, Math.round(128 + dog[i] * gain)));
      out[p] = val;
      out[p + 1] = val;
      out[p + 2] = val;
      out[p + 3] = 255;
      if (inCore) {
        if (dog[i] <= -thresh) darkMask[i] = 1;
        else if (dog[i] >= thresh) lightMask[i] = 1;
      }
    }
  }

  return {
    rgba: out,
    reliefEnergy: Number(meanAbs.toFixed(2)),
    darkMask,
    lightMask
  };
}

export function createEnhancedReliefCanvas(sourceCanvas) {
  const S = 224;
  const c = createCanvas(S, S);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { canvas: c, reliefEnergy: 0 };
  ctx.drawImage(sourceCanvas, 0, 0, S, S);
  const srcImg = ctx.getImageData(0, 0, S, S);
  const enhanced = enhanceImprintReliefRgba(srcImg.data, S, S);
  const outImg = ctx.createImageData(S, S);
  outImg.data.set(enhanced.rgba);
  ctx.putImageData(outImg, 0, 0);
  return { canvas: c, reliefEnergy: enhanced.reliefEnergy };
}

function extractGlyphBoxes(mask, w, h) {
  const visited = new Uint8Array(w * h);
  const boxes = [];
  const stack = [];
  const minW = Math.max(3, Math.round(w * 0.02));
  const maxW = Math.round(w * 0.24);
  const minH = Math.max(6, Math.round(h * 0.04));
  const maxH = Math.round(h * 0.30);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!mask[idx] || visited[idx]) continue;
      visited[idx] = 1;
      stack.push(idx);
      let x1 = x; let y1 = y; let x2 = x; let y2 = y; let area = 0;
      while (stack.length) {
        const cur = stack.pop();
        const cx = cur % w;
        const cy = (cur - cx) / w;
        area += 1;
        if (cx < x1) x1 = cx;
        if (cx > x2) x2 = cx;
        if (cy < y1) y1 = cy;
        if (cy > y2) y2 = cy;
        if (cx > 0 && mask[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; stack.push(cur - 1); }
        if (cx + 1 < w && mask[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; stack.push(cur + 1); }
        if (cy > 0 && mask[cur - w] && !visited[cur - w]) { visited[cur - w] = 1; stack.push(cur - w); }
        if (cy + 1 < h && mask[cur + w] && !visited[cur + w]) { visited[cur + w] = 1; stack.push(cur + w); }
      }
      const bw = x2 - x1 + 1;
      const bh = y2 - y1 + 1;
      const aspect = bw / Math.max(1, bh);
      const fill = area / Math.max(1, bw * bh);
      if (bw >= minW && bw <= maxW && bh >= minH && bh <= maxH && aspect >= 0.16 && aspect <= 1.45 && fill >= 0.14 && fill <= 0.85) {
        boxes.push({ x1, y1, x2, y2, bw, bh, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 });
      }
    }
  }
  return boxes;
}

function matchGlyphTemplate(mask, imgW, box) {
  const grid = new Float32Array(TW * TH);
  for (let ty = 0; ty < TH; ty++) {
    const sy0 = box.y1 + Math.floor((ty * box.bh) / TH);
    const sy1 = Math.max(sy0 + 1, box.y1 + Math.floor(((ty + 1) * box.bh) / TH));
    for (let tx = 0; tx < TW; tx++) {
      const sx0 = box.x1 + Math.floor((tx * box.bw) / TW);
      const sx1 = Math.max(sx0 + 1, box.x1 + Math.floor(((tx + 1) * box.bw) / TW));
      let on = 0; let cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          cnt += 1;
          if (mask[sy * imgW + sx]) on += 1;
        }
      }
      grid[ty * TW + tx] = cnt > 0 ? on / cnt : 0;
    }
  }

  let bestChar = '';
  let bestScore = -1;
  for (const tpl of TEMPLATES) {
    let inter = 0;
    let union = 0;
    for (let i = 0; i < grid.length; i++) {
      const a = grid[i];
      const b = tpl.grid[i];
      inter += Math.min(a, b);
      union += Math.max(a, b);
    }
    const iou = union > 0 ? inter / union : 0;
    if (iou > bestScore) {
      bestScore = iou;
      bestChar = tpl.char;
    }
  }
  return { char: bestChar, score: bestScore };
}

function decodeMaskLines(mask, w, h) {
  const boxes = extractGlyphBoxes(mask, w, h);
  if (boxes.length < 2 || boxes.length > 24) return { tokens: [], score: 0 };

  // Group into horizontal collinear lines.
  const sortedY = [...boxes].sort((a, b) => a.cy - b.cy);
  const lines = [];
  for (const box of sortedY) {
    const line = lines.find((ln) => Math.abs(ln.meanY - box.cy) <= Math.max(ln.meanH, box.bh) * 0.55);
    if (line) {
      line.items.push(box);
      line.meanY = line.items.reduce((s, b) => s + b.cy, 0) / line.items.length;
      line.meanH = line.items.reduce((s, b) => s + b.bh, 0) / line.items.length;
    } else {
      lines.push({ meanY: box.cy, meanH: box.bh, items: [box] });
    }
  }

  const tokens = [];
  let scoreSum = 0;
  let charCount = 0;
  for (const line of lines.slice(0, 2)) {
    const ordered = line.items.sort((a, b) => a.x1 - b.x1);
    if (ordered.length < 2 || ordered.length > 10) continue;
    let token = '';
    let lineScore = 0;
    for (const box of ordered) {
      const m = matchGlyphTemplate(mask, w, box);
      if (m.score >= 0.44) {
        token += m.char;
        lineScore += m.score;
      }
    }
    if (token.length >= 2) {
      const avg = lineScore / token.length;
      if (avg >= 0.56) {
        tokens.push(token);
        scoreSum += lineScore;
        charCount += token.length;
      }
    }
  }
  return { tokens, score: charCount ? scoreSum / charCount : 0 };
}

function rotateMask90(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      out[x * h + (h - 1 - y)] = mask[row + x];
    }
  }
  return { mask: out, w: h, h: w };
}

function decodeMultiAngle(mask, width, height) {
  let best = decodeMaskLines(mask, width, height);
  let cur = { mask, w: width, h: height };
  for (let r = 1; r < 4; r++) {
    cur = rotateMask90(cur.mask, cur.w, cur.h);
    const cand = decodeMaskLines(cur.mask, cur.w, cur.h);
    if (cand.score > best.score || (cand.score === best.score && cand.tokens.length > best.tokens.length)) {
      best = cand;
    }
  }
  return best;
}

/**
 * Lightweight on-device imprint reader running on a cropped pill RGBA image.
 * Checks both dark-on-light (printed ink) and light-on-dark (debossed highlight)
 * polarities across 0°/90°/180°/270° orientations.
 */
export function recognizeImprintFromRgba(rgba, width, height) {
  const relief = enhanceImprintReliefRgba(rgba, width, height);
  const dark = decodeMultiAngle(relief.darkMask, width, height);
  const light = decodeMultiAngle(relief.lightMask, width, height);
  const best = (dark.score > light.score || (dark.score === light.score && dark.tokens.length >= light.tokens.length))
    ? dark
    : light;
  const uniqueTokens = [...new Set(best.tokens)];
  return {
    tokens: uniqueTokens,
    text: uniqueTokens.join(' '),
    confidence: Number(best.score.toFixed(3)),
    reliefEnergy: relief.reliefEnergy
  };
}

export function recognizeImprintFromCanvas(sourceCanvas) {
  let work = null;
  try {
    const S = 224;
    work = createCanvas(S, S);
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { tokens: [], text: '', confidence: 0, reliefEnergy: 0 };
    ctx.drawImage(sourceCanvas, 0, 0, S, S);
    const img = ctx.getImageData(0, 0, S, S);
    return recognizeImprintFromRgba(img.data, S, S);
  } catch (_) {
    return { tokens: [], text: '', confidence: 0, reliefEnergy: 0 };
  } finally {
    releaseCanvas(work);
  }
}

function vecCosine(a, b) {
  if (!a || !b || !a.length || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na * nb);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Cluster intact tray pill candidates into Front vs Back faces so Compare-Tray
 * pools one representative crop per visible face for dual-side consensus.
 */
export function clusterFrontBackPills(candidates = []) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (list.length <= 2) {
    return {
      representatives: list,
      faceCount: list.length >= 2 ? 2 : list.length,
      clusterSizes: list.length >= 2 ? [1, 1] : [list.length]
    };
  }

  const pairDist = (a, b) => {
    const cosDist = (a.embedding && b.embedding) ? Math.max(0, 1 - vecCosine(a.embedding, b.embedding)) : 0;
    const scorePenalty = Boolean(a.features?.hasScoreLine) !== Boolean(b.features?.hasScoreLine) ? 0.25 : 0;
    const reliefDiff = Math.min(0.25, Math.abs((Number(a.reliefEnergy) || 0) - (Number(b.reliefEnergy) || 0)) / 30);
    return cosDist + scorePenalty + reliefDiff;
  };

  let seedA = 0;
  let seedB = 1;
  let maxDist = -1;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const d = pairDist(list[i], list[j]);
      if (d > maxDist) {
        maxDist = d;
        seedA = i;
        seedB = j;
      }
    }
  }

  if (maxDist < 0.10) {
    return {
      representatives: list.slice(0, 3),
      faceCount: 1,
      clusterSizes: [list.length]
    };
  }

  const groupA = [];
  const groupB = [];
  for (let i = 0; i < list.length; i++) {
    const da = pairDist(list[i], list[seedA]);
    const db = pairDist(list[i], list[seedB]);
    if (da <= db) groupA.push(list[i]);
    else groupB.push(list[i]);
  }

  const sortBest = (arr) => [...arr].sort((a, b) => (Number(b.qualityScore) || 0) - (Number(a.qualityScore) || 0));
  const bestA = sortBest(groupA);
  const bestB = sortBest(groupB);
  const representatives = [bestA[0], bestB[0]].filter(Boolean);
  const leftover = [...bestA.slice(1), ...bestB.slice(1)].sort((a, b) => (Number(b.qualityScore) || 0) - (Number(a.qualityScore) || 0));
  if (leftover.length && representatives.length < 3) representatives.push(leftover[0]);

  return {
    representatives,
    faceCount: 2,
    clusterSizes: [groupA.length, groupB.length]
  };
}
