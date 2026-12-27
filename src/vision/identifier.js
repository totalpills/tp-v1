import { l2Normalize, rankMatches, decodeEmbedding } from './embedding.js';
import {
  analyzePillCanvas, canonicalizePillCrop, averagePillFeatures
} from './pill-features.js';
import {
  assetUrl, loadModelManifest, fetchVerifiedModel, createSessionWithFallback,
  tensorDataToFloat, ModelMissingError, ModelIntegrityError, getTrustedIntegrity, sha256Hex
} from './ort-runtime.js';
import { createCanvas, releaseCanvas } from './canvas-helper.js';
import { supportsInferenceWorker, getInferenceWorkerClient } from './worker-client.js';

const DEFAULT_MEAN = [0.485, 0.456, 0.406];
const DEFAULT_STD = [0.229, 0.224, 0.225];
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REF_THUMB_RE = /^models\/refs\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/;
const REF_PACK_RE = /^models\/[A-Za-z0-9_.-]+\.bin$/;
const REF_PACK_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const SHA256_RE = /^[0-9a-f]{64}$/i;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoDangerousKeys(node, depth = 0) {
  if (depth > 8 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) assertNoDangerousKeys(node[i], depth + 1);
    return;
  }
  for (const key of Object.keys(node)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new ModelIntegrityError(`Reference catalog contains a disallowed key ("${key}").`, 'models/pill-references.json');
    }
    assertNoDangerousKeys(node[key], depth + 1);
  }
}

/** Validate reference catalog schema, thumbnail paths, and embedding vectors. */
export function validateReferenceCatalog(data) {
  if (!isPlainObject(data)) {
    throw new ModelIntegrityError('Reference catalog must be a JSON object.', 'models/pill-references.json');
  }
  assertNoDangerousKeys(data);
  if (!Array.isArray(data.entries)) {
    throw new ModelIntegrityError('Reference catalog is missing an entries array.', 'models/pill-references.json');
  }
  if (data.entries.length > 5000) {
    throw new ModelIntegrityError('Reference catalog exceeds maximum allowed entry count.', 'models/pill-references.json');
  }
  const expectedDim = Number.isInteger(Number(data.embeddingDimension)) && Number(data.embeddingDimension) > 0
    ? Number(data.embeddingDimension)
    : 576;

  let packBytes = null;
  if (data.thumbnailPack !== undefined && data.thumbnailPack !== null) {
    const pack = data.thumbnailPack;
    if (!isPlainObject(pack)) {
      throw new ModelIntegrityError('Reference catalog thumbnailPack must be an object.', 'models/pill-references.json');
    }
    if (typeof pack.file !== 'string' || pack.file.includes('..') || !REF_PACK_RE.test(pack.file)) {
      throw new ModelIntegrityError('Reference catalog thumbnailPack has an unsafe file path.', 'models/pill-references.json');
    }
    if (pack.mimeType !== undefined && !REF_PACK_MIMES.has(pack.mimeType)) {
      throw new ModelIntegrityError('Reference catalog thumbnailPack has an unsupported mimeType.', 'models/pill-references.json');
    }
    if (!Number.isInteger(pack.bytes) || pack.bytes <= 0) {
      throw new ModelIntegrityError('Reference catalog thumbnailPack has an invalid byte length.', 'models/pill-references.json');
    }
    if (typeof pack.sha256 !== 'string' || !SHA256_RE.test(pack.sha256)) {
      throw new ModelIntegrityError('Reference catalog thumbnailPack has an invalid sha256 digest.', 'models/pill-references.json');
    }
    packBytes = pack.bytes;
  }

  for (let i = 0; i < data.entries.length; i++) {
    const entry = data.entries[i];
    if (!isPlainObject(entry)) {
      throw new ModelIntegrityError(`Reference entry [${i}] must be an object.`, 'models/pill-references.json');
    }
    if (typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 120) {
      throw new ModelIntegrityError(`Reference entry [${i}] has an invalid id.`, 'models/pill-references.json');
    }
    if (typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 200) {
      throw new ModelIntegrityError(`Reference entry [${i}] has an invalid label.`, 'models/pill-references.json');
    }
    if (entry.thumbnail !== undefined && entry.thumbnail !== null && entry.thumbnail !== '') {
      if (typeof entry.thumbnail !== 'string' || entry.thumbnail.includes('..') || !REF_THUMB_RE.test(entry.thumbnail)) {
        throw new ModelIntegrityError(`Reference entry [${i}] has an unsafe thumbnail path.`, 'models/pill-references.json');
      }
    }
    if (entry.thumbnailSlice !== undefined && entry.thumbnailSlice !== null) {
      if (
        !Array.isArray(entry.thumbnailSlice) ||
        entry.thumbnailSlice.length !== 2 ||
        !Number.isInteger(entry.thumbnailSlice[0]) ||
        !Number.isInteger(entry.thumbnailSlice[1]) ||
        entry.thumbnailSlice[0] < 0 ||
        entry.thumbnailSlice[1] <= 0
      ) {
        throw new ModelIntegrityError(`Reference entry [${i}] has an invalid thumbnailSlice.`, 'models/pill-references.json');
      }
      if (packBytes !== null && entry.thumbnailSlice[0] + entry.thumbnailSlice[1] > packBytes) {
        throw new ModelIntegrityError(`Reference entry [${i}] thumbnailSlice exceeds thumbnailPack bounds.`, 'models/pill-references.json');
      }
    }
    if (entry.aspectRatio !== undefined && entry.aspectRatio !== null && !Number.isFinite(Number(entry.aspectRatio))) {
      throw new ModelIntegrityError(`Reference entry [${i}] has a non-numeric aspectRatio.`, 'models/pill-references.json');
    }
    if (entry.sizeMm !== undefined && entry.sizeMm !== null && !Number.isFinite(Number(entry.sizeMm))) {
      throw new ModelIntegrityError(`Reference entry [${i}] has a non-numeric sizeMm.`, 'models/pill-references.json');
    }
    if (entry.labColors !== undefined) {
      if (!Array.isArray(entry.labColors) || entry.labColors.length > 4) {
        throw new ModelIntegrityError(`Reference entry [${i}] has invalid labColors.`, 'models/pill-references.json');
      }
      for (const c of entry.labColors) {
        if (!Array.isArray(c) || c.length !== 3 || !c.every((v) => Number.isFinite(Number(v)))) {
          throw new ModelIntegrityError(`Reference entry [${i}] contains invalid labColors values.`, 'models/pill-references.json');
        }
      }
    }
    const vec = decodeEmbedding(entry);
    if (!vec.length || vec.length !== expectedDim) {
      throw new ModelIntegrityError(
        `Reference entry [${i}] embedding length ${vec.length} does not match expected ${expectedDim}.`,
        'models/pill-references.json'
      );
    }
    for (let j = 0; j < vec.length; j++) {
      if (!Number.isFinite(vec[j])) {
        throw new ModelIntegrityError(`Reference entry [${i}] contains non-finite embedding values.`, 'models/pill-references.json');
      }
    }
  }
  return data;
}

async function fetchAssetBytesWithRetry(url, fileLabel, expected, {
  fetchImpl = fetch,
  cryptoImpl = globalThis.crypto,
  onNonOk = 'throw',
  onNetworkError = 'throw',
  checkBytesWithoutSha = false
} = {}) {
  const attempt = async (cacheMode) => {
    let res;
    try {
      res = await fetchImpl(url, { cache: cacheMode });
    } catch (err) {
      if (onNetworkError === 'null') return { ok: true, missing: true };
      throw new ModelIntegrityError(`Could not read ${fileLabel}. ${err?.message || ''}`.trim(), fileLabel);
    }
    if (!res || res.status === 404) return { ok: true, missing: true };
    if (!res.ok) {
      if (onNonOk === 'null') return { ok: true, missing: true };
      throw new ModelIntegrityError(`Could not load ${fileLabel} (HTTP ${res.status}).`, fileLabel);
    }
    const rawBytes = new Uint8Array(await res.arrayBuffer());
    const shouldCheck = Boolean(expected?.sha256) || (checkBytesWithoutSha && typeof expected?.bytes === 'number');
    if (shouldCheck) {
      if (typeof expected?.bytes === 'number' && rawBytes.length !== expected.bytes) {
        return {
          ok: false,
          error: new ModelIntegrityError(
            `${fileLabel} failed its integrity check (size ${rawBytes.length} ≠ ${expected.bytes}).`,
            fileLabel
          )
        };
      }
      if (expected?.sha256) {
        const actual = await sha256Hex(rawBytes, cryptoImpl);
        if (actual.toLowerCase() !== String(expected.sha256).toLowerCase()) {
          return {
            ok: false,
            error: new ModelIntegrityError(
              `${fileLabel} failed its integrity check (SHA-256 mismatch).`,
              fileLabel
            )
          };
        }
      }
    }
    return { ok: true, missing: false, bytes: rawBytes };
  };

  const first = await attempt('force-cache');
  if (first.ok) return first.missing ? null : first.bytes;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    let retry = null;
    try {
      retry = await attempt('reload');
    } catch (_) {
      throw first.error;
    }
    if (retry.ok) return retry.missing ? null : retry.bytes;
    throw retry.error;
  }
  throw first.error;
}

export async function loadReferenceCatalog(fetchImpl = fetch, deps = {}) {
  const trusted = deps.trustedIntegrity !== undefined
    ? deps.trustedIntegrity
    : (fetchImpl === fetch ? getTrustedIntegrity()?.references : null);
  const cryptoImpl = deps.cryptoImpl || globalThis.crypto;
  const rawBytes = await fetchAssetBytesWithRetry(
    assetUrl('models/pill-references.json'),
    'models/pill-references.json',
    trusted,
    {
      fetchImpl,
      cryptoImpl,
      onNetworkError: trusted?.sha256 ? 'throw' : 'null'
    }
  );
  if (!rawBytes) return null;
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch (_) {
    throw new ModelIntegrityError('models/pill-references.json is not valid JSON.', 'models/pill-references.json');
  }
  return validateReferenceCatalog(data);
}

/** Fetch and SHA-256-verify the packed binary reference thumbnail bundle. */
export async function loadReferenceThumbnailPack(packMeta, fetchImpl = fetch, deps = {}) {
  if (!packMeta || typeof packMeta.file !== 'string' || packMeta.file.includes('..') || !REF_PACK_RE.test(packMeta.file)) {
    return null;
  }
  const cryptoImpl = deps.cryptoImpl || globalThis.crypto;
  return fetchAssetBytesWithRetry(
    assetUrl(packMeta.file),
    packMeta.file,
    packMeta,
    {
      fetchImpl,
      cryptoImpl,
      checkBytesWithoutSha: true
    }
  );
}

/** Slice a single thumbnail Blob out of the packed binary reference thumbnail buffer. */
export function sliceReferenceThumbBlob(packBytes, slice, mimeType = 'image/jpeg') {
  if (!(packBytes instanceof Uint8Array) || !Array.isArray(slice) || slice.length !== 2) return null;
  const offset = slice[0];
  const length = slice[1];
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0) return null;
  if (offset + length > packBytes.length) return null;
  return new Blob([packBytes.subarray(offset, offset + length)], { type: mimeType });
}

/** Load and verify the compact offline text-only imprint lookup index. */
export async function loadImprintIndex(fetchImpl = fetch, deps = {}) {
  const trusted = deps.trustedIntegrity !== undefined
    ? deps.trustedIntegrity
    : (fetchImpl === fetch ? getTrustedIntegrity()?.imprintIndex : null);
  const cryptoImpl = deps.cryptoImpl || globalThis.crypto;
  const rawBytes = await fetchAssetBytesWithRetry(
    assetUrl('models/imprint-index.json'),
    'models/imprint-index.json',
    trusted,
    {
      fetchImpl,
      cryptoImpl,
      onNonOk: 'null',
      onNetworkError: 'null'
    }
  );
  if (!rawBytes) return [];
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBytes));
    if (!parsed || !Array.isArray(parsed.entries)) return [];
    assertNoDangerousKeys(parsed);
    return parsed.entries
      .filter((e) => isPlainObject(e) && typeof e.id === 'string' && typeof e.label === 'string' && e.label.trim())
      .map((e) => ({ ...e, source: 'imprint-index', thumbnail: '' }));
  } catch (err) {
    if (err instanceof ModelIntegrityError) throw err;
    return [];
  }
}

/**
 * Stage 2 lazy-loaded embedder with crop canonicalization, multi-view rotation
 * invariance, batched inference fallback, and hybrid visual/color/shape/imprint ranking.
 */
export class IdentifierEngine {
  constructor(deps = {}) {
    this.fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
    this.cryptoImpl = deps.cryptoImpl || globalThis.crypto;
    this.state = 'idle'; // idle | loading | ready | missing | error
    this.provider = null;
    this.modelFile = null;
    this.inputSize = 224;
    this.outputSize = 576;
    this.error = null;
    this.missingReason = null;
    this.mean = DEFAULT_MEAN;
    this.std = DEFAULT_STD;
    this.session = null;
    this.ort = null;
    this.inputName = 'pixel_values';
    this.outputName = 'embedding';
    this.failedProviders = new Set();
    this._initPromise = null;
    this.initMs = 0;
    this.useWorker = Boolean(
      deps.useWorker !== false &&
      supportsInferenceWorker() &&
      !deps.fetchImpl &&
      !deps.cryptoImpl
    );
  }

  get isReady() { return this.state === 'ready' && (this.useWorker || Boolean(this.session)); }

  _syncMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    if (meta.state) this.state = meta.state;
    if (meta.provider !== undefined) this.provider = meta.provider;
    if (meta.modelFile !== undefined) this.modelFile = meta.modelFile;
    if (meta.inputSize !== undefined) this.inputSize = meta.inputSize;
    if (meta.outputSize !== undefined) this.outputSize = meta.outputSize;
    if (meta.initMs !== undefined) this.initMs = meta.initMs;
    if (meta.error !== undefined) this.error = meta.error;
    if (meta.missingReason !== undefined) this.missingReason = meta.missingReason;
  }

  statusSummary() {
    if (this.state === 'ready') return { mode: 'ai', label: `On-device identifier · ${String(this.provider || '').toUpperCase()}`, detail: `${this.modelFile} · 576-d embeddings${this.useWorker ? ' · Worker' : ''}` };
    if (this.state === 'missing') return { mode: 'missing', label: 'Identifier ready (manual)', detail: this.missingReason || 'Embedder not installed; you can still label pills manually.' };
    if (this.state === 'error') return { mode: 'error', label: 'Identifier error', detail: this.error || 'Embedder could not be loaded.' };
    if (this.state === 'loading') return { mode: 'loading', label: 'Loading identifier…', detail: 'Verifying and initializing the embedder on demand.' };
    return { mode: 'idle', label: 'Identifier ready on demand', detail: 'The embedder loads only when you select a pill.' };
  }

  disposeSession() {
    if (this.session) {
      try { this.session.release?.(); } catch (_) { /* ignore */ }
    }
    this.session = null;
  }

  async reload() {
    this.disposeSession();
    this.state = 'idle';
    this.provider = null;
    this.error = null;
    this.missingReason = null;
    this.failedProviders.clear();
    this._initPromise = null;
    if (this.useWorker) {
      this.state = 'loading';
      try {
        const res = await getInferenceWorkerClient().call('IDENTIFIER_RELOAD', {}, { timeoutMs: 60000 });
        this._syncMeta(res?.meta);
        return this.statusSummary();
      } catch (err) {
        if (err?.name === 'WorkerUnavailable') {
          this.useWorker = false;
        } else {
          if (err?.workerMeta) this._syncMeta(err.workerMeta);
          else {
            this.state = 'error';
            this.error = err?.message || String(err);
          }
          return this.statusSummary();
        }
      }
    }
    return this.init();
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._initInternal().catch((err) => {
      this.state = 'error';
      this.error = err?.message || String(err);
      return this.statusSummary();
    });
    return this._initPromise;
  }

  async _initInternal() {
    if (this.state === 'ready') return this.statusSummary();
    this.state = 'loading';
    this.error = null;
    if (this.useWorker) {
      try {
        const res = await getInferenceWorkerClient().call('IDENTIFIER_INIT', {}, { timeoutMs: 60000 });
        this._syncMeta(res?.meta);
        return this.statusSummary();
      } catch (err) {
        if (err?.name === 'WorkerUnavailable') {
          this.useWorker = false;
        } else {
          if (err?.workerMeta) this._syncMeta(err.workerMeta);
          else {
            this.state = 'error';
            this.error = err?.message || String(err);
          }
          return this.statusSummary();
        }
      }
    }
    let manifest;
    try {
      manifest = await loadModelManifest(this.fetchImpl);
    } catch (err) {
      if (err instanceof ModelIntegrityError) {
        this.state = 'error';
        this.error = err.message;
        return this.statusSummary();
      }
      throw err;
    }
    const meta = manifest?.models?.identifier;
    if (!meta) {
      this.state = 'missing';
      this.missingReason = 'No identifier model is listed in models/model-manifest.json. You can still label pills manually.';
      return this.statusSummary();
    }

    let verified;
    try {
      verified = await fetchVerifiedModel(meta, { fetchImpl: this.fetchImpl, cryptoImpl: this.cryptoImpl });
    } catch (err) {
      if (err instanceof ModelMissingError || err instanceof ModelIntegrityError) {
        this.state = err instanceof ModelMissingError ? 'missing' : 'error';
        this.missingReason = err.message;
        this.error = err.message;
        return this.statusSummary();
      }
      this.state = 'error';
      this.error = err?.message || String(err);
      return this.statusSummary();
    }

    if (Array.isArray(meta.normalization?.mean)) this.mean = meta.normalization.mean;
    if (Array.isArray(meta.normalization?.std)) this.std = meta.normalization.std;
    this.inputSize = Number(meta.inputSize || 224);
    this.outputSize = Number(meta.embeddingDimension || 576);

    const tStart = performance.now();
    let lastErr = null;
    while (true) {
      const preferred = ['webgpu', 'webgl', 'wasm'].filter((ep) => !this.failedProviders.has(ep));
      if (!preferred.length) break;
      let info;
      try {
        info = await createSessionWithFallback(verified.bytes, { providers: preferred });
      } catch (err) {
        lastErr = err;
        break;
      }
      this.ort = info.ort;
      this.session = info.session;
      this.provider = info.provider;
      this.modelFile = meta.file;
      this.inputName = meta.inputName || this.session.inputNames?.[0] || 'pixel_values';
      this.outputName = meta.outputName || this.session.outputNames?.[0] || 'embedding';
      try {
        const warm = createCanvas(this.inputSize, this.inputSize);
        try {
          const wctx = warm.getContext('2d');
          if (!wctx) throw new Error('Could not initialize warmup canvas');
          wctx.fillStyle = '#808080';
          wctx.fillRect(0, 0, warm.width, warm.height);
          await this.embedCanvas(warm);
        } finally {
          releaseCanvas(warm);
        }
        this.state = 'ready';
        this.initMs = Math.round(performance.now() - tStart);
        return this.statusSummary();
      } catch (err) {
        lastErr = err;
        this.failedProviders.add(info.provider);
        this.disposeSession();
      }
    }

    this.state = 'error';
    this.error = `The on-device identifier could not start on this device. ${lastErr?.message || ''}`.trim();
    return this.statusSummary();
  }

  _preprocessCanvasToFloat32(canvas) {
    const S = this.inputSize;
    const tmp = createCanvas(S, S);
    let data;
    try {
      const ctx = tmp.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Could not create preprocessing canvas');
      ctx.fillStyle = '#808080';
      ctx.fillRect(0, 0, S, S);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(canvas, 0, 0, S, S);
      data = ctx.getImageData(0, 0, S, S).data;
    } finally {
      releaseCanvas(tmp);
    }
    const plane = S * S;
    const out = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      out[i] = (data[p] / 255 - this.mean[0]) / this.std[0];
      out[plane + i] = (data[p + 1] / 255 - this.mean[1]) / this.std[1];
      out[2 * plane + i] = (data[p + 2] / 255 - this.mean[2]) / this.std[2];
    }
    return out;
  }

  _preprocess(canvas) {
    return this._preprocessCanvasToFloat32(canvas);
  }

  _makeRotatedCanvases(canonicalCanvas, angles) {
    const S = this.inputSize;
    return angles.map((deg) => {
      if (deg === 0) return canonicalCanvas;
      const c = createCanvas(S, S);
      const ctx = c.getContext('2d');
      if (!ctx) { releaseCanvas(c); return canonicalCanvas; }
      ctx.fillStyle = '#808080';
      ctx.fillRect(0, 0, S, S);
      ctx.translate(S / 2, S / 2);
      ctx.rotate((deg * Math.PI) / 180);
      ctx.drawImage(canonicalCanvas, -S / 2, -S / 2, S, S);
      return c;
    });
  }

  /** Embed a single 224×224 (or square) crop canvas into a normalised vector. */
  async embedCanvas(cropCanvas) {
    if (!this.session || !this.ort) throw new Error('Identifier session is not initialized');
    const S = this.inputSize;
    const input = this._preprocessCanvasToFloat32(cropCanvas);
    let tensor = null;
    let out = null;
    try {
      tensor = new this.ort.Tensor('float32', input, [1, 3, S, S]);
      const results = await this.session.run({ [this.inputName]: tensor });
      out = results[this.outputName] || results[Object.keys(results)[0]];
      if (!out) throw new Error('Identifier returned no tensors');
      const data = tensorDataToFloat(out.data, out.type || 'tensor(float)');
      return l2Normalize(data);
    } finally {
      try { tensor?.dispose?.(); } catch (_) { /* ignore */ }
      try { out?.dispose?.(); } catch (_) { /* ignore */ }
    }
  }

  /**
   * Canonicalize a crop onto neutral studio gray, rotate elongated pills horizontally,
   * and compute rotation-invariant multi-view embeddings (batched with single-item fallback).
   */
  async embedCanvasMultiView(cropCanvas, features = null) {
    if (!this.session || !this.ort) throw new Error('Identifier session is not initialized');
    const feat = features || analyzePillCanvas(cropCanvas);
    const canonical = canonicalizePillCrop(cropCanvas, feat, this.inputSize);
    const isElongated = Boolean(feat && feat.aspectRatio >= 1.25 && feat.maskConfidence >= 0.25);
    const angles = isElongated ? [0, 180] : [0, 90, 180, 270];
    const views = this._makeRotatedCanvases(canonical, angles);
    const S = this.inputSize;
    const plane = S * S;
    const stride = 3 * plane;

    try {
      if (views.length > 1) {
        const batch = new Float32Array(views.length * stride);
        for (let v = 0; v < views.length; v++) {
          batch.set(this._preprocessCanvasToFloat32(views[v]), v * stride);
        }
        let tensor = null;
        let out = null;
        try {
          tensor = new this.ort.Tensor('float32', batch, [views.length, 3, S, S]);
          const results = await this.session.run({ [this.inputName]: tensor });
          out = results[this.outputName] || results[Object.keys(results)[0]];
          if (!out) throw new Error('Identifier returned no tensors');
          const flat = tensorDataToFloat(out.data, out.type || 'tensor(float)');
          const dim = out.dims?.length >= 2 ? Number(out.dims[out.dims.length - 1]) : this.outputSize;
          if (flat.length >= views.length * dim && dim > 0) {
            const embeddings = [];
            for (let v = 0; v < views.length; v++) {
              embeddings.push(l2Normalize(flat.subarray(v * dim, (v + 1) * dim)));
            }
            return embeddings;
          }
        } catch (_) {
          // Active EP may not support batch > 1; fall through to sequential embedding.
        } finally {
          try { tensor?.dispose?.(); } catch (_) { /* ignore */ }
          try { out?.dispose?.(); } catch (_) { /* ignore */ }
        }
      }

      const embeddings = [];
      for (const view of views) {
        embeddings.push(await this.embedCanvas(view));
      }
      return embeddings;
    } finally {
      for (const view of views) {
        if (view !== canonical) releaseCanvas(view);
      }
      releaseCanvas(canonical);
    }
  }

  /**
   * Identify a pill crop. Accepts either a numeric `k` (legacy) or an options object
   * `{ k = 5, filters = {}, features = null }`.
   */
  async identify(cropCanvas, references, optionsOrK = 5) {
    const opts = typeof optionsOrK === 'number'
      ? { k: optionsOrK, filters: {}, features: null }
      : (optionsOrK || {});
    const k = Math.max(1, Number(opts.k) || 5);
    const filters = opts.filters || {};

    if (this.useWorker) {
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(cropCanvas);
        const res = await getInferenceWorkerClient().call(
          'IDENTIFIER_IDENTIFY',
          { bitmap, references: references || [], options: { k, filters, features: opts.features || null } },
          { timeoutMs: 45000, transfer: [bitmap] }
        );
        bitmap = null;
        this._syncMeta(res?.meta);
        return res.data;
      } catch (err) {
        try { bitmap?.close?.(); } catch (_) { /* ignore */ }
        if (err?.name === 'WorkerUnavailable') {
          this.useWorker = false;
          this._initPromise = null;
          this.state = 'idle';
        } else {
          throw err;
        }
      }
    }

    const features = opts.features || analyzePillCanvas(cropCanvas);

    if (!this.isReady) await this.init();
    if (!this.isReady) {
      // Fall back gracefully to physical color/shape + imprint/text filtering.
      const ranked = rankMatches({ embeddings: [], features, filters }, references || [], { k });
      return {
        matches: ranked.matches,
        totalMatched: ranked.totalMatched,
        features,
        embeddings: [],
        status: this.state,
        error: this.error || this.missingReason
      };
    }

    const embeddings = await this.embedCanvasMultiView(cropCanvas, features);
    const ranked = rankMatches({ embeddings, features, filters }, references || [], { k });
    return {
      matches: ranked.matches,
      totalMatched: ranked.totalMatched,
      features,
      embeddings,
      status: 'ready',
      provider: this.provider
    };
  }

  /** Pool multi-view embeddings and features across up to 3 pills from the same tray. */
  async identifyMulti(cropCanvases, references, options = {}) {
    const crops = (Array.isArray(cropCanvases) ? cropCanvases : []).filter(Boolean).slice(0, 3);
    if (!crops.length) return { matches: [], totalMatched: 0, features: null, embeddings: [], status: this.state };
    if (crops.length === 1) return this.identify(crops[0], references, options);

    const k = Math.max(1, Number(options.k) || 5);
    const filters = options.filters || {};

    if (this.useWorker) {
      const bitmaps = [];
      try {
        for (const c of crops) bitmaps.push(await createImageBitmap(c));
        const res = await getInferenceWorkerClient().call(
          'IDENTIFIER_IDENTIFY_MULTI',
          { bitmaps, references: references || [], options: { k, filters } },
          { timeoutMs: 60000, transfer: bitmaps }
        );
        bitmaps.length = 0;
        this._syncMeta(res?.meta);
        return res.data;
      } catch (err) {
        for (const bm of bitmaps) { try { bm?.close?.(); } catch (_) { /* ignore */ } }
        if (err?.name === 'WorkerUnavailable') {
          this.useWorker = false;
          this._initPromise = null;
          this.state = 'idle';
        } else {
          throw err;
        }
      }
    }

    const featureList = crops.map((c) => analyzePillCanvas(c));
    const consensusFeatures = averagePillFeatures(featureList);

    if (!this.isReady) await this.init();
    if (!this.isReady) {
      const ranked = rankMatches({ embeddings: [], features: consensusFeatures, filters }, references || [], { k });
      return {
        matches: ranked.matches,
        totalMatched: ranked.totalMatched,
        features: consensusFeatures,
        embeddings: [],
        status: this.state,
        error: this.error || this.missingReason,
        pillCount: crops.length
      };
    }

    const pooledEmbeddings = [];
    for (let i = 0; i < crops.length; i++) {
      const vecs = await this.embedCanvasMultiView(crops[i], featureList[i]);
      pooledEmbeddings.push(...vecs);
    }
    const ranked = rankMatches({ embeddings: pooledEmbeddings, features: consensusFeatures, filters }, references || [], { k });
    return {
      matches: ranked.matches,
      totalMatched: ranked.totalMatched,
      features: consensusFeatures,
      embeddings: pooledEmbeddings,
      status: 'ready',
      provider: this.provider,
      pillCount: crops.length
    };
  }
}
