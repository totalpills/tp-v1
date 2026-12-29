import { CONFIDENCE_DEFAULT } from '../vision/detections.js';

export const TABS = [
  { id: 'scan', label: 'Scan', icon: 'scan' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'stats', label: 'Stats', icon: 'stats' },
  { id: 'settings', label: 'Settings', icon: 'settings' }
];

export function newEditor() {
  return {
    scanId: null,
    timestamp: null,
    trays: [],
    activeIndex: -1,
    awaitingTray: false,
    label: '',
    notes: '',
    verifierInitials: '',
    doubleCountVerified: false,
    secondVerifierInitials: '',
    threshold: CONFIDENCE_DEFAULT,
    showOverlay: true,
    showNumbers: false,
    overlayStyle: 'dots',
    opacity: 1,
    mode: 'adjust',
    selectedDetectionId: null,
    reviewDetectionId: null,
    targetCount: null,
    targetExactLatched: false,
    cycleItemId: null,
    restoreNotice: false,
    saving: false
  };
}

export function createAppState(emptyStatsFn) {
  return {
    theme: 'dark',
    tab: 'scan',
    online: true,
    entered: false,
    entering: false,
    locked: false,
    restoreChecked: false,
    ready: false,
    pwa: null,
    pwaState: null,
    pinRecord: { enabled: false },
    vaultRecord: { enabled: false },
    prefs: {
      retentionDays: 0,
      autoLockMinutes: 0,
      overlayStyle: 'dots',
      dotSizeScale: 1,
      dotColor: '',
      markerPalette: 'default',
      markerSize: 'md',
      preferredCameraId: '',
      cameraRotation: 0,
      cameraMirror: false,
      stickyRoi: false,
      savedRoiNorm: null
    },
    scans: [],
    stats: emptyStatsFn(),
    customDrugs: [],
    eligibleRetention: 0,
    references: null,
    imprintEntries: [],
    referenceCount: 0,
    referencesPromise: null,
    referencesError: null,
    detector: null,
    identifier: null,
    detectorReady: null,
    editor: newEditor(),
    viewer: null,
    thumbUrls: new Map(),
    editorThumbUrls: new Map(),
    refThumbUrls: new Map(),
    refThumbPack: null,
    refThumbPackMime: 'image/jpeg',
    statsPeriod: 'daily',
    storage: { usage: 0, quota: 0, persisted: false },
    busy: null,
    lastSaved: null,
    identifyRequestSeq: 0,
    lockTimer: null,
    diagnostics: []
  };
}

export function createDomRefs() {
  return {};
}

export function resetEditorState(state, { releaseCanvas, revokeEditorThumbUrls, resetPreviewUrl, cancelPersist } = {}) {
  for (const tray of state.editor?.trays || []) {
    if (resetPreviewUrl) resetPreviewUrl(tray);
    if (tray?.sourceCanvas) {
      if (releaseCanvas) releaseCanvas(tray.sourceCanvas);
      tray.sourceCanvas = null;
    }
  }
  if (revokeEditorThumbUrls) revokeEditorThumbUrls();
  const nextEditor = newEditor();
  if (state.prefs?.overlayStyle === 'boxes') {
    nextEditor.overlayStyle = 'boxes';
    nextEditor.showNumbers = true;
  } else {
    nextEditor.overlayStyle = 'dots';
    nextEditor.showNumbers = false;
  }
  state.editor = nextEditor;
  state.identifyRequestSeq = (state.identifyRequestSeq || 0) + 1;
  if (cancelPersist) cancelPersist();
}
