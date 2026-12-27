/**
 * Local ONNX Runtime Web loader with model integrity verification and a
 * probe-based execution provider chain: WebGPU -> WebGL -> WASM.
 */

export class ModelIntegrityError extends Error {
  constructor(message, fileName = '') {
    super(message);
    this.name = 'ModelIntegrityError';
    this.fileName = fileName;
  }
}

export class ModelMissingError extends Error {
  constructor(message, fileName = '') {
    super(message);
    this.name = 'ModelMissingError';
    this.fileName = fileName;
  }
}

let ortPromise = null;
let activeProvider = null;
let assetBaseOverride = null;

/** Override the base URL used to resolve models/ and lib/ort/ (used inside Web Workers). */
export function setAssetBaseUrl(baseUrl) {
  assetBaseOverride = baseUrl ? String(baseUrl) : null;
}

/** Return build-time trusted SHA-256 metadata inlined by Vite (or null). */
export function getTrustedIntegrity() {
  return typeof __TRUSTED_INTEGRITY__ !== 'undefined' && __TRUSTED_INTEGRITY__ ? __TRUSTED_INTEGRITY__ : null;
}

export function assetUrl(relativePath) {
  const base = assetBaseOverride || (typeof document !== 'undefined' && document.baseURI ? document.baseURI : globalThis.location?.href || 'http://localhost/');
  return new URL(relativePath.replace(/^\.?\//, ''), base).href;
}

async function fetchAndVerifyBytes(url, fileLabel, meta, { fetchImpl = fetch, cryptoImpl = globalThis.crypto, allowMissing = false, mismatchHint = '' } = {}) {
  if (typeof meta?.bytes !== 'number' || !Number.isInteger(meta.bytes) || meta.bytes <= 0 ||
      typeof meta?.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(meta.sha256)) {
    throw new ModelIntegrityError(
      `${fileLabel} is missing required size or SHA-256 integrity metadata.`,
      fileLabel
    );
  }
  const attempt = async (cacheMode) => {
    let response;
    try {
      response = await fetchImpl(url, { cache: cacheMode });
    } catch (err) {
      throw new ModelIntegrityError(`Could not read ${fileLabel}. ${err?.message || ''}`.trim(), fileLabel);
    }
    if (allowMissing && response?.status === 404) {
      throw new ModelMissingError(`${fileLabel} is not present on this device.`, fileLabel);
    }
    if (!response || !response.ok) {
      throw new ModelIntegrityError(`Could not load ${fileLabel} (HTTP ${response ? response.status : 'error'}).`, fileLabel);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== meta.bytes) {
      return {
        ok: false,
        error: new ModelIntegrityError(`${fileLabel} failed its integrity check (size ${bytes.length} ≠ ${meta.bytes}).`, fileLabel)
      };
    }
    const actual = await sha256Hex(bytes, cryptoImpl);
    if (actual.toLowerCase() !== meta.sha256.toLowerCase()) {
      const suffix = mismatchHint ? ` ${mismatchHint}` : '';
      return {
        ok: false,
        error: new ModelIntegrityError(`${fileLabel} failed its integrity check (SHA-256 mismatch).${suffix}`, fileLabel)
      };
    }
    return { ok: true, bytes };
  };

  const first = await attempt('force-cache');
  if (first.ok) return first.bytes;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    let retry = null;
    try {
      retry = await attempt('reload');
    } catch (_) {
      throw first.error;
    }
    if (retry.ok) return retry.bytes;
    throw retry.error;
  }
  throw first.error;
}

/** Verify vendored ORT runtime JS and WASM files against build-time SHA-256 metadata. */
export async function verifyOrtRuntimeFiles(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const cryptoImpl = deps.cryptoImpl || globalThis.crypto;
  const ortFiles = deps.ortFiles !== undefined ? deps.ortFiles : getTrustedIntegrity()?.ortFiles;
  if (!ortFiles || typeof ortFiles !== 'object') return { verified: false, checked: 0 };

  let checked = 0;
  for (const [name, meta] of Object.entries(ortFiles)) {
    if (!meta || !/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..')) {
      throw new ModelIntegrityError(`Invalid ORT runtime filename: ${name}`, `lib/ort/${name}`);
    }
    await fetchAndVerifyBytes(assetUrl(`lib/ort/${name}`), `lib/ort/${name}`, meta, {
      fetchImpl,
      cryptoImpl,
      allowMissing: false
    });
    checked += 1;
  }
  return { verified: true, checked };
}

export async function loadOrt() {
  if (!ortPromise) {
    ortPromise = (async () => {
      await verifyOrtRuntimeFiles();
      const moduleUrl = assetUrl('lib/ort/ort.all.min.mjs');
      const ort = await import(/* @vite-ignore */ moduleUrl);
      const env = ort.env;
      if (env && env.wasm) {
        env.wasm.wasmPaths = assetUrl('lib/ort/');
        const isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
        const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
        env.wasm.numThreads = isolated ? Math.max(1, Math.min(4, Math.floor(cores / 2))) : 1;
        env.wasm.proxy = false;
        env.wasm.simd = true;
      }
      if (env && env.logLevel) env.logLevel = 'error';
      return ort;
    })().catch((err) => {
      ortPromise = null;
      throw err;
    });
  }
  return ortPromise;
}

export function bytesToHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export async function sha256Hex(bytes, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl || !cryptoImpl.subtle) throw new ModelIntegrityError('SHA-256 verification is unavailable in this browser context.');
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await cryptoImpl.subtle.digest('SHA-256', data);
  return bytesToHex(digest);
}

/** Fetch a model and fail closed unless exact byte size and SHA-256 both match. */
export async function fetchVerifiedModel(meta, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const cryptoImpl = deps.cryptoImpl || globalThis.crypto;
  if (!meta || !meta.file) throw new ModelMissingError('No model entry is configured.', meta?.file || '');
  const url = assetUrl(meta.file);
  const verifiedBytes = await fetchAndVerifyBytes(url, meta.file, meta, {
    fetchImpl,
    cryptoImpl,
    allowMissing: true,
    mismatchHint: 'Re-generate the model or restore the original file.'
  });
  return { bytes: verifiedBytes, sha256: meta.sha256, meta };
}

export async function loadModelManifest(fetchImpl = fetch, deps = {}) {
  const trusted = deps.trustedIntegrity !== undefined
    ? deps.trustedIntegrity
    : (fetchImpl === fetch ? getTrustedIntegrity() : null);
  const cryptoImpl = deps.cryptoImpl || globalThis.crypto;
  let res;
  try {
    res = await fetchImpl(assetUrl('models/model-manifest.json'), { cache: 'no-cache' });
  } catch (err) {
    if (trusted?.modelManifestSha256) {
      throw new ModelIntegrityError(`Could not read models/model-manifest.json. ${err?.message || ''}`.trim(), 'models/model-manifest.json');
    }
    return { schemaVersion: 1, models: {} };
  }
  if (!res.ok) {
    if (trusted?.modelManifestSha256) {
      throw new ModelIntegrityError(`Could not load models/model-manifest.json (HTTP ${res.status}).`, 'models/model-manifest.json');
    }
    return { schemaVersion: 1, models: {} };
  }
  if (trusted?.modelManifestSha256) {
    const rawBytes = new Uint8Array(await res.arrayBuffer());
    if (typeof trusted.modelManifestBytes === 'number' && rawBytes.length !== trusted.modelManifestBytes) {
      throw new ModelIntegrityError(
        `models/model-manifest.json failed its integrity check (size ${rawBytes.length} ≠ ${trusted.modelManifestBytes}).`,
        'models/model-manifest.json'
      );
    }
    const actual = await sha256Hex(rawBytes, cryptoImpl);
    if (actual.toLowerCase() !== String(trusted.modelManifestSha256).toLowerCase()) {
      throw new ModelIntegrityError(
        'models/model-manifest.json failed its integrity check (SHA-256 mismatch).',
        'models/model-manifest.json'
      );
    }
    try {
      return JSON.parse(new TextDecoder().decode(rawBytes));
    } catch (_) {
      throw new ModelIntegrityError('models/model-manifest.json is not valid JSON.', 'models/model-manifest.json');
    }
  }
  try {
    return await res.json();
  } catch (_) {
    return { schemaVersion: 1, models: {} };
  }
}

async function hasUsableWebGpu() {
  try {
    if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') return false;
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch (_) {
    return false;
  }
}

async function hasUsableWebGl() {
  try {
    let canvas = null;
    if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
    } else if (typeof OffscreenCanvas === 'function') {
      canvas = new OffscreenCanvas(1, 1);
    }
    if (!canvas) return false;
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return false;
    try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch (_) { /* ignore */ }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Create an ORT inference session, trying WebGPU, then WebGL, then WASM.
 * Each EP is probed individually because ORT builds differ in EP support and
 * a single combined provider list can fail the whole session on some devices.
 */
export async function createSessionWithFallback(modelBytes, options = {}) {
  const ort = await loadOrt();
  const chain = options.providers || ['webgpu', 'webgl', 'wasm'];
  const errors = [];
  let probedGpu = null;
  let probedGl = null;

  for (const ep of chain) {
    if (ep === 'webgpu') {
      if (probedGpu === null) probedGpu = await hasUsableWebGpu();
      if (!probedGpu) { errors.push('webgpu: no adapter'); continue; }
    }
    if (ep === 'webgl') {
      if (probedGl === null) probedGl = await hasUsableWebGl();
      if (!probedGl) { errors.push('webgl: unavailable'); continue; }
    }
    const t0 = performance.now();
    try {
      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: [ep],
        graphOptimizationLevel: 'all',
        executionMode: 'sequential',
        enableCpuMemArena: true,
        enableMemPattern: true
      });
      activeProvider = ep;
      return { ort, session, provider: ep, initMs: Math.round(performance.now() - t0), errors };
    } catch (err) {
      errors.push(`${ep}: ${err?.message || err}`);
      try { console.warn(`[BeanCounter] ${ep} session failed, trying next provider`, err); } catch (_) { /* ignore */ }
    }
  }
  throw new Error(`Could not initialize on-device inference. ${errors.join(' | ')}`);
}

export function getActiveProvider() {
  return activeProvider;
}

export function resetRuntimeForTests() {
  ortPromise = null;
  activeProvider = null;
}

// ---------------------------------------------------------------------------
// Float16 helpers (ORT Web represents float16 tensors as Uint16Array bits)
// ---------------------------------------------------------------------------

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);

export function float32ToFloat16(value) {
  _f32[0] = value;
  const x = _u32[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x0200 : 0);
  let e = exp - 127 + 15;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant = (mant | 0x800000) >> (1 - e);
    return sign | ((mant + 0x1000) >> 13);
  }
  return sign | (e << 10) | ((mant + 0x1000) >> 13);
}

export function float32ArrayToFloat16(input) {
  const out = new Uint16Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = float32ToFloat16(input[i]);
  return out;
}

export function float16ToFloat32(bits) {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (mant / 1024);
  if (exp === 31) return mant ? NaN : sign * Infinity;
  return sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
}

/** Normalise an ORT tensor's data into a plain float array for decoding. */
export function tensorDataToFloat(data, typeHint = '') {
  if (!data) return new Float32Array(0);
  if (data instanceof Float32Array) return data;
  if (Array.isArray(data)) return Float32Array.from(data);
  const ctorName = data.constructor ? data.constructor.name : '';
  if (ctorName === 'Float16Array' || ctorName === 'Float64Array') return Float32Array.from(data);
  if (data instanceof Uint16Array && !String(typeHint).toLowerCase().includes('uint16')) {
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = float16ToFloat32(data[i]);
    return out;
  }
  return Float32Array.from(data);
}
