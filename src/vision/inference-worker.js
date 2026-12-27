import { setAssetBaseUrl } from './ort-runtime.js';
import { DetectorEngine } from './detector.js';
import { IdentifierEngine } from './identifier.js';
import { bitmapToCanvas, releaseCanvas } from './canvas-helper.js';

let detector = null;
let identifier = null;

function getDetector() {
  if (!detector) detector = new DetectorEngine({ useWorker: false });
  return detector;
}

function getIdentifier() {
  if (!identifier) identifier = new IdentifierEngine({ useWorker: false });
  return identifier;
}

function detectorMeta(d) {
  return {
    state: d.state,
    provider: d.provider,
    modelFile: d.modelFile,
    inputSize: d.inputSize,
    initMs: d.initMs,
    error: d.error,
    missingReason: d.missingReason
  };
}

function identifierMeta(id) {
  return {
    state: id.state,
    provider: id.provider,
    modelFile: id.modelFile,
    inputSize: id.inputSize,
    outputSize: id.outputSize,
    initMs: id.initMs,
    error: id.error,
    missingReason: id.missingReason
  };
}

self.addEventListener('message', async (event) => {
  const { id, type, payload } = event.data || {};
  if (!id || !type) return;
  try {
    if (payload && payload.baseUrl) {
      setAssetBaseUrl(payload.baseUrl);
    }

    if (type === 'DETECTOR_INIT') {
      const d = getDetector();
      const summary = await d.init();
      self.postMessage({ id, ok: true, result: { summary, meta: detectorMeta(d) } });
      return;
    }

    if (type === 'DETECTOR_RELOAD') {
      const d = getDetector();
      const summary = await d.reload();
      self.postMessage({ id, ok: true, result: { summary, meta: detectorMeta(d) } });
      return;
    }

    if (type === 'DETECTOR_DEMO') {
      const d = getDetector();
      const summary = d.enableDemo();
      self.postMessage({ id, ok: true, result: { summary, meta: detectorMeta(d) } });
      return;
    }

    if (type === 'DETECTOR_SET_OPTIONS') {
      const d = getDetector();
      d.setOptions(payload || {});
      self.postMessage({ id, ok: true, result: { meta: detectorMeta(d) } });
      return;
    }

    if (type === 'DETECTOR_DETECT') {
      const d = getDetector();
      const bitmap = payload?.bitmap;
      let canvas = null;
      try {
        canvas = bitmapToCanvas(bitmap);
        const result = await d.detect(canvas);
        self.postMessage({ id, ok: true, result: { data: result, meta: detectorMeta(d) } });
      } finally {
        try { bitmap?.close?.(); } catch (_) { /* ignore */ }
        releaseCanvas(canvas);
      }
      return;
    }

    if (type === 'DETECTOR_PREVIEW') {
      const d = getDetector();
      const bitmap = payload?.bitmap;
      let canvas = null;
      try {
        canvas = bitmapToCanvas(bitmap);
        const result = await d.detectPreview(canvas, payload?.options || {});
        self.postMessage({ id, ok: true, result: { data: result, meta: detectorMeta(d) } });
      } finally {
        try { bitmap?.close?.(); } catch (_) { /* ignore */ }
        releaseCanvas(canvas);
      }
      return;
    }

    if (type === 'IDENTIFIER_INIT') {
      const idEng = getIdentifier();
      const summary = await idEng.init();
      self.postMessage({ id, ok: true, result: { summary, meta: identifierMeta(idEng) } });
      return;
    }

    if (type === 'IDENTIFIER_RELOAD') {
      const idEng = getIdentifier();
      const summary = await idEng.reload();
      self.postMessage({ id, ok: true, result: { summary, meta: identifierMeta(idEng) } });
      return;
    }

    if (type === 'IDENTIFIER_IDENTIFY') {
      const idEng = getIdentifier();
      const bitmap = payload?.bitmap;
      let canvas = null;
      try {
        canvas = bitmapToCanvas(bitmap);
        const result = await idEng.identify(canvas, payload?.references || [], payload?.options || {});
        self.postMessage({ id, ok: true, result: { data: result, meta: identifierMeta(idEng) } });
      } finally {
        try { bitmap?.close?.(); } catch (_) { /* ignore */ }
        releaseCanvas(canvas);
      }
      return;
    }

    if (type === 'IDENTIFIER_IDENTIFY_MULTI') {
      const idEng = getIdentifier();
      const bitmaps = Array.isArray(payload?.bitmaps) ? payload.bitmaps : [];
      const canvases = [];
      try {
        for (const bm of bitmaps) canvases.push(bitmapToCanvas(bm));
        const result = await idEng.identifyMulti(canvases, payload?.references || [], payload?.options || {});
        self.postMessage({ id, ok: true, result: { data: result, meta: identifierMeta(idEng) } });
      } finally {
        for (const bm of bitmaps) { try { bm?.close?.(); } catch (_) { /* ignore */ } }
        for (const c of canvases) releaseCanvas(c);
      }
      return;
    }

    self.postMessage({ id, ok: false, error: { name: 'Error', message: `Unknown worker message type: ${type}` } });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: {
        name: err?.name || 'Error',
        message: err?.message || String(err),
        fileName: err?.fileName || ''
      },
      meta: type.startsWith('DETECTOR_') && detector
        ? detectorMeta(detector)
        : type.startsWith('IDENTIFIER_') && identifier
          ? identifierMeta(identifier)
          : null
    });
  }
});
