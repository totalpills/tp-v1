import { el, icon, clear } from '../utils/dom.js';
import { releaseCanvas } from '../vision/canvas-helper.js';
import {
  detectBarcodeFromCanvas, matchBarcodeOffline, parseMedicationBarcode
} from '../vision/barcode.js';
import { formatDrugLabel } from '../utils/drug-catalog.js';

/**
 * Reusable inline barcode scanner controller (camera selector, live video loop,
 * and photo-import lookup) shared by both the bottle barcode modal and the
 * Manage custom medications form.
 */
export function createBarcodeScannerController({
  canUseLiveCamera,
  loadPhotoFile,
  preferredCameraId = '',
  onSaveCameraPrefs = null,
  onDetected = null,
  onRunningChange = null,
  toast = null,
  idPrefix = 'barcode'
} = {}) {
  let stream = null;
  let videoEl = null;
  let statusPillEl = null;
  let pollTimer = null;
  let sampleCanvas = null;
  let destroyed = false;
  let preferredDeviceId = String(preferredCameraId || '');

  const isRunning = () => Boolean(stream);

  const stopCamera = () => {
    const wasRunning = Boolean(stream || pollTimer !== null || !cameraWrap.hidden);
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (sampleCanvas) {
      releaseCanvas(sampleCanvas);
      sampleCanvas = null;
    }
    try { stream?.getTracks?.().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
    stream = null;
    if (videoEl) {
      try { videoEl.srcObject = null; } catch (_) { /* ignore */ }
    }
    cameraWrap.hidden = true;
    clear(cameraWrap);
    if (wasRunning) onRunningChange?.(false);
  };

  const deviceSelectEl = el('select', {
    id: `${idPrefix}-device-select`,
    class: 'input select-input camera-device-select',
    'aria-label': 'Select barcode camera',
    on: {
      change: (ev) => {
        const nextId = String(ev.target.value || '');
        if (!nextId || nextId === preferredDeviceId) return;
        preferredDeviceId = nextId;
        onSaveCameraPrefs?.({ preferredCameraId: nextId });
        if (stream || !cameraWrap.hidden) startCamera();
      }
    }
  });

  const deviceRowEl = el('div', {
    class: 'camera-device-row barcode-device-row',
    id: `${idPrefix}-device-row`,
    hidden: true
  },
    el('label', { class: 'muted-small', for: `${idPrefix}-device-select`, text: 'Camera:' }),
    deviceSelectEl
  );

  const cameraWrap = el('div', { class: 'barcode-camera-wrap', id: `${idPrefix}-camera-wrap`, hidden: true });

  const photoInput = el('input', {
    type: 'file',
    id: `${idPrefix}-photo-input`,
    class: 'visually-hidden',
    accept: 'image/*',
    tabindex: '-1',
    'aria-hidden': 'true'
  });

  const refreshDevices = async () => {
    if (destroyed || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      const activeTrackId = stream?.getVideoTracks?.()[0]?.getSettings?.()?.deviceId || '';
      clear(deviceSelectEl);
      cams.forEach((cam, idx) => {
        deviceSelectEl.appendChild(el('option', { value: cam.deviceId, text: cam.label || `Camera ${idx + 1}` }));
      });
      const showRow = cams.length > 1 || (cams.length >= 1 && Boolean(stream));
      deviceRowEl.hidden = !showRow;
      if (activeTrackId && cams.some((c) => c.deviceId === activeTrackId)) {
        deviceSelectEl.value = activeTrackId;
        preferredDeviceId = activeTrackId;
      } else if (preferredDeviceId && cams.some((c) => c.deviceId === preferredDeviceId)) {
        deviceSelectEl.value = preferredDeviceId;
      }
    } catch (_) {
      deviceRowEl.hidden = true;
    }
  };

  const acquireStream = async () => {
    const baseVideo = preferredDeviceId
      ? { deviceId: { exact: preferredDeviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      : { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } };
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: false, video: baseVideo });
    } catch (err) {
      if (preferredDeviceId && (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError')) {
        preferredDeviceId = '';
        onSaveCameraPrefs?.({ preferredCameraId: '' });
        toast?.('Saved camera not found – using default camera.', 'warning', 3500);
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
        });
      }
      throw err;
    }
  };

  const startCamera = async () => {
    if (destroyed) return;
    if (!canUseLiveCamera?.()) {
      photoInput.click();
      return;
    }
    stopCamera();
    cameraWrap.hidden = false;
    clear(cameraWrap);
    videoEl = el('video', { class: 'camera-video barcode-video', autoplay: true, playsinline: true, muted: true });
    statusPillEl = el('div', {
      class: 'barcode-status-pill',
      id: `${idPrefix}-status-pill`,
      role: 'status',
      text: 'Starting camera…'
    });
    const stopBtn = el('button', {
      type: 'button',
      class: 'icon-btn barcode-stop-btn',
      'aria-label': 'Stop barcode camera',
      title: 'Stop camera',
      on: { click: () => stopCamera() }
    }, icon('x', 15));
    cameraWrap.append(
      videoEl,
      el('div', { class: 'barcode-guide-line', 'aria-hidden': 'true' }),
      stopBtn,
      statusPillEl
    );
    onRunningChange?.(true);
    try {
      const acquired = await acquireStream();
      if (destroyed) {
        try { acquired.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
        return;
      }
      stream = acquired;
      videoEl.srcObject = stream;
      await videoEl.play().catch(() => {});
      await refreshDevices();
      if (statusPillEl) statusPillEl.textContent = 'Scanning… hold barcode steady';
      sampleCanvas = document.createElement('canvas');
      let busyDetect = false;
      pollTimer = setInterval(async () => {
        if (destroyed || busyDetect || !videoEl || !videoEl.videoWidth || !videoEl.videoHeight || !sampleCanvas) return;
        busyDetect = true;
        try {
          const vw = videoEl.videoWidth;
          const vh = videoEl.videoHeight;
          const scale = Math.min(1, 1024 / Math.max(vw, vh));
          const sw = Math.max(1, Math.round(vw * scale));
          const sh = Math.max(1, Math.round(vh * scale));
          if (sampleCanvas.width !== sw || sampleCanvas.height !== sh) {
            sampleCanvas.width = sw;
            sampleCanvas.height = sh;
          }
          const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(videoEl, 0, 0, sw, sh);
            const found = await detectBarcodeFromCanvas(sampleCanvas, { fast: true });
            if (found?.rawValue && !destroyed) {
              stopCamera();
              onDetected?.(found, 'camera');
            }
          }
        } finally {
          busyDetect = false;
        }
      }, 220);
    } catch (err) {
      stopCamera();
      toast?.(err?.name === 'NotAllowedError'
        ? 'Camera permission denied – import a barcode photo or type the code manually.'
        : (err?.message || 'Could not start barcode camera.'), 'warning', 4500);
    }
  };

  photoInput.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || destroyed) return;
    if (!loadPhotoFile) {
      toast?.('Photo import is unavailable.', 'error');
      return;
    }
    toast?.('Scanning photo for barcode…', 'info', 1800);
    try {
      const photo = await loadPhotoFile(file);
      let found = null;
      try {
        found = await detectBarcodeFromCanvas(photo.canvas, { fast: false });
      } finally {
        releaseCanvas(photo.canvas);
      }
      if (destroyed) return;
      if (found?.rawValue) {
        stopCamera();
        onDetected?.(found, 'photo');
      } else {
        toast?.('No barcode detected in that photo. Try a sharper close-up or enter the NDC/DIN manually.', 'warning', 4500);
      }
    } catch (err) {
      toast?.(`Could not scan barcode photo: ${err?.message || err}`, 'error');
    }
  });

  const onDeviceChange = () => {
    if (!destroyed) refreshDevices();
  };
  try { navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange); } catch (_) { /* ignore */ }
  refreshDevices();

  const destroy = () => {
    destroyed = true;
    try { navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange); } catch (_) { /* ignore */ }
    stopCamera();
  };

  return {
    deviceRowEl,
    cameraWrap,
    photoInput,
    startCamera,
    stopCamera,
    pickPhoto: () => photoInput.click(),
    refreshDevices,
    isRunning,
    destroy
  };
}

export async function openBarcodeScannerModal({
  showModal,
  canUseLiveCamera,
  loadPhotoFile,
  getReferences,
  getCustomDrugs,
  getCurrentStructured,
  onApplyDrug,
  onLinkBarcode,
  toast,
  preferredCameraId = '',
  onSaveCameraPrefs = null,
  initialCode = ''
}) {
  let lastCode = '';
  let lastMatch = null;
  let closeModal = null;

  const manualInput = el('input', {
    type: 'text',
    id: 'barcode-manual-input',
    class: 'input',
    placeholder: 'e.g. 00069-1540-68, 300691540684, or DIN',
    'aria-label': 'Barcode, NDC, or DIN'
  });

  const resultBox = el('div', { class: 'barcode-result-box', id: 'barcode-result-box', hidden: true });

  const scanner = createBarcodeScannerController({
    canUseLiveCamera,
    loadPhotoFile,
    preferredCameraId,
    onSaveCameraPrefs,
    toast,
    idPrefix: 'barcode',
    onDetected: (found, source) => {
      manualInput.value = found.rawValue;
      renderMatchResult(found.rawValue);
      if (source === 'photo') {
        toast?.(`Barcode detected (${found.format}).`, 'success', 2000);
      }
    }
  });

  const renderMatchResult = (code) => {
    const clean = String(code || '').trim();
    if (!clean) {
      resultBox.hidden = true;
      clear(resultBox);
      return;
    }
    lastCode = clean;
    const parsed = parseMedicationBarcode(clean);
    const match = matchBarcodeOffline(clean, {
      references: getReferences?.() || [],
      customDrugs: getCustomDrugs?.() || []
    });
    lastMatch = match;
    resultBox.hidden = false;
    clear(resultBox);

    if (match) {
      const display = match.label || formatDrugLabel(match.name, match.doseValue, match.doseUnit);
      resultBox.append(
        el('div', { class: 'banner banner-success barcode-match-card' },
          icon('check', 18),
          el('div', { class: 'banner-copy' },
            el('strong', { text: display }),
            el('span', { text: ` Matched offline (${match.source === 'custom' ? 'Custom drug' : match.matchType}) · ${parsed.raw}` })
          )
        ),
        el('button', {
          type: 'button',
          class: 'btn btn-primary btn-block',
          id: 'btn-barcode-apply',
          on: {
            click: () => {
              onApplyDrug?.(match);
              scanner.stopCamera();
              closeModal?.('applied');
            }
          }
        }, icon('check', 17), el('span', { text: 'Apply medication label' }))
      );
      return;
    }

    const current = getCurrentStructured?.() || {};
    const canLink = Boolean(current.name && current.name.trim());
    resultBox.append(
      el('div', { class: 'banner banner-warning' },
        icon('info', 18),
        el('div', { class: 'banner-copy' },
          el('strong', { text: `Scanned: ${parsed.raw}` }),
          el('span', { text: ` (${parsed.format.toUpperCase()}) – not found in your local catalog yet.` })
        )
      ),
      canLink
        ? el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-block',
            id: 'btn-barcode-link',
            on: {
              click: async () => {
                await onLinkBarcode?.(parsed.raw, current);
                scanner.stopCamera();
                closeModal?.('linked');
              }
            }
          }, icon('plus', 17), el('span', { text: `Link barcode to “${formatDrugLabel(current.name, current.doseValue, current.doseUnit)}”` }))
        : el('p', { class: 'field-help', text: 'Enter a medication name first to link this barcode for future offline autofill.' })
    );
  };

  const body = el('div', { class: 'form-stack' },
    el('p', { class: 'field-help', text: 'Scan a pill bottle barcode (1D UPC/EAN/Code128/39/ITF or 2D DataMatrix/QR) offline to match against your local catalog and linked custom medications. Nothing is sent over the network.' }),
    scanner.deviceRowEl,
    scanner.cameraWrap,
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', id: 'btn-barcode-camera', on: { click: () => scanner.startCamera() } },
        icon('camera', 16), el('span', { text: 'Live camera scan' })
      ),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-barcode-photo', on: { click: () => scanner.pickPhoto() } },
        icon('upload', 16), el('span', { text: 'Scan bottle photo' })
      ),
      scanner.photoInput
    ),
    el('form', {
      class: 'barcode-manual-row',
      on: {
        submit: (ev) => {
          ev.preventDefault();
          renderMatchResult(manualInput.value);
        }
      }
    },
      manualInput,
      el('button', { type: 'submit', class: 'btn btn-secondary btn-sm', id: 'btn-barcode-lookup', text: 'Look up' })
    ),
    resultBox
  );

  try {
    await showModal({
      title: 'Offline bottle barcode / NDC',
      size: 'sm',
      body,
      actions: [{ label: 'Close', value: null, class: 'btn-secondary' }],
      onOpen: ({ close }) => {
        closeModal = close;
        scanner.refreshDevices();
        if (initialCode) {
          manualInput.value = initialCode;
          renderMatchResult(initialCode);
        }
      }
    });
  } finally {
    scanner.destroy();
  }
  return { code: lastCode, match: lastMatch };
}
