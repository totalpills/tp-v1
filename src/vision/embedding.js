import { clamp } from '../utils/format.js';
import { median } from './detections.js';
import { colorCompatibility, shapeCompatibility } from './pill-features.js';

export function l2Normalize(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
  const norm = Math.sqrt(sum) || 1;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / norm;
  return out;
}

export function cosineSimilarity(a, b) {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Map cosine similarity to a conservative display match score in [0,1]. */
export function similarityToScore(sim) {
  return clamp((sim - 0.15) / 0.8, 0, 1);
}

function base64ToBytes(b64) {
  const clean = String(b64 || '').trim();
  if (!clean) return new Uint8Array(0);
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  return new Uint8Array(0);
}

/** Decode an embedding from Float32Array, number[], or quantized int8 base64 (`embeddingQ8`). */
export function decodeEmbedding(entry) {
  if (!entry) return new Float32Array(0);
  if (entry instanceof Float32Array) return entry;
  if (Array.isArray(entry)) return Float32Array.from(entry);
  if (entry.embedding instanceof Float32Array) return entry.embedding;
  if (Array.isArray(entry.embedding) && entry.embedding.length) return Float32Array.from(entry.embedding);
  if (typeof entry.embeddingQ8 === 'string' && entry.embeddingQ8.length) {
    const raw = base64ToBytes(entry.embeddingQ8);
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const signed = raw[i] >= 128 ? raw[i] - 256 : raw[i];
      out[i] = signed / 127;
    }
    return out;
  }
  return new Float32Array(0);
}

/** Decode one or more embedding vectors (supports multi-prototype `embeddings` on user refs). */
export function decodeAllEmbeddings(entry) {
  const out = [];
  if (!entry) return out;
  if (Array.isArray(entry.embeddings) && entry.embeddings.length) {
    for (const raw of entry.embeddings) {
      const vec = decodeEmbedding(raw);
      if (vec && vec.length) out.push(vec);
    }
  }
  if (!out.length) {
    const single = decodeEmbedding(entry);
    if (single && single.length) out.push(single);
  }
  return out;
}

/** Uppercase and strip separators so "M;365", "m 365", and "M365" all match. */
export function normalizeImprint(text) {
  return String(text || '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

/** Map common OCR confusion pairs (0↔O, 1↔I↔L, 5↔S, 8↔B, 6↔G, 2↔Z) to canonical chars. */
export function canonicalizeImprintFuzzy(text) {
  return normalizeImprint(text)
    .replace(/0/g, 'O')
    .replace(/[1L]/g, 'I')
    .replace(/5/g, 'S')
    .replace(/8/g, 'B')
    .replace(/6/g, 'G')
    .replace(/2/g, 'Z');
}

function boundedLevenshtein(a, b, maxDist = 2) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  let prev = new Uint8Array(lb + 1);
  let curr = new Uint8Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[lb];
}

const GENERIC_IMPRINT_RE = /varies by manufacturer|inspect the pill/i;

export function hasRealImprint(imprint) {
  const s = String(imprint || '').trim();
  return Boolean(s && !GENERIC_IMPRINT_RE.test(s));
}

/** Score a text/imprint filter query against a reference entry (0 = no match, 1 = exact imprint). */
export function scoreTextFilter(ref, rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return 0;
  const qLow = q.toLowerCase();
  const qNorm = normalizeImprint(q);
  const qFuzzy = canonicalizeImprintFuzzy(q);

  const realImp = hasRealImprint(ref?.imprint) ? String(ref.imprint) : '';
  if (realImp && qNorm) {
    const parts = realImp.split(/[;/,\s]+/).map(normalizeImprint).filter(Boolean);
    const joined = normalizeImprint(realImp);
    if (joined === qNorm || parts.includes(qNorm)) return 1.0;
    if (parts.some((p) => p.includes(qNorm)) || joined.includes(qNorm)) return 0.85;

    // OCR confusion-pair & bounded Levenshtein fuzzy match for 2+ char imprints.
    if (qFuzzy.length >= 2) {
      const fuzzyParts = parts.map(canonicalizeImprintFuzzy);
      const fuzzyJoined = canonicalizeImprintFuzzy(realImp);
      if (fuzzyJoined === qFuzzy || fuzzyParts.includes(qFuzzy)) return 0.84;
      if (qFuzzy.length >= 3) {
        const maxEdits = qFuzzy.length >= 6 ? 2 : 1;
        for (const fp of [fuzzyJoined, ...fuzzyParts]) {
          if (fp.length < 2) continue;
          const d = boundedLevenshtein(qFuzzy, fp, maxEdits);
          if (d <= maxEdits) return d === 1 ? 0.78 : 0.72;
        }
      }
    }
  }

  const fields = [ref?.label, ref?.genericName, ref?.brandName, ref?.strength, ref?.ndc, ref?.drugClass, ref?.form, ref?.manufacturer]
    .map((f) => String(f || '').toLowerCase())
    .filter(Boolean);
  if (fields.some((f) => f === qLow)) return 0.9;
  const tokens = qLow.split(/\s+/).filter(Boolean);
  if (tokens.length && fields.some((f) => tokens.every((t) => f.includes(t)))) return 0.78;
  const combined = fields.join(' ');
  if (tokens.length && tokens.every((t) => combined.includes(t))) return 0.75;
  return 0;
}

function refMatchesColorFilter(ref, colorFilter) {
  const want = String(colorFilter || '').trim().toLowerCase();
  if (!want) return true;
  const refColorTokens = [];
  if (Array.isArray(ref?.colors)) refColorTokens.push(...ref.colors.map((c) => String(c).toLowerCase()));
  if (ref?.color) {
    for (const p of String(ref.color).toLowerCase().split(/[;,/|]+/)) {
      const t = p.trim();
      if (t) refColorTokens.push(t);
    }
  }
  return refColorTokens.some((c) => c === want || c.includes(want));
}

function refMatchesShapeFilter(ref, shapeFilter) {
  const want = String(shapeFilter || '').trim().toLowerCase();
  if (!want) return true;
  const s = String(ref?.shape || '').trim().toLowerCase();
  if (!s) return false;
  if (want === 'round') return /round|circle|square|octagon|hexagon|pentagon|diamond|triangle/.test(s);
  if (want === 'capsule') return /capsule|oblong|bullet/.test(s);
  if (want === 'oval') return /oval|ellip|teardrop/.test(s);
  return s.includes(want);
}

/**
 * Hybrid multi-signal pill matcher supporting:
 * - multi-view rotation invariance (max cosine across query embeddings)
 * - distribution-calibrated visual similarity (median + MAD z-score blend)
 * - physical color (CIELAB) + shape/aspect-ratio compatibility
 * - imprint/name/color/shape filters
 * - personal saved-pill boost (`source === 'user'`)
 */
export function rankMatches(query, references, options = {}) {
  const k = Math.max(1, Number(options.k) || 5);
  const includeAll = Boolean(options.includeAll);
  const refs = Array.isArray(references) ? references : [];
  if (!refs.length) {
    return { matches: [], totalMatched: 0, filterApplied: false };
  }

  const rawEmbeddings = [];
  if (query && Array.isArray(query.embeddings)) {
    for (const e of query.embeddings) {
      if (e && e.length) rawEmbeddings.push(l2Normalize(e));
    }
  }
  if (!rawEmbeddings.length && query && query.embedding && query.embedding.length) {
    rawEmbeddings.push(l2Normalize(query.embedding));
  }
  const hasEmbeddings = rawEmbeddings.length > 0;
  const features = query?.features || null;
  const filters = query?.filters || {};
  const filterText = String(filters.text || '').trim();
  const filterColor = String(filters.color || '').trim().toLowerCase();
  const filterShape = String(filters.shape || '').trim().toLowerCase();
  const filterApplied = Boolean(filterText || filterColor || filterShape);

  // Compute raw best cosine similarity per reference across all query views.
  const evaluated = [];
  const allSims = [];
  const faceGroups = Array.isArray(query.faceEmbeddings) && query.faceEmbeddings.length >= 2
    ? query.faceEmbeddings.filter((g) => Array.isArray(g) && g.length > 0).map((g) => g.map((e) => l2Normalize(e)))
    : null;
  const faceBestByBase = new Map();

  for (const ref of refs) {
    if (!ref) continue;
    const isImprintOnly = ref.source === 'imprint-index';
    // Keep text-only imprint index entries out of unfiltered visual-only top-K results.
    if (isImprintOnly && !filterText && hasEmbeddings) continue;
    const textScore = filterText ? scoreTextFilter(ref, filterText) : 0;
    if (filterText && textScore <= 0) continue;
    if (filterColor && !refMatchesColorFilter(ref, filterColor)) continue;
    if (filterShape && !refMatchesShapeFilter(ref, filterShape)) continue;

    let sim = 0;
    const vecs = hasEmbeddings && !isImprintOnly ? decodeAllEmbeddings(ref) : [];
    if (hasEmbeddings && vecs.length) {
      let best = -1;
      for (const vec of vecs) {
        for (const qe of rawEmbeddings) {
          const s = cosineSimilarity(qe, vec);
          if (s > best) best = s;
        }
      }
      sim = Math.max(0, best);
      allSims.push(sim);

      if (faceGroups && faceGroups.length >= 2 && ref.id) {
        const baseId = String(ref.id).replace(/-[01]$/, '');
        if (!faceBestByBase.has(baseId)) faceBestByBase.set(baseId, []);
        let f0 = -1; let f1 = -1;
        for (const vec of vecs) {
          for (const qe of faceGroups[0]) { const s = cosineSimilarity(qe, vec); if (s > f0) f0 = s; }
          for (const qe of faceGroups[1]) { const s = cosineSimilarity(qe, vec); if (s > f1) f1 = s; }
        }
        faceBestByBase.get(baseId).push({ id: ref.id, f0: Math.max(0, f0), f1: Math.max(0, f1) });
      }
    }

    evaluated.push({ ref, sim, hasVec: vecs.length > 0, textScore });
  }

  // Dual-face consensus: identify classes whose opposite sides match both clusters.
  const dualFaceMatchedBases = new Set();
  if (faceGroups && faceGroups.length >= 2) {
    for (const [baseId, sides] of faceBestByBase.entries()) {
      if (sides.length < 2) continue;
      const a = sides[0];
      const b = sides[1];
      if ((a.f0 >= 0.50 && b.f1 >= 0.50) || (a.f1 >= 0.50 && b.f0 >= 0.50)) {
        dualFaceMatchedBases.add(baseId);
      }
    }
  }

  // Distribution stats for calibrating cosine similarity so unrelated items drop low.
  const medSim = allSims.length >= 6 ? median(allSims) : 0.45;
  const madSim = allSims.length >= 6 ? median(allSims.map((s) => Math.abs(s - medSim))) : 0.08;
  const scaleSim = Math.max(0.04, 1.4826 * madSim);

  const scored = [];
  for (const item of evaluated) {
    const { ref, sim, hasVec, textScore } = item;
    const isUser = ref.source === 'user';

    // Calibrated visual score blends absolute cosine with cohort-relative z-score.
    let visualScore = 0.5;
    if (hasEmbeddings && hasVec) {
      const absScore = similarityToScore(sim);
      const z = (sim - medSim) / scaleSim;
      const relScore = clamp((z + 0.6) / 4.2, 0, 1);
      visualScore = allSims.length >= 6 ? clamp(absScore * 0.45 + relScore * 0.55, 0, 1) : absScore;
    }

    const colScore = features ? colorCompatibility(features, ref) : 0.5;
    const shpScore = features ? shapeCompatibility(features, ref) : 0.5;

    let finalScore;
    if (hasEmbeddings && hasVec) {
      if (features) {
        finalScore = visualScore * 0.56 + colScore * 0.28 + shpScore * 0.16;
      } else {
        finalScore = visualScore;
      }
    } else if (features) {
      finalScore = colScore * 0.62 + shpScore * 0.38;
    } else {
      finalScore = 0.5;
    }

    // Explicit imprint/text matches float to the top.
    if (filterText && textScore > 0) {
      finalScore = clamp(finalScore * 0.45 + textScore * 0.55, 0, 1);
      if (textScore >= 0.99) finalScore = Math.max(finalScore, 0.92);
    }

    // Strong boost for user-saved personal pills when visually compatible.
    const reasons = [];
    if (isUser) {
      const visualOk = !hasEmbeddings || !hasVec || sim >= 0.58;
      if (visualOk) {
        const boost = sim >= 0.78 ? 0.08 : 0.16;
        finalScore = clamp(Math.max(finalScore + boost, sim >= 0.78 ? 0.94 : 0), 0, 1);
        reasons.push('Saved pill');
      }
    }
    if (filterText && textScore >= 0.85) reasons.push('Imprint match');
    else if (filterText && textScore >= 0.72 && hasRealImprint(ref.imprint)) reasons.push('Fuzzy imprint');
    else if (filterText && textScore > 0) reasons.push('Text match');
    const baseId = ref.id ? String(ref.id).replace(/-[01]$/, '') : '';
    const isDualFace = Boolean(baseId && dualFaceMatchedBases.has(baseId));
    if (isDualFace) {
      finalScore = clamp(finalScore + 0.045, 0, 1);
      reasons.push('Dual-face');
    }
    const colorMatched = Boolean(features && colScore >= 0.74);
    const shapeMatched = Boolean(features && shpScore >= 0.76 && (features.maskConfidence ?? 0) >= 0.22);
    if (colorMatched) reasons.push('Color match');
    if (shapeMatched) reasons.push('Shape match');

    const clampedScore = Number(clamp(finalScore, 0, 1).toFixed(4));
    const percent = Math.round(clampedScore * 100);
    const confidence = clampedScore >= 0.76 ? 'strong' : clampedScore >= 0.52 ? 'possible' : 'weak';
    const hasRefColor = Boolean(ref.color || (Array.isArray(ref.colors) && ref.colors.length) || (Array.isArray(ref.labColors) && ref.labColors.length));
    const hasRefShape = Boolean(ref.shape || Number.isFinite(Number(ref.aspectRatio)));
    const traitChecks = {
      color: !features || !hasRefColor ? 'unknown' : (colScore >= 0.74 ? 'match' : colScore < 0.48 ? 'diff' : 'close'),
      shape: !features || !hasRefShape ? 'unknown' : (shpScore >= 0.76 ? 'match' : shpScore < 0.48 ? 'diff' : 'close'),
      imprint: filterText && textScore >= 0.85 ? 'match' : (filterText && textScore >= 0.72 && hasRealImprint(ref.imprint) ? 'fuzzy' : 'none'),
      dualFace: isDualFace
    };

    scored.push({
      id: ref.id,
      source: ref.source || 'builtin',
      label: ref.label || 'Unknown reference',
      genericName: ref.genericName || '',
      brandName: ref.brandName || '',
      strength: ref.strength || '',
      doseValue: ref.doseValue ?? null,
      doseUnit: ref.doseUnit || '',
      imprint: ref.imprint || '',
      manufacturer: ref.manufacturer || '',
      drugClass: ref.drugClass || '',
      form: ref.form || '',
      ndc: ref.ndc || '',
      color: ref.color || '',
      colors: Array.isArray(ref.colors) ? ref.colors : [],
      shape: ref.shape || '',
      sizeMm: ref.sizeMm ?? null,
      thumbnail: ref.thumbnail || '',
      thumbnailSlice: Array.isArray(ref.thumbnailSlice) ? ref.thumbnailSlice : null,
      thumbnailBlob: ref.thumbnailBlob || null,
      confirmCount: Number(ref.confirmCount) || (isUser ? 1 : 0),
      similarity: sim,
      visualScore: Number(visualScore.toFixed(4)),
      colorScore: Number(colScore.toFixed(4)),
      shapeScore: Number(shpScore.toFixed(4)),
      score: clampedScore,
      percent,
      confidence,
      reasons,
      traitChecks
    });
  }

  // Deduplicate by (source, label, imprint) keeping highest-scoring side.
  const bestByKey = new Map();
  for (const m of scored) {
    const impKey = hasRealImprint(m.imprint) ? normalizeImprint(m.imprint) : '';
    const key = `${String(m.source || 'builtin')}:${String(m.label || m.id).toLowerCase()}:${impKey}`;
    const prev = bestByKey.get(key);
    if (!prev || m.percent > prev.percent || (m.percent === prev.percent && m.score > prev.score) || (m.score === prev.score && m.similarity > prev.similarity)) {
      bestByKey.set(key, m);
    }
  }

  // Strictly sort Identify Pill results by percent possible (descending), then exact score and user-confirmed priority.
  const ordered = [...bestByKey.values()].sort((a, b) =>
    (b.percent - a.percent) ||
    (b.score - a.score) ||
    ((b.source === 'user' ? 1 : 0) - (a.source === 'user' ? 1 : 0)) ||
    (b.similarity - a.similarity)
  );
  const totalMatched = ordered.length;
  const sliced = includeAll ? ordered : ordered.slice(0, k);
  const matches = sliced.map((m, i) => ({ ...m, rank: i + 1 }));
  return { matches, totalMatched, filterApplied };
}

/**
 * Backward-compatible top-K cosine similarity ranking for existing callers/tests.
 */
export function topMatches(queryEmbedding, references, k = 3) {
  if (!queryEmbedding || !queryEmbedding.length || !references || !references.length) return [];
  const q = l2Normalize(queryEmbedding);
  const bestByLabel = new Map();
  for (const ref of references) {
    const vec = decodeEmbedding(ref);
    if (!vec || !vec.length) continue;
    const sim = cosineSimilarity(q, vec);
    const key = ref.label || ref.id;
    const prev = bestByLabel.get(key);
    if (!prev || sim > prev.similarity) {
      bestByLabel.set(key, {
        id: ref.id,
        label: ref.label || 'Unknown reference',
        genericName: ref.genericName || '',
        strength: ref.strength || '',
        imprint: ref.imprint || '',
        ndc: ref.ndc || '',
        manufacturer: ref.manufacturer || '',
        thumbnail: ref.thumbnail || '',
        thumbnailSlice: Array.isArray(ref.thumbnailSlice) ? ref.thumbnailSlice : null,
        similarity: sim,
        score: similarityToScore(sim)
      });
    }
  }
  return [...bestByLabel.values()]
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, k)
    .map((m, i) => ({
      ...m,
      rank: i + 1,
      confidence: m.score >= 0.78 ? 'strong' : m.score >= 0.6 ? 'possible' : 'weak'
    }));
}
