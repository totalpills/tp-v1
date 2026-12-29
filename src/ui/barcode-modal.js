import { el, icon, clear } from '../utils/dom.js';
import { releaseCanvas } from '../vision/canvas-helper.js';
import {
  detectBarcodeFromCanvas, matchBarcodeOffline, parseMedicationBarcode
} from '../vision/barcode.js';
import { formatDrugLabel } from '../utils/drug-catalog.js';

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
  initialCode = ''
}) {
  let stream = null;
  let videoEl = null;
  let pollTimer = null;
  let sampleCanvas = null;
  let modalClosed = false;
  let lastCode = '';
  let lastMatch = null;
  let closeModal = null;

  const stopCamera = () => {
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
  };

  const manualInput = el('input', {
    type: 'text',
    id: 'barcode-manual-input',
    class: 'input',
    placeholder: 'e.g. 00069-1540-68, 300691540684, or DIN',
    'aria-label': 'Barcode, NDC, or DIN'
  });

  const resultBox = el('div', { class: 'barcode-result-box', id: 'barcode-result-box', hidden: true });
  const cameraWrap = el('div', { class: 'barcode-camera-wrap', hidden: true });
  const photoInput = el('input', {
    type: 'file',
    id: 'barcode-photo-input',
    class: 'visually-hidden',
    accept: 'image/*',
    tabindex: '-1',
    'aria-hidden': 'true'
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
              stopCamera();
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
                stopCamera();
                closeModal?.('linked');
              }
            }
          }, icon('plus', 17), el('span', { text: `Link barcode to “${formatDrugLabel(current.name, current.doseValue, current.doseUnit)}”` }))
        : el('p', { class: 'field-help', text: 'Enter a medication name first to link this barcode for future offline autofill.' })
    );
  };

  photoInput.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    try {
      const photo = await loadPhotoFile(file);
      const found = await detectBarcodeFromCanvas(photo.canvas);
      releaseCanvas(photo.canvas);
      if (found?.rawValue) {
        manualInput.value = found.rawValue;
        renderMatchResult(found.rawValue);
        toast?.(`Barcode detected (${found.format}).`, 'success', 2000);
      } else {
        toast?.('No barcode detected in that photo. Try a sharper close-up or type the NDC/DIN below.', 'warning', 4500);
      }
    } catch (err) {
      toast?.(`Could not scan barcode photo: ${err?.message || err}`, 'error');
    }
  });

  const startLiveBarcode = async () => {
    if (!canUseLiveCamera?.()) {
      photoInput.click();
      return;
    }
    stopCamera();
    cameraWrap.hidden = false;
    clear(cameraWrap);
    videoEl = el('video', { class: 'camera-video barcode-video', autoplay: true, playsinline: true, muted: true });
    cameraWrap.append(
      videoEl,
      el('div', { class: 'barcode-guide-line', 'aria-hidden': 'true' })
    );
    try {
      const acquired = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
      });
      if (modalClosed) {
        try { acquired.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
        return;
      }
      stream = acquired;
      videoEl.srcObject = stream;
      await videoEl.play().catch(() => {});
      sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 640;
      sampleCanvas.height = 360;
      let busyDetect = false;
      pollTimer = setInterval(async () => {
        if (modalClosed || busyDetect || !videoEl || !videoEl.videoWidth || !sampleCanvas) return;
        busyDetect = true;
        try {
          const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(videoEl, 0, 0, sampleCanvas.width, sampleCanvas.height);
            const found = await detectBarcodeFromCanvas(sampleCanvas);
            if (found?.rawValue && !modalClosed) {
              manualInput.value = found.rawValue;
              stopCamera();
              cameraWrap.hidden = true;
              renderMatchResult(found.rawValue);
            }
          }
        } finally {
          busyDetect = false;
        }
      }, 280);
    } catch (err) {
      cameraWrap.hidden = true;
      toast?.(err?.name === 'NotAllowedError'
        ? 'Camera permission denied – upload a bottle photo or enter NDC/DIN manually.'
        : (err?.message || 'Could not start barcode camera.'), 'warning', 4500);
    }
  };

  const body = el('div', { class: 'form-stack' },
    el('p', { class: 'field-help', text: 'Scan a pill bottle barcode offline to match against your local catalog and linked custom medications. Nothing is sent over the network.' }),
    cameraWrap,
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', id: 'btn-barcode-camera', on: { click: () => startLiveBarcode() } },
        icon('camera', 16), el('span', { text: 'Live camera scan' })
      ),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-barcode-photo', on: { click: () => photoInput.click() } },
        icon('upload', 16), el('span', { text: 'Scan bottle photo' })
      ),
      photoInput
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
        if (initialCode) {
          manualInput.value = initialCode;
          renderMatchResult(initialCode);
        }
      }
    });
  } finally {
    modalClosed = true;
    stopCamera();
  }
  return { code: lastCode, match: lastMatch };
}
