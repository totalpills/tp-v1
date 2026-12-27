import { el, icon } from '../utils/dom.js';

export function buildDetectorBannersView({ state, reloadDetector, useDemoMode }) {
  const d = state.detector;
  const nodes = [];
  if (state.busy) {
    nodes.push(el('div', { class: 'banner banner-info' }, el('span', { class: 'spinner spinner-sm', 'aria-hidden': 'true' }), el('span', { text: state.busy })));
  }
  if (!d) return nodes;
  if (d.state === 'loading' || d.state === 'idle') {
    nodes.push(el('div', { class: 'banner banner-info', id: 'detector-status-banner' },
      el('span', { class: 'spinner spinner-sm', 'aria-hidden': 'true' }),
      el('span', { text: 'Checking the on-device detector…' })
    ));
  } else if (d.state === 'missing') {
    nodes.push(el('div', { class: 'banner banner-warning', id: 'detector-status-banner' },
      icon('info', 18),
      el('div', { class: 'banner-copy' },
        el('strong', { text: 'On-device detector not installed' }),
        el('span', { text: ' Demo mode uses simulated boxes so every workflow stays testable.' })
      ),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Use Demo mode', on: { click: () => useDemoMode() } })
    ));
  } else if (d.state === 'error') {
    nodes.push(el('div', { class: 'banner banner-danger', id: 'detector-status-banner', role: 'alert' },
      icon('warn', 18),
      el('div', { class: 'banner-copy' },
        el('strong', { text: 'Detector model error' }),
        el('span', { text: ` ${d.error || 'The model failed verification or could not start.'}` })
      ),
      el('div', { class: 'banner-actions' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Retry', on: { click: () => reloadDetector() } }),
        el('button', { type: 'button', class: 'btn btn-warning btn-sm', text: 'Use Demo mode', on: { click: () => useDemoMode() } })
      )
    ));
  } else if (d.state === 'demo') {
    nodes.push(el('div', { class: 'banner banner-warning', id: 'detector-status-banner' },
      icon('sparkles', 18),
      el('div', { class: 'banner-copy' },
        el('strong', { text: 'Demo mode' }),
        el('span', { text: ' Boxes are simulated for testing – not a real pill count.' })
      ),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Retry AI model', on: { click: () => reloadDetector() } })
    ));
  }
  return nodes;
}

export function buildCaptureReadySection({
  onPhotoInputChange,
  launchCameraCapture,
  openBarcodeForLanding,
  openCycleCount
}) {
  const nativePhotoInput = el('input', {
    type: 'file', id: 'photo-input', class: 'visually-hidden', accept: 'image/*', tabindex: '-1',
    'aria-hidden': 'true',
    on: { change: (ev) => onPhotoInputChange(ev) }
  });
  const cameraPhotoInput = el('input', {
    type: 'file', id: 'camera-photo-input', class: 'visually-hidden', accept: 'image/*', capture: 'environment', tabindex: '-1',
    'aria-hidden': 'true',
    on: { change: (ev) => onPhotoInputChange(ev) }
  });

  const hero = el('div', { class: 'hero-card panel capture-ready-card', id: 'capture-ready' },
    el('div', { class: 'hero-mark' }, icon('camera', 34)),
    el('h2', { text: 'Ready for a new photo' }),
    el('p', { class: 'hero-copy', text: 'Open the camera for a fresh shot or upload a photo from your gallery. Counting and identification run entirely on this device – photos never leave your phone.' }),
    el('div', { class: 'hero-actions' },
      el('button', { type: 'button', class: 'btn btn-lg hero-btn hero-btn-camera', id: 'open-camera-btn', on: { click: () => launchCameraCapture() } },
        icon('camera', 22), el('span', { text: 'Camera' })
      ),
      el('button', { type: 'button', class: 'btn btn-secondary btn-lg hero-btn hero-btn-upload', id: 'take-photo-btn', on: { click: () => nativePhotoInput.click() } },
        icon('upload', 20), el('span', { text: 'Upload photo' })
      ),
      nativePhotoInput,
      cameraPhotoInput
    ),
    el('div', { class: 'hero-quick-links' },
      el('button', {
        type: 'button', class: 'btn btn-ghost btn-sm', id: 'btn-landing-barcode',
        on: { click: () => openBarcodeForLanding() }
      }, icon('barcode', 15), el('span', { text: 'Scan bottle barcode' })),
      el('button', {
        type: 'button', class: 'btn btn-ghost btn-sm', id: 'btn-landing-cycle',
        on: { click: () => openCycleCount() }
      }, icon('clipboard', 15), el('span', { text: 'Cycle-count CSV' }))
    ),
    el('div', { class: 'hero-privacy' }, icon('lock', 15), el('span', { text: 'Offline-first · No uploads · EXIF metadata stripped before saving' }))
  );

  const tips = el('div', { class: 'tips-grid' },
    el('div', { class: 'tip-card' },
      el('span', { class: 'tip-num', text: '1' }),
      el('div', null, el('strong', { text: 'Spread pills on a plain tray' }), el('p', { text: 'Even light and a contrasting background give the clearest edges. Keep pills from touching.' }))
    ),
    el('div', { class: 'tip-card' },
      el('span', { class: 'tip-num', text: '2' }),
      el('div', null, el('strong', { text: 'Check the numbered overlay' }), el('p', { text: 'Tap a box to remove a false count, or tap an empty spot to add a missed pill.' }))
    ),
    el('div', { class: 'tip-card' },
      el('span', { class: 'tip-num', text: '3' }),
      el('div', null, el('strong', { text: 'Identify only when you need to' }), el('p', { text: 'Switch to Identify and tap a face-up pill for local, human-confirmed suggestions.' }))
    )
  );

  return { hero, tips, nativePhotoInput, cameraPhotoInput };
}
