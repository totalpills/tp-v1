/**
 * Offline culinary bean & fun-item matcher.
 * Runs 100% locally using CIE-LAB color, aspect ratio, mottling, eye-spot,
 * crease, and gloss signals from the pill crop (no extra model download).
 */
import { applyWhiteBalanceRgb } from './pill-features.js';

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function rgbToLab(r, g, b) {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl;
  const z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export const BEAN_CATALOG = Object.freeze([
  {
    id: 'black-bean',
    name: 'Black Bean',
    aliases: 'Black Turtle Bean',
    category: 'Legume',
    lab: [18, 1, 1],
    labTolerance: 22,
    aspectRange: [1.3, 1.9],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#232328',
    note: 'Small, glossy oval bean with a mild, earthy flavor.'
  },
  {
    id: 'dark-red-kidney',
    name: 'Dark Red Kidney Bean',
    aliases: 'Chili Bean',
    category: 'Legume',
    lab: [26, 20, 11],
    labTolerance: 22,
    aspectRange: [1.55, 2.35],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#5e2324',
    note: 'Deep mahogany, kidney-shaped bean that holds its shape in chili.'
  },
  {
    id: 'light-red-kidney',
    name: 'Light Red Kidney Bean',
    aliases: 'Red Kidney Bean',
    category: 'Legume',
    lab: [42, 26, 17],
    labTolerance: 22,
    aspectRange: [1.55, 2.35],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#94433f',
    note: 'Bright reddish-pink kidney shape often used in salads and soups.'
  },
  {
    id: 'pinto-bean',
    name: 'Pinto Bean',
    aliases: 'Speckled Bean',
    category: 'Legume',
    lab: [58, 12, 20],
    labTolerance: 24,
    aspectRange: [1.3, 1.9],
    mottled: true,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#b88b68',
    note: 'Beige bean mottled with reddish-brown speckles; classic for refried beans.'
  },
  {
    id: 'cranberry-bean',
    name: 'Cranberry Bean',
    aliases: 'Borlotti / Roman Bean',
    category: 'Legume',
    lab: [66, 18, 14],
    labTolerance: 24,
    aspectRange: [1.25, 1.85],
    mottled: true,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#c98e82',
    note: 'Creamy base streaked with rosy-pink splashes and a nutty taste.'
  },
  {
    id: 'cannellini-bean',
    name: 'Cannellini Bean',
    aliases: 'White Kidney Bean',
    category: 'Legume',
    lab: [86, 2, 10],
    labTolerance: 18,
    aspectRange: [1.55, 2.35],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#eee8d8',
    note: 'Large, elongated ivory bean with a fluffy, velvety interior.'
  },
  {
    id: 'great-northern',
    name: 'Great Northern Bean',
    aliases: 'White Bean',
    category: 'Legume',
    lab: [84, 1, 9],
    labTolerance: 18,
    aspectRange: [1.3, 1.75],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#ebe6da',
    note: 'Medium white bean with a slightly flattened oval profile.'
  },
  {
    id: 'navy-bean',
    name: 'Navy Bean',
    aliases: 'Haricot / Boston Bean',
    category: 'Legume',
    lab: [87, 1, 11],
    labTolerance: 18,
    aspectRange: [1.15, 1.55],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#f0ead8',
    note: 'Small, plump white oval bean famous for baked beans and soups.'
  },
  {
    id: 'chickpea',
    name: 'Chickpea',
    aliases: 'Garbanzo Bean',
    category: 'Legume',
    lab: [74, 6, 26],
    labTolerance: 22,
    aspectRange: [1.0, 1.32],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#d6b783',
    note: 'Rounded golden-beige legume with a slight beak; staple for hummus.'
  },
  {
    id: 'black-eyed-pea',
    name: 'Black-Eyed Pea',
    aliases: 'Cowpea',
    category: 'Legume',
    lab: [79, 3, 16],
    labTolerance: 22,
    aspectRange: [1.2, 1.65],
    mottled: false,
    hasEye: true,
    hasCrease: false,
    glossy: false,
    swatch: '#e0d3b6',
    note: 'Pale cream bean featuring a distinctive dark eye spot.'
  },
  {
    id: 'lima-bean',
    name: 'Lima Bean',
    aliases: 'Butter Bean',
    category: 'Legume',
    lab: [80, -3, 18],
    labTolerance: 22,
    aspectRange: [1.3, 1.85],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#d8d5b0',
    note: 'Broad, flat pale-cream or soft-green bean with a buttery texture.'
  },
  {
    id: 'fava-bean',
    name: 'Fava Bean',
    aliases: 'Broad Bean',
    category: 'Legume',
    lab: [64, -10, 26],
    labTolerance: 24,
    aspectRange: [1.25, 1.8],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#9ca868',
    note: 'Large, flat tan-green legume with a rich, savory flavor.'
  },
  {
    id: 'green-mung',
    name: 'Green Mung Bean',
    aliases: 'Moong Bean',
    category: 'Legume',
    lab: [46, -15, 24],
    labTolerance: 22,
    aspectRange: [1.05, 1.45],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#597a46',
    note: 'Small olive-green oval bean popular for sprouting and curries.'
  },
  {
    id: 'edamame',
    name: 'Edamame',
    aliases: 'Green Soybean',
    category: 'Legume',
    lab: [62, -26, 36],
    labTolerance: 24,
    aspectRange: [1.15, 1.55],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#7cb356',
    note: 'Vibrant fresh green soybean with a smooth, plump shape.'
  },
  {
    id: 'yellow-soybean',
    name: 'Yellow Soybean',
    aliases: 'Soy Bean',
    category: 'Legume',
    lab: [76, 3, 34],
    labTolerance: 22,
    aspectRange: [1.0, 1.35],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#dfc26e',
    note: 'Nearly round golden-yellow legume used for tofu and soy milk.'
  },
  {
    id: 'adzuki-bean',
    name: 'Adzuki Bean',
    aliases: 'Red Mung Bean',
    category: 'Legume',
    lab: [34, 24, 14],
    labTolerance: 22,
    aspectRange: [1.1, 1.5],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#7c3230',
    note: 'Small ruby-red bean commonly sweetened in East Asian desserts.'
  },
  {
    id: 'red-lentil',
    name: 'Red Lentil',
    aliases: 'Masoor Dal',
    category: 'Lentil',
    lab: [62, 34, 42],
    labTolerance: 24,
    aspectRange: [0.95, 1.25],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#df7840',
    note: 'Tiny bright orange-red disc lentil that cooks down quickly.'
  },
  {
    id: 'brown-lentil',
    name: 'Brown / Green Lentil',
    aliases: 'Puy / French Lentil',
    category: 'Lentil',
    lab: [45, 4, 18],
    labTolerance: 22,
    aspectRange: [0.95, 1.25],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#7b6b4c',
    note: 'Small flat disc lentil in earthy brown, olive, or slate tones.'
  },
  {
    id: 'yellow-split-pea',
    name: 'Yellow Split Pea',
    aliases: 'Chana / Matar Dal',
    category: 'Pea',
    lab: [80, 4, 48],
    labTolerance: 22,
    aspectRange: [0.95, 1.25],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: false,
    swatch: '#e8cb5c',
    note: 'Bright sunny yellow round pea used for dal and split-pea soup.'
  },
  {
    id: 'coffee-bean',
    name: 'Roasted Coffee Bean',
    aliases: 'Espresso Bean',
    category: 'Seed (Fun)',
    lab: [26, 9, 12],
    labTolerance: 22,
    aspectRange: [1.2, 1.65],
    mottled: false,
    hasEye: false,
    hasCrease: true,
    glossy: false,
    swatch: '#4a3222',
    note: 'Dark roasted seed with an unmistakable central crease down the flat side.'
  },
  {
    id: 'jelly-bean',
    name: 'Jelly Bean',
    aliases: 'Candy Confection',
    category: 'Candy (Fun)',
    lab: [58, 42, 20],
    labTolerance: 60,
    aspectRange: [1.2, 1.9],
    mottled: false,
    hasEye: false,
    hasCrease: false,
    glossy: true,
    swatch: '#e84a7f',
    note: 'High-chroma glossy sugar shell – definitely not a legume or a tablet!'
  }
]);

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function deltaE(a, b) {
  const dl = (a[0] ?? 50) - (b[0] ?? 50);
  const da = (a[1] ?? 0) - (b[1] ?? 0);
  const db = (a[2] ?? 0) - (b[2] ?? 0);
  return Math.hypot(dl, da, db);
}

/** Extract culinary bean visual traits from an optional crop canvas and pill features. */
export function extractBeanFeatures(cropCanvas, pillFeatures = null, options = {}) {
  const wbGains = options?.trayContext?.wbGains || null;
  let meanLab = null;
  if (Array.isArray(pillFeatures?.labColors) && pillFeatures.labColors.length) {
    const first = pillFeatures.labColors[0];
    if (Array.isArray(first) && first.length >= 3) {
      meanLab = [Number(first[0]) || 0, Number(first[1]) || 0, Number(first[2]) || 0];
    }
  }
  const aspectRatio = Number.isFinite(Number(pillFeatures?.aspectRatio)) && Number(pillFeatures.aspectRatio) > 0
    ? Number(pillFeatures.aspectRatio)
    : 1.35;
  const hasCrease = Boolean(pillFeatures?.hasScoreLine);

  let mottleScore = 0;
  let eyeSpotScore = 0;
  let glossScore = 0;

  if (cropCanvas && typeof cropCanvas.getContext === 'function') {
    try {
      const ctx = cropCanvas.getContext('2d', { willReadFrequently: true });
      const w = cropCanvas.width || 0;
      const h = cropCanvas.height || 0;
      if (ctx && w >= 12 && h >= 12) {
        const x0 = Math.floor(w * 0.25);
        const y0 = Math.floor(h * 0.25);
        const cw = Math.max(4, Math.floor(w * 0.5));
        const ch = Math.max(4, Math.floor(h * 0.5));
        const data = ctx.getImageData(x0, y0, cw, ch).data;
        const step = Math.max(1, Math.floor((cw * ch) / 400));

        const lumas = [];
        let sumL = 0;
        let sumA = 0;
        let sumB = 0;
        let darkCount = 0;
        let glossCount = 0;
        let n = 0;

        for (let i = 0; i < cw * ch; i += step) {
          const p = i * 4;
          const [rr, gg, bb] = wbGains
            ? applyWhiteBalanceRgb(data[p], data[p + 1], data[p + 2], wbGains)
            : [data[p], data[p + 1], data[p + 2]];
          const [L, a, b] = rgbToLab(rr, gg, bb);
          const chroma = Math.hypot(a, b);
          lumas.push(L);
          sumL += L;
          sumA += a;
          sumB += b;
          if (L < 36) darkCount += 1;
          if (L > 92 && chroma < 12) glossCount += 1;
          n += 1;
        }

        if (n > 0) {
          const avgL = sumL / n;
          if (!meanLab) meanLab = [avgL, sumA / n, sumB / n];
          let varSum = 0;
          for (const L of lumas) {
            const d = L - avgL;
            varSum += d * d;
          }
          const stdL = Math.sqrt(varSum / n);
          mottleScore = clamp01((stdL - 6) / 16);

          const sorted = lumas.slice().sort((x, y) => x - y);
          const medianL = sorted[Math.floor(sorted.length / 2)];
          const darkFrac = darkCount / n;
          if (medianL > 60 && darkFrac >= 0.04 && darkFrac <= 0.35) {
            eyeSpotScore = clamp01((darkFrac - 0.03) / 0.14);
          }
          glossScore = clamp01((glossCount / n) / 0.08);
        }
      }
    } catch (_) {
      /* canvas read unavailable in headless/node tests */
    }
  }

  if (!meanLab) meanLab = [50, 0, 0];
  const chroma = Math.hypot(meanLab[1], meanLab[2]);

  return {
    meanLab,
    chroma,
    aspectRatio,
    hasCrease,
    mottleScore,
    eyeSpotScore,
    glossScore
  };
}

function bandForScore(score) {
  if (score >= 0.72) return 'strong';
  if (score >= 0.48) return 'possible';
  return 'weak';
}

/** Rank offline culinary beans against extracted visual features. */
export function rankBeanMatches(features, { k = 5 } = {}) {
  const f = features || extractBeanFeatures(null, null);
  const scored = BEAN_CATALOG.map((bean) => {
    const reasons = [];
    let score = 0;

    if (bean.id === 'jelly-bean') {
      // Jelly beans require vibrant candy-like chroma so they never hijack natural legumes.
      const chromaFit = clamp01((f.chroma - 34) / 28);
      const glossFit = f.glossScore;
      const shapeFit = f.aspectRatio >= bean.aspectRange[0] && f.aspectRatio <= bean.aspectRange[1]
        ? 1
        : clamp01(1 - Math.min(Math.abs(f.aspectRatio - bean.aspectRange[0]), Math.abs(f.aspectRatio - bean.aspectRange[1])) / 0.7);
      score = chromaFit * 0.58 + glossFit * 0.25 + shapeFit * 0.17;
      if (chromaFit >= 0.55) reasons.push('Vibrant candy color');
      if (glossFit >= 0.35) reasons.push('Glossy finish');
      if (shapeFit >= 0.8) reasons.push('Bean shape');
    } else {
      const dE = deltaE(f.meanLab, bean.lab);
      const colorFit = clamp01(1 - dE / (bean.labTolerance * 2.1));
      const [lo, hi] = bean.aspectRange;
      let shapeFit = 1;
      if (f.aspectRatio < lo) shapeFit = clamp01(1 - (lo - f.aspectRatio) / 0.7);
      else if (f.aspectRatio > hi) shapeFit = clamp01(1 - (f.aspectRatio - hi) / 0.7);

      score = colorFit * 0.56 + shapeFit * 0.24;
      if (colorFit >= 0.65) reasons.push('Color match');
      if (shapeFit >= 0.8) reasons.push('Shape match');

      if (bean.mottled) {
        score += f.mottleScore * 0.22;
        if (f.mottleScore >= 0.45) reasons.push('Mottled pattern');
      } else {
        score += (1 - f.mottleScore * 0.6) * 0.06;
      }

      if (bean.hasEye) {
        score += f.eyeSpotScore * 0.28;
        if (f.eyeSpotScore >= 0.4) reasons.push('Dark eye spot');
      }

      if (bean.hasCrease) {
        if (f.hasCrease) {
          score += 0.28;
          reasons.push('Central crease');
        } else {
          score -= 0.06;
        }
      }

      // Slightly penalize real legumes when the crop is super high-chroma + glossy candy.
      if (f.chroma > 48 && f.glossScore > 0.35) {
        score -= 0.25;
      }
    }

    const clamped = clamp01(score);
    return {
      ...bean,
      score: clamped,
      confidence: clamped,
      band: bandForScore(clamped),
      reasons
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return {
    features: f,
    matches: scored.slice(0, Math.max(1, k))
  };
}
