import { ModelIntegrityError, ModelMissingError } from './ort-runtime.js';

export function supportsInferenceWorker() {
  return (
    typeof window !== 'undefined' &&
    typeof Worker === 'function' &&
    typeof OffscreenCanvas === 'function' &&
    typeof createImageBitmap === 'function'
  );
}

function currentBaseUrl() {
  try {
    if (typeof document !== 'undefined' && document.baseURI) {
      return new URL('./', document.baseURI).href;
    }
    if (typeof location !== 'undefined' && location.href) {
      return new URL('./', location.href).href;
    }
  } catch (_) { /* ignore */ }
  return '';
}

function reviveError(errObj) {
  const msg = errObj?.message || 'Inference worker error';
  if (errObj?.name === 'ModelIntegrityError') return new ModelIntegrityError(msg, errObj.fileName || '');
  if (errObj?.name === 'ModelMissingError') return new ModelMissingError(msg, errObj.fileName || '');
  const e = new Error(msg);
  if (errObj?.name) e.name = errObj.name;
  return e;
}

/**
 * Manages a single shared Inference Web Worker with per-call timeouts,
 * cancellation, and automatic restart on timeout or unexpected worker crash.
 */
class InferenceWorkerClient {
  constructor() {
    this.worker = null;
    this.seq = 0;
    this.pending = new Map();
    this.disabled = false;
  }

  _ensureWorker() {
    if (this.disabled || !supportsInferenceWorker()) return null;
    if (!this.worker) {
      try {
        const w = new Worker(new URL('./inference-worker.js', import.meta.url), { type: 'module' });
        w.addEventListener('message', (e) => this._onMessage(e));
        w.addEventListener('error', (e) => {
          const reason = new Error(e?.message || 'Inference worker crashed.');
          reason.name = 'WorkerUnavailable';
          this._resetWorker(reason);
        });
        w.addEventListener('messageerror', () => {
          this._resetWorker(new Error('Inference worker message deserialization failed.'));
        });
        this.worker = w;
      } catch (_) {
        this.disabled = true;
        return null;
      }
    }
    return this.worker;
  }

  _onMessage(event) {
    const { id, ok, result, error, meta } = event.data || {};
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(result);
    else {
      const err = reviveError(error);
      if (meta) err.workerMeta = meta;
      entry.reject(err);
    }
  }

  _resetWorker(reason) {
    if (this.worker) {
      try { this.worker.terminate(); } catch (_) { /* ignore */ }
      this.worker = null;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  }

  /** Send a request to the worker with a hard timeout and optional transferables. */
  call(type, payload = {}, { timeoutMs = 45000, transfer = [] } = {}) {
    const worker = this._ensureWorker();
    if (!worker) {
      const err = new Error('Inference worker unavailable.');
      err.name = 'WorkerUnavailable';
      return Promise.reject(err);
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        const err = new Error(`Inference operation (${type}) timed out after ${Math.round(timeoutMs / 1000)}s and was restarted.`);
        err.name = 'InferenceTimeoutError';
        this._resetWorker(err);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ id, type, payload: { ...payload, baseUrl: currentBaseUrl() } }, transfer);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  terminate() {
    this._resetWorker(new Error('Inference worker terminated.'));
  }
}

let sharedClient = null;

export function getInferenceWorkerClient() {
  if (!sharedClient) sharedClient = new InferenceWorkerClient();
  return sharedClient;
}
