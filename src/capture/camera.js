import { el, icon } from '../utils/dom.js';
import { releaseCanvas } from '../vision/canvas-helper.js';
import { analyzeLiveFrame, createStillnessTracker } from '../vision/live-frame.js';

export function canUseLiveCamera() {
  try {
    return Boolean(
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      (window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    );
  } catch (_) {
    return false;
  }
}

export async function openLiveCameraModal({
  isBusy, triggerSystemCamera, getPhotoInput, showModal,
  loadPhotoFile, canvasToBlob, addTrayFromPhoto, setBusy, toast, setActiveCameraStop,
  detector = null, threshold = 0.45
}) {
  if (isBusy()) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    const photoInput = getPhotoInput?.();
    if (!triggerSystemCamera() && photoInput) photoInput.click();
    return;
  }
  let stream = null;
  let modalClosed = false;
  let capturedCanvas = null;
  let videoEl = null;
  let liveOverlayCanvas = null;
  let liveCountPill = null;
  let qualityPill = null;
  let stillnessFill = null;
  let autoShutterBtn = null;
  let liveOutlinesBtn = null;
  let errorText = null;
  let closeModal = null;
  let sampleTimer = null;
  let sampleCanvas = null;
  let previewCanvas = null;
  let prevGray = null;
  let autoShutter = false;
  let liveOutlines = false;
  let outlineLoopToken = 0;
  const stillnessTracker = createStillnessTracker({ requiredMs: 520, maxMotion: 3.8, minSharpness: 38 });

  const captureFullFrame = () => {
    if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return false;
    const c = document.createElement('canvas');
    c.width = videoEl.videoWidth;
    c.height = videoEl.videoHeight;
    const ctx = c.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(videoEl, 0, 0, c.width, c.height);
    capturedCanvas = c;
    return true;
  };

  const clearLiveOverlay = () => {
    if (liveOverlayCanvas) {
      const ctx = liveOverlayCanvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, liveOverlayCanvas.width, liveOverlayCanvas.height);
      liveOverlayCanvas.hidden = true;
    }
    if (liveCountPill) liveCountPill.hidden = true;
  };

  const drawLiveOutlines = (detections, srcW, srcH) => {
    if (!liveOverlayCanvas || !videoEl) return;
    const dispW = Math.max(1, videoEl.clientWidth);
    const dispH = Math.max(1, videoEl.clientHeight);
    if (liveOverlayCanvas.width !== dispW || liveOverlayCanvas.height !== dispH) {
      liveOverlayCanvas.width = dispW;
      liveOverlayCanvas.height = dispH;
    }
    const ctx = liveOverlayCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, dispW, dispH);
    // Match video object-fit: cover mapping.
    const coverScale = Math.max(dispW / srcW, dispH / srcH);
    const drawW = srcW * coverScale;
    const drawH = srcH * coverScale;
    const offX = (dispW - drawW) / 2;
    const offY = (dispH - drawH) / 2;

    ctx.save();
    ctx.strokeStyle = 'rgba(34, 197, 94, 0.92)';
    ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
    ctx.lineWidth = 2;
    for (const d of detections) {
      const x = d.x1 * coverScale + offX;
      const y = d.y1 * coverScale + offY;
      const w = (d.x2 - d.x1) * coverScale;
      const h = (d.y2 - d.y1) * coverScale;
      ctx.beginPath();
      ctx.roundRect?.(x, y, w, h, Math.min(w, h) * 0.2);
      if (!ctx.roundRect) ctx.rect(x, y, w, h);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    liveOverlayCanvas.hidden = false;
    if (liveCountPill) {
      liveCountPill.hidden = false;
      liveCountPill.textContent = `Live: ~${detections.length} pill${detections.length === 1 ? '' : 's'} · tap to freeze`;
    }
  };

  const stopOutlineLoop = () => {
    outlineLoopToken += 1;
    if (previewCanvas) {
      releaseCanvas(previewCanvas);
      previewCanvas = null;
    }
    clearLiveOverlay();
  };

  const startOutlineLoop = () => {
    stopOutlineLoop();
    if (!liveOutlines || !detector || typeof detector.detectPreview !== 'function') return;
    const myToken = outlineLoopToken;
    const tick = async () => {
      while (!modalClosed && liveOutlines && myToken === outlineLoopToken) {
        if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
          const maxSide = 640;
          const sc = Math.min(1, maxSide / Math.max(videoEl.videoWidth, videoEl.videoHeight));
          const pw = Math.max(32, Math.round(videoEl.videoWidth * sc));
          const ph = Math.max(32, Math.round(videoEl.videoHeight * sc));
          if (!previewCanvas) previewCanvas = document.createElement('canvas');
          if (previewCanvas.width !== pw || previewCanvas.height !== ph) {
            previewCanvas.width = pw;
            previewCanvas.height = ph;
          }
          const pctx = previewCanvas.getContext('2d');
          if (pctx) {
            pctx.drawImage(videoEl, 0, 0, pw, ph);
            try {
              const res = await detector.detectPreview(previewCanvas, { threshold });
              if (!modalClosed && liveOutlines && myToken === outlineLoopToken) {
                drawLiveOutlines(res?.detections || [], pw, ph);
              }
            } catch (_) {
              /* ignore transient preview inference errors */
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 240));
      }
    };
    tick();
  };

  const stopSampler = () => {
    stopOutlineLoop();
    if (sampleTimer !== null) {
      clearInterval(sampleTimer);
      sampleTimer = null;
    }
    if (sampleCanvas) {
      releaseCanvas(sampleCanvas);
      sampleCanvas = null;
    }
    prevGray = null;
    stillnessTracker.reset();
  };

  const stopStream = () => {
    stopSampler();
    if (liveOverlayCanvas) releaseCanvas(liveOverlayCanvas);
    try { stream?.getTracks?.().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
    stream = null;
    if (videoEl) {
      try { videoEl.srcObject = null; } catch (_) { /* ignore */ }
    }
  };

  const startSampler = () => {
    stopSampler();
    sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 160;
    sampleCanvas.height = 120;
    sampleTimer = setInterval(() => {
      if (modalClosed || !videoEl || !videoEl.videoWidth || !sampleCanvas) return;
      const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      try {
        ctx.drawImage(videoEl, 0, 0, sampleCanvas.width, sampleCanvas.height);
        const frame = ctx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height);
        const metrics = analyzeLiveFrame(frame.data, sampleCanvas.width, sampleCanvas.height, prevGray);
        prevGray = metrics.gray;
        if (qualityPill) {
          qualityPill.hidden = false;
          qualityPill.textContent = metrics.label;
          qualityPill.classList.toggle('is-ok', metrics.tone === 'ok');
          qualityPill.classList.toggle('is-warn', metrics.tone !== 'ok');
        }
        if (autoShutter) {
          const state = stillnessTracker.update(metrics, Date.now());
          if (stillnessFill) {
            stillnessFill.style.transform = `scaleX(${state.progress.toFixed(3)})`;
          }
          if (state.triggered && captureFullFrame()) {
            stopSampler();
            closeModal?.('capture');
          }
        } else if (stillnessFill) {
          stillnessFill.style.transform = 'scaleX(0)';
        }
      } catch (_) {
        /* ignore transient frame read errors */
      }
    }, 160);
    if (liveOutlines) startOutlineLoop();
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') closeModal?.(null);
  };
  setActiveCameraStop?.(() => {
    modalClosed = true;
    closeModal?.(null);
    stopStream();
  });
  document.addEventListener('visibilitychange', onVisibilityChange);

  const canPreviewOutlines = Boolean(detector && typeof detector.detectPreview === 'function');

  const body = el('div', { class: 'camera-modal-body' },
    el('div', { class: 'camera-preview-wrap' },
      videoEl = el('video', {
        class: 'camera-video', autoplay: true, playsinline: true, muted: true,
        'aria-label': 'Live camera preview',
        on: {
          click: () => {
            if (liveOutlines && captureFullFrame()) {
              stopSampler();
              closeModal?.('capture');
            }
          }
        }
      }),
      liveOverlayCanvas = el('canvas', { class: 'camera-live-overlay', hidden: true, 'aria-hidden': 'true' }),
      el('div', { class: 'camera-reticle', 'aria-hidden': 'true' },
        el('span', { class: 'reticle-corner reticle-tl' }),
        el('span', { class: 'reticle-corner reticle-tr' }),
        el('span', { class: 'reticle-corner reticle-bl' }),
        el('span', { class: 'reticle-corner reticle-br' }),
        el('span', { class: 'reticle-caption', text: 'Center tray inside guide' })
      ),
      qualityPill = el('div', { class: 'camera-quality-pill', id: 'camera-quality-pill', role: 'status', 'aria-live': 'polite', hidden: true, text: 'Checking view…' }),
      liveCountPill = el('div', { class: 'camera-live-count-pill', id: 'camera-live-count-pill', hidden: true }),
      el('div', { class: 'camera-stillness-track', 'aria-hidden': 'true' },
        stillnessFill = el('div', { class: 'camera-stillness-fill' })
      ),
      el('div', { class: 'camera-spinner inline-loading' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: 'Starting camera…' }))
    ),
    el('div', { class: 'camera-controls-row' },
      autoShutterBtn = el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm camera-auto-btn',
        id: 'camera-auto-shutter-btn',
        'aria-pressed': 'false',
        on: {
          click: () => {
            autoShutter = !autoShutter;
            stillnessTracker.reset();
            autoShutterBtn.classList.toggle('active', autoShutter);
            autoShutterBtn.setAttribute('aria-pressed', String(autoShutter));
            autoShutterBtn.lastElementChild.textContent = autoShutter ? 'Hold-still shutter: On' : 'Hold-still shutter: Off';
            if (!autoShutter && stillnessFill) stillnessFill.style.transform = 'scaleX(0)';
          }
        }
      }, icon('target', 16), el('span', { text: 'Hold-still shutter: Off' })),
      canPreviewOutlines ? (liveOutlinesBtn = el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm camera-auto-btn',
        id: 'camera-live-outlines-btn',
        'aria-pressed': 'false',
        on: {
          click: () => {
            liveOutlines = !liveOutlines;
            liveOutlinesBtn.classList.toggle('active', liveOutlines);
            liveOutlinesBtn.setAttribute('aria-pressed', String(liveOutlines));
            liveOutlinesBtn.lastElementChild.textContent = liveOutlines ? 'Live outlines: On' : 'Live outlines: Off';
            if (liveOutlines) startOutlineLoop();
            else stopOutlineLoop();
          }
        }
      }, icon('sparkles', 16), el('span', { text: 'Live outlines: Off' }))) : null
    ),
    el('p', { class: 'field-help', text: 'Camera preview and optional live outlines stay on this device. Capture creates one high-resolution still – no video is uploaded or stored.' }),
    el('p', { class: 'form-error', id: 'camera-error', role: 'alert', hidden: true }),
    el('button', {
      type: 'button', class: 'btn btn-secondary btn-block', id: 'camera-fallback-btn', hidden: true,
      on: {
        click: () => {
          closeModal?.(null);
          const photoInput = getPhotoInput?.();
          if (!triggerSystemCamera() && photoInput) photoInput.click();
        }
      }
    }, icon('camera', 18), el('span', { text: 'Use system camera instead' }))
  );

  let result = null;
  try {
    result = await showModal({
      title: 'Take a photo', size: 'md', body,
      actions: [
        { label: 'Cancel', value: null, class: 'btn-secondary' },
        {
          label: 'Capture', value: 'capture', class: 'btn-primary', submit: true,
          onClick: ({ modal }) => {
            if (!captureFullFrame()) {
              const errEl = modal.querySelector('#camera-error');
              if (errEl) { errEl.textContent = errorText || 'The camera is still starting – try again.'; errEl.hidden = false; }
              return false;
            }
            return 'capture';
          }
        }
      ],
      onOpen: async ({ modal, close }) => {
        closeModal = close;
        try {
          const acquired = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 4096 } }
          });
          if (modalClosed) {
            try { acquired.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
            return;
          }
          stream = acquired;
          videoEl.srcObject = stream;
          await videoEl.play().catch(() => {});
          const spin = modal.querySelector('.camera-spinner');
          if (spin) spin.hidden = true;
          startSampler();
        } catch (err) {
          if (modalClosed) return;
          errorText = err?.name === 'NotAllowedError'
            ? 'Camera permission was denied. Allow camera access, or use the system camera or Upload photo.'
            : (err?.message || 'Could not start the camera.');
          const errEl = modal.querySelector('#camera-error');
          if (errEl) { errEl.textContent = errorText; errEl.hidden = false; }
          const spin = modal.querySelector('.camera-spinner');
          if (spin) spin.hidden = true;
          const fallback = modal.querySelector('#camera-fallback-btn');
          if (fallback) fallback.hidden = false;
        }
      }
    });
  } finally {
    modalClosed = true;
    setActiveCameraStop?.(null);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    stopStream();
  }
  if (result === 'capture' && capturedCanvas) {
    setBusy('Preparing photo on device…');
    try {
      const blob = await canvasToBlob(capturedCanvas, 'image/jpeg', 0.94);
      const photo = await loadPhotoFile(blob);
      addTrayFromPhoto(photo);
    } catch (err) {
      toast(err?.message || 'Could not process the captured photo.', 'error');
    } finally {
      setBusy(null);
    }
  }
}
