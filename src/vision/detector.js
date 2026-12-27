import {
  decodeYoloOutput, demoDetections, CONFIDENCE_DEFAULT,
  computeClusterRoiWindows, shouldUseHighDensityTiling,
  computeOverlappingTileWindows, mergeTiledDetections,
  suppressContainedSubDetections, nms
} from './detections.js';
import {
  loadModelManifest, fetchVerifiedModel, createSessionWithFallback,
  float32ArrayToFloat16, tensorDataToFloat, ModelMissingError, ModelIntegrityError
} from './ort-runtime.js';
import { createCanvas, releaseCanvas } from './canvas-helper.js';
import { supportsInferenceWorker, getInferenceWorkerClient } from './worker-client.js';

const LETTERBOX_FILL = 114;

function isFp16Type(type) {
  return String(type || '').toLowerCase().includes('float16');
}

/**
 * Stage 1 detector with WebGPU → WebGL → WASM fallback, SHA-256 verification
 * and a clearly-labelled deterministic demo mode when the model is absent.
 */
export class DetectorEngine {
  constructor(deps = {}) {
    this.fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
    this.cryptoImpl = deps.cryptoImpl || globalThis.crypto;
    this.state = 'idle'; // idle | loading | ready | demo | missing | error
    this.provider = null;
    this.inputSize = 640;
    this.outputShape = null;
    this.modelFile = null;
    this.initMs = 0;
    this.error = null;
    this.missingReason = null;
    this.session = null;
    this.ort = null;
    this.inputName = 'images';
    this.outputName = 'output0';
    this.inputType = 'tensor(float)';
    this.outputType = 'tensor(float)';
    this.maxDetections = 1000;
    this.highResZoom = deps.highResZoom !== false;
    this.highDensityTiling = deps.highDensityTiling !== false;
    this.failedProviders = new Set();
    this._initPromise = null;
    this.useWorker = Boolean(
      deps.useWorker !== false &&
      supportsInferenceWorker() &&
      !deps.fetchImpl &&
      !deps.cryptoImpl
    );
  }

  get isModelReady() { return this.state === 'ready' && (this.useWorker || Boolean(this.session)); }
  get isDemo() { return this.state === 'demo'; }

  setOptions(opts = {}) {
    if (!opts) return;
    const patch = {};
    if (opts.highResZoom !== undefined) {
      this.highResZoom = Boolean(opts.highResZoom);
      patch.highResZoom = this.highResZoom;
    }
    if (opts.highDensityTiling !== undefined) {
      this.highDensityTiling = Boolean(opts.highDensityTiling);
      patch.highDensityTiling = this.highDensityTiling;
    }
    if (this.useWorker && Object.keys(patch).length > 0) {
      getInferenceWorkerClient()
        .call('DETECTOR_SET_OPTIONS', patch, { timeoutMs: 5000 })
        .catch(() => {});
    }
  }

  _syncMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    if (meta.state) this.state = meta.state;
    if (meta.provider !== undefined) this.provider = meta.provider;
    if (meta.modelFile !== undefined) this.modelFile = meta.modelFile;
    if (meta.inputSize !== undefined) this.inputSize = meta.inputSize;
    if (meta.initMs !== undefined) this.initMs = meta.initMs;
    if (meta.error !== undefined) this.error = meta.error;
    if (meta.missingReason !== undefined) this.missingReason = meta.missingReason;
  }

  statusSummary() {
    if (this.state === 'ready') return { mode: 'ai', label: `On-device AI · ${String(this.provider || '').toUpperCase()}`, detail: `${this.modelFile || 'detector'} · ${this.inputSize}px${this.useWorker ? ' · Worker' : ''}` };
    if (this.state === 'demo') return { mode: 'demo', label: 'Demo mode', detail: 'Simulated detections for testing – not a real count.' };
    if (this.state === 'missing') return { mode: 'missing', label: 'Demo available', detail: this.missingReason || 'Detector model not installed; use Demo mode.' };
    if (this.state === 'error') return { mode: 'error', label: 'Model error', detail: this.error || 'Detector model could not be loaded.' };
    if (this.state === 'loading') return { mode: 'loading', label: 'Loading detector…', detail: 'Verifying and initializing the on-device model.' };
    return { mode: 'idle', label: 'Detector idle', detail: 'Ready to check the on-device model.' };
  }

  enableDemo() {
    this.disposeSession();
    this.state = 'demo';
    this.provider = 'demo';
    this.error = null;
    if (this.useWorker) {
      getInferenceWorkerClient().call('DETECTOR_DEMO', {}, { timeoutMs: 5000 }).catch(() => {});
    }
    return this.statusSummary();
  }

  disposeSession() {
    if (this.session) {
      try { this.session.release?.(); } catch (_) { /* ignore */ }
    }
    this.session = null;
  }

  /** Tear down and retry model verification/initialization (e.g. after switching back from demo). */
  async reload() {
    this.disposeSession();
    this.state = 'idle';
    this.provider = null;
    this.error = null;
    this.missingReason = null;
    this._initPromise = null;
    this.failedProviders.clear();
    if (this.useWorker) {
      this.state = 'loading';
      try {
        const res = await getInferenceWorkerClient().call('DETECTOR_RELOAD', {}, { timeoutMs: 60000 });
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
      if (err instanceof ModelIntegrityError) {
        this.state = 'error';
        this.error = err.message;
      } else {
        this.state = 'error';
        this.error = err?.message || String(err);
      }
      return this.statusSummary();
    });
    return this._initPromise;
  }

  async _initInternal() {
    if (this.state === 'demo' || this.state === 'ready') return this.statusSummary();
    this.state = 'loading';
    this.error = null;
    if (this.useWorker) {
      try {
        const res = await getInferenceWorkerClient().call('DETECTOR_INIT', {}, { timeoutMs: 60000 });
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
    const models = (manifest && manifest.models) || {};
    const candidates = [models.detector, models.detectorFp32].filter(Boolean);
    if (!candidates.length) {
      this.state = 'missing';
      this.missingReason = 'No detector model is listed in models/model-manifest.json. Demo mode is available.';
      return this.statusSummary();
    }

    let sawMissing = 0;
    let sawIntegrityError = null;
    let lastRuntimeError = null;
    const tStart = performance.now();

    for (const meta of candidates) {
      let verified;
      try {
        verified = await fetchVerifiedModel(meta, { fetchImpl: this.fetchImpl, cryptoImpl: this.cryptoImpl });
      } catch (err) {
        if (err instanceof ModelMissingError) { sawMissing += 1; continue; }
        if (err instanceof ModelIntegrityError) { sawIntegrityError = err; break; }
        lastRuntimeError = err;
        continue;
      }
      // Per-candidate provider failures: a provider that cannot execute the fp16
      // graph must stay eligible for the fp32 fallback candidate.
      const failedForModel = new Set();
      while (true) {
        const preferred = ['webgpu', 'webgl', 'wasm'].filter((ep) => !failedForModel.has(ep));
        if (!preferred.length) break;
        let sessionInfo;
        try {
          sessionInfo = await createSessionWithFallback(verified.bytes, { providers: preferred });
        } catch (err) {
          lastRuntimeError = err;
          break;
        }
        this.ort = sessionInfo.ort;
        this.session = sessionInfo.session;
        this.provider = sessionInfo.provider;
        this.modelFile = meta.file;
        this.inputSize = Number(meta.inputSize || meta.inputShape?.[2] || 640);
        this.inputName = meta.inputName || this.session.inputNames?.[0] || 'images';
        this.outputName = meta.outputName || this.session.outputNames?.[0] || 'output0';
        this.inputType = meta.inputType || 'tensor(float)';
        this.outputType = meta.outputType || '';
        this.outputShape = meta.outputShape || null;
        try {
          const w = this._warmupCanvas();
          try {
            await this._runSession(w);
          } finally {
            releaseCanvas(w);
          }
        } catch (err) {
          // The EP could create a session but cannot execute this graph; try the next EP for this model.
          failedForModel.add(sessionInfo.provider);
          lastRuntimeError = err;
          this.disposeSession();
          this.provider = null;
          continue;
        }
        this.state = 'ready';
        this.initMs = Math.round(performance.now() - tStart);
        return this.statusSummary();
      }
      // All providers failed for this candidate (e.g. fp16 unsupported) – try the next model file.
    }

    if (sawIntegrityError) {
      this.state = 'error';
      this.error = sawIntegrityError.message;
      return this.statusSummary();
    }
    if (sawMissing === candidates.length) {
      this.state = 'missing';
      this.missingReason = `Detector model is not installed (${candidates.map((c) => c.file).join(', ')}). Demo mode is available.`;
      return this.statusSummary();
    }
    this.state = 'error';
    this.error = `The on-device detector could not start. ${lastRuntimeError?.message || ''}`.trim();
    return this.statusSummary();
  }

  _warmupCanvas() {
    const c = createCanvas(this.inputSize, this.inputSize);
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('Could not acquire 2D context for detector warmup.');
    ctx.fillStyle = `rgb(${LETTERBOX_FILL},${LETTERBOX_FILL},${LETTERBOX_FILL})`;
    ctx.fillRect(0, 0, this.inputSize, this.inputSize);
    return c;
  }

  _prepareInput(sourceCanvas) {
    const S = this.inputSize;
    const W = sourceCanvas.width;
    const H = sourceCanvas.height;
    const scale = Math.min(S / W, S / H);
    const newW = Math.max(1, Math.round(W * scale));
    const newH = Math.max(1, Math.round(H * scale));
    const padX = Math.floor((S - newW) / 2);
    const padY = Math.floor((S - newH) / 2);

    const canvas = createCanvas(S, S);
    let data;
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Could not acquire 2D context for detector preprocessing.');
      ctx.fillStyle = `rgb(${LETTERBOX_FILL},${LETTERBOX_FILL},${LETTERBOX_FILL})`;
      ctx.fillRect(0, 0, S, S);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(sourceCanvas, 0, 0, W, H, padX, padY, newW, newH);
      data = ctx.getImageData(0, 0, S, S).data;
    } finally {
      releaseCanvas(canvas);
    }

    const plane = S * S;
    const f32 = new Float32Array(3 * plane);
    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      f32[i] = data[p] / 255;
      f32[plane + i] = data[p + 1] / 255;
      f32[2 * plane + i] = data[p + 2] / 255;
    }
    let tensorData = f32;
    let tensorType = 'float32';
    if (isFp16Type(this.inputType)) {
      tensorData = float32ArrayToFloat16(f32);
      tensorType = 'float16';
    }
    return { tensorData, tensorType, dims: [1, 3, S, S], scale, padX, padY };
  }

  async _runSinglePass(canvas, offsetX = 0, offsetY = 0) {
    const prepared = this._prepareInput(canvas);
    let tensor = null;
    let out = null;
    try {
      tensor = new this.ort.Tensor(prepared.tensorType, prepared.tensorData, prepared.dims);
      const results = await this.session.run({ [this.inputName]: tensor });
      out = results[this.outputName] || results[Object.keys(results)[0]];
      if (!out) throw new Error('Detector returned no tensors');
      const outType = out.type || this.outputType || 'tensor(float)';
      const data = tensorDataToFloat(out.data, outType);
      const rawDetections = decodeYoloOutput(data, out.dims, {
        scale: prepared.scale,
        padX: prepared.padX,
        padY: prepared.padY,
        confThreshold: 0.01,
        iouThreshold: 0.62,
        classCount: 1,
        maxDetections: this.maxDetections
      });
      const detections = (offsetX || offsetY)
        ? rawDetections.map((d) => ({
            ...d,
            x1: d.x1 + offsetX,
            y1: d.y1 + offsetY,
            x2: d.x2 + offsetX,
            y2: d.y2 + offsetY
          }))
        : rawDetections;
      return { detections, rawOutputShape: Array.from(out.dims || []) };
    } finally {
      try { tensor?.dispose?.(); } catch (_) { /* ignore */ }
      try { out?.dispose?.(); } catch (_) { /* ignore */ }
    }
  }

  async _runSession(sourceCanvas) {
    if (!this.session || !this.ort) throw new Error('Detector session is not initialized');
    const origW = sourceCanvas.width;
    const origH = sourceCanvas.height;
    // Normalize portrait photos (H > W) to landscape (90° CCW) where the detector
    // achieves higher tight-cluster recall, then map boxes back to native coordinates.
    let workCanvas = sourceCanvas;
    let rotatedPortrait = false;
    if (origH > origW && origW >= 32 && origH >= 32) {
      const rot = createCanvas(origH, origW);
      const rctx = rot.getContext('2d');
      if (rctx) {
        rctx.translate(0, origW);
        rctx.rotate(-Math.PI / 2);
        rctx.drawImage(sourceCanvas, 0, 0);
        workCanvas = rot;
        rotatedPortrait = true;
      } else {
        releaseCanvas(rot);
      }
    }

    try {
      const pass1 = await this._runSinglePass(workCanvas, 0, 0);
      let detections = pass1.detections;
      let zoomPasses = 0;
      let tilePasses = 0;

      if (
        this.highDensityTiling !== false &&
        shouldUseHighDensityTiling(pass1.detections, workCanvas.width, workCanvas.height)
      ) {
        const tiles = computeOverlappingTileWindows(workCanvas.width, workCanvas.height, { grid: 2, overlapRatio: 0.18 });
        if (tiles.length > 0) {
          const tileBatches = [];
          for (const tile of tiles) {
            let tileCanvas = null;
            try {
              tileCanvas = createCanvas(tile.tw, tile.th);
              const tctx = tileCanvas.getContext('2d');
              if (!tctx) continue;
              tctx.drawImage(workCanvas, tile.tx1, tile.ty1, tile.tw, tile.th, 0, 0, tile.tw, tile.th);
              const passTile = await this._runSinglePass(tileCanvas, tile.tx1, tile.ty1);
              tileBatches.push({ tile, detections: passTile.detections });
              tilePasses += 1;
            } finally {
              releaseCanvas(tileCanvas);
            }
          }
          if (tileBatches.length > 0) {
            detections = mergeTiledDetections(
              pass1.detections,
              tileBatches,
              workCanvas.width,
              workCanvas.height,
              { maxDetections: this.maxDetections }
            );
          }
        }
      } else if (this.highResZoom !== false && workCanvas.width >= 32 && workCanvas.height >= 32) {
        const windows = computeClusterRoiWindows(
          pass1.detections,
          workCanvas.width,
          workCanvas.height,
          this.inputSize
        );
        if (windows.length > 0) {
          const centerInside = (d, box) => {
            const cx = (d.x1 + d.x2) / 2;
            const cy = (d.y1 + d.y2) / 2;
            return cx >= box.x1 && cx <= box.x2 && cy >= box.y1 && cy <= box.y2;
          };
          const merged = pass1.detections.filter((d) => !windows.some((w) => centerInside(d, w.inner)));
          for (const w of windows) {
            let roiCanvas = null;
            try {
              roiCanvas = createCanvas(w.rw, w.rh);
              const rctx = roiCanvas.getContext('2d');
              if (!rctx) continue;
              rctx.drawImage(workCanvas, w.rx1, w.ry1, w.rw, w.rh, 0, 0, w.rw, w.rh);
              const passRoi = await this._runSinglePass(roiCanvas, w.rx1, w.ry1);
              for (const d of passRoi.detections) {
                if (centerInside(d, w.inner)) merged.push(d);
              }
              zoomPasses += 1;
            } finally {
              releaseCanvas(roiCanvas);
            }
          }
          detections = suppressContainedSubDetections(nms(merged, 0.62, this.maxDetections));
        }
      }

      if (rotatedPortrait) {
        detections = detections.map((d) => ({
          ...d,
          x1: Math.max(0, origW - d.y2),
          y1: Math.max(0, d.x1),
          x2: Math.min(origW, origW - d.y1),
          y2: Math.min(origH, d.x2)
        }));
      }

      return {
        detections,
        provider: this.provider,
        mode: 'ai',
        inputSize: this.inputSize,
        zoomPasses,
        tilePasses,
        rawOutputShape: pass1.rawOutputShape
      };
    } finally {
      if (rotatedPortrait) releaseCanvas(workCanvas);
    }
  }

  /** Run Stage 1. Throws on model errors; uses demo generator when in demo mode. */
  async detect(sourceCanvas) {
    if (this.state === 'demo') {
      return {
        detections: demoDetections(sourceCanvas.width, sourceCanvas.height),
        provider: 'demo',
        mode: 'demo',
        inputSize: null
      };
    }
    if (this.state === 'idle' || this.state === 'loading') await this.init();
    if (this.state === 'missing') {
      // Caller decides whether to request demo; keep the missing status explicit.
      throw new ModelMissingError(this.missingReason || 'Detector model is missing.');
    }
    if (this.state === 'error') throw new Error(this.error || 'Detector model error');
    if (this.state !== 'ready') {
      throw new Error(this.missingReason || 'Detector is not ready');
    }
    if (this.useWorker) {
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(sourceCanvas);
        const res = await getInferenceWorkerClient().call('DETECTOR_DETECT', { bitmap }, { timeoutMs: 30000, transfer: [bitmap] });
        bitmap = null;
        this._syncMeta(res?.meta);
        return res.data;
      } catch (err) {
        try { bitmap?.close?.(); } catch (_) { /* ignore */ }
        if (err?.name === 'WorkerUnavailable') {
          this.useWorker = false;
          this._initPromise = null;
          this.state = 'idle';
          await this.init();
          if (this.state === 'ready') return this._runSession(sourceCanvas);
        }
        throw err;
      }
    }
    return this._runSession(sourceCanvas);
  }

  /**
   * Fast single-pass preview detector for live viewfinder outlines.
   * Never triggers Cluster-ROI zoom or 2x2 high-density tiling.
   */
  async detectPreview(sourceCanvas, { threshold = CONFIDENCE_DEFAULT } = {}) {
    if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) {
      return { detections: [], mode: this.state };
    }
    if (this.state === 'demo') {
      return {
        detections: demoDetections(sourceCanvas.width, sourceCanvas.height).filter((d) => d.score >= threshold),
        mode: 'demo'
      };
    }
    if (this.state !== 'ready') {
      return { detections: [], mode: this.state };
    }
    if (this.useWorker) {
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(sourceCanvas);
        const res = await getInferenceWorkerClient().call(
          'DETECTOR_PREVIEW',
          { bitmap, options: { threshold } },
          { timeoutMs: 8000, transfer: [bitmap] }
        );
        bitmap = null;
        this._syncMeta(res?.meta);
        return res.data;
      } catch (err) {
        try { bitmap?.close?.(); } catch (_) { /* ignore */ }
        return { detections: [], mode: this.state };
      }
    }
    const pass = await this._runSinglePass(sourceCanvas, 0, 0);
    return {
      detections: pass.detections.filter((d) => d.score >= threshold),
      mode: 'ai'
    };
  }
}

/** Convenience: an already-demo engine for tests/previews. */
export function createDemoDetector() {
  const engine = new DetectorEngine();
  engine.enableDemo();
  return engine;
}
