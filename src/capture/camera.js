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

export function buildCameraConstraints({ preferredDeviceId = '', highRes = true } = {}) {
  const widthIdeal = highRes ? 2560 : 1920;
  const heightIdeal = highRes ? 1440 : 1080;
  const video = {
    width: { ideal: widthIdeal },
    height: { ideal: heightIdeal },
    frameRate: { ideal: 30, max: 30 }
  };
  if (preferredDeviceId) {
    video.deviceId = { exact: String(preferredDeviceId) };
  } else {
    video.facingMode = { ideal: 'environment' };
  }
  return { audio: false, video };
}

/**
 * Draw a live `<video>` frame into a new `<canvas>` with optional mount
 * rotation (`0 | 90 | 180 | 270`) and horizontal mirroring.
 */
export function drawTransformedVideoFrame(video, rotation = 0, mirror = false, maxSide = 0, targetCanvas = null) {
  const vw = Math.max(1, video?.videoWidth || 1);
  const vh = Math.max(1, video?.videoHeight || 1);
  const rot = [0, 90, 180, 270].includes(rotation) ? rotation : 0;
  const swapped = rot === 90 || rot === 270;
  const rawW = swapped ? vh : vw;
  const rawH = swapped ? vw : vh;
  const scale = maxSide > 0 ? Math.min(1, maxSide / Math.max(rawW, rawH)) : 1;
  const outW = Math.max(1, Math.round(rawW * scale));
  const outH = Math.max(1, Math.round(rawH * scale));
  const c = targetCanvas || document.createElement('canvas');
  if (c.width !== outW || c.height !== outH) {
    c.width = outW;
    c.height = outH;
  }
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, outW, outH);
  ctx.translate(outW / 2, outH / 2);
  if (rot) ctx.rotate((rot * Math.PI) / 180);
  if (mirror) ctx.scale(-1, 1);
  const drawW = swapped ? outH : outW;
  const drawH = swapped ? outW : outH;
  ctx.drawImage(video, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();
  return c;
}

export async function openLiveCameraModal({
  isBusy, triggerSystemCamera, getPhotoInput, showModal,
  loadPhotoFile, canvasToBlob, addTrayFromPhoto, setBusy, toast, setActiveCameraStop,
  detector = null, threshold = 0.50,
  cameraPrefs = {}, onSaveCameraPrefs = null, onBenchtopCapture = null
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
  let previewWrapEl = null;
  let videoEl = null;
  let liveOverlayCanvas = null;
  let liveCountPill = null;
  let benchtopStatusPill = null;
  let deviceRowEl = null;
  let deviceSelectEl = null;
  let qualityPill = null;
  let stillnessFill = null;
  let autoShutterBtn = null;
  let liveOutlinesBtn = null;
  let rotateBtn = null;
  let mirrorBtn = null;
  let stayOpenBtn = null;
  let reticleEl = null;
  let errorText = null;
  let closeModal = null;
  let activeModalEl = null;
  let retryBtn = null;
  let sampleTimer = null;
  let sampleCanvas = null;
  let previewCanvas = null;
  let prevGray = null;
  let lastMetrics = null;
  let autoShutter = false;
  let liveOutlines = false;
  let stayOpen = false;
  let benchtopBusy = false;
  let benchtopCount = 0;
  let outlineLoopToken = 0;
  let outlineBusy = false;
  let activeVideoTrack = null;
  let onTrackEnded = null;
  let preferredDeviceId = String(cameraPrefs?.preferredCameraId || '');
  let rotation = [0, 90, 180, 270].includes(Number(cameraPrefs?.cameraRotation)) ? Number(cameraPrefs.cameraRotation) : 0;
  let mirror = Boolean(cameraPrefs?.cameraMirror);
  const stillnessTracker = createStillnessTracker({ requiredMs: 520, maxMotion: 3.8, minSharpness: 38 });

  const orientedDims = () => {
    const vw = Math.max(1, videoEl?.videoWidth || 1);
    const vh = Math.max(1, videoEl?.videoHeight || 1);
    return (rotation === 90 || rotation === 270) ? { w: vh, h: vw, vw, vh } : { w: vw, h: vh, vw, vh };
  };

  const syncPreviewAspect = () => {
    if (!previewWrapEl || !videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return;
    const { w, h, vw, vh } = orientedDims();
    previewWrapEl.style.aspectRatio = `${w} / ${h}`;
    const rotScale = (rotation === 90 || rotation === 270)
      ? Math.max(vw, vh) / Math.min(vw, vh)
      : 1;
    const parts = [];
    if (rotation) parts.push(`rotate(${rotation}deg)`);
    if (rotScale !== 1) parts.push(`scale(${rotScale.toFixed(4)})`);
    if (mirror) parts.push('scaleX(-1)');
    videoEl.style.transform = parts.length ? parts.join(' ') : '';
  };

  const getRenderedVideoRect = () => {
    const dispW = Math.max(1, videoEl?.clientWidth || 1);
    const dispH = Math.max(1, videoEl?.clientHeight || 1);
    const { w: vidW, h: vidH } = orientedDims();
    // Matches oriented preview framing so 100% of the camera frame is visible.
    const scale = Math.min(dispW / vidW, dispH / vidH);
    const drawW = vidW * scale;
    const drawH = vidH * scale;
    return {
      dispW,
      dispH,
      vidW,
      vidH,
      scale,
      drawW,
      drawH,
      offX: (dispW - drawW) / 2,
      offY: (dispH - drawH) / 2
    };
  };

  const captureFullFrame = () => {
    if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return false;
    const c = drawTransformedVideoFrame(videoEl, rotation, mirror, 0);
    if (!c) return false;
    capturedCanvas = c;
    return true;
  };

  const emitCaptureNotice = () => {
    if (lastMetrics?.glare) {
      toast?.('Captured with glare – verify highlighted markers carefully.', 'warning', 4500);
    } else if (lastMetrics?.blurry) {
      toast?.('Captured while slightly blurry – double-check close or touching pills.', 'warning', 4500);
    } else if (lastMetrics?.dark) {
      toast?.('Captured in low light – double-check dark edges and shadows.', 'warning', 4500);
    }
  };

  const handleBenchtopCapture = async () => {
    if (benchtopBusy || modalClosed) return false;
    if (!captureFullFrame() || !capturedCanvas) return false;
    const frame = capturedCanvas;
    capturedCanvas = null;
    benchtopBusy = true;
    emitCaptureNotice();
    if (benchtopStatusPill) {
      benchtopStatusPill.hidden = false;
      benchtopStatusPill.textContent = 'Counting tray on device…';
    }
    try {
      const info = await onBenchtopCapture?.(frame);
      benchtopCount = Number(info?.trayCount) || (benchtopCount + 1);
      const total = info?.totalCount;
      if (benchtopStatusPill) {
        benchtopStatusPill.hidden = false;
        benchtopStatusPill.textContent = Number.isFinite(total)
          ? `Tray ${benchtopCount} captured · ${total} pills total`
          : `Tray ${benchtopCount} captured`;
      }
      const cancelBtn = activeModalEl?.querySelector('.modal-footer .btn-secondary');
      if (cancelBtn) cancelBtn.textContent = `Done (${benchtopCount})`;
      stillnessTracker.reset();
      return true;
    } catch (err) {
      toast?.(err?.message || 'Could not process benchtop capture.', 'error');
      return false;
    } finally {
      releaseCanvas(frame);
      benchtopBusy = false;
    }
  };

  const triggerCaptureAction = () => {
    if (stayOpen && typeof onBenchtopCapture === 'function') {
      handleBenchtopCapture();
      return;
    }
    if (captureFullFrame()) {
      stopSampler();
      closeModal?.('capture');
    }
  };

  const refreshDeviceList = async () => {
    if (!deviceRowEl || !deviceSelectEl || typeof navigator.mediaDevices?.enumerateDevices !== 'function') return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const videos = all.filter((d) => d.kind === 'videoinput');
      if (videos.length <= 1) {
        deviceRowEl.hidden = true;
        return;
      }
      const currentTrackId = activeVideoTrack?.getSettings?.()?.deviceId || preferredDeviceId;
      while (deviceSelectEl.firstChild) deviceSelectEl.removeChild(deviceSelectEl.firstChild);
      videos.forEach((d, idx) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Camera ${idx + 1}`;
        if (d.deviceId === currentTrackId) opt.selected = true;
        deviceSelectEl.appendChild(opt);
      });
      deviceRowEl.hidden = false;
    } catch (_) {
      deviceRowEl.hidden = true;
    }
  };

  const clearLiveOverlay = () => {
    if (liveOverlayCanvas) {
      const ctx = liveOverlayCanvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, liveOverlayCanvas.width, liveOverlayCanvas.height);
      liveOverlayCanvas.hidden = true;
    }
    if (liveCountPill) liveCountPill.hidden = true;
    if (reticleEl) reticleEl.classList.remove('is-dimmed');
  };

  const drawLiveOutlines = (detections, srcW, srcH) => {
    if (!liveOverlayCanvas || !videoEl) return;
    const rect = getRenderedVideoRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.max(1, Math.round(rect.dispW * dpr));
    const targetH = Math.max(1, Math.round(rect.dispH * dpr));
    if (liveOverlayCanvas.width !== targetW || liveOverlayCanvas.height !== targetH) {
      liveOverlayCanvas.width = targetW;
      liveOverlayCanvas.height = targetH;
    }
    const ctx = liveOverlayCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.dispW, rect.dispH);

    // Map preview-canvas coords (srcW x srcH) directly onto the exact visible video rect.
    const sx = rect.drawW / Math.max(1, srcW);
    const sy = rect.drawH / Math.max(1, srcH);

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const d of detections) {
      const x = d.x1 * sx + rect.offX;
      const y = d.y1 * sy + rect.offY;
      const w = (d.x2 - d.x1) * sx;
      const h = (d.y2 - d.y1) * sy;
      const r = Math.min(w, h) * 0.22;
      // Subtle dark outer halo for contrast on white/bright trays
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
      else ctx.rect(x, y, w, h);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.12)';
      ctx.fill();
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = 'rgba(5, 10, 18, 0.65)';
      ctx.stroke();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = 'rgba(74, 222, 128, 0.96)';
      ctx.stroke();

      // Crisp center dot so dense touching pills stay legible at a glance
      const cx = x + w / 2;
      const cy = y + h / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(2, Math.min(3.5, Math.min(w, h) * 0.14)), 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(74, 222, 128, 0.95)';
      ctx.fill();
    }
    ctx.restore();
    liveOverlayCanvas.hidden = false;
    if (reticleEl) reticleEl.classList.add('is-dimmed');
    if (liveCountPill) {
      liveCountPill.hidden = false;
      liveCountPill.textContent = `Live: ~${detections.length} pill${detections.length === 1 ? '' : 's'} · tap to capture`;
    }
  };

  const stopOutlineLoop = () => {
    outlineLoopToken += 1;
    outlineBusy = false;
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
        let inferMs = 0;
        if (videoEl && videoEl.videoWidth > 0 && videoEl.videoHeight > 0 && videoEl.readyState >= 2) {
          const maxSide = 480;
          if (!previewCanvas) previewCanvas = document.createElement('canvas');
          const drawn = drawTransformedVideoFrame(videoEl, rotation, mirror, maxSide, previewCanvas);
          if (drawn) {
            const pw = previewCanvas.width;
            const ph = previewCanvas.height;
            outlineBusy = true;
            const t0 = performance.now();
            try {
              const res = await detector.detectPreview(previewCanvas, { threshold });
              inferMs = performance.now() - t0;
              if (!modalClosed && liveOutlines && myToken === outlineLoopToken) {
                drawLiveOutlines(res?.detections || [], pw, ph);
              }
            } catch (_) {
              /* ignore transient preview inference errors */
            } finally {
              outlineBusy = false;
            }
          }
        }
        // Adaptive pacing: give the main thread & video compositor breathing room on slower devices.
        const delayMs = Math.min(900, Math.max(260, Math.round(inferMs * 0.65)));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    };
    tick();
  };

  const stopSampler = () => {
    stopOutlineLoop();
    if (sampleTimer !== null) {
      clearTimeout(sampleTimer);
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
    if (activeVideoTrack && onTrackEnded) {
      try { activeVideoTrack.removeEventListener('ended', onTrackEnded); } catch (_) { /* ignore */ }
    }
    activeVideoTrack = null;
    onTrackEnded = null;
    try { stream?.getTracks?.().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
    stream = null;
    if (videoEl) {
      try { videoEl.srcObject = null; } catch (_) { /* ignore */ }
    }
  };

  const startSampler = () => {
    stopSampler();
    sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 96;
    sampleCanvas.height = 72;

    const runSample = () => {
      if (modalClosed || !sampleCanvas) return;
      if (!outlineBusy && videoEl && videoEl.videoWidth > 0 && videoEl.readyState >= 2) {
        const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          try {
            ctx.drawImage(videoEl, 0, 0, sampleCanvas.width, sampleCanvas.height);
            const frame = ctx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height);
            const metrics = analyzeLiveFrame(frame.data, sampleCanvas.width, sampleCanvas.height, prevGray);
            prevGray = metrics.gray;
            lastMetrics = metrics;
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
              if (state.triggered) {
                if (stayOpen && typeof onBenchtopCapture === 'function') {
                  handleBenchtopCapture();
                } else if (captureFullFrame()) {
                  stopSampler();
                  closeModal?.('capture');
                  return;
                }
              }
            } else if (stillnessFill) {
              stillnessFill.style.transform = 'scaleX(0)';
            }
          } catch (_) {
            /* ignore transient frame read errors */
          }
        }
      }
      // Run faster (200 ms) only when auto-shutter needs stillness tracking; otherwise 400 ms keeps video smooth.
      sampleTimer = setTimeout(runSample, autoShutter ? 200 : 400);
    };

    sampleTimer = setTimeout(runSample, 180);
    if (liveOutlines) startOutlineLoop();
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') closeModal?.(null);
  };
  const onDeviceChange = () => {
    if (!modalClosed) refreshDeviceList();
  };
  const onModalKeyDown = (e) => {
    if (modalClosed) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = String(e.target?.tagName || '').toUpperCase();
    if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === ' ' || e.key === 'Enter') {
      if (tag === 'BUTTON' && e.key === 'Enter') return;
      e.preventDefault();
      triggerCaptureAction();
    }
  };
  setActiveCameraStop?.(() => {
    modalClosed = true;
    closeModal?.(null);
    stopStream();
  });
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('keydown', onModalKeyDown);
  try { navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange); } catch (_) { /* ignore */ }

  const canPreviewOutlines = Boolean(detector && typeof detector.detectPreview === 'function');

  const acquireWithFallback = async () => {
    try {
      return await navigator.mediaDevices.getUserMedia(
        buildCameraConstraints({ preferredDeviceId, highRes: true })
      );
    } catch (err) {
      if (preferredDeviceId && (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError')) {
        preferredDeviceId = '';
        onSaveCameraPrefs?.({ preferredCameraId: '' });
        toast?.('Saved USB camera not found – using default camera.', 'warning', 4000);
        return await navigator.mediaDevices.getUserMedia(
          buildCameraConstraints({ preferredDeviceId: '', highRes: true })
        );
      }
      throw err;
    }
  };

  const startCameraStream = async (modal) => {
    if (!modal || modalClosed) return;
    const errEl = modal.querySelector('#camera-error');
    const spin = modal.querySelector('.camera-spinner');
    const fallback = modal.querySelector('#camera-fallback-btn');
    if (errEl) errEl.hidden = true;
    if (retryBtn) retryBtn.hidden = true;
    if (spin) spin.hidden = false;
    stopStream();
    try {
      const acquired = await acquireWithFallback();
      if (modalClosed) {
        try { acquired.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
        return;
      }
      stream = acquired;
      const track = stream.getVideoTracks?.()[0] || null;
      if (track && typeof track.addEventListener === 'function') {
        activeVideoTrack = track;
        onTrackEnded = () => {
          if (modalClosed) return;
          stopSampler();
          errorText = 'Camera disconnected. Reconnect your camera and tap Retry, or use Upload photo.';
          const eNode = modal.querySelector('#camera-error');
          if (eNode) { eNode.textContent = errorText; eNode.hidden = false; }
          if (retryBtn) retryBtn.hidden = false;
          if (fallback) fallback.hidden = false;
          refreshDeviceList();
        };
        track.addEventListener('ended', onTrackEnded);
      }
      videoEl.srcObject = stream;
      await videoEl.play().catch(() => {});
      syncPreviewAspect();
      if (spin) spin.hidden = true;
      await refreshDeviceList();
      startSampler();
    } catch (err) {
      if (modalClosed) return;
      errorText = err?.name === 'NotAllowedError'
        ? 'Camera permission was denied. Allow camera access, or use the system camera or Upload photo.'
        : (err?.message || 'Could not start the camera.');
      if (errEl) { errEl.textContent = errorText; errEl.hidden = false; }
      if (spin) spin.hidden = true;
      if (retryBtn) retryBtn.hidden = false;
      if (fallback) fallback.hidden = false;
    }
  };

  deviceSelectEl = el('select', {
    id: 'camera-device-select',
    class: 'input select-input camera-device-select',
    'aria-label': 'Select camera',
    on: {
      change: (ev) => {
        const nextId = String(ev.target.value || '');
        if (!nextId || nextId === preferredDeviceId) return;
        preferredDeviceId = nextId;
        onSaveCameraPrefs?.({ preferredCameraId: nextId });
        startCameraStream(activeModalEl);
      }
    }
  });
  deviceRowEl = el('div', { class: 'camera-device-row', id: 'camera-device-row', hidden: true },
    el('label', { class: 'muted-small', for: 'camera-device-select', text: 'Camera:' }),
    deviceSelectEl
  );

  const body = el('div', { class: 'camera-modal-body' },
    deviceRowEl,
    previewWrapEl = el('div', { class: 'camera-preview-wrap' },
      videoEl = el('video', {
        class: 'camera-video', autoplay: true, playsinline: true, muted: true,
        'aria-label': 'Live camera preview',
        on: {
          loadedmetadata: () => syncPreviewAspect(),
          resize: () => syncPreviewAspect(),
          click: () => {
            if (liveOutlines) triggerCaptureAction();
          }
        }
      }),
      liveOverlayCanvas = el('canvas', { class: 'camera-live-overlay', hidden: true, 'aria-hidden': 'true' }),
      reticleEl = el('div', { class: 'camera-reticle', 'aria-hidden': 'true' },
        el('span', { class: 'reticle-corner reticle-tl' }),
        el('span', { class: 'reticle-corner reticle-tr' }),
        el('span', { class: 'reticle-corner reticle-bl' }),
        el('span', { class: 'reticle-corner reticle-br' }),
        el('span', { class: 'reticle-caption', text: 'Full view captured – keep pills inside frame' })
      ),
      qualityPill = el('div', { class: 'camera-quality-pill', id: 'camera-quality-pill', role: 'status', 'aria-live': 'polite', hidden: true, text: 'Checking view…' }),
      liveCountPill = el('div', { class: 'camera-live-count-pill', id: 'camera-live-count-pill', hidden: true }),
      benchtopStatusPill = el('div', { class: 'camera-benchtop-status', id: 'camera-benchtop-status', role: 'status', 'aria-live': 'polite', hidden: true }),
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
      }, icon('sparkles', 16), el('span', { text: 'Live outlines: Off' }))) : null,
      rotateBtn = el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm camera-auto-btn',
        id: 'camera-rotate-btn',
        title: 'Rotate overhead camera view',
        on: {
          click: () => {
            rotation = (rotation + 90) % 360;
            rotateBtn.lastElementChild.textContent = `Rotate ${rotation}°`;
            onSaveCameraPrefs?.({ cameraRotation: rotation });
            syncPreviewAspect();
          }
        }
      }, icon('refresh', 15), el('span', { text: `Rotate ${rotation}°` })),
      mirrorBtn = el('button', {
        type: 'button',
        class: `btn btn-secondary btn-sm camera-auto-btn ${mirror ? 'active' : ''}`.trim(),
        id: 'camera-mirror-btn',
        'aria-pressed': String(mirror),
        title: 'Mirror camera horizontally',
        on: {
          click: () => {
            mirror = !mirror;
            mirrorBtn.classList.toggle('active', mirror);
            mirrorBtn.setAttribute('aria-pressed', String(mirror));
            onSaveCameraPrefs?.({ cameraMirror: mirror });
            syncPreviewAspect();
          }
        }
      }, el('span', { text: 'Mirror' })),
      typeof onBenchtopCapture === 'function' ? (stayOpenBtn = el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm camera-auto-btn',
        id: 'camera-stay-open-btn',
        'aria-pressed': 'false',
        title: 'Keep camera open between consecutive tray pours',
        on: {
          click: () => {
            stayOpen = !stayOpen;
            stayOpenBtn.classList.toggle('active', stayOpen);
            stayOpenBtn.setAttribute('aria-pressed', String(stayOpen));
            stayOpenBtn.lastElementChild.textContent = stayOpen ? 'Stay open: On' : 'Stay open: Off';
          }
        }
      }, icon('batch', 15), el('span', { text: 'Stay open: Off' }))) : null
    ),
    el('p', { class: 'field-help', text: 'Preview and outlines stay on this device. Press Space or a USB foot pedal to capture.' }),
    el('p', { class: 'form-error', id: 'camera-error', role: 'alert', hidden: true }),
    retryBtn = el('button', {
      type: 'button', class: 'btn btn-secondary btn-block', id: 'camera-retry-btn', hidden: true,
      on: { click: () => startCameraStream(activeModalEl) }
    }, icon('refresh', 18), el('span', { text: 'Retry camera' })),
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
            if (stayOpen && typeof onBenchtopCapture === 'function') {
              handleBenchtopCapture();
              return false;
            }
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
        activeModalEl = modal;
        closeModal = close;
        await startCameraStream(modal);
      }
    });
  } finally {
    modalClosed = true;
    setActiveCameraStop?.(null);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('keydown', onModalKeyDown);
    try { navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange); } catch (_) { /* ignore */ }
    stopStream();
  }
  if (result === 'capture' && capturedCanvas) {
    emitCaptureNotice();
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
