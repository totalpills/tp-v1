import {
  el, icon, iconButton, clear, mount, announce,
  createSwitchControl, syncSwitchControl, createHelpTooltip
} from './utils/dom.js';
import {
  clamp, uid, localDateKey, formatDateTime, formatShortDate,
  formatBytes, safeFilenamePart, debounce, truncate
} from './utils/format.js';
import { haptic } from './utils/haptics.js';
import { APP_VERSION_LABEL } from './utils/version.js';
import {
  CONFIDENCE_MIN, CONFIDENCE_MAX, CONFIDENCE_DEFAULT,
  visibleDetections, serializeRawDetections, deserializeRawDetections,
  fromSpecDetections, removeDetection, moveDetection, addManualDetection, hitTest,
  computeOutliers, cropRectWithPadding, normalizeRoiRect,
  roiToNormalized, normalizedToRoi,
  toggleHalfDetection, summarizeTabletCounts, formatTabletNumber,
  listUncertainDetections, confirmUncertainDetection, computeTargetDelta
} from './vision/detections.js';
import { DetectorEngine } from './vision/detector.js';
import {
  IdentifierEngine, loadReferenceCatalog, loadImprintIndex,
  loadReferenceThumbnailPack, sliceReferenceThumbBlob
} from './vision/identifier.js';
import { rankMatches, hasRealImprint } from './vision/embedding.js';
import {
  COLOR_OPTIONS, SHAPE_OPTIONS,
  estimateTrayContextFromCanvas, maskCropNeighbors, analyzePillCanvas
} from './vision/pill-features.js';
import {
  recognizeImprintFromCanvas, createEnhancedReliefCanvas, clusterFrontBackPills
} from './vision/imprint-ocr.js';
import { extractBeanFeatures, rankBeanMatches } from './vision/bean-identifier.js';
import { pickBestDetection, createSharpnessSampler } from './vision/preselect.js';
import { assetUrl } from './vision/ort-runtime.js';
import {
  loadPhotoFile, blobToCanvas, canvasToBlob, canvasToPngBlob, releaseCanvas
} from './imaging/image-loader.js';
import { DualCanvasViewer, drawOverlayToContext, OVERLAY_PALETTES, normalizeHexColor } from './imaging/canvas-view.js';
import * as db from './db.js';
import { createPwa } from './pwa.js';
import { toast, showModal, confirmDialog, closeActiveModal } from './ui/feedback.js';
import { buildTargetCountPanel, updateTargetCountDom, buildUncertainReviewBar } from './ui/counting-tools.js';
import { openBarcodeScannerModal } from './ui/barcode-modal.js';
import { openCycleCountModal } from './ui/cycle-count.js';
import {
  buildScansCsv, buildAuditPdfBlob, reconcileCycleItem,
  canShareFiles, shareOrDownloadBlob
} from './utils/audit-export.js';

import { TABS, newEditor, createAppState, createDomRefs, resetEditorState } from './state/store.js';
import { canUseLiveCamera, openLiveCameraModal } from './capture/camera.js';
import { isLockEnabled as checkLockEnabled, createAutoLockController, renderLockScreenView, openVaultDialogModal, openPinDialogModal } from './security/lock.js';
import { buildDetectorBannersView, buildCaptureReadySection } from './views/scan.js';
import { buildHistoryView as renderHistoryView } from './views/history.js';
import { buildStatsView as renderStatsView } from './views/stats.js';
import { buildSettingsView as renderSettingsView, renderModelPanelBody as createModelPanelBody, renderOfflinePanelBody as createOfflinePanelBody, renderStoragePanelBody as createStoragePanelBody, exportBackupJson as runExportBackupJson, openManageCustomDrugsModal as runManageCustomDrugsModal } from './views/settings.js';
import { buildDrugAutofillCatalog } from './utils/drug-catalog.js';
import { createDrugLabelField } from './ui/drug-input.js';
import { createBarcodeWedgeDetector, matchBarcodeOffline } from './vision/barcode.js';

const state = createAppState(db.emptyStats);
const dom = createDomRefs();
const colorSamplerCache = new WeakMap();
const sharpnessCache = new WeakMap();
let persistDebounced = null;
let sessionOpQueue = Promise.resolve();
let syncChannel = null;
let activeCameraStop = null;
const autoLock = createAutoLockController({ state, onLock: () => lockApp() });

const isLockEnabled = () => checkLockEnabled(state);
const clearAutoLockTimer = () => autoLock.clear();
const resetAutoLockTimer = () => autoLock.reset();
const initAutoLockListeners = () => autoLock.bindListeners();

function enqueueSessionOp(fn) {
  const next = sessionOpQueue.then(fn, fn);
  sessionOpQueue = next.catch(() => {});
  return next;
}

function clearActiveSessionQueued() {
  persistDebounced?.cancel?.();
  return enqueueSessionOp(() => db.clearActiveSession().catch(() => {}));
}

function broadcastDataChanged(reason = 'update') {
  try {
    syncChannel?.postMessage({ type: 'data-changed', reason, at: Date.now() });
  } catch (_) { /* ignore */ }
}

function initCrossTabSync() {
  if (syncChannel || typeof BroadcastChannel !== 'function') return;
  try {
    syncChannel = new BroadcastChannel('beanscanner-sync');
    syncChannel.addEventListener('message', async (event) => {
      if (event?.data?.type !== 'data-changed' || !state.entered || state.locked) return;
      try {
        await refreshData();
        await reloadReferences();
        if (state.tab === 'history' || state.tab === 'stats' || state.tab === 'settings') {
          renderCurrentTab();
        }
      } catch (_) { /* ignore */ }
    });
  } catch (_) { /* BroadcastChannel unavailable */ }
  if (typeof window !== 'undefined') {
    window.addEventListener('beanscanner:db-blocked', () => {
      toast('Another BeanScanner.ca tab needs to be closed or refreshed to finish a storage update.', 'warning', 6000);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') persistDebounced?.flush?.();
    });
    window.addEventListener('pagehide', () => {
      persistDebounced?.flush?.();
    });
  }
}

export function recordDiagnosticError(kind, err) {
  const rawMsg = err?.message ? String(err.message) : String(err || 'Unexpected error');
  const sanitized = rawMsg.slice(0, 240);
  const entry = { at: new Date().toISOString(), kind: String(kind || 'error'), message: sanitized };
  state.diagnostics.push(entry);
  if (state.diagnostics.length > 20) state.diagnostics.shift();
  try { console.error(`[BeanScanner:${entry.kind}]`, err); } catch (_) { /* ignore */ }
  if (state.busy) {
    setBusy(null);
    if (state.tab === 'scan') updateEditorChrome();
  }
  if (typeof document !== 'undefined' && document.getElementById('toast-region')) {
    toast('Something went wrong, but your in-progress count was kept safe. Check Settings → About → Copy diagnostics if it repeats.', 'error', 5500);
  }
}

function buildDiagnosticsReport() {
  const d = state.detector;
  const id = state.identifier;
  const pwa = state.pwaState || {};
  const lines = [
    'BeanScanner.ca Diagnostics (local only – no photos or labels included)',
    `Version: ${APP_VERSION_LABEL}`,
    `Timestamp: ${new Date().toISOString()}`,
    `Online: ${Boolean(pwa.online)}`,
    `Detector: ${d ? `${d.state} (${d.provider || 'none'}${d.useWorker ? ', worker' : ', main'})` : 'uninitialized'}`,
    `Identifier: ${id ? `${id.state} (${id.provider || 'none'}${id.useWorker ? ', worker' : ', main'})` : 'uninitialized'}`,
    `SW Cache: ${pwa.cache?.known ? `${pwa.cache.cached}/${pwa.cache.total} (${pwa.cache.version || 'unknown'})` : 'unknown'}`,
    `Storage: ${formatBytes(state.storage?.usage || 0)} / ${formatBytes(state.storage?.quota || 0)}${state.storage?.persisted ? ' (persisted)' : ''}`,
    `References: ${(state.references || []).length} total`,
    `Recent errors (${state.diagnostics.length}):`,
    ...state.diagnostics.map((e) => `  - [${e.at}] ${e.kind}: ${e.message}`)
  ];
  return lines.join('\n');
}

function releaseInactiveTrayCanvases(activeIdx) {
  const trays = state.editor?.trays || [];
  trays.forEach((tray, i) => {
    if (i !== activeIdx && tray?.sourceCanvas && tray.originalPhoto instanceof Blob) {
      releaseCanvas(tray.sourceCanvas);
      tray.sourceCanvas = null;
    }
  });
}

async function ensureTrayCanvas(tray) {
  if (!tray || tray.sourceCanvas || !(tray.originalPhoto instanceof Blob)) return tray?.sourceCanvas || null;
  const canvas = await blobToCanvas(tray.originalPhoto);
  tray.sourceCanvas = canvas;
  tray.photoPurged = false;
  return canvas;
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

function storedTheme() {
  try {
    const t = localStorage.getItem('beanscanner.theme');
    return t === 'light' ? 'light' : 'dark';
  } catch (_) { return 'dark'; }
}

function applyMarkerPalette(palette = 'default') {
  const root = document.documentElement;
  const spec = OVERLAY_PALETTES[palette];
  if (spec) {
    root.style.setProperty('--overlay-ai', spec.ai);
    root.style.setProperty('--overlay-manual', spec.manual);
    root.style.setProperty('--overlay-outlier', spec.outlier);
    root.style.setProperty('--overlay-selected', spec.selected);
  } else {
    root.style.removeProperty('--overlay-ai');
    root.style.removeProperty('--overlay-manual');
    root.style.removeProperty('--overlay-outlier');
    root.style.removeProperty('--overlay-selected');
  }
}

function applyTheme(theme, { persist = true } = {}) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.style.colorScheme = state.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.theme === 'light' ? '#f8fafc' : '#0f1117');
  if (persist) {
    try { localStorage.setItem('beanscanner.theme', state.theme); } catch (_) { /* ignore */ }
  }
  if (state.entered && !state.locked) {
    updateHeader();
    if (state.tab === 'settings') renderCurrentTab();
  }
}

// ---------------------------------------------------------------------------
// Small shared UI helpers
// ---------------------------------------------------------------------------

function setBusy(message) {
  state.busy = message || null;
  if (message) {
    if (!dom.busyOverlay) {
      dom.busyOverlay = el('div', { class: 'busy-overlay', role: 'alert', 'aria-live': 'assertive' },
        el('div', { class: 'busy-card panel' },
          el('span', { class: 'spinner', 'aria-hidden': 'true' }),
          el('span', { class: 'busy-text', text: message })
        )
      );
      document.body.appendChild(dom.busyOverlay);
    } else {
      dom.busyOverlay.querySelector('.busy-text').textContent = message;
    }
  } else if (dom.busyOverlay) {
    dom.busyOverlay.remove();
    dom.busyOverlay = null;
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename, class: 'visually-hidden' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function statusDot(kind) {
  return el('span', { class: `status-dot status-dot-${kind}`, 'aria-hidden': 'true' });
}

function syncPillToggle(btn, on) {
  if (!btn) return;
  const active = Boolean(on);
  btn.classList.toggle('is-on', active);
  btn.classList.toggle('active', active);
  btn.setAttribute('aria-pressed', String(active));
  btn.setAttribute('aria-checked', String(active));
}

let dotColorMenuListenersInstalled = false;

function closeDotColorMenus(except = null) {
  if (typeof document === 'undefined') return;
  for (const wrap of document.querySelectorAll('.dot-color-menu-wrap.is-open')) {
    if (wrap === except) continue;
    wrap.classList.remove('is-open');
    wrap.querySelector('.dot-color-menu-btn')?.setAttribute('aria-expanded', 'false');
  }
}

function installDotColorMenuListeners() {
  if (dotColorMenuListenersInstalled || typeof document === 'undefined') return;
  dotColorMenuListenersInstalled = true;
  document.addEventListener('click', (ev) => {
    const target = ev.target;
    if (target instanceof Element && target.closest('.dot-color-menu-wrap')) return;
    closeDotColorMenus();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeDotColorMenus();
  });
}

function makeOverlayPillBtn({ id, text, checked, onClick }) {
  const on = Boolean(checked);
  return el('button', {
    type: 'button',
    role: 'switch',
    id,
    class: `overlay-pill-btn ${on ? 'is-on active' : ''}`.trim(),
    'aria-checked': String(on),
    'aria-pressed': String(on),
    text,
    on: { click: onClick }
  });
}

function panel(title, subtitleOrOpts, ...children) {
  const opts = (subtitleOrOpts && typeof subtitleOrOpts === 'object')
    ? subtitleOrOpts
    : { subtitle: subtitleOrOpts || '' };
  if (opts.collapsible === false) {
    return el('section', {
      class: 'panel settings-panel',
      id: opts.id || undefined
    },
      el('div', { class: 'panel-head' },
        el('h3', { class: 'panel-title', text: title }),
        opts.subtitle ? el('span', { class: 'panel-subtitle', text: opts.subtitle }) : null
      ),
      el('div', { class: 'panel-body settings-panel-body' }, ...children)
    );
  }
  const details = el('details', {
    class: 'panel settings-panel details-panel',
    id: opts.id || undefined
  },
    el('summary', { class: 'details-summary' },
      el('span', { class: 'panel-title', text: title }),
      opts.subtitle ? el('span', { class: 'details-value-preview', text: opts.subtitle }) : null
    ),
    el('div', { class: 'panel-body details-body settings-panel-body' }, ...children)
  );
  details.open = opts.open !== false;
  return details;
}

function settingRow(label, valueNode, description = '') {
  return el('div', { class: 'setting-row' },
    el('div', { class: 'setting-copy' },
      el('div', { class: 'setting-label-row' },
        el('span', { class: 'setting-label', text: label }),
        description ? createHelpTooltip(description, `About ${label}`) : null
      )
    ),
    el('div', { class: 'setting-value' }, valueNode)
  );
}

function selectInput(options, value, onChange, label) {
  const select = el('select', {
    class: 'input select-input', 'aria-label': label || '',
    on: { change: (e) => onChange(e.target.value) }
  }, ...options.map((o) => el('option', { value: String(o.value), selected: String(o.value) === String(value), text: o.label })));
  select.value = String(value);
  return select;
}

// ---------------------------------------------------------------------------
// PWA state callback
// ---------------------------------------------------------------------------

function onPwaChange(next) {
  const prev = state.pwaState;
  state.pwaState = next;
  if (!state.entered || state.locked) return;
  const changed = !prev
    || prev.online !== next.online
    || prev.installAvailable !== next.installAvailable
    || prev.updateReady !== next.updateReady
    || prev.checkingUpdate !== next.checkingUpdate;
  if (changed) updateHeader();
  if (!prev?.updateReady && next.updateReady) {
    toast('An update is ready. Open Settings → Offline & installation to apply it when you are done counting.', 'info', 6000);
  }
  if (state.tab === 'settings' || state.tab === 'scan') {
    if (state.tab === 'settings') refreshOfflinePanel();
    refreshScanStatusOnly();
  }
}

async function applyAppUpdate() {
  if (!state.pwa?.applyUpdate) return;
  setBusy('Applying update…');
  try {
    await persistActiveSessionNow();
    const applied = await state.pwa.applyUpdate();
    if (applied) location.reload();
    else toast('No waiting update was found.', 'info');
  } catch (err) {
    toast(`Could not apply update: ${err?.message || err}`, 'error', 5000);
  } finally {
    setBusy(null);
  }
}

async function checkAndReloadApp() {
  await persistActiveSessionNow();
  if (state.pwaState?.updateReady) {
    await applyAppUpdate();
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    toast('You are offline – reconnect to check for updates.', 'warning', 4000);
    return;
  }
  setBusy('Checking for updates…');
  try {
    const res = await state.pwa?.checkForUpdates?.();
    if (res?.status === 'update-ready') {
      await applyAppUpdate();
      return;
    }
    if (res?.status === 'offline') {
      toast('You are offline – reconnect to check for updates.', 'warning', 4000);
      return;
    }
    if (res?.status === 'busy') return;
    if (res?.status === 'up-to-date') {
      toast('Already on the latest version. Reloading…', 'info', 2500);
      location.reload();
      return;
    }
    if (res?.status === 'dev' || res?.status === 'no-sw') {
      if (res.status === 'dev') await state.pwa?.unregisterAndClear?.();
      const next = new URL(location.href);
      next.searchParams.set('_reload', String(Date.now()));
      location.replace(next.toString());
      return;
    }
    location.reload();
  } catch (err) {
    toast(`Could not check for updates: ${err?.message || err}`, 'error', 5000);
  } finally {
    setBusy(null);
  }
}

function refreshScanStatusOnly() {
  if (!dom.root || state.tab !== 'scan') return;
  if (state.editor.trays.length || state.editor.awaitingTray) renderEditorBanners();
  else {
    const holder = dom.root.querySelector('#empty-banners');
    if (holder) mount(holder, ...buildDetectorBanners());
  }
}

// ---------------------------------------------------------------------------
// Shell: header, bottom tabs, view root
// ---------------------------------------------------------------------------

function renderShell() {
  const root = document.getElementById('app') || dom.root;
  clear(root);
  dom.root = root;

  dom.headerActions = el('div', { class: 'header-actions', id: 'header-actions' });
  const header = el('header', { class: 'app-header' },
    el('div', { class: 'brand' },
      el('img', { class: 'brand-logo', src: './icons/logo.svg', alt: '', width: 34, height: 34 }),
      el('div', { class: 'brand-text' },
        el('h1', { text: 'BeanScanner.ca' }),
        el('p', { class: 'brand-sub', text: 'Private on-device pill counter' })
      )
    ),
    dom.headerActions
  );

  dom.viewRoot = el('main', { class: 'view-root', id: 'view-root', tabindex: '-1' });

  dom.tabBar = el('nav', { class: 'tab-bar', 'aria-label': 'Primary navigation' },
    ...TABS.map((tab) => el('button', {
      type: 'button', class: 'tab-btn', id: `tab-${tab.id}`, dataset: { tab: tab.id },
      'aria-label': tab.label,
      on: { click: () => switchTab(tab.id) }
    }, icon(tab.icon, 21), el('span', { text: tab.label })))
  );

  root.append(header, dom.viewRoot, dom.tabBar);
  state.entered = true;
  updateHeader();
  updateTabBar();
}

function updateHeader() {
  if (!dom.headerActions) return;
  clear(dom.headerActions);
  const pwa = state.pwaState || { online: state.online, installAvailable: false };
  const online = Boolean(pwa.online);
  dom.headerActions.appendChild(el('span', {
    class: `status-chip ${online ? 'is-online' : 'is-offline'}`,
    title: online ? 'Connected – the app still runs fully on-device' : 'Offline – using the cached app'
  }, statusDot(online ? 'ok' : 'muted'), el('span', { text: online ? 'Online' : 'Offline' })));

  if (pwa.updateReady) {
    dom.headerActions.appendChild(el('button', {
      type: 'button', class: 'btn btn-primary btn-sm update-btn', id: 'header-update-btn',
      title: 'An update is ready – tap to apply and reload',
      on: { click: () => applyAppUpdate() }
    }, icon('refresh', 16), el('span', { class: 'btn-label-desktop', text: 'Update' })));
  } else {
    const reloadBtn = iconButton('refresh', 'Check for updates & reload', () => checkAndReloadApp(), {
      size: 18,
      disabled: Boolean(pwa.checkingUpdate),
      class: pwa.checkingUpdate ? 'is-spinning' : ''
    });
    reloadBtn.id = 'header-reload-btn';
    dom.headerActions.appendChild(reloadBtn);
  }

  if (pwa.installAvailable) {
    dom.headerActions.appendChild(el('button', {
      type: 'button', class: 'btn btn-secondary btn-sm install-btn', title: 'Install BeanScanner.ca',
      on: { click: async () => { const accepted = await state.pwa?.promptInstall(); if (accepted) toast('BeanScanner.ca installed.', 'success'); } }
    }, icon('download', 16), el('span', { class: 'btn-label-desktop', text: 'Install' })));
  }
  if (isLockEnabled()) {
    dom.headerActions.appendChild(iconButton('lock', 'Lock app', () => lockApp(), { size: 19 }));
  }
  const nextTheme = state.theme === 'dark' ? 'light' : 'dark';
  dom.headerActions.appendChild(iconButton(state.theme === 'dark' ? 'sun' : 'moon', `Switch to ${nextTheme} theme`, () => applyTheme(nextTheme), { size: 19 }));
}

function updateTabBar() {
  if (!dom.tabBar) return;
  for (const btn of dom.tabBar.querySelectorAll('.tab-btn')) {
    const active = btn.dataset.tab === state.tab;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function switchTab(tab) {
  if (state.locked) return;
  if (state.tab === tab) {
    if (tab === 'scan') window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  state.tab = tab;
  renderCurrentTab();
}

function renderCurrentTab() {
  if (!dom.viewRoot || state.locked || !state.entered) return;
  if (state.tab !== 'scan') destroyViewer();
  clearScanDomRefs();
  clear(dom.viewRoot);
  if (state.tab === 'scan') {
    dom.viewRoot.appendChild(buildScanView());
    mountViewerIfNeeded();
    updateEditorChrome();
    renderIdentifyPanel();
    if (state.lastSaved) refreshLastSavedBanner();
  } else if (state.tab === 'history') {
    dom.viewRoot.appendChild(buildHistoryView());
  } else if (state.tab === 'stats') {
    dom.viewRoot.appendChild(buildStatsView());
  } else if (state.tab === 'settings') {
    dom.viewRoot.appendChild(buildSettingsView());
    loadSettingsDynamicData();
  }
  updateTabBar();
  window.scrollTo({ top: 0 });
  announce(`${tabLabel(state.tab)} view`);
}

function tabLabel(tab) { return TABS.find((t) => t.id === tab)?.label || tab; }

function renderScanView() {
  if (state.tab !== 'scan' || !dom.viewRoot) return;
  destroyViewer();
  clearScanDomRefs();
  clear(dom.viewRoot);
  dom.viewRoot.appendChild(buildScanView());
  mountViewerIfNeeded();
  updateEditorChrome();
  renderIdentifyPanel();
  window.scrollTo({ top: 0 });
}

function clearScanDomRefs() {
  for (const key of ['viewerWrap', 'viewerCard', 'awaitingCard', 'purgedCard', 'editorBanners', 'emptyBanners', 'trayStrip', 'countValue', 'countLabel', 'batchLine', 'statusLine', 'identifyPanel', 'saveBtn', 'saveTitle', 'saveSub', 'newPhotoBtn', 'newUploadBtn', 'addTrayBtn', 'discardBtn', 'discardLabel', 'labelInput', 'labelField', 'notesInput', 'verifierInitialsInput', 'doubleCountCheck', 'secondVerifierInput', 'lockRoiBtn', 'clearRoiBtn', 'roiActions', 'roiHint', 'overlayToggle', 'numbersToggle', 'markerStyleToggle', 'opacityRange', 'confidenceRange', 'opacityValue', 'confidenceValue', 'confidenceVisible', 'photoInput', 'cameraPhotoInput', 'trayPhotoInput', 'lastSavedBanner', 'editorRoot', 'displayPanel']) {
    dom[key] = null;
  }
}

function destroyViewer() {
  if (state.viewer) {
    try { state.viewer.destroy(); } catch (_) { /* ignore */ }
    state.viewer = null;
  }
}

function renderFatalError(err) {
  const root = document.getElementById('app');
  if (!root) return;
  clear(root);
  root.appendChild(el('div', { class: 'fatal-screen' },
    el('div', { class: 'panel fatal-card' },
      el('img', { src: './icons/logo.svg', alt: '', width: 54, height: 54 }),
      el('h1', { text: 'BeanScanner.ca could not start local storage' }),
      el('p', { text: 'BeanScanner.ca keeps scans in your browser’s IndexedDB. This browser context appears to block it (for example, strict private browsing).' }),
      el('pre', { class: 'fatal-detail', text: err?.message || String(err) }),
      el('button', { type: 'button', class: 'btn btn-primary', text: 'Reload', on: { click: () => location.reload() } })
    )
  ));
}

// ---------------------------------------------------------------------------
// Data helpers
// ---------------------------------------------------------------------------

async function refreshData() {
  const [scans, stats, customDrugs] = await Promise.all([
    db.getAllScans(),
    db.getStats(),
    db.getCustomDrugs().catch(() => [])
  ]);
  state.scans = scans;
  state.stats = stats;
  state.customDrugs = Array.isArray(customDrugs) ? customDrugs : [];
  const days = Number(state.prefs?.retentionDays) || 0;
  state.eligibleRetention = days > 0 ? (await db.getRemovablePhotoStats(days)).scans : 0;
}

function getDrugAutofillCatalog() {
  return buildDrugAutofillCatalog(state.references || [], state.customDrugs || []);
}

async function saveCustomDrugFromField(structured) {
  const name = String(structured?.name || '').trim();
  if (!name) {
    toast('Enter a drug name before saving it to custom medications.', 'warning');
    return;
  }
  try {
    await db.saveCustomDrug({
      name,
      doseValue: structured.doseValue || '',
      doseUnit: structured.doseUnit || 'mg'
    });
    const fullLabel = String(structured.label || name).trim();
    // Visual bridge: if a tray crop with embeddings is active, automatically bind its appearance
    // to this custom medication in My Pills so future rescans recognize it offline.
    const active = activeTray();
    const identified = active?.identifiedPill;
    const vecs = collectIdentifiedEmbeddings(identified);
    let boundVisual = false;
    if (identified && vecs.length) {
      try {
        const feat = identified.features || {};
        await db.saveUserReference({
          label: fullLabel,
          genericName: name,
          strength: structured.doseValue ? `${structured.doseValue} ${structured.doseUnit || 'mg'}` : '',
          color: feat.primaryColor || '',
          colors: feat.colors || [],
          shape: feat.shape || '',
          aspectRatio: feat.aspectRatio ?? null,
          labColors: feat.labColors || [],
          thumbnailBlob: identified.cropBlob instanceof Blob ? identified.cropBlob : null,
          embeddings: vecs
        });
        await reloadReferences();
        broadcastDataChanged('references');
        boundVisual = true;
      } catch (_) { /* non-fatal */ }
    }
    await refreshData();
    broadcastDataChanged('custom-drugs');
    if (state.tab === 'settings') updateSettingsModelPanel();
    if (boundVisual && active?.identifiedPill) rerankIdentified(active, { renderFull: true });
    toast(
      boundVisual
        ? `Saved “${fullLabel}” to custom medications & My Pills.`
        : `Saved “${fullLabel}” to custom medications.`,
      'success'
    );
  } catch (err) {
    toast(`Could not save custom medication: ${err?.message || err}`, 'error');
  }
}

function openManageCustomDrugs() {
  return runManageCustomDrugsModal(getViewCtx());
}

function revokeThumbUrls() {
  for (const url of state.thumbUrls.values()) {
    try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
  }
  state.thumbUrls.clear();
}

function revokeEditorThumbUrls() {
  for (const url of state.editorThumbUrls.values()) {
    try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
  }
  state.editorThumbUrls.clear();
}

function trayThumbUrlFor(tray) {
  if (!tray || !(tray.thumbnail instanceof Blob)) return null;
  if (!state.editorThumbUrls.has(tray.id)) state.editorThumbUrls.set(tray.id, URL.createObjectURL(tray.thumbnail));
  return state.editorThumbUrls.get(tray.id);
}

function thumbUrlFor(scan) {
  if (!(scan.thumbnail instanceof Blob)) return null;
  if (!state.thumbUrls.has(scan.id)) state.thumbUrls.set(scan.id, URL.createObjectURL(scan.thumbnail));
  return state.thumbUrls.get(scan.id);
}

function revokeRefThumbUrls() {
  for (const url of state.refThumbUrls.values()) {
    try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
  }
  state.refThumbUrls.clear();
}

function refThumbUrlFor(ref) {
  if (ref && ref.thumbnailBlob instanceof Blob) {
    const key = ref.id || ref.label;
    if (!state.refThumbUrls.has(key)) state.refThumbUrls.set(key, URL.createObjectURL(ref.thumbnailBlob));
    return state.refThumbUrls.get(key);
  }
  if (ref && Array.isArray(ref.thumbnailSlice) && state.refThumbPack) {
    const key = `slice:${ref.thumbnailSlice[0]}:${ref.thumbnailSlice[1]}`;
    if (!state.refThumbUrls.has(key)) {
      const blob = sliceReferenceThumbBlob(state.refThumbPack, ref.thumbnailSlice, state.refThumbPackMime);
      if (blob) state.refThumbUrls.set(key, URL.createObjectURL(blob));
    }
    return state.refThumbUrls.get(key) || null;
  }
  if (ref && ref.thumbnail) return assetUrl(ref.thumbnail);
  return null;
}

async function reloadReferences() {
  revokeRefThumbUrls();
  const dbRefs = await db.getAllReferences();
  state.referenceCount = dbRefs.length;
  state.references = state.imprintEntries?.length ? [...dbRefs, ...state.imprintEntries] : dbRefs;
  return state.references;
}

function ensureReferences() {
  if (state.references && state.references.length) return Promise.resolve(state.references);
  if (state.referencesPromise) return state.referencesPromise;
  state.referencesPromise = (async () => {
    try {
      const [catalog, imprintEntries] = await Promise.all([
        loadReferenceCatalog(),
        loadImprintIndex().catch(() => [])
      ]);
      if (catalog) {
        await db.seedReferences(catalog);
        if (catalog.thumbnailPack && !state.refThumbPack) {
          try {
            state.refThumbPack = await loadReferenceThumbnailPack(catalog.thumbnailPack);
            state.refThumbPackMime = catalog.thumbnailPack.mimeType || 'image/jpeg';
          } catch (packErr) {
            console.warn('[BeanScanner] reference thumbnail pack unavailable', packErr);
          }
        }
      }
      state.imprintEntries = Array.isArray(imprintEntries) ? imprintEntries : [];
      state.referencesError = null;
      await reloadReferences();
      return state.references;
    } catch (err) {
      console.warn('[BeanScanner] reference catalog unavailable', err);
      state.referencesError = err?.name === 'ModelIntegrityError' ? err.message : null;
      state.references = [];
      return [];
    } finally {
      state.referencesPromise = null;
    }
  })();
  return state.referencesPromise;
}

function getColorSampler(sourceCanvas) {
  if (!sourceCanvas) return null;
  if (colorSamplerCache.has(sourceCanvas)) return colorSamplerCache.get(sourceCanvas);
  try {
    const maxSide = 96;
    const scale = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(4, Math.round(sourceCanvas.width * scale));
    const h = Math.max(4, Math.round(sourceCanvas.height * scale));
    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const sx = w / sourceCanvas.width;
    const sy = h / sourceCanvas.height;
    const sampler = (det) => {
      const bw = det.x2 - det.x1;
      const bh = det.y2 - det.y1;
      const x0 = Math.max(0, Math.floor((det.x1 + bw * 0.2) * sx));
      const x1 = Math.min(w - 1, Math.ceil((det.x2 - bw * 0.2) * sx));
      const y0 = Math.max(0, Math.floor((det.y1 + bh * 0.2) * sy));
      const y1 = Math.min(h - 1, Math.ceil((det.y2 - bh * 0.2) * sy));
      if (x1 < x0 || y1 < y0) return null;
      let r = 0; let g = 0; let b = 0; let n = 0;
      const steps = 5;
      for (let iy = 0; iy < steps; iy++) {
        const y = Math.round(y0 + ((y1 - y0) * iy) / Math.max(1, steps - 1));
        for (let ix = 0; ix < steps; ix++) {
          const x = Math.round(x0 + ((x1 - x0) * ix) / Math.max(1, steps - 1));
          const p = (y * w + x) * 4;
          r += img.data[p]; g += img.data[p + 1]; b += img.data[p + 2]; n += 1;
        }
      }
      return n ? [r / n, g / n, b / n] : null;
    };
    colorSamplerCache.set(sourceCanvas, sampler);
    return sampler;
  } catch (_) {
    return null;
  }
}

function getSharpnessSampler(sourceCanvas) {
  if (!sourceCanvas) return null;
  if (!sharpnessCache.has(sourceCanvas)) sharpnessCache.set(sourceCanvas, createSharpnessSampler(sourceCanvas));
  return sharpnessCache.get(sourceCanvas);
}

function refreshTrayDerived(tray) {
  if (!tray) return;
  const threshold = state.editor.threshold;
  const roi = normalizeRoiRect(tray.roi || null, tray.width, tray.height);
  tray.roi = roi;
  const beforeAll = visibleDetections(tray.rawDetections, threshold, null);
  const before = roi ? visibleDetections(tray.rawDetections, threshold, roi) : beforeAll;
  let trayContext = null;
  let trayMetrics = null;

  if (tray.sourceCanvas && before.length) {
    // Cache tray background + white-balance + neighbor-masked maskArea per detection set.
    const sig = before.map((d) => d.id).join('|');
    if (tray._metricsSig !== sig || !tray._trayMetrics || !tray.trayContext) {
      trayContext = estimateTrayContextFromCanvas(tray.sourceCanvas, before, 256);
      trayMetrics = new Map();
      for (const det of before) {
        const rect = cropRectWithPadding(det, tray.width, tray.height, 0.15);
        const sampleCanvas = document.createElement('canvas');
        sampleCanvas.width = 64;
        sampleCanvas.height = 64;
        try {
          const sctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
          if (sctx) {
            sctx.drawImage(tray.sourceCanvas, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, 64, 64);
            maskCropNeighbors(sampleCanvas, rect, det, before, trayContext.bgRgb);
            const feat = analyzePillCanvas(sampleCanvas, 64, { trayContext });
            trayMetrics.set(det.id, {
              maskArea: feat.foregroundRatio * rect.sw * rect.sh,
              maskConfidence: feat.maskConfidence,
              hasScoreLine: feat.hasScoreLine
            });
          }
        } finally {
          releaseCanvas(sampleCanvas);
        }
      }
      tray.trayContext = trayContext;
      tray._trayMetrics = trayMetrics;
      tray._metricsSig = sig;
    } else {
      trayContext = tray.trayContext;
      trayMetrics = tray._trayMetrics;
    }
  }

  const sampler = tray.sourceCanvas ? getColorSampler(tray.sourceCanvas) : null;
  const { flagged, brokenIds } = computeOutliers(before, sampler, trayMetrics);
  tray.rawDetections = tray.rawDetections.map((d) => {
    const isOut = flagged.has(d.id);
    const isBroken = Boolean(d.broken || brokenIds.has(d.id));
    return (d.outlier === isOut && Boolean(d.broken) === isBroken) ? d : { ...d, outlier: isOut, broken: isBroken };
  });
  tray.detections = visibleDetections(tray.rawDetections, threshold, roi);
  const includedIds = new Set(tray.detections.map((d) => d.id));
  tray.excludedDetections = roi ? beforeAll.filter((d) => !includedIds.has(d.id)) : [];
  const summary = summarizeTabletCounts(tray.detections);
  tray.count = summary.count;
  tray.wholeCount = summary.wholeCount;
  tray.halfCount = summary.halfCount;
  tray.brokenCount = summary.halfCount;
  tray.tabletTotal = summary.tabletTotal;
  tray.excludedByRoiCount = tray.excludedDetections.length;
  tray.outlierDetections = tray.detections.filter((d) => d.outlier);
  tray.uncertainDetections = listUncertainDetections(tray.detections, threshold);
}

function activeTray() {
  const e = state.editor;
  if (e.awaitingTray) return null;
  return e.trays[e.activeIndex] || null;
}

function editorTotalCount() {
  return state.editor.trays.reduce((sum, tray) => sum + (Number(tray.count) || 0), 0);
}

function editorTabletTotal() {
  return Number(state.editor.trays.reduce((sum, tray) => sum + (Number(tray.tabletTotal ?? tray.count) || 0), 0).toFixed(1));
}

function previewUrlForTray(tray) {
  if (!tray || !tray.identifiedPill || !(tray.identifiedPill.cropBlob instanceof Blob)) return null;
  if (!tray._previewUrl) tray._previewUrl = URL.createObjectURL(tray.identifiedPill.cropBlob);
  return tray._previewUrl;
}

function resetPreviewUrl(tray) {
  if (tray && tray._previewUrl) {
    try { URL.revokeObjectURL(tray._previewUrl); } catch (_) { /* ignore */ }
  }
  if (tray) tray._previewUrl = null;
}

function resetEditor() {
  resetEditorState(state, {
    releaseCanvas, revokeEditorThumbUrls, resetPreviewUrl,
    cancelPersist: () => persistDebounced?.cancel?.()
  });
}


// ---------------------------------------------------------------------------
// Active session persistence & restore
// ---------------------------------------------------------------------------

function trayToSession(tray) {
  return {
    id: tray.id, width: tray.width, height: tray.height,
    originalPhoto: tray.originalPhoto instanceof Blob ? tray.originalPhoto : null,
    thumbnail: tray.thumbnail instanceof Blob ? tray.thumbnail : null,
    rawDetections: serializeRawDetections(tray.rawDetections || []),
    roi: tray.roi || null,
    photoPurged: Boolean(tray.photoPurged),
    quality: tray.quality || null,
    qualityDismissed: Boolean(tray.qualityDismissed),
    detectionMode: tray.detectionMode || null,
    identifiedPill: tray.identifiedPill ? {
      cropBlob: tray.identifiedPill.cropBlob instanceof Blob ? tray.identifiedPill.cropBlob : null,
      cropWidth: tray.identifiedPill.cropWidth ?? null,
      cropHeight: tray.identifiedPill.cropHeight ?? null,
      suggestions: (tray.identifiedPill.suggestions || []).map(({ thumbnailBlob, ...rest }) => rest),
      confirmedLabel: tray.identifiedPill.confirmedLabel || '',
      notes: tray.identifiedPill.notes || '',
      selectedDetectionId: tray.identifiedPill.selectedDetectionId || null,
      features: tray.identifiedPill.features || null,
      status: tray.identifiedPill.status || 'idle',
      error: tray.identifiedPill.error || null
    } : null
  };
}

async function persistActiveSessionNow() {
  if (!state.entered || state.locked || state.savingNow) return;
  const e = state.editor;
  if (!e.trays.length && !e.awaitingTray) {
    return enqueueSessionOp(() => db.clearActiveSession().catch(() => {}));
  }
  const session = {
    scanId: e.scanId, timestamp: e.timestamp,
    label: e.label, notes: e.notes,
    verifierInitials: e.verifierInitials || '',
    doubleCountVerified: Boolean(e.doubleCountVerified),
    secondVerifierInitials: e.doubleCountVerified ? (e.secondVerifierInitials || '') : '',
    threshold: e.threshold, showOverlay: e.showOverlay, showNumbers: e.showNumbers, overlayStyle: e.overlayStyle || 'dots', opacity: e.opacity,
    mode: e.mode, activeIndex: e.activeIndex, awaitingTray: e.awaitingTray,
    targetCount: Number(e.targetCount) > 0 ? Number(Number(e.targetCount).toFixed(1)) : null,
    trays: e.trays.map(trayToSession)
  };
  return enqueueSessionOp(async () => {
    if (state.savingNow) return;
    try {
      await db.saveActiveSession(session);
    } catch (err) {
      console.warn('[BeanScanner] active session autosave failed', err);
    }
  });
}

persistDebounced = debounce(() => { persistActiveSessionNow(); }, 350);

async function restoreEditorFromSession(session) {
  if (!session || !Array.isArray(session.trays) || (!session.trays.length && !session.awaitingTray)) return false;
  const e = newEditor();
  e.scanId = session.scanId || null;
  e.timestamp = session.timestamp || null;
  e.label = String(session.label || '').slice(0, 200);
  e.notes = String(session.notes || '').slice(0, 2000);
  e.verifierInitials = String(session.verifierInitials || '').trim().slice(0, 16);
  e.doubleCountVerified = Boolean(session.doubleCountVerified);
  e.secondVerifierInitials = e.doubleCountVerified ? String(session.secondVerifierInitials || '').trim().slice(0, 16) : '';
  e.threshold = clamp(Number(session.threshold ?? CONFIDENCE_DEFAULT), CONFIDENCE_MIN, CONFIDENCE_MAX);
  e.showOverlay = session.showOverlay !== false;
  e.overlayStyle = session.overlayStyle === 'boxes' ? 'boxes' : (session.overlayStyle === 'dots' ? 'dots' : (state.prefs?.overlayStyle === 'boxes' ? 'boxes' : 'dots'));
  e.showNumbers = typeof session.showNumbers === 'boolean' ? session.showNumbers : (e.overlayStyle === 'boxes');
  e.opacity = clamp(Number(session.opacity ?? 1), 0, 1);
  e.mode = ['identify', 'half', 'roi'].includes(session.mode) ? session.mode : 'adjust';
  e.targetCount = Number(session.targetCount) > 0 ? Number(Number(session.targetCount).toFixed(1)) : null;
  e.awaitingTray = Boolean(session.awaitingTray);

  const savedActive = Number.isInteger(session.activeIndex) ? session.activeIndex : 0;
  const targetActive = e.awaitingTray ? -1 : clamp(savedActive, 0, Math.max(0, session.trays.length - 1));

  for (let i = 0; i < session.trays.length; i++) {
    const saved = session.trays[i];
    const hasBlob = saved.originalPhoto instanceof Blob;
    // Single-active-canvas policy: only hydrate the active tray immediately.
    let canvas = null;
    if (hasBlob && i === targetActive) {
      try { canvas = await blobToCanvas(saved.originalPhoto); } catch (_) { canvas = null; }
    }
    let raw = deserializeRawDetections(saved.rawDetections || [], { prefix: saved.id || 'det' });
    if (!raw.length && Array.isArray(saved.detections)) raw = fromSpecDetections(saved.detections);
    const identified = saved.identifiedPill ? {
      cropBlob: saved.identifiedPill.cropBlob instanceof Blob ? saved.identifiedPill.cropBlob : null,
      cropWidth: saved.identifiedPill.cropWidth ?? null,
      cropHeight: saved.identifiedPill.cropHeight ?? null,
      suggestions: Array.isArray(saved.identifiedPill.suggestions) ? saved.identifiedPill.suggestions : [],
      confirmedLabel: String(saved.identifiedPill.confirmedLabel || ''),
      notes: String(saved.identifiedPill.notes || ''),
      selectedDetectionId: saved.identifiedPill.selectedDetectionId || null,
      features: saved.identifiedPill.features || null,
      embeddings: null,
      filterText: '',
      filterColor: '',
      filterShape: '',
      limit: 5,
      totalMatched: Array.isArray(saved.identifiedPill.suggestions) ? saved.identifiedPill.suggestions.length : 0,
      multiPillCount: 1,
      status: saved.identifiedPill.status || 'idle',
      error: saved.identifiedPill.error || null
    } : null;
    if (identified && identified.status === 'loading') identified.status = identified.suggestions.length ? 'ready' : 'idle';
    const tray = {
      id: saved.id || uid('tray'),
      width: saved.width || (canvas ? canvas.width : 1),
      height: saved.height || (canvas ? canvas.height : 1),
      sourceCanvas: canvas,
      originalPhoto: hasBlob ? saved.originalPhoto : null,
      thumbnail: saved.thumbnail instanceof Blob ? saved.thumbnail : null,
      rawDetections: raw,
      roi: normalizeRoiRect(saved.roi || null, saved.width || (canvas ? canvas.width : 1), saved.height || (canvas ? canvas.height : 1)),
      detections: [],
      count: 0,
      quality: saved.quality || null,
      qualityDismissed: saved.qualityDismissed !== false,
      detectionMode: saved.detectionMode || null,
      identifiedPill: identified,
      photoPurged: !hasBlob,
      _previewUrl: null
    };
    e.trays.push(tray);
  }
  e.activeIndex = targetActive;
  e.restoreNotice = true;
  state.editor = e;
  for (const tray of e.trays) refreshTrayDerived(tray);
  const active = activeTray();
  e.selectedDetectionId = active?.identifiedPill?.selectedDetectionId || null;
  return true;
}

// ---------------------------------------------------------------------------
// Scan view DOM
// ---------------------------------------------------------------------------

function buildDetectorBanners() {
  return buildDetectorBannersView({ state, reloadDetector, useDemoMode });
}

function buildScanView() {
  const e = state.editor;
  const hasContent = e.trays.length > 0 || e.awaitingTray;
  if (!hasContent) {
    const section = el('section', { class: 'view scan-view scan-empty-view' });
    if (state.lastSaved) {
      dom.lastSavedBanner = el('div', { class: 'banner banner-success banner-compact', id: 'last-saved-banner', role: 'status' });
      section.appendChild(dom.lastSavedBanner);
      refreshLastSavedBanner();
    }
    dom.emptyBanners = el('div', { class: 'banners', id: 'empty-banners' }, ...buildDetectorBanners());
    section.appendChild(dom.emptyBanners);

    const { hero, tips, nativePhotoInput, cameraPhotoInput } = buildCaptureReadySection({
      onPhotoInputChange,
      launchCameraCapture,
      openBarcodeForLanding,
      openCycleCount
    });
    dom.photoInput = nativePhotoInput;
    dom.cameraPhotoInput = cameraPhotoInput;
    section.append(hero, tips);
    return section;
  }

  const active = activeTray();
  const hasCanvas = Boolean(active && active.sourceCanvas);
  const section = el('section', { class: 'view scan-view editor-view', id: 'scan-editor' });
  dom.editorRoot = section;

  dom.editorBanners = el('div', { class: 'banners', id: 'editor-banners' });
  section.appendChild(dom.editorBanners);

  // Viewer column
  const viewerColumn = el('div', { class: 'viewer-column' });

  dom.viewerCard = el('div', { class: 'viewer-card panel', id: 'viewer-card', hidden: !hasCanvas || e.awaitingTray });
  dom.viewerWrap = el('div', { class: 'viewer-wrap', id: 'viewer-wrap' });
  dom.trayStrip = el('div', { class: 'tray-strip', id: 'tray-strip', role: 'group', 'aria-label': 'Trays in this scan' });
  dom.addTrayBtn = el('button', {
    type: 'button',
    class: 'btn btn-secondary btn-sm viewer-add-tray-btn',
    id: 'btn-add-tray',
    title: 'Add tray to count',
    'aria-label': 'Add tray to count',
    on: { click: () => addTrayToCount() }
  }, icon('batch', 15), el('span', { text: 'Add tray' }));
  const viewerTrayRow = el('div', { class: 'viewer-tray-row', id: 'viewer-tray-row' }, dom.trayStrip, dom.addTrayBtn);

  const viewerFooter = el('div', { class: 'viewer-footer' },
    el('div', { class: 'viewer-count-row' },
      el('div', { class: 'count-summary' },
        el('div', { class: 'count-main' },
          dom.countValue = el('strong', { class: 'count-number', id: 'editor-count-value', text: '0' }),
          dom.countLabel = el('span', { class: 'count-unit', id: 'editor-count-label', text: 'pills' })
        ),
        el('div', { class: 'count-sub-row' },
          dom.tabletTotalBadge = el('span', { class: 'pill-badge tablet-total-badge', id: 'editor-tablet-total', hidden: true }),
          dom.batchLine = el('span', { class: 'count-sub', id: 'editor-batch-line', hidden: true })
        )
      ),
      el('div', { class: 'viewer-overlay-toggles', role: 'group', 'aria-label': 'Overlay toggles' },
        dom.overlayToggle = makeOverlayPillBtn({
          id: 'toggle-overlay', text: 'Show overlay',
          checked: e.showOverlay, onClick: () => toggleShowOverlay()
        }),
        dom.markerStyleToggle = makeOverlayPillBtn({
          id: 'toggle-marker-style', text: 'Center dots',
          checked: e.overlayStyle === 'dots', onClick: () => toggleMarkerStyle()
        }),
        dom.numbersToggle = makeOverlayPillBtn({
          id: 'toggle-numbers', text: 'Show numbers',
          checked: e.showNumbers, onClick: () => toggleShowNumbers()
        })
      )
    ),
    el('div', { class: 'mode-switch', role: 'group', 'aria-label': 'Interaction mode' },
      el('button', { type: 'button', class: 'mode-btn', id: 'mode-adjust', dataset: { mode: 'adjust' }, on: { click: () => setMode('adjust') } }, icon('edit', 15), el('span', { text: 'Adjust' })),
      el('button', { type: 'button', class: 'mode-btn', id: 'mode-half', dataset: { mode: 'half' }, on: { click: () => setMode('half') } }, icon('half', 15), el('span', { text: 'Half ½' })),
      el('button', { type: 'button', class: 'mode-btn', id: 'mode-roi', dataset: { mode: 'roi' }, on: { click: () => setMode('roi') } }, icon('crop', 15), el('span', { text: 'Zone' })),
      el('button', { type: 'button', class: 'mode-btn', id: 'mode-identify', dataset: { mode: 'identify' }, on: { click: () => setMode('identify') } }, icon('sparkles', 15), el('span', { text: 'Identify' }))
    ),
    dom.roiActions = el('div', { class: 'roi-actions', id: 'roi-actions', hidden: true },
      dom.roiHint = el('span', { class: 'roi-hint', text: 'Drag on the photo to set a counting zone.' }),
      el('div', { class: 'roi-action-btns' },
        dom.lockRoiBtn = el('button', {
          type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-lock-roi',
          'aria-pressed': 'false', text: 'Lock zone', hidden: true,
          on: { click: () => toggleLockRoi() }
        }),
        dom.clearRoiBtn = el('button', {
          type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-clear-roi', text: 'Clear zone', hidden: true,
          on: { click: () => clearActiveRoi() }
        })
      )
    ),
    viewerTrayRow
  );
  dom.viewerCard.append(dom.viewerWrap, viewerFooter);
  viewerColumn.appendChild(dom.viewerCard);

  // Awaiting next tray card
  const trayInput = el('input', {
    type: 'file', id: 'tray-photo-input', class: 'visually-hidden', accept: 'image/*', capture: 'environment', tabindex: '-1', 'aria-hidden': 'true',
    on: { change: (ev) => onPhotoInputChange(ev) }
  });
  dom.trayPhotoInput = trayInput;
  dom.awaitingCard = el('div', { class: 'awaiting-card panel', id: 'awaiting-card', hidden: !e.awaitingTray },
    el('div', { class: 'hero-mark' }, icon('batch', 32)),
    el('h2', { text: 'Tray saved – ready for the next one' }),
    el('p', { class: 'hero-copy', id: 'awaiting-copy', text: 'Take a photo of the next non-overlapping tray. The running total combines every tray in this batch.' }),
    el('div', { class: 'hero-actions' },
      el('button', { type: 'button', class: 'btn btn-primary btn-lg', id: 'next-tray-btn', on: { click: () => dom.trayPhotoInput?.click() } }, icon('camera', 20), el('span', { text: 'Take next tray photo' })),
      el('button', { type: 'button', class: 'btn btn-secondary btn-lg', id: 'finish-batch-btn', on: { click: () => saveScanNow() } }, icon('check', 18), el('span', { text: 'Finish & save batch' })),
      trayInput
    )
  );
  viewerColumn.appendChild(dom.awaitingCard);

  dom.purgedCard = el('div', { class: 'purged-card panel', id: 'purged-card', hidden: e.awaitingTray || !active || !active.photoPurged },
    icon('image', 32),
    el('h2', { text: 'Full-resolution photo removed' }),
    el('p', { class: 'hero-copy', text: 'Storage cleanup removed this scan’s photo to free space. The count, boxes and stats are still preserved, and you can edit the label or notes.' })
  );
  viewerColumn.appendChild(dom.purgedCard);

  // Control column
  const controlColumn = el('aside', { class: 'control-column' });

  // Actions card – compact icon-button toolbar so everything fits cleanly on mobile.
  const actionsCard = el('div', { class: 'panel action-panel', id: 'action-panel' },
    el('div', { class: 'action-icon-grid' },
      dom.saveBtn = el('button', {
        type: 'button', class: 'action-icon-btn action-tile-save', id: 'btn-save-scan',
        'aria-label': 'Save scan', title: 'Save scan',
        on: { click: () => saveScanNow() }
      },
        el('span', { class: 'action-icon-badge', 'aria-hidden': 'true' }, icon('save', 18)),
        dom.saveTitle = el('strong', { class: 'action-icon-label', text: 'Save' }),
        dom.saveSub = el('span', { class: 'action-icon-sub', text: '0 pills' })
      ),
      dom.newPhotoBtn = el('button', {
        type: 'button', class: 'action-icon-btn action-tile-new', id: 'btn-new-photo',
        'aria-label': 'New photo – save and start camera', title: 'Save this scan and take a new photo',
        on: { click: () => startNewPhotoFlow() }
      },
        el('span', { class: 'action-icon-badge', 'aria-hidden': 'true' }, icon('cameraAdd', 18)),
        el('strong', { class: 'action-icon-label', text: 'Camera' }),
        el('span', { class: 'action-icon-sub', text: 'New photo' })
      ),
      dom.newUploadBtn = el('button', {
        type: 'button', class: 'action-icon-btn action-tile-upload', id: 'btn-new-upload',
        'aria-label': 'New photo – save and upload a photo', title: 'Save this scan and upload a new photo',
        on: { click: () => startNewUploadFlow() }
      },
        el('span', { class: 'action-icon-badge', 'aria-hidden': 'true' }, icon('upload', 18)),
        el('strong', { class: 'action-icon-label', text: 'Upload' }),
        el('span', { class: 'action-icon-sub', text: 'New photo' })
      )
    ),
    el('div', { class: 'action-tool-row' },
      el('button', { type: 'button', class: 'action-tool-btn', id: 'btn-export-png', 'aria-label': 'Export annotated PNG', title: 'Export annotated PNG', on: { click: () => exportCurrentPng() } },
        icon('download', 16), el('span', { text: 'PNG' })
      ),
      el('button', { type: 'button', class: 'action-tool-btn', id: 'btn-export-pdf', 'aria-label': 'Export PDF sheet', title: 'Export PDF sheet', on: { click: () => exportCurrentPdf() } },
        icon('fileText', 16), el('span', { text: 'PDF' })
      ),
      dom.undoBtn = el('button', { type: 'button', class: 'action-tool-btn', id: 'btn-undo-edit', disabled: true, 'aria-label': 'Undo last edit', title: 'Undo last edit', on: { click: () => undoLastDetectionEdit() } },
        icon('undo', 16), el('span', { text: 'Undo' })
      ),
      canShareFiles() ? el('button', { type: 'button', class: 'action-tool-btn', id: 'btn-share-scan', 'aria-label': 'Share scan', title: 'Share scan', on: { click: () => shareCurrentPng() } },
        icon('share', 16), el('span', { text: 'Share' })
      ) : null,
      dom.discardBtn = el('button', { type: 'button', class: 'action-tool-btn action-tool-danger', id: 'btn-discard-scan', title: 'Discard scan', on: { click: () => discardEditor() } },
        icon('trash', 16), dom.discardLabel = el('span', { text: 'Discard' })
      )
    ),
    dom.statusLine = el('p', { class: 'engine-line', id: 'editor-status-line' })
  );
  controlColumn.appendChild(actionsCard);

  // Target count & live delta guidance (Phase 6.1)
  const targetWidget = buildTargetCountPanel({
    targetCount: e.targetCount,
    onTargetChange: (val) => {
      state.editor.targetCount = val;
      if (!val) state.editor.targetExactLatched = false;
      updateEditorChrome();
      persistDebounced();
    }
  });
  dom.targetPanel = targetWidget.panel;
  controlColumn.appendChild(dom.targetPanel);

  // Display/overlay controls (collapsible, compact 2-row layout)
  installDotColorMenuListeners();
  const dotColorPresets = [
    { hex: '#22c55e', label: 'Green' },
    { hex: '#ef4444', label: 'Red' },
    { hex: '#3b82f6', label: 'Blue' },
    { hex: '#06b6d4', label: 'Cyan' },
    { hex: '#f59e0b', label: 'Amber' },
    { hex: '#ec4899', label: 'Pink' },
    { hex: '#ffffff', label: 'White' }
  ];
  const initialDotPct = Math.round(clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0) * 100);
  const initialDotColor = normalizeHexColor(state.prefs?.dotColor || '');

  dom.displayPanel = el('details', { class: 'panel details-panel display-panel', id: 'display-panel' },
    el('summary', { class: 'details-summary' },
      el('span', { class: 'panel-title', text: 'Overlay & detection' }),
      dom.displayPreview = el('span', { class: 'details-value-preview', id: 'display-preview', text: e.overlayStyle === 'dots' ? `Center dots · ${Math.round(e.opacity * 100)}%` : `Boxes · ${Math.round(e.opacity * 100)}%` })
    ),
    el('div', { class: 'panel-body details-body display-controls' },
      el('div', { class: 'legend-bar', 'aria-label': 'Marker legend' },
        el('span', { class: 'legend-item' }, dom.legendAiSwatch = el('i', { class: 'legend-swatch swatch-ai' }), 'AI'),
        el('span', { class: 'legend-item' }, el('i', { class: 'legend-swatch swatch-manual' }), 'Manual'),
        el('span', { class: 'legend-item' }, el('i', { class: 'legend-swatch swatch-half' }), 'Half ½'),
        el('span', { class: 'legend-item' }, el('i', { class: 'legend-swatch swatch-outlier' }), 'Outlier')
      ),
      el('div', { class: 'dot-controls-row' },
        dom.dotSizeField = el('div', { class: 'dot-size-control' },
          el('div', { class: 'slider-label-row' },
            el('label', { for: 'dot-size-range', text: 'Dot size' }),
            dom.dotSizeValue = el('output', { class: 'slider-value', id: 'dot-size-value', for: 'dot-size-range', text: `${initialDotPct}%` })
          ),
          el('div', { class: 'range-stepper' },
            el('button', {
              type: 'button',
              id: 'dot-size-dec',
              class: 'stepper-btn',
              'aria-label': 'Decrease center dot size',
              text: '−',
              on: { click: () => setDotSizeScale((Number(state.prefs?.dotSizeScale ?? 1) || 1) - 0.1) }
            }),
            dom.dotSizeRange = el('input', {
              type: 'range', id: 'dot-size-range', class: 'range', min: '50', max: '200', step: '5',
              value: String(initialDotPct), 'aria-label': 'Center dot size',
              on: { input: (ev) => setDotSizeScale(Number(ev.target.value) / 100) }
            }),
            el('button', {
              type: 'button',
              id: 'dot-size-inc',
              class: 'stepper-btn',
              'aria-label': 'Increase center dot size',
              text: '+',
              on: { click: () => setDotSizeScale((Number(state.prefs?.dotSizeScale ?? 1) || 1) + 0.1) }
            })
          )
        ),
        dom.dotColorField = el('div', { class: 'dot-color-menu-wrap', id: 'dot-color-row' },
          dom.dotColorMenuBtn = el('button', {
            type: 'button',
            id: 'dot-color-menu-btn',
            class: 'dot-color-menu-btn',
            'aria-haspopup': 'true',
            'aria-expanded': 'false',
            'aria-controls': 'dot-color-popover',
            on: {
              click: (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                const wrap = dom.dotColorField;
                if (!wrap) return;
                const willOpen = !wrap.classList.contains('is-open');
                closeDotColorMenus(wrap);
                wrap.classList.toggle('is-open', willOpen);
                dom.dotColorMenuBtn?.setAttribute('aria-expanded', String(willOpen));
                if (willOpen) {
                  const rect = dom.dotColorMenuBtn.getBoundingClientRect();
                  wrap.classList.toggle('open-below', rect.top < 170);
                }
              }
            }
          },
            dom.dotColorBtnSwatch = el('span', {
              class: 'dot-color-btn-swatch',
              'aria-hidden': 'true',
              style: initialDotColor ? { background: initialDotColor } : null
            }),
            el('span', { text: 'Color' }),
            dom.dotColorLabel = el('span', { class: 'muted-small', id: 'dot-color-label', text: initialDotColor ? initialDotColor.toUpperCase() : 'Auto' })
          ),
          dom.dotColorPopover = el('div', {
            id: 'dot-color-popover',
            class: 'dot-color-popover',
            role: 'dialog',
            'aria-label': 'Choose center dot color'
          },
            el('div', { class: 'dot-color-swatches', role: 'group', 'aria-label': 'Center dot color presets' },
              dom.dotColorAutoBtn = el('button', {
                type: 'button',
                id: 'dot-color-auto',
                class: `dot-color-auto ${!initialDotColor ? 'active' : ''}`.trim(),
                'aria-pressed': String(!initialDotColor),
                text: 'Auto',
                on: { click: () => { setDotColor(''); closeDotColorMenus(); } }
              }),
              ...dotColorPresets.map((p) => el('button', {
                type: 'button',
                class: `dot-swatch-btn ${initialDotColor === p.hex ? 'active' : ''}`.trim(),
                dataset: { dotColor: p.hex },
                title: p.label,
                'aria-label': `${p.label} center dot color`,
                'aria-pressed': String(initialDotColor === p.hex),
                style: { background: p.hex },
                on: { click: () => { setDotColor(p.hex); closeDotColorMenus(); } }
              })),
              dom.dotColorInput = el('input', {
                type: 'color',
                id: 'dot-color-input',
                class: 'dot-color-picker',
                value: initialDotColor || '#22c55e',
                'aria-label': 'Custom center dot color',
                title: 'Custom center dot color',
                on: { input: (ev) => setDotColor(ev.target.value) }
              })
            )
          )
        )
      ),
      el('div', { class: 'display-sliders-row' },
        el('div', { class: 'slider-field' },
          el('div', { class: 'slider-label-row' },
            el('label', { for: 'opacity-range', text: 'Opacity' }),
            dom.opacityValue = el('output', { class: 'slider-value', id: 'opacity-value', for: 'opacity-range', text: '100%' })
          ),
          dom.opacityRange = el('input', { type: 'range', id: 'opacity-range', class: 'range', min: '0', max: '100', step: '5', value: '100', 'aria-label': 'Overlay opacity', on: { input: (ev) => setOpacity(Number(ev.target.value) / 100) } })
        ),
        el('div', { class: 'slider-field' },
          el('div', { class: 'slider-label-row' },
            el('span', { class: 'setting-label-row' },
              el('label', { for: 'confidence-range', text: 'Confidence' }),
              createHelpTooltip('Filters AI detections in memory. Manual boxes are always kept.', 'About confidence threshold')
            ),
            el('span', { class: 'slider-value-group' },
              dom.confidenceVisible = el('span', { class: 'muted-small', id: 'confidence-visible' }),
              dom.confidenceValue = el('output', { class: 'slider-value', id: 'confidence-value', for: 'confidence-range', text: CONFIDENCE_DEFAULT.toFixed(2) })
            )
          ),
          dom.confidenceRange = el('input', { type: 'range', id: 'confidence-range', class: 'range', min: String(CONFIDENCE_MIN), max: String(CONFIDENCE_MAX), step: '0.01', value: String(CONFIDENCE_DEFAULT), 'aria-label': 'Detection confidence threshold', on: { input: (ev) => setThreshold(Number(ev.target.value)) } })
        )
      )
    )
  );
  controlColumn.appendChild(dom.displayPanel);

  // Identify panel
  dom.identifyPanel = el('div', { class: 'panel identify-panel', id: 'identify-panel', hidden: true });
  controlColumn.appendChild(dom.identifyPanel);

  // Details card (structured drug name autofill + separate dose/unit + notes)
  const labelField = createDrugLabelField({
    idPrefix: 'scan-label',
    nameInputId: 'label-input',
    nameLabel: 'Medication / scan label',
    placeholder: 'e.g., Dexedrine Spansule, Lisinopril',
    initialLabel: e.label,
    getCatalog: getDrugAutofillCatalog,
    onChange: (combined) => onLabelInput(combined),
    onSaveCustom: (info) => saveCustomDrugFromField(info),
    onManageCustom: () => openManageCustomDrugs(),
    onScanBarcode: ({ getStructured, applyMatch }) => openBarcodeScanner({ getStructured, applyMatch })
  });
  dom.labelField = labelField;
  dom.labelInput = labelField.nameInput;

  const details = el('details', { class: 'panel details-panel', id: 'scan-details' },
    el('summary', { class: 'details-summary' },
      el('span', { class: 'panel-title', text: 'Label & notes' }),
      el('span', { class: 'details-value-preview', id: 'details-preview', text: e.label || 'Optional' })
    ),
    el('div', { class: 'panel-body details-body' },
      labelField.root,
      el('label', { class: 'field', for: 'notes-input' },
        el('span', { class: 'field-label', text: 'Notes' }),
        dom.notesInput = el('textarea', { id: 'notes-input', class: 'input', rows: '3', maxlength: '2000', placeholder: 'Optional notes about this count', value: e.notes, on: { input: (ev) => onNotesInput(ev.target.value) } })
      ),
      el('div', { class: 'audit-fields-row' },
        el('label', { class: 'field audit-verifier-field', for: 'verifier-initials-input' },
          el('span', { class: 'field-label', text: 'Verifier initials' }),
          dom.verifierInitialsInput = el('input', {
            type: 'text', id: 'verifier-initials-input', class: 'input', maxlength: '16',
            placeholder: 'e.g. KJ', value: e.verifierInitials || '',
            on: { input: (ev) => { state.editor.verifierInitials = String(ev.target.value || '').slice(0, 16); persistDebounced(); } }
          })
        ),
        dom.doubleCountCheck = createSwitchControl({
          id: 'double-count-check',
          label: '2nd count verified',
          checked: Boolean(e.doubleCountVerified),
          className: 'switch-control-inline audit-switch',
          onChange: (next, btn) => {
            state.editor.doubleCountVerified = next;
            syncSwitchControl(btn, next);
            if (!next) state.editor.secondVerifierInitials = '';
            if (dom.secondVerifierInput?.parentElement) dom.secondVerifierInput.parentElement.hidden = !next;
            if (dom.secondVerifierInput && !next) dom.secondVerifierInput.value = '';
            persistDebounced();
          }
        }),
        el('label', { class: 'field audit-second-field', for: 'second-verifier-input', hidden: !e.doubleCountVerified },
          el('span', { class: 'field-label', text: '2nd initials' }),
          dom.secondVerifierInput = el('input', {
            type: 'text', id: 'second-verifier-input', class: 'input', maxlength: '16',
            placeholder: 'e.g. AB', value: e.secondVerifierInitials || '',
            on: { input: (ev) => { state.editor.secondVerifierInitials = String(ev.target.value || '').slice(0, 16); persistDebounced(); } }
          })
        )
      ),
      el('p', { class: 'field-help', text: 'Labels power stats and history search-by-eye. Notes, verifier initials and custom drugs stay only on this device.' })
    )
  );
  if (e.restoreNotice) details.open = true;
  controlColumn.appendChild(details);

  const grid = el('div', { class: 'editor-grid' }, viewerColumn, controlColumn);
  section.appendChild(grid);
  return section;
}

function refreshLastSavedBanner() {
  if (!dom.lastSavedBanner || !state.lastSaved) return;
  mount(dom.lastSavedBanner,
    icon('check', 15),
    el('div', { class: 'banner-copy' },
      el('strong', { text: state.lastSaved.updated ? 'Changes saved. ' : 'Scan saved. ' }),
      el('span', { text: `${state.lastSaved.count} pill${state.lastSaved.count === 1 ? '' : 's'} ${state.lastSaved.updated ? 'updated in' : 'added to'} history.` })
    ),
    el('div', { class: 'banner-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'View history', on: { click: () => { state.lastSaved = null; switchTab('history'); } } }),
      iconButton('x', 'Dismiss', () => { state.lastSaved = null; dom.lastSavedBanner?.remove(); dom.lastSavedBanner = null; }, { size: 14 })
    )
  );
}

function mountViewerIfNeeded() {
  destroyViewer();
  const active = activeTray();
  if (!active || !active.sourceCanvas || state.editor.awaitingTray || !dom.viewerWrap) return;
  state.viewer = new DualCanvasViewer({
    container: dom.viewerWrap,
    onTap: (pt) => handleViewerTap(pt.x, pt.y),
    onRoiChange: (rect) => applyActiveRoi(rect),
    onMoveDetection: ({ id, dx, dy }) => handleViewerMoveDetection(id, dx, dy)
  });
  state.viewer.setImage(active.sourceCanvas);
  syncViewerOptions();
}

function syncViewerOptions() {
  if (!state.viewer) return;
  const e = state.editor;
  const active = activeTray();
  state.viewer.setOptions({
    detections: active ? active.detections : [],
    excludedDetections: active ? (active.excludedDetections || []) : [],
    showOverlay: e.showOverlay,
    showNumbers: e.showNumbers,
    markerStyle: e.overlayStyle || 'dots',
    markerPalette: state.prefs?.markerPalette || 'default',
    markerSize: state.prefs?.markerSize || 'md',
    dotSizeScale: clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0),
    dotColor: normalizeHexColor(state.prefs?.dotColor || ''),
    opacity: e.opacity,
    selectedId: e.mode === 'identify' ? e.selectedDetectionId : null,
    reviewId: e.reviewDetectionId || null,
    threshold: e.threshold,
    roi: active ? (active.roi || null) : null,
    mode: e.mode
  });
}

function renderEditorBanners() {
  if (!dom.editorBanners) return;
  const nodes = [];
  const e = state.editor;
  const active = activeTray();

  if (e.restoreNotice) {
    nodes.push(el('div', { class: 'banner banner-info', id: 'restore-banner' },
      icon('history', 18),
      el('div', { class: 'banner-copy' }, el('strong', { text: 'In-progress scan restored. ' }), el('span', { text: 'Your edits were saved automatically before the reload.' })),
      el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Dismiss', on: { click: () => { e.restoreNotice = false; renderEditorBanners(); } } })
    ));
  }

  const detectorBanners = buildDetectorBanners();
  nodes.push(...detectorBanners);

  if (state.detector && state.detector.state === 'ready' && active && active.detectionMode === 'demo' && active.detections.length) {
    nodes.push(el('div', { class: 'banner banner-info' },
      icon('sparkles', 18),
      el('div', { class: 'banner-copy' }, el('strong', { text: 'AI detector is ready. ' }), el('span', { text: 'This tray currently uses demo boxes.' })),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Recount this tray', on: { click: () => recountWithAI() } })
    ));
  }

  if (active && active.quality && Array.isArray(active.quality.hints) && active.quality.hints.length && !active.qualityDismissed) {
    nodes.push(el('div', { class: 'banner banner-hint', id: 'quality-hint' },
      icon('info', 17),
      el('span', { class: 'banner-copy', text: active.quality.hints[0] }),
      iconButton('x', 'Dismiss photo hint', () => { active.qualityDismissed = true; renderEditorBanners(); persistDebounced(); }, { size: 15 })
    ));
  }

  if (active && active.detectionError && !e.awaitingTray) {
    nodes.push(el('div', { class: 'banner banner-danger', id: 'detection-error-banner', role: 'alert' },
      icon('warn', 18),
      el('div', { class: 'banner-copy' },
        el('strong', { text: 'Counting error: ' }),
        el('span', { text: active.detectionError })
      ),
      el('div', { class: 'banner-actions' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-retry-ai-tray', text: 'Retry AI', on: { click: () => detectForTray(active, { replace: true }) } }),
        iconButton('x', 'Dismiss error', () => { active.detectionError = null; renderEditorBanners(); }, { size: 15 })
      )
    ));
  }

  const unreviewedOutliers = active && Array.isArray(active.outlierDetections)
    ? active.outlierDetections.filter((d) => !d.reviewed)
    : [];
  const uncertain = active && Array.isArray(active.uncertainDetections)
    ? active.uncertainDetections
    : [];

  if ((unreviewedOutliers.length > 0 || uncertain.length > 0) && !e.awaitingTray) {
    const bar = buildUncertainReviewBar({
      uncertain,
      outliers: unreviewedOutliers,
      currentId: e.reviewDetectionId,
      onFocus: (det) => {
        e.reviewDetectionId = det.id;
        syncViewerOptions();
        state.viewer?.focusDetection?.(det);
      },
      onConfirm: (det) => {
        pushUndoSnapshot(active);
        active.rawDetections = confirmUncertainDetection(active.rawDetections, det.id);
        e.reviewDetectionId = null;
        haptic(12);
        afterDetectionsChanged(active);
        persistDebounced();
      },
      onRemove: (det) => {
        pushUndoSnapshot(active);
        active.rawDetections = removeDetection(active.rawDetections, det.id);
        e.reviewDetectionId = null;
        haptic(15);
        afterDetectionsChanged(active);
        persistDebounced();
      },
      onConfirmAll: () => {
        pushUndoSnapshot(active);
        active.rawDetections = confirmUncertainDetection(active.rawDetections, null);
        e.reviewDetectionId = null;
        haptic(18);
        afterDetectionsChanged(active);
        toast('All flagged detections confirmed.', 'success');
        persistDebounced();
      }
    });
    if (bar) nodes.push(bar);
  }
  mount(dom.editorBanners, ...nodes);
}

// ---------------------------------------------------------------------------
// Scan view dynamic chrome
// ---------------------------------------------------------------------------

function updateEditorChrome() {
  const e = state.editor;
  const active = activeTray();
  if (!dom.editorRoot) return;

  // Counts
  const activeCount = active ? active.count : 0;
  const total = editorTotalCount();
  const tabletTotal = editorTabletTotal();
  if (dom.countValue) dom.countValue.textContent = String(active ? activeCount : total);
  if (dom.countLabel) dom.countLabel.textContent = active ? (activeCount === 1 ? 'pill' : 'pills') : (total === 1 ? 'pill' : 'pills');
  if (dom.tabletTotalBadge) {
    const shownTablets = active ? (active.tabletTotal ?? activeCount) : tabletTotal;
    const hasHalf = Math.abs(shownTablets - (active ? activeCount : total)) > 1e-6;
    dom.tabletTotalBadge.hidden = !hasHalf;
    dom.tabletTotalBadge.textContent = hasHalf ? `≈ ${formatTabletNumber(shownTablets)} tablets` : '';
  }

  if (dom.targetPanel) {
    e.targetExactLatched = updateTargetCountDom({
      panel: dom.targetPanel,
      currentTotal: tabletTotal,
      targetCount: e.targetCount,
      prevExact: Boolean(e.targetExactLatched),
      onExactReached: (info) => toast(`Target reached: ${info.label}`, 'success', 2800)
    });
  }

  if (dom.batchLine) {
    const parts = [];
    if (e.trays.length > 1) parts.push(`Batch: ${total} (${e.trays.length} trays)`);
    else if (e.awaitingTray) parts.push(`Running: ${total} · 1 tray saved`);
    if (active && active.excludedByRoiCount > 0) parts.push(`${active.excludedByRoiCount} outside zone`);
    if (e.scanId) parts.push('Editing saved');
    dom.batchLine.textContent = parts.join(' · ');
    dom.batchLine.hidden = !parts.length;
  }

  // Mode buttons
  for (const btn of [
    document.getElementById('mode-adjust'),
    document.getElementById('mode-half'),
    document.getElementById('mode-roi'),
    document.getElementById('mode-identify')
  ]) {
    if (!btn) continue;
    const pressed = btn.dataset.mode === e.mode;
    btn.classList.toggle('active', pressed);
    btn.setAttribute('aria-pressed', String(pressed));
  }

  if (dom.roiActions) {
    const hasRoi = Boolean(active && active.roi);
    const isLocked = Boolean(state.prefs?.stickyRoi);
    const showRoiBar = Boolean(active && !e.awaitingTray && (e.mode === 'roi' || hasRoi));
    dom.roiActions.hidden = !showRoiBar;
    if (dom.roiHint) {
      dom.roiHint.textContent = e.mode === 'roi'
        ? 'Drag on the photo to set the counting zone.'
        : (active?.excludedByRoiCount > 0
            ? `${isLocked ? 'Zone locked' : 'Zone active'} · ${active.excludedByRoiCount} pill${active.excludedByRoiCount === 1 ? '' : 's'} excluded`
            : (isLocked ? 'Counting zone locked for next trays' : 'Counting zone active'));
    }
    if (dom.lockRoiBtn) {
      dom.lockRoiBtn.hidden = !hasRoi;
      dom.lockRoiBtn.classList.toggle('active', isLocked);
      dom.lockRoiBtn.setAttribute('aria-pressed', String(isLocked));
      dom.lockRoiBtn.textContent = isLocked ? 'Zone locked' : 'Lock zone';
    }
    if (dom.clearRoiBtn) dom.clearRoiBtn.hidden = !hasRoi;
  }

  // Display controls
  const isDots = e.overlayStyle === 'dots';
  const dotScale = clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0);
  const dotPct = Math.round(dotScale * 100);
  const customDotColor = normalizeHexColor(state.prefs?.dotColor || '');

  if (dom.overlayToggle) syncPillToggle(dom.overlayToggle, e.showOverlay);
  if (dom.numbersToggle) syncPillToggle(dom.numbersToggle, e.showNumbers);
  if (dom.markerStyleToggle) syncPillToggle(dom.markerStyleToggle, isDots);
  if (dom.displayPreview) {
    dom.displayPreview.textContent = e.showOverlay
      ? `${isDots ? 'Center dots' : 'Boxes'} · ${Math.round(e.opacity * 100)}%`
      : 'Hidden';
  }
  if (dom.dotSizeRange) dom.dotSizeRange.value = String(dotPct);
  if (dom.dotSizeValue) dom.dotSizeValue.textContent = `${dotPct}%`;
  if (dom.dotColorLabel) dom.dotColorLabel.textContent = customDotColor ? customDotColor.toUpperCase() : 'Auto';
  if (dom.dotColorBtnSwatch) {
    if (customDotColor) dom.dotColorBtnSwatch.style.setProperty('background', customDotColor);
    else dom.dotColorBtnSwatch.style.removeProperty('background');
  }
  if (dom.dotColorInput && customDotColor) dom.dotColorInput.value = customDotColor;
  if (dom.dotColorAutoBtn) {
    dom.dotColorAutoBtn.classList.toggle('active', !customDotColor);
    dom.dotColorAutoBtn.setAttribute('aria-pressed', String(!customDotColor));
  }
  if (dom.displayPanel) {
    for (const sw of dom.displayPanel.querySelectorAll('.dot-swatch-btn[data-dot-color]')) {
      const match = Boolean(customDotColor && sw.dataset.dotColor === customDotColor);
      sw.classList.toggle('active', match);
      sw.setAttribute('aria-pressed', String(match));
    }
  }
  if (dom.legendAiSwatch) {
    if (customDotColor) dom.legendAiSwatch.style.setProperty('background', customDotColor);
    else dom.legendAiSwatch.style.removeProperty('background');
  }
  if (dom.opacityRange) dom.opacityRange.value = String(Math.round(e.opacity * 100));
  if (dom.opacityValue) dom.opacityValue.textContent = `${Math.round(e.opacity * 100)}%`;
  if (dom.confidenceRange) dom.confidenceRange.value = String(e.threshold);
  if (dom.confidenceValue) dom.confidenceValue.textContent = e.threshold.toFixed(2);
  if (dom.confidenceVisible) {
    if (active) {
      const totalRaw = active.rawDetections.filter((d) => !d.removed).length;
      dom.confidenceVisible.textContent = `${active.count}/${totalRaw}`;
    } else dom.confidenceVisible.textContent = '';
  }

  // Buttons
  const hasTrays = e.trays.length > 0;
  const controlsBusy = Boolean(state.busy || e.saving);
  const pillWord = total === 1 ? 'pill' : 'pills';
  if (dom.saveBtn) {
    dom.saveBtn.disabled = controlsBusy || !hasTrays;
    if (dom.saveTitle) dom.saveTitle.textContent = e.saving ? 'Saving…' : (e.awaitingTray ? 'Save batch' : (e.scanId ? 'Save changes' : 'Save'));
    if (dom.saveSub) dom.saveSub.textContent = e.scanId && !e.awaitingTray ? `Update ${total} ${pillWord}` : `${total} ${pillWord}`;
    dom.saveBtn.title = e.scanId ? 'Save changes to this scan' : 'Save scan to history';
    dom.saveBtn.setAttribute('aria-label', `${e.saving ? 'Saving' : 'Save scan'}, ${total} ${pillWord}`);
  }
  if (dom.newPhotoBtn) {
    dom.newPhotoBtn.disabled = controlsBusy;
    dom.newPhotoBtn.title = hasTrays ? 'Save this scan and take a new photo' : 'Take a new photo';
  }
  if (dom.newUploadBtn) {
    dom.newUploadBtn.disabled = controlsBusy;
    dom.newUploadBtn.title = hasTrays ? 'Save this scan and upload a new photo' : 'Upload a new photo';
  }
  if (dom.addTrayBtn) {
    dom.addTrayBtn.disabled = controlsBusy || !active || e.awaitingTray;
    dom.addTrayBtn.hidden = e.awaitingTray;
  }
  if (dom.discardBtn) {
    dom.discardBtn.disabled = controlsBusy;
    if (dom.discardLabel) dom.discardLabel.textContent = e.scanId ? 'Close scan' : 'Discard';
    dom.discardBtn.setAttribute('aria-label', e.scanId ? 'Close scan' : 'Discard scan');
  }
  if (dom.undoBtn) {
    dom.undoBtn.disabled = controlsBusy || !active || !(active.undoStack?.length > 0);
  }
  if (dom.displayPanel) dom.displayPanel.hidden = !active || !active.sourceCanvas;

  // Status line
  if (dom.statusLine) {
    const d = state.detector;
    let text = '';
    if (active) {
      const modeText = active.detectionMode === 'demo' ? 'Demo boxes' : (d?.state === 'ready' ? `On-device AI (${String(d.provider || '').toUpperCase()})` : '');
      const outlierCount = active.detections.filter((x) => x.outlier).length;
      const halfCount = active.halfCount || 0;
      const wholeCount = active.wholeCount ?? (active.count - halfCount);
      const breakdown = halfCount > 0 ? ` · ${wholeCount} whole + ${halfCount} half (= ${formatTabletNumber(active.tabletTotal)} tablets)` : '';
      text = `${modeText}${breakdown}${outlierCount && !halfCount ? ` · ${outlierCount} outlier${outlierCount === 1 ? '' : 's'} flagged` : ''}`;
      if (active.photoPurged) text = 'Photo removed by cleanup · metadata only';
    } else if (e.awaitingTray) {
      text = 'Waiting for the next tray photo';
    }
    dom.statusLine.textContent = text;
    dom.statusLine.hidden = !text;
  }

  // Details preview
  const preview = document.getElementById('details-preview');
  if (preview) preview.textContent = e.label.trim() ? truncate(e.label.trim(), 28) : 'Optional';

  renderTrayStrip();
  renderEditorBanners();
}

function renderTrayStrip() {
  if (!dom.trayStrip) return;
  const e = state.editor;
  if (!e.trays.length) { clear(dom.trayStrip); dom.trayStrip.hidden = true; return; }
  dom.trayStrip.hidden = false;
  clear(dom.trayStrip);
  const total = editorTotalCount();
  if (e.trays.length > 1 || e.awaitingTray) {
    dom.trayStrip.appendChild(el('span', { class: 'tray-strip-label', text: `Batch · ${total} pills` }));
  }
  e.trays.forEach((tray, i) => {
    const isActive = !e.awaitingTray && i === e.activeIndex;
    const btn = el('button', {
      type: 'button', class: `tray-chip ${isActive ? 'active' : ''}`.trim(), id: `tray-chip-${i}`,
      'aria-pressed': String(isActive),
      title: tray.photoPurged ? 'Photo removed' : `Tray ${i + 1}`,
      on: { click: () => setActiveTray(i) }
    },
      tray.thumbnail instanceof Blob ? el('img', { class: 'tray-chip-thumb', src: trayThumbUrlFor(tray), alt: '' }) : icon(tray.photoPurged ? 'image' : 'batch', 15),
      el('span', { text: `Tray ${i + 1}` }),
      el('span', { class: 'tray-chip-count', text: String(tray.count) })
    );
    dom.trayStrip.appendChild(btn);
  });
  if (e.awaitingTray) {
    dom.trayStrip.appendChild(el('span', { class: 'tray-chip tray-chip-pending', 'aria-current': 'step' }, icon('plus', 14), el('span', { text: 'Next tray…' })));
  }
}

function onLabelInput(value) {
  state.editor.label = String(value || '').slice(0, 200);
  const preview = document.getElementById('details-preview');
  if (preview) preview.textContent = state.editor.label.trim() ? truncate(state.editor.label.trim(), 28) : 'Optional';
  persistDebounced();
}

function onNotesInput(value) {
  state.editor.notes = String(value || '').slice(0, 2000);
  persistDebounced();
}

function setMode(mode) {
  const e = state.editor;
  if (e.mode === mode) return;
  const next = ['identify', 'half', 'roi'].includes(mode) ? mode : 'adjust';
  e.mode = next;
  if (e.mode === 'identify') {
    enterIdentifyMode();
  } else {
    e.selectedDetectionId = null;
    state.identifyRequestSeq += 1;
    syncViewerOptions();
    renderIdentifyPanel();
  }
  updateEditorChrome();
  renderIdentifyPanel();
  persistDebounced();
}

function applyActiveRoi(rect) {
  const active = activeTray();
  if (!active || !rect) return;
  active.roi = normalizeRoiRect(rect, active.width, active.height);
  state.editor.mode = 'adjust';
  if (state.prefs?.stickyRoi && active.roi) {
    const norm = roiToNormalized(active.roi, active.width, active.height);
    state.prefs = { ...(state.prefs || {}), savedRoiNorm: norm };
    db.savePreferences({ savedRoiNorm: norm }).catch(() => {});
  }
  haptic(15);
  afterDetectionsChanged(active);
  toast(active.excludedByRoiCount > 0
    ? `Zone applied – ${active.excludedByRoiCount} pill${active.excludedByRoiCount === 1 ? '' : 's'} excluded outside zone.`
    : 'Counting zone applied.', 'info', 2600);
  persistDebounced();
}

async function toggleLockRoi() {
  const active = activeTray();
  if (!active || !active.roi) return;
  const nextSticky = !state.prefs?.stickyRoi;
  const norm = nextSticky ? roiToNormalized(active.roi, active.width, active.height) : null;
  state.prefs = await db.savePreferences({ stickyRoi: nextSticky, savedRoiNorm: norm });
  haptic(12);
  updateEditorChrome();
  toast(nextSticky
    ? 'Zone locked – automatically reused on the next tray photo.'
    : 'Zone unlocked for future trays.', 'info', 2600);
}

function clearActiveRoi() {
  const active = activeTray();
  if (!active) return;
  active.roi = null;
  if (state.prefs?.stickyRoi) {
    state.prefs = { ...(state.prefs || {}), stickyRoi: false, savedRoiNorm: null };
    db.savePreferences({ stickyRoi: false, savedRoiNorm: null }).catch(() => {});
  }
  haptic(10);
  afterDetectionsChanged(active);
  toast('Counting zone cleared.', 'info', 2000);
  persistDebounced();
}

function enterIdentifyMode() {
  const active = activeTray();
  const e = state.editor;
  if (!active) return;
  if (!active.sourceCanvas) {
    e.selectedDetectionId = null;
    renderIdentifyPanel();
    return;
  }
  const existingId = active.identifiedPill?.selectedDetectionId;
  let det = existingId ? active.detections.find((d) => d.id === existingId) : null;
  if (det && active.identifiedPill) {
    e.selectedDetectionId = det.id;
    syncViewerOptions();
    if (active.identifiedPill.status === 'ready' || active.identifiedPill.status === 'loading') {
      renderIdentifyPanel();
      return;
    }
    selectDetectionForIdentify(det);
    return;
  }
  det = pickBestDetection(active.detections, active.width, active.height, getSharpnessSampler(active.sourceCanvas));
  if (!det) {
    e.selectedDetectionId = null;
    syncViewerOptions();
    renderIdentifyPanel();
    return;
  }
  selectDetectionForIdentify(det);
}

function pushUndoSnapshot(tray) {
  if (!tray || !Array.isArray(tray.rawDetections)) return;
  if (!Array.isArray(tray.undoStack)) tray.undoStack = [];
  tray.undoStack.push(tray.rawDetections.map((d) => ({ ...d })));
  if (tray.undoStack.length > 20) tray.undoStack.shift();
}

function undoLastDetectionEdit() {
  const active = activeTray();
  if (!active || !Array.isArray(active.undoStack) || !active.undoStack.length) return false;
  active.rawDetections = active.undoStack.pop();
  state.editor.reviewDetectionId = null;
  haptic(10);
  afterDetectionsChanged(active);
  toast('Undid last change.', 'info', 1600);
  persistDebounced();
  return true;
}

function handleViewerMoveDetection(id, dx, dy) {
  const active = activeTray();
  if (!active || !active.sourceCanvas || !id) return;
  if (Math.hypot(dx, dy) < 1) return;
  pushUndoSnapshot(active);
  active.rawDetections = moveDetection(active.rawDetections, id, dx, dy, active.width, active.height);
  haptic(10);
  afterDetectionsChanged(active);
  persistDebounced();
}

function handleViewerTap(x, y) {
  const e = state.editor;
  const active = activeTray();
  if (!active || !active.sourceCanvas) return;
  const hit = hitTest(active.detections, x, y);
  if (e.mode === 'identify') {
    if (hit) selectDetectionForIdentify(hit);
    return;
  }
  if (e.mode === 'half') {
    if (hit) {
      pushUndoSnapshot(active);
      active.rawDetections = toggleHalfDetection(active.rawDetections, hit.id);
      haptic(15);
      afterDetectionsChanged(active);
      persistDebounced();
    }
    return;
  }
  if (e.mode === 'roi') return;
  pushUndoSnapshot(active);
  if (hit) {
    active.rawDetections = removeDetection(active.rawDetections, hit.id);
    if (active.identifiedPill?.selectedDetectionId === hit.id) {
      resetPreviewUrl(active);
      active.identifiedPill = null;
      e.selectedDetectionId = null;
    }
    haptic(15);
  } else {
    active.rawDetections = addManualDetection(active.rawDetections, x, y, active.width, active.height, e.threshold);
    haptic(15);
  }
  afterDetectionsChanged(active);
  persistDebounced();
}

function afterDetectionsChanged(tray) {
  refreshTrayDerived(tray);
  syncViewerOptions();
  updateEditorChrome();
  if (state.editor.mode === 'identify') {
    const selected = state.editor.selectedDetectionId;
    if (selected && !tray.detections.some((d) => d.id === selected)) {
      state.identifyRequestSeq += 1;
      state.editor.selectedDetectionId = null;
      if (tray.identifiedPill?.selectedDetectionId === selected) {
        resetPreviewUrl(tray);
        tray.identifiedPill = null;
        updateEditorChrome();
      }
      syncViewerOptions();
    }
    renderIdentifyPanel();
  }
}

function toggleShowOverlay() {
  state.editor.showOverlay = !state.editor.showOverlay;
  syncViewerOptions();
  updateEditorChrome();
  persistDebounced();
}

function toggleShowNumbers() {
  state.editor.showNumbers = !state.editor.showNumbers;
  state.editor._numbersBeforeDots = false;
  syncViewerOptions();
  updateEditorChrome();
  persistDebounced();
}

function toggleMarkerStyle() {
  const e = state.editor;
  const nextStyle = e.overlayStyle === 'dots' ? 'boxes' : 'dots';
  e.overlayStyle = nextStyle;
  if (nextStyle === 'dots') {
    if (e.showNumbers) {
      e._numbersBeforeDots = true;
      e.showNumbers = false;
    }
  } else if (e._numbersBeforeDots) {
    e.showNumbers = true;
    e._numbersBeforeDots = false;
  }
  state.prefs = { ...(state.prefs || {}), overlayStyle: nextStyle };
  db.savePreferences({ overlayStyle: nextStyle }).catch(() => {});
  syncViewerOptions();
  updateEditorChrome();
  persistDebounced();
}

function setOpacity(value) {
  state.editor.opacity = clamp(Number(value) || 0, 0, 1);
  if (dom.opacityValue) dom.opacityValue.textContent = `${Math.round(state.editor.opacity * 100)}%`;
  if (dom.opacityRange) dom.opacityRange.value = String(Math.round(state.editor.opacity * 100));
  if (dom.displayPreview && state.editor.showOverlay) {
    dom.displayPreview.textContent = `${state.editor.overlayStyle === 'dots' ? 'Center dots' : 'Boxes'} · ${Math.round(state.editor.opacity * 100)}%`;
  }
  syncViewerOptions();
  persistDebounced();
}

function setDotSizeScale(value) {
  const next = clamp(Math.round((Number(value) || 1) * 20) / 20, 0.5, 2.0);
  state.prefs = { ...(state.prefs || {}), dotSizeScale: next };
  db.savePreferences({ dotSizeScale: next }).catch(() => {});
  const pct = Math.round(next * 100);
  if (dom.dotSizeValue) dom.dotSizeValue.textContent = `${pct}%`;
  if (dom.dotSizeRange) dom.dotSizeRange.value = String(pct);
  syncViewerOptions();
}

function setDotColor(hex) {
  const next = normalizeHexColor(hex);
  state.prefs = { ...(state.prefs || {}), dotColor: next };
  db.savePreferences({ dotColor: next }).catch(() => {});
  syncViewerOptions();
  updateEditorChrome();
}

function setThreshold(value) {
  const e = state.editor;
  e.threshold = clamp(Math.round((Number(value) || CONFIDENCE_DEFAULT) * 100) / 100, CONFIDENCE_MIN, CONFIDENCE_MAX);
  const active = activeTray();
  if (active) {
    refreshTrayDerived(active);
    if (e.mode === 'identify' && e.selectedDetectionId && !active.detections.some((d) => d.id === e.selectedDetectionId)) {
      state.identifyRequestSeq += 1;
      e.selectedDetectionId = null;
      syncViewerOptions();
    }
  }
  syncViewerOptions();
  updateEditorChrome();
  if (e.mode === 'identify') renderIdentifyPanel();
  persistDebounced();
}

async function setActiveTray(index) {
  const e = state.editor;
  if (index < 0 || index >= e.trays.length) return;
  const target = e.trays[index];
  if (!target.sourceCanvas && target.originalPhoto instanceof Blob) {
    setBusy('Loading tray photo…');
    try {
      await ensureTrayCanvas(target);
    } catch (err) {
      toast(`Could not reopen tray photo: ${err?.message || err}`, 'error');
    } finally {
      setBusy(null);
    }
  }
  releaseInactiveTrayCanvases(index);
  e.activeIndex = index;
  e.awaitingTray = false;
  e.mode = 'adjust';
  e.selectedDetectionId = null;
  state.identifyRequestSeq += 1;
  renderScanView();
  persistDebounced();
}

function addTrayToCount() {
  const e = state.editor;
  const active = activeTray();
  if (!active) return;
  releaseInactiveTrayCanvases(-1);
  e.awaitingTray = true;
  e.activeIndex = -1;
  e.mode = 'adjust';
  e.selectedDetectionId = null;
  state.identifyRequestSeq += 1;
  renderScanView();
  persistDebounced();
  const total = editorTotalCount();
  toast(`Tray saved. Running total: ${total} pill${total === 1 ? '' : 's'}. Add the next non-overlapping tray.`, 'info');
}

// ---------------------------------------------------------------------------
// Identify mode
// ---------------------------------------------------------------------------

function extractPillCropCanvas(sourceCanvas, det, width, height, tray = null) {
  const rect = cropRectWithPadding(det, width, height, 0.15);
  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = 224;
  cropCanvas.height = 224;
  const cctx = cropCanvas.getContext('2d');
  cctx.imageSmoothingEnabled = true;
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(sourceCanvas, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, 224, 224);
  // Mask overlapping neighboring pills so touching clusters keep true shape & color.
  if (tray && Array.isArray(tray.detections) && tray.detections.length > 1) {
    const fillRgb = tray.trayContext?.bgRgb || [128, 128, 128];
    maskCropNeighbors(cropCanvas, rect, det, tray.detections, fillRgb);
  }
  return { cropCanvas, rect };
}

function capitalizeWord(s) {
  const text = String(s || '').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function rerankIdentified(tray, { renderFull = false } = {}) {
  const identified = tray?.identifiedPill;
  if (!identified) return;
  const filters = {
    text: identified.filterText || '',
    color: identified.filterColor || '',
    shape: identified.filterShape || ''
  };
  const limit = Math.max(5, Number(identified.limit) || 5);
  const ranked = rankMatches({
    embeddings: Array.isArray(identified.embeddings) ? identified.embeddings : [],
    faceEmbeddings: Array.isArray(identified.faceEmbeddings) ? identified.faceEmbeddings : null,
    features: identified.features || null,
    filters
  }, state.references || [], { k: limit });
  identified.suggestions = ranked.matches;
  identified.totalMatched = ranked.totalMatched;
  if (renderFull) {
    renderIdentifyPanel();
  } else {
    renderIdentifyMatchesArea(tray);
  }
}

async function selectDetectionForIdentify(det) {
  const e = state.editor;
  const active = activeTray();
  if (!active || !active.sourceCanvas || !det) return;
  const prev = active.identifiedPill;
  const same = Boolean(prev && prev.selectedDetectionId === det.id);
  const { cropCanvas, rect } = extractPillCropCanvas(active.sourceCanvas, det, active.width, active.height, active);
  let cropBlob = null;
  try { cropBlob = await canvasToBlob(cropCanvas, 'image/jpeg', 0.9); } catch (_) { cropBlob = null; }
  if (activeTray() !== active) return;

  const preFeatures = analyzePillCanvas(cropCanvas, 64, { trayContext: active.trayContext || null });
  const ocr = recognizeImprintFromCanvas(cropCanvas);
  const identified = {
    selectedDetectionId: det.id,
    cropBlob,
    cropWidth: rect.sw,
    cropHeight: rect.sh,
    suggestions: same ? (prev.suggestions || []) : [],
    confirmedLabel: same ? (prev.confirmedLabel || '') : '',
    notes: same ? (prev.notes || '') : '',
    features: preFeatures,
    ocrTokens: ocr.tokens || [],
    reliefEnergy: ocr.reliefEnergy || 0,
    showReliefPreview: same ? Boolean(prev.showReliefPreview) : false,
    _cropCanvas: cropCanvas,
    embeddings: null,
    faceEmbeddings: null,
    filterText: same ? (prev.filterText || '') : '',
    filterColor: same ? (prev.filterColor || '') : '',
    filterShape: same ? (prev.filterShape || '') : '',
    limit: 5,
    totalMatched: same ? (prev.totalMatched || 0) : 0,
    multiPillCount: 1,
    faceCount: 1,
    status: 'loading',
    error: null
  };
  resetPreviewUrl(active);
  active.identifiedPill = identified;
  if (cropBlob) active._previewUrl = URL.createObjectURL(cropBlob);
  e.selectedDetectionId = det.id;
  syncViewerOptions();
  renderIdentifyPanel();
  updateEditorChrome();
  persistDebounced();

  const seq = ++state.identifyRequestSeq;
  try {
    await ensureReferences();
    const result = await state.identifier.identify(cropCanvas, state.references || [], {
      k: identified.limit,
      features: preFeatures,
      filters: {
        text: identified.filterText,
        color: identified.filterColor,
        shape: identified.filterShape
      }
    });
    if (seq !== state.identifyRequestSeq || active.identifiedPill !== identified) return;
    identified.features = result.features || null;
    identified.embeddings = result.embeddings || [];
    identified.totalMatched = result.totalMatched || 0;
    identified.suggestions = result.matches || [];
    if (result.status === 'ready') {
      identified.status = 'ready';
    } else {
      identified.status = result.status === 'missing' ? 'missing' : 'error';
      identified.error = result.error || 'The local identifier is unavailable.';
    }
  } catch (err) {
    if (seq === state.identifyRequestSeq && active.identifiedPill === identified) {
      identified.status = 'error';
      identified.error = err?.message || String(err);
    }
  }
  if (activeTray() === active) {
    renderIdentifyPanel();
    persistDebounced();
  }
}

async function identifyMultiplePills() {
  const active = activeTray();
  if (!active || !active.sourceCanvas || !active.identifiedPill || active.detections.length < 3) return;
  const identified = active.identifiedPill;
  const sharp = getSharpnessSampler(active.sourceCanvas);
  const chosen = [];
  // Exclude broken/half pills from consensus sampling whenever intact pills are available.
  const intactPool = active.detections.filter((d) => !d.broken && !d.outlier);
  let remaining = intactPool.length >= 2 ? [...intactPool] : [...active.detections];
  // Sample up to 6 sharpest isolated intact pills and cluster Front vs Back faces.
  const current = remaining.find((d) => d.id === identified.selectedDetectionId);
  if (current) {
    chosen.push(current);
    remaining = remaining.filter((d) => d.id !== current.id);
  }
  while (chosen.length < 6 && remaining.length) {
    const next = pickBestDetection(remaining, active.width, active.height, sharp);
    if (!next) break;
    chosen.push(next);
    remaining = remaining.filter((d) => d.id !== next.id);
  }
  if (chosen.length < 2) return;

  const candidates = chosen.map((d) => {
    const { cropCanvas } = extractPillCropCanvas(active.sourceCanvas, d, active.width, active.height, active);
    const feat = analyzePillCanvas(cropCanvas, 64, { trayContext: active.trayContext || null });
    const ocr = recognizeImprintFromCanvas(cropCanvas);
    return {
      id: d.id,
      det: d,
      canvas: cropCanvas,
      features: feat,
      ocrTokens: ocr.tokens || [],
      reliefEnergy: ocr.reliefEnergy || 0,
      qualityScore: sharp ? sharp(d) : 0
    };
  });
  const clustered = clusterFrontBackPills(candidates);
  const selectedCands = clustered.representatives.slice(0, 3);
  const crops = selectedCands.map((c) => c.canvas);
  const mergedTokens = [...new Set(selectedCands.flatMap((c) => c.ocrTokens || []))];
  for (const c of candidates) {
    if (!crops.includes(c.canvas)) releaseCanvas(c.canvas);
  }
  identified.ocrTokens = mergedTokens;
  identified.faceCount = clustered.faceCount;
  identified.status = 'loading';
  renderIdentifyPanel();
  const seq = ++state.identifyRequestSeq;
  try {
    await ensureReferences();
    const result = await state.identifier.identifyMulti(crops, state.references || [], {
      k: Math.max(5, Number(identified.limit) || 5),
      filters: {
        text: identified.filterText || '',
        color: identified.filterColor || '',
        shape: identified.filterShape || ''
      }
    });
    if (seq !== state.identifyRequestSeq || active.identifiedPill !== identified) return;
    identified.features = result.features || identified.features;
    identified.embeddings = result.embeddings || [];
    if (clustered.faceCount >= 2 && identified.embeddings.length >= 2) {
      const mid = Math.floor(identified.embeddings.length / 2);
      identified.faceEmbeddings = [identified.embeddings.slice(0, mid), identified.embeddings.slice(mid)];
      rerankIdentified(active, { renderFull: false });
    } else {
      identified.faceEmbeddings = null;
      identified.suggestions = result.matches || [];
      identified.totalMatched = result.totalMatched || 0;
    }
    identified.multiPillCount = result.pillCount || crops.length;
    identified.status = result.status === 'ready' ? 'ready' : (result.status === 'missing' ? 'missing' : 'error');
    if (result.error) identified.error = result.error;
    toast(
      clustered.faceCount >= 2
        ? `Clustered ${clustered.faceCount} faces across ${identified.multiPillCount} pills for dual-side consensus.`
        : `Compared ${identified.multiPillCount} pills for a consensus match.`,
      'info'
    );
  } catch (err) {
    if (seq === state.identifyRequestSeq && active.identifiedPill === identified) {
      identified.status = 'error';
      identified.error = err?.message || String(err);
    }
  }
  if (activeTray() === active) {
    renderIdentifyPanel();
    persistDebounced();
  }
}

function collectIdentifiedEmbeddings(identified) {
  if (!identified) return [];
  const out = [];
  if (Array.isArray(identified.faceEmbeddings) && identified.faceEmbeddings.length >= 2) {
    for (const group of identified.faceEmbeddings.slice(0, 2)) {
      if (Array.isArray(group) && group.length && group[0]?.length) out.push(group[0]);
    }
  }
  if (!out.length && Array.isArray(identified.embeddings) && identified.embeddings.length && identified.embeddings[0]?.length) {
    out.push(identified.embeddings[0]);
  }
  return out;
}

function syncScanLabelFromConfirmation(label) {
  const clean = String(label || '').slice(0, 200).trim();
  if (!clean) return;
  state.editor.label = clean;
  if (dom.labelInput && dom.labelInput.value !== clean) dom.labelInput.value = clean;
  const preview = document.getElementById('details-preview');
  if (preview) preview.textContent = truncate(clean, 28);
}

function clearIdentifySelection() {
  const active = activeTray();
  if (!active) return;
  state.identifyRequestSeq += 1;
  resetPreviewUrl(active);
  active.identifiedPill = null;
  state.editor.selectedDetectionId = null;
  syncViewerOptions();
  renderIdentifyPanel();
  updateEditorChrome();
  persistDebounced();
}

async function confirmMatch(label, matchMeta = null, { learn = true } = {}) {
  const active = activeTray();
  const identified = active?.identifiedPill;
  if (!active || !identified) return;
  const clean = String(label || '').slice(0, 200).trim();
  identified.confirmedLabel = clean;
  const input = document.getElementById('identify-custom-label');
  if (input) input.value = clean;

  if (clean) {
    syncScanLabelFromConfirmation(clean);
  }

  const impInp = document.getElementById('identify-custom-imprint');
  const imprint = String(matchMeta?.imprint || impInp?.value || '').trim();
  const isBeanMode = identified.catalogMode === 'beans';
  const vecs = collectIdentifiedEmbeddings(identified);

  if (learn && clean && !isBeanMode && vecs.length) {
    try {
      const feat = identified.features || {};
      const saved = await db.saveUserReference({
        label: clean,
        genericName: matchMeta?.genericName || clean,
        brandName: matchMeta?.brandName || '',
        strength: matchMeta?.strength || '',
        drugClass: matchMeta?.drugClass || '',
        form: matchMeta?.form || '',
        manufacturer: matchMeta?.manufacturer || '',
        ndc: matchMeta?.ndc || '',
        sizeMm: matchMeta?.sizeMm ?? null,
        imprint,
        color: feat.primaryColor || matchMeta?.color || '',
        colors: feat.colors?.length ? feat.colors : (matchMeta?.colors || []),
        shape: feat.shape || matchMeta?.shape || '',
        aspectRatio: feat.aspectRatio ?? null,
        labColors: feat.labColors || [],
        thumbnailBlob: identified.cropBlob instanceof Blob ? identified.cropBlob : null,
        embeddings: vecs
      });
      identified._lastLearnedRefId = saved.id;
      identified._lastLearnedWasNew = !saved.merged;
      await reloadReferences();
      broadcastDataChanged('references');
      if (Array.isArray(identified.embeddings) && identified.embeddings.length) {
        rerankIdentified(active, { renderFull: true });
      } else {
        renderIdentifyPanel();
      }
      updateEditorChrome();
      persistDebounced();
      toast(
        saved.merged
          ? `Confirmed “${truncate(clean, 30)}” · refined in My Pills (×${saved.confirmCount}).`
          : `Confirmed “${truncate(clean, 30)}” & saved to My Pills for future scans.`,
        'success'
      );
      haptic(20);
      return;
    } catch (err) {
      toast(`Label applied, but My Pills save failed: ${err?.message || err}`, 'warning', 4500);
    }
  }

  renderIdentifyPanel();
  updateEditorChrome();
  persistDebounced();
  haptic(15);
}

async function clearConfirmedLabel() {
  const active = activeTray();
  const identified = active?.identifiedPill;
  if (identified?._lastLearnedWasNew && identified?._lastLearnedRefId) {
    try {
      await db.deleteUserReference(identified._lastLearnedRefId);
      await reloadReferences();
      broadcastDataChanged('references');
    } catch (_) { /* ignore */ }
  }
  if (identified) {
    identified._lastLearnedRefId = null;
    identified._lastLearnedWasNew = false;
  }
  await confirmMatch('', null, { learn: false });
}

function buildMatchListNodes(active, identified) {
  const nodes = [];
  const matches = identified.suggestions || [];
  if (!matches.length) {
    const hasFilter = Boolean(identified.filterText || identified.filterColor || identified.filterShape);
    nodes.push(el('p', {
      class: 'field-help',
      text: hasFilter
        ? 'No reference pills matched those filters. Try clearing a filter or enter the label manually.'
        : 'No close matches were found in the local reference library. Enter the label manually if you know it.'
    }));
    return nodes;
  }

  const list = el('ol', { class: 'match-list', 'aria-label': 'Top suggested matches' });
  // If a previously confirmed My Pills entry matches strongly and isn't confirmed on this scan yet,
  // offer a 1-tap quick-apply banner so repeat scans take zero re-typing.
  const topMatch = matches[0];
  if (
    topMatch &&
    topMatch.source === 'user' &&
    !identified.confirmedLabel &&
    (Number(topMatch.percent) || Math.round((Number(topMatch.score) || 0) * 100)) >= 86
  ) {
    const topPct = Number.isFinite(topMatch.percent) ? topMatch.percent : Math.round((Number(topMatch.score) || 0) * 100);
    nodes.push(el('div', { class: 'notice notice-info quick-confirm-banner', id: 'quick-confirm-banner' },
      icon('sparkles', 15),
      el('span', { text: `Recognized from My Pills (${topPct}%): ${topMatch.label}` }),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        id: 'btn-quick-apply-confirmed',
        text: 'Use label',
        on: { click: () => confirmMatch(topMatch.label, topMatch) }
      })
    ));
  }

  for (const m of matches) {
    const confirmed = identified.confirmedLabel && identified.confirmedLabel.toLowerCase() === String(m.label).toLowerCase();
    const pct = Number.isFinite(m.percent) ? m.percent : Math.round(clamp(Number(m.score) || 0, 0, 1) * 100);
    const thumbSrc = refThumbUrlFor(m);
    const isWide = m.source !== 'user' && Boolean(m.thumbnail || m.thumbnailSlice);
    const showImprint = hasRealImprint(m.imprint);
    const traitParts = [];
    if (m.color) traitParts.push(capitalizeWord(m.color));
    if (m.shape) traitParts.push(capitalizeWord(m.shape));
    if (m.sizeMm) traitParts.push(`${m.sizeMm} mm`);

    // Compact Your Crop vs. Reference trait comparison chips
    const checks = [];
    const tc = m.traitChecks || {};
    if (m.source === 'user') {
      const n = Number(m.confirmCount) || 1;
      checks.push({ cls: 'reason-saved', text: n > 1 ? `Saved pill · ×${n}` : 'Saved pill' });
    }
    if (tc.imprint === 'match') checks.push({ cls: 'reason-imprint', text: '✓ Imprint' });
    else if (tc.imprint === 'fuzzy') checks.push({ cls: 'reason-imprint', text: '~ Imprint' });
    if (tc.dualFace) checks.push({ cls: 'reason-imprint', text: '✓ Dual-face' });
    if (tc.color === 'match') checks.push({ cls: 'reason-match', text: '✓ Color' });
    else if (tc.color === 'diff') checks.push({ cls: 'reason-diff', text: '✗ Color' });
    if (tc.shape === 'match') checks.push({ cls: 'reason-match', text: '✓ Shape' });
    else if (tc.shape === 'diff') checks.push({ cls: 'reason-diff', text: '✗ Shape' });
    if (!checks.length && Array.isArray(m.reasons)) {
      for (const r of m.reasons.slice(0, 3)) {
        checks.push({ cls: r === 'Saved pill' ? 'reason-saved' : (r === 'Imprint match' ? 'reason-imprint' : ''), text: r });
      }
    }

    const item = el('li', { class: `match-item ${confirmed ? 'confirmed' : ''} ${m.source === 'user' ? 'is-user-ref' : ''}`.trim() },
      el('div', { class: `match-thumb-wrap ${isWide ? 'match-thumb-wide' : ''}`.trim() },
        thumbSrc ? el('img', { class: 'match-thumb', src: thumbSrc, alt: '', loading: 'lazy' }) : icon('pill', 22)
      ),
      el('div', { class: 'match-body' },
        el('div', { class: 'match-top' },
          el('span', { class: 'match-rank', text: `#${m.rank || ''}` }),
          el('strong', { class: 'match-label', text: m.label || 'Unknown pill' })
        ),
        showImprint ? el('div', { class: 'match-imprint' },
          el('span', { class: 'match-imprint-tag', text: 'Imprint' }),
          el('code', { class: 'match-imprint-code', text: m.imprint })
        ) : null,
        el('div', { class: 'match-meta' },
          m.brandName ? el('span', { text: m.brandName }) : (m.genericName ? el('span', { text: capitalizeWord(m.genericName) }) : null),
          m.drugClass ? el('span', { class: 'match-drug-class', text: m.drugClass }) : null,
          traitParts.length ? el('span', { text: traitParts.join(' · ') }) : null,
          m.manufacturer ? el('span', { text: m.manufacturer }) : null,
          m.ndc ? el('span', { text: `NDC ${m.ndc}` }) : null
        ),
        checks.length ? el('div', { class: 'match-reasons' },
          ...checks.map((c) => el('span', { class: `reason-chip ${c.cls}`.trim(), text: c.text }))
        ) : null,
        el('div', { class: 'match-score-row' },
          el('div', { class: 'score-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': 'Match score' },
            el('span', { class: 'score-fill', style: { width: `${pct}%` } })
          ),
          el('span', { class: 'score-text', text: `${pct}% ${m.confidence || ''}`.trim() })
        ),
        el('button', {
          type: 'button', class: `btn btn-sm ${confirmed ? 'btn-success' : 'btn-secondary'} confirm-match-btn`,
          on: { click: () => confirmMatch(m.label, m) }
        }, icon(confirmed ? 'check' : 'plus', 15), el('span', { text: confirmed ? 'Confirmed' : 'Confirm this match' }))
      )
    );
    list.appendChild(item);
  }
  nodes.push(list);

  if ((identified.totalMatched || 0) > matches.length) {
    const remaining = identified.totalMatched - matches.length;
    nodes.push(el('button', {
      type: 'button', class: 'btn btn-ghost btn-sm show-more-matches-btn', id: 'btn-show-more-matches',
      on: {
        click: () => {
          identified.limit = (Number(identified.limit) || 5) + 5;
          rerankIdentified(active, { renderFull: false });
        }
      }
    }, el('span', { text: `Show more matches (${remaining} more)` })));
  }
  return nodes;
}

function renderIdentifyMatchesArea(active) {
  const holder = document.getElementById('identify-matches-area');
  const identified = active?.identifiedPill;
  if (!holder || !identified) return;
  clear(holder);
  if (identified.status === 'loading') {
    holder.appendChild(el('div', { class: 'inline-loading' }, el('span', { class: 'spinner spinner-sm', 'aria-hidden': 'true' }), el('span', { text: 'Comparing with the local reference library…' })));
    return;
  }
  if (state.referencesError) {
    holder.appendChild(el('div', { class: 'notice notice-danger', role: 'alert' }, icon('warn', 16), el('span', { text: state.referencesError })));
  }
  if (identified.status === 'missing' || identified.status === 'error') {
    const msg = identified.status === 'missing'
      ? (identified.error || 'The on-device identifier model is not installed. Showing color/shape/imprint matches only.')
      : `Could not identify this crop: ${identified.error || 'Identifier error'}`;
    holder.appendChild(el('div', { class: `notice ${identified.status === 'error' ? 'notice-danger' : 'notice-info'}` }, icon(identified.status === 'error' ? 'warn' : 'info', 16), el('span', { text: msg })));
  }
  for (const node of buildMatchListNodes(active, identified)) holder.appendChild(node);
}

function renderIdentifyPanel() {
  if (!dom.identifyPanel) return;
  const e = state.editor;
  const active = activeTray();
  if (e.mode !== 'identify' || !active) {
    dom.identifyPanel.hidden = true;
    clear(dom.identifyPanel);
    return;
  }
  dom.identifyPanel.hidden = false;
  clear(dom.identifyPanel);

  const identified = active.identifiedPill;
  const catalogMode = identified?.catalogMode === 'beans' ? 'beans' : 'pills';
  const head = el('div', { class: 'panel-head identify-panel-head' },
    el('h3', { class: 'panel-title', text: catalogMode === 'beans' ? 'Identify bean' : 'Identify pill' }),
    el('div', { class: 'identify-mode-toggle', role: 'group', 'aria-label': 'Identification catalog' },
      el('button', {
        type: 'button',
        class: `identify-mode-btn ${catalogMode === 'pills' ? 'active' : ''}`.trim(),
        id: 'identify-mode-pills',
        'aria-pressed': String(catalogMode === 'pills'),
        text: 'Pills',
        on: {
          click: () => {
            if (active.identifiedPill) active.identifiedPill.catalogMode = 'pills';
            renderIdentifyPanel();
          }
        }
      }),
      el('button', {
        type: 'button',
        class: `identify-mode-btn ${catalogMode === 'beans' ? 'active' : ''}`.trim(),
        id: 'identify-mode-beans',
        'aria-pressed': String(catalogMode === 'beans'),
        text: 'Beans (Fun)',
        on: {
          click: () => {
            if (active.identifiedPill) active.identifiedPill.catalogMode = 'beans';
            renderIdentifyPanel();
          }
        }
      })
    )
  );
  const body = el('div', { class: 'panel-body identify-body' });
  dom.identifyPanel.append(head, body);

  if (!active.sourceCanvas) {
    body.appendChild(el('p', { class: 'field-help', text: 'The photo was removed by storage cleanup, so a new crop cannot be extracted. Your previously confirmed label is preserved in history.' }));
    if (identified?.confirmedLabel) body.appendChild(el('p', { class: 'confirmed-line' }, icon('check', 16), el('span', { text: `Confirmed manually: ${identified.confirmedLabel}` })));
    return;
  }

  if (!identified || !identified.selectedDetectionId) {
    body.appendChild(el('p', { class: 'identify-hint', text: active.detections.length ? 'Tap any numbered pill on the photo to inspect a high-resolution crop.' : 'No pills are currently shown. Adjust the confidence threshold or add boxes in Adjust count mode first.' }));
    return;
  }

  const selectedDet = active.detections.find((d) => d.id === identified.selectedDetectionId);
  const num = selectedDet ? selectedDet.number : active.rawDetections.findIndex((d) => d.id === identified.selectedDetectionId) + 1;
  const previewUrl = previewUrlForTray(active);
  const feat = identified.features;
  const traitNode = feat ? el('div', { class: 'identify-traits', id: 'identify-detected-traits' },
    ...(feat.colorHexes || []).slice(0, 2).map((hex) => el('span', { class: 'trait-dot', style: { background: hex }, 'aria-hidden': 'true' })),
    el('span', {
      text: `${feat.isTwoTone ? 'Two-tone ' : ''}${capitalizeWord((feat.colors || []).join('/')) || 'Unknown'} · ${capitalizeWord(feat.shape || '')}${feat.hasScoreLine ? ' · Scored' : ''}`.trim()
    })
  ) : null;

  let reliefNode = null;
  if (identified.showReliefPreview && identified._cropCanvas) {
    const { canvas: rCanvas } = createEnhancedReliefCanvas(identified._cropCanvas);
    rCanvas.className = 'identify-preview';
    reliefNode = rCanvas;
  }
  const previewCol = el('div', { class: 'identify-preview-col' },
    reliefNode || (previewUrl ? el('img', { class: 'identify-preview', src: previewUrl, alt: `High-resolution crop of pill ${num}` }) : el('div', { class: 'identify-preview identify-preview-missing' }, icon('image', 26))),
    el('p', { class: 'crop-meta', text: `Crop ${identified.cropWidth || '–'} × ${identified.cropHeight || '–'} px → 224 × 224` }),
    identified._cropCanvas ? el('button', {
      type: 'button',
      class: `btn btn-secondary btn-sm relief-toggle-btn ${identified.showReliefPreview ? 'active' : ''}`.trim(),
      id: 'btn-toggle-relief-preview',
      'aria-pressed': String(Boolean(identified.showReliefPreview)),
      text: identified.showReliefPreview ? 'Normal view' : 'Relief view',
      on: { click: () => { identified.showReliefPreview = !identified.showReliefPreview; renderIdentifyPanel(); } }
    }) : null,
    traitNode
  );

  const detailCol = el('div', { class: 'identify-detail-col' },
    el('div', { class: 'identify-title-row' },
      el('div', { class: 'identify-title-group' },
        el('strong', { text: `Pill #${Number.isFinite(num) && num > 0 ? num : '?'}` }),
        (identified.multiPillCount || 1) > 1
          ? el('span', { class: 'pill-badge badge-accent', text: `Consensus across ${identified.multiPillCount} pills` })
          : null
      ),
      el('div', { class: 'identify-title-actions' },
        active.detections.length >= 3
          ? el('button', {
              type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-identify-tray-consensus',
              disabled: identified.status === 'loading',
              on: { click: () => identifyMultiplePills() }
            }, icon('sparkles', 14), el('span', { text: 'Compare 3 pills' }))
          : null,
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Clear', on: { click: () => clearIdentifySelection() } })
      )
    ),
    el('p', { class: 'field-help', text: 'Auto-aligned, neutral-background multi-view crop from the native photo with 15% padding.' })
  );

  body.appendChild(el('div', { class: 'identify-top' }, previewCol, detailCol));

  if (catalogMode === 'beans') {
    body.appendChild(el('div', { class: 'notice notice-info bean-mode-notice', id: 'bean-mode-notice' },
      icon('info', 15),
      el('span', { text: 'Fun mode · Culinary bean matcher (100% offline – not for medications).' })
    ));
    const beanFeats = extractBeanFeatures(identified._cropCanvas, identified.features, { trayContext: active.trayContext });
    const beanRes = rankBeanMatches(beanFeats, { k: 5 });
    const traitTags = [];
    if (Number.isFinite(beanFeats.aspectRatio)) traitTags.push(`Aspect ${beanFeats.aspectRatio.toFixed(2)}:1`);
    if (beanFeats.mottleScore >= 0.45) traitTags.push('Mottled / speckled');
    if (beanFeats.eyeSpotScore >= 0.4) traitTags.push('Dark eye spot');
    if (beanFeats.hasCrease) traitTags.push('Central crease');
    if (beanFeats.glossScore >= 0.35) traitTags.push('Glossy');
    if (traitTags.length) {
      body.appendChild(el('div', { class: 'match-reasons', id: 'bean-detected-traits' },
        ...traitTags.map((t) => el('span', { class: 'pill-badge', text: t }))
      ));
    }
    const list = el('div', { class: 'match-list', id: 'bean-match-list' });
    beanRes.matches.forEach((bean, idx) => {
      const pct = Math.round(bean.confidence * 100);
      const badgeCls = bean.band === 'strong' ? 'badge-success' : (bean.band === 'possible' ? 'badge-warning' : 'badge-muted');
      const isConfirmed = identified.confirmedLabel && identified.confirmedLabel === bean.name;
      list.appendChild(el('div', { class: `match-card ${isConfirmed ? 'is-confirmed' : ''}`.trim() },
        el('div', { class: 'match-thumb bean-swatch', style: { background: bean.swatch }, 'aria-hidden': 'true' }),
        el('div', { class: 'match-body' },
          el('div', { class: 'match-title-row' },
            el('strong', { class: 'match-rank', text: `#${idx + 1}` }),
            el('span', { class: 'match-label', text: bean.name }),
            el('span', { class: `pill-badge ${badgeCls}`, text: `${pct}% ${bean.band}` })
          ),
          el('p', { class: 'match-meta', text: `${bean.aliases} · ${bean.category}` }),
          el('p', { class: 'field-help', text: bean.note }),
          bean.reasons.length ? el('div', { class: 'match-reasons' }, ...bean.reasons.map((r) => el('span', { class: 'reason-chip', text: r }))) : null,
          el('div', { class: 'match-actions' },
            el('button', {
              type: 'button',
              class: `btn btn-sm ${isConfirmed ? 'btn-success' : 'btn-secondary'}`.trim(),
              text: isConfirmed ? 'Selected' : 'Use label',
              on: { click: () => confirmMatch(bean.name) }
            })
          )
        )
      ));
    });
    body.appendChild(list);
    return;
  }

  // Filter & search bar (synchronous in-memory re-ranking, no ONNX rerun)
  const hasFilter = Boolean(identified.filterText || identified.filterColor || identified.filterShape);
  const filterTextInput = el('input', {
    type: 'search', id: 'identify-filter-text', class: 'input identify-filter-input',
    placeholder: 'Filter imprint or name (e.g. M365, Lisinopril)',
    value: identified.filterText || '', autocomplete: 'off', 'aria-label': 'Filter by imprint or medication name',
    on: {
      input: (ev) => {
        identified.filterText = ev.target.value;
        identified.limit = 5;
        rerankIdentified(active, { renderFull: false });
        const clearBtn = document.getElementById('btn-clear-identify-filters');
        if (clearBtn) clearBtn.hidden = !(identified.filterText || identified.filterColor || identified.filterShape);
      }
    }
  });
  const filterColorSelect = selectInput(
    [{ value: '', label: 'All colors' }, ...COLOR_OPTIONS.map((c) => ({ value: c, label: capitalizeWord(c) }))],
    identified.filterColor || '',
    (val) => {
      identified.filterColor = val;
      identified.limit = 5;
      rerankIdentified(active, { renderFull: false });
      const clearBtn = document.getElementById('btn-clear-identify-filters');
      if (clearBtn) clearBtn.hidden = !(identified.filterText || identified.filterColor || identified.filterShape);
    },
    'Filter by color'
  );
  filterColorSelect.id = 'identify-filter-color';

  const filterShapeSelect = selectInput(
    [{ value: '', label: 'All shapes' }, ...SHAPE_OPTIONS.map((s) => ({ value: s, label: capitalizeWord(s) }))],
    identified.filterShape || '',
    (val) => {
      identified.filterShape = val;
      identified.limit = 5;
      rerankIdentified(active, { renderFull: false });
      const clearBtn = document.getElementById('btn-clear-identify-filters');
      if (clearBtn) clearBtn.hidden = !(identified.filterText || identified.filterColor || identified.filterShape);
    },
    'Filter by shape'
  );
  filterShapeSelect.id = 'identify-filter-shape';

  const clearFiltersBtn = el('button', {
    type: 'button', class: 'btn btn-ghost btn-sm', id: 'btn-clear-identify-filters', hidden: !hasFilter,
    text: 'Clear filters',
    on: {
      click: () => {
        identified.filterText = '';
        identified.filterColor = '';
        identified.filterShape = '';
        identified.limit = 5;
        rerankIdentified(active, { renderFull: true });
      }
    }
  });

  const ocrChips = Array.isArray(identified.ocrTokens) && identified.ocrTokens.length > 0
    ? el('div', { class: 'ocr-chips-row', id: 'identify-ocr-chips' },
        el('span', { class: 'muted-small', text: 'Auto-read imprint:' }),
        ...identified.ocrTokens.slice(0, 4).map((tok) => el('button', {
          type: 'button',
          class: 'dose-chip',
          text: tok,
          on: {
            click: () => {
              identified.filterText = tok;
              identified.limit = 5;
              filterTextInput.value = tok;
              clearFiltersBtn.hidden = false;
              rerankIdentified(active, { renderFull: false });
            }
          }
        }))
      )
    : null;

  body.appendChild(el('div', { class: 'identify-filters' },
    ocrChips,
    filterTextInput,
    el('div', { class: 'identify-filter-selects' }, filterColorSelect, filterShapeSelect, clearFiltersBtn)
  ));

  const matchesArea = el('div', { id: 'identify-matches-area' });
  body.appendChild(matchesArea);
  renderIdentifyMatchesArea(active);

  const safety = el('div', { class: 'safety-note', role: 'note' },
    icon('warn', 16),
    el('span', { text: 'Decision support only. These are similarity suggestions, not verification. Check the imprint and pill appearance, and ask a pharmacist when unsure. Never take a pill based only on this app.' })
  );
  body.appendChild(safety);

  // Manual confirmation + structured drug autofill + Save to My Pills form
  const customId = 'identify-custom-label';
  const imprintId = 'identify-custom-imprint';
  const notesId = 'identify-notes';
  const canSavePersonal = Boolean(Array.isArray(identified.embeddings) && identified.embeddings.length);
  const customDrugField = createDrugLabelField({
    idPrefix: 'identify-custom',
    nameInputId: customId,
    nameLabel: 'Manual confirmation / custom label',
    placeholder: 'e.g., Dexedrine Spansule, Lisinopril',
    initialLabel: identified.confirmedLabel || '',
    getCatalog: getDrugAutofillCatalog,
    onSaveCustom: (info) => saveCustomDrugFromField(info),
    onManageCustom: () => openManageCustomDrugs(),
    compact: true
  });
  const form = el('form', { class: 'identify-form', on: { submit: (ev) => { ev.preventDefault(); confirmMatch(customDrugField.getValue()); } } },
    customDrugField.root,
    el('div', { class: 'identify-personal-row' },
      el('input', { type: 'text', id: imprintId, class: 'input', maxlength: '120', placeholder: 'Imprint (optional, e.g., L 10)', autocomplete: 'off', 'aria-label': 'Optional pill imprint' }),
      el('button', {
        type: 'submit', class: 'btn btn-primary btn-sm', id: 'identify-save-personal',
        title: canSavePersonal ? 'Confirm label and save this pill appearance to My Pills for future scans' : 'Confirm medication label for this scan'
      }, icon('check', 15), el('span', { text: canSavePersonal ? 'Confirm & remember' : 'Confirm label' }))
    ),
    el('label', { class: 'field', for: notesId },
      el('span', { class: 'field-label', text: 'Notes for this pill' }),
      el('textarea', { id: notesId, class: 'input', rows: '2', maxlength: '2000', placeholder: 'Optional – imprint, color, shape, or what your pharmacist confirmed', value: identified.notes || '', on: { input: (ev) => { if (active.identifiedPill) { active.identifiedPill.notes = ev.target.value.slice(0, 2000); persistDebounced(); } } } })
    )
  );
  body.appendChild(form);
  body.appendChild(el('div', { class: 'confirmed-row' },
    identified.confirmedLabel
      ? el('span', { class: 'confirmed-line' }, icon('check', 16), el('span', { text: `Confirmed manually as: ${identified.confirmedLabel}` }), el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Clear', on: { click: () => clearConfirmedLabel() } }))
      : el('span', { class: 'muted-small', text: 'No label confirmed yet – choose a suggestion or enter one manually.' })
  ));
}

// ---------------------------------------------------------------------------
// Photo intake & detection
// ---------------------------------------------------------------------------

async function onPhotoInputChange(ev) {
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (file) await processSelectedFile(file);
}

async function processSelectedFile(file) {
  if (!file) return;
  const isImage = (file.type && file.type.startsWith('image/')) || /\.(jpe?g|png|webp|bmp|gif|heic|heif)$/i.test(file.name || '');
  if (!isImage) { toast('Please choose a photo (JPEG, PNG, WebP, HEIC, and similar).', 'error'); return; }
  if (file.size > 100 * 1024 * 1024) { toast('That photo is larger than 100 MB. Please choose a smaller image.', 'error'); return; }
  if (state.busy || state.editor.saving) return;
  setBusy('Preparing photo on device…');
  try {
    const photo = await loadPhotoFile(file);
    addTrayFromPhoto(photo);
  } catch (err) {
    toast(err?.message || 'That photo could not be loaded. Try a different image.', 'error', 5000);
  } finally {
    setBusy(null);
  }
}

function addTrayFromPhoto(photo, { autoDetect = true } = {}) {
  const e = state.editor;
  const stickyRoi = (state.prefs?.stickyRoi && state.prefs?.savedRoiNorm)
    ? normalizedToRoi(state.prefs.savedRoiNorm, photo.width, photo.height)
    : null;
  const tray = {
    id: uid('tray'),
    width: photo.width,
    height: photo.height,
    sourceCanvas: photo.canvas,
    originalPhoto: photo.originalPhoto,
    thumbnail: photo.thumbnail,
    roi: stickyRoi || null,
    rawDetections: [],
    detections: [],
    count: 0,
    quality: photo.quality || null,
    qualityDismissed: false,
    detectionMode: null,
    identifiedPill: null,
    photoPurged: false,
    _previewUrl: null
  };
  e.trays.push(tray);
  e.activeIndex = e.trays.length - 1;
  releaseInactiveTrayCanvases(e.activeIndex);
  e.awaitingTray = false;
  e.mode = 'adjust';
  e.selectedDetectionId = null;
  e.restoreNotice = false;
  state.lastSaved = null;
  state.identifyRequestSeq += 1;
  renderScanView();
  if (autoDetect) detectForTray(tray);
  return tray;
}

async function detectForTray(tray, { replace = false } = {}) {
  if (!tray || !tray.sourceCanvas) return;
  const wasReplace = replace;
  tray.detectionError = null;
  setBusy(replace ? 'Recounting pills with the on-device detector…' : 'Counting pills on the device…');
  renderEditorBanners();
  try {
    let d = state.detector;
    if (!d) { d = new DetectorEngine(); state.detector = d; }
    if (d.state === 'idle' || d.state === 'loading') await d.init();
    if (d.state === 'missing') {
      d.enableDemo();
      toast('Detector model is not installed – using clearly-labelled Demo mode.', 'warning', 4500);
    }
    if (d.state === 'error') {
      toast('The on-device detector is unavailable. Use Demo mode or add boxes manually.', 'error', 5000);
      refreshTrayDerived(tray);
      return;
    }
    if (d.state !== 'demo' && d.state !== 'ready') {
      throw new Error(d.error || d.missingReason || 'Detector is not ready');
    }
    const result = await d.detect(tray.sourceCanvas);
    if (!state.editor.trays.includes(tray)) return; // user discarded while detecting
    tray.rawDetections = result.detections;
    tray.detectionMode = result.mode;
    // Keep a previously selected identification only if that detection still exists.
    refreshTrayDerived(tray);
    if (tray.identifiedPill?.selectedDetectionId && !tray.detections.some((x) => x.id === tray.identifiedPill.selectedDetectionId)) {
      resetPreviewUrl(tray);
      tray.identifiedPill = null;
    }
    haptic(15);
    announce(`Counted ${tray.count} pills${result.mode === 'demo' ? ' in demo mode' : ''}.`);
    if (wasReplace) toast(`Recounted with AI: ${tray.count} pill${tray.count === 1 ? '' : 's'} detected.`, 'success');
  } catch (err) {
    const msg = err?.name === 'InferenceTimeoutError'
      ? 'AI inference timed out and the worker was restarted. Tap Retry AI or adjust boxes manually.'
      : (err?.message || String(err));
    tray.detectionError = msg;
    toast(`Counting failed: ${msg}`, 'error', 6000);
    refreshTrayDerived(tray);
  } finally {
    setBusy(null);
    if (activeTray() === tray) {
      syncViewerOptions();
      updateEditorChrome();
      renderIdentifyPanel();
    } else if (state.tab === 'scan' && dom.editorBanners) {
      renderEditorBanners();
    }
    persistDebounced();
  }
}

function useDemoMode() {
  if (!state.detector) state.detector = new DetectorEngine();
  state.detector.enableDemo();
  const active = activeTray();
  const shouldDetect = active && active.sourceCanvas && active.rawDetections.length === 0;
  syncViewerOptions();
  updateEditorChrome();
  refreshScanStatusOnly();
  if (state.tab === 'settings') updateSettingsModelPanel();
  toast('Demo mode enabled – detections are simulated.', 'info');
  if (shouldDetect) detectForTray(active);
}

async function reloadDetector() {
  if (!state.detector || state.busy) return;
  setBusy('Verifying and loading the on-device detector…');
  try {
    const summary = await state.detector.reload();
    toast(summary.mode === 'ai' ? `On-device detector ready (${String(state.detector.provider || '').toUpperCase()}).` : (state.detector.missingReason || state.detector.error || 'Detector is not available.'), summary.mode === 'ai' ? 'success' : 'warning', 5000);
  } catch (err) {
    toast(`Detector reload failed: ${err?.message || err}`, 'error', 5000);
  } finally {
    setBusy(null);
    refreshScanStatusOnly();
    updateEditorChrome();
    if (state.tab === 'settings') updateSettingsModelPanel();
  }
}

async function recountWithAI() {
  const active = activeTray();
  if (!active || !active.sourceCanvas || state.busy) return;
  if (state.detector.state !== 'ready') { toast('The AI detector is not ready.', 'info'); return; }
  const hasEdits = active.rawDetections.some((d) => d.manual || d.removed);
  if (hasEdits) {
    const ok = await confirmDialog({ title: 'Recount this tray with AI?', message: 'This replaces the current boxes, including manual additions, removals, and any identification on this tray.', confirmLabel: 'Recount', danger: true });
    if (!ok) return;
  }
  resetPreviewUrl(active);
  active.identifiedPill = null;
  state.editor.selectedDetectionId = null;
  state.editor.mode = 'adjust';
  await detectForTray(active, { replace: true });
}

function triggerSystemCamera() {
  const input = dom.cameraPhotoInput || document.getElementById('camera-photo-input');
  if (!input) return false;
  try { input.click(); return true; } catch (_) { return false; }
}

async function launchCameraCapture() {
  if (state.busy) return;
  if (canUseLiveCamera()) {
    await openLiveCamera();
    return;
  }
  if (!triggerSystemCamera() && dom.photoInput) dom.photoInput.click();
}

function openLiveCamera() {
  return openLiveCameraModal({
    isBusy: () => Boolean(state.busy),
    triggerSystemCamera,
    getPhotoInput: () => dom.photoInput,
    showModal, loadPhotoFile, canvasToBlob, addTrayFromPhoto,
    setBusy, toast,
    setActiveCameraStop: (fn) => { activeCameraStop = fn; },
    detector: state.detector,
    threshold: state.editor.threshold,
    cameraPrefs: state.prefs || {},
    onSaveCameraPrefs: async (patch) => {
      try {
        state.prefs = await db.savePreferences(patch);
      } catch (_) { /* ignore */ }
    },
    onBenchtopCapture: async (canvas) => {
      const blob = await canvasToBlob(canvas, 'image/jpeg', 0.94);
      const photo = await loadPhotoFile(blob);
      const tray = addTrayFromPhoto(photo, { autoDetect: false });
      await detectForTray(tray);
      return { trayCount: state.editor.trays.length, totalCount: editorTotalCount() };
    }
  });
}

// ---------------------------------------------------------------------------
// Save / discard / history open
// ---------------------------------------------------------------------------

async function saveScanNow() {
  const e = state.editor;
  if (e.saving || state.busy) return null;
  const trays = e.trays.filter(Boolean);
  if (!trays.length) { toast('Add a photo before saving.', 'info'); return null; }
  e.saving = true;
  updateEditorChrome();
  try {
    const existing = e.scanId ? state.scans.find((s) => s.id === e.scanId) : null;
    const payload = {
      id: e.scanId || undefined,
      timestamp: e.timestamp || new Date().toISOString(),
      label: e.label.trim(),
      notes: e.notes.trim(),
      verifierInitials: (e.verifierInitials || '').trim(),
      doubleCountVerified: Boolean(e.doubleCountVerified),
      secondVerifierInitials: e.doubleCountVerified ? (e.secondVerifierInitials || '').trim() : '',
      confidenceThreshold: e.threshold,
      targetCount: Number(e.targetCount) > 0 ? Number(Number(e.targetCount).toFixed(1)) : null,
      batchId: existing?.batchId || (trays.length > 1 ? uid('batch') : null),
      trays: trays.map((tray) => ({
        id: tray.id,
        width: tray.width,
        height: tray.height,
        roi: tray.roi || null,
        originalPhoto: tray.originalPhoto,
        thumbnail: tray.thumbnail,
        rawDetections: serializeRawDetections(tray.rawDetections),
        identifiedPill: tray.identifiedPill ? {
          cropBlob: tray.identifiedPill.cropBlob || null,
          cropWidth: tray.identifiedPill.cropWidth,
          cropHeight: tray.identifiedPill.cropHeight,
          suggestions: tray.identifiedPill.suggestions || [],
          confirmedLabel: tray.identifiedPill.confirmedLabel || '',
          notes: tray.identifiedPill.notes || '',
          selectedDetectionId: tray.identifiedPill.selectedDetectionId || null,
          status: tray.identifiedPill.status || 'idle'
        } : null
      }))
    };
    state.savingNow = true;
    const saved = await db.saveScan(payload);
    state.savingNow = false;
    await clearActiveSessionQueued();
    await db.requestPersistentStorage();
    // Auto-reconcile matching cycle-count checklist item when present.
    try {
      const cycleSession = await db.getCycleCountSession();
      if (cycleSession?.items?.length) {
        let targetItemId = e.cycleItemId || null;
        if (!targetItemId && saved.label) {
          const match = cycleSession.items.find((it) =>
            it.status === 'pending' && it.label.toLowerCase() === saved.label.toLowerCase()
          );
          if (match) targetItemId = match.id;
        }
        if (targetItemId) {
          const updated = reconcileCycleItem(cycleSession, targetItemId, {
            countedTotal: saved.tabletTotal ?? saved.count,
            scanId: saved.id,
            timestamp: saved.timestamp
          });
          await db.saveCycleCountSession(updated);
        }
      }
    } catch (_) { /* ignore cycle-count reconciliation errors */ }
    await refreshData();
    broadcastDataChanged('scan-saved');
    const wasUpdate = Boolean(existing);
    state.lastSaved = { id: saved.id, count: saved.count, updated: wasUpdate };
    resetEditor();
    if (state.tab === 'scan') renderScanView();
    toast(wasUpdate ? 'Changes saved to history.' : `Scan saved – ${saved.count} pill${saved.count === 1 ? '' : 's'} added to history.`, 'success');
    haptic(25);
    announce('Scan saved.');
    return saved;
  } catch (err) {
    console.error(err);
    const msg = err?.name === 'QuotaExceededError' ? 'Storage is full on this device. Export a backup and remove old scans, then try again.' : `Could not save scan: ${err?.message || err}`;
    toast(msg, 'error', 6500);
    if (state.editor.trays.length) {
      // Keep the in-memory count; make sure the active-session save still happens for recovery.
      db.saveActiveSession({ scanId: state.editor.scanId, timestamp: state.editor.timestamp, label: state.editor.label, notes: state.editor.notes, threshold: state.editor.threshold, showOverlay: state.editor.showOverlay, showNumbers: state.editor.showNumbers, overlayStyle: state.editor.overlayStyle || 'boxes', opacity: state.editor.opacity, mode: state.editor.mode, activeIndex: state.editor.activeIndex, awaitingTray: state.editor.awaitingTray, trays: state.editor.trays.map(trayToSession) }).catch(() => {});
    }
    return null;
  } finally {
    state.savingNow = false;
    e.saving = false;
    updateEditorChrome();
  }
}

/**
 * "New photo" action: save the current scan (never lose the count), then go
 * straight into the camera/capture flow for the next photo.
 */
async function startNewPhotoFlow() {
  if (state.busy || state.editor.saving) return;
  const hasWork = state.editor.trays.length > 0 || state.editor.awaitingTray;
  if (hasWork) {
    const saved = await saveScanNow();
    if (!saved) return; // keep the editor intact if the save failed
  }
  if (state.tab !== 'scan') {
    state.tab = 'scan';
    renderCurrentTab();
  } else if (!document.getElementById('capture-ready')) {
    renderScanView();
  }
  await launchCameraCapture();
}

async function startNewUploadFlow() {
  if (state.busy || state.editor.saving) return;
  const hasWork = state.editor.trays.length > 0 || state.editor.awaitingTray;
  if (hasWork) {
    const saved = await saveScanNow();
    if (!saved) return; // keep the editor intact if the save failed
  }
  if (state.tab !== 'scan') {
    state.tab = 'scan';
    renderCurrentTab();
  } else if (!document.getElementById('capture-ready')) {
    renderScanView();
  }
  (dom.photoInput || document.getElementById('photo-input'))?.click();
}

async function discardEditor() {
  const e = state.editor;
  const hasWork = e.trays.length > 0 || e.awaitingTray;
  if (hasWork) {
    const ok = await confirmDialog({
      title: e.scanId ? 'Close this scan?' : 'Discard this scan?',
      message: e.scanId ? 'Any unsaved edits to this scan will be lost. The saved version in History stays unchanged.' : 'The photo and any count adjustments will be discarded from this device.',
      confirmLabel: e.scanId ? 'Close scan' : 'Discard scan',
      cancelLabel: 'Keep editing',
      danger: true
    });
    if (!ok) return;
  }
  state.identifyRequestSeq += 1;
  await clearActiveSessionQueued();
  resetEditor();
  state.lastSaved = null;
  if (state.tab === 'scan') renderScanView();
}

async function openScanInEditor(scan) {
  if (!scan || state.busy) return;
  setBusy('Opening saved scan…');
  try {
    const e = newEditor();
    if (state.prefs?.overlayStyle === 'dots') {
      e.overlayStyle = 'dots';
      e.showNumbers = false;
    }
    e.scanId = scan.id;
    e.timestamp = scan.timestamp;
    e.label = scan.label || '';
    e.notes = scan.notes || '';
    e.verifierInitials = scan.verifierInitials || '';
    e.doubleCountVerified = Boolean(scan.doubleCountVerified);
    e.secondVerifierInitials = e.doubleCountVerified ? (scan.secondVerifierInitials || '') : '';
    e.targetCount = Number(scan.targetCount) > 0 ? Number(Number(scan.targetCount).toFixed(1)) : null;
    e.threshold = clamp(Number(scan.confidenceThreshold ?? CONFIDENCE_DEFAULT), CONFIDENCE_MIN, CONFIDENCE_MAX);
    const savedTrays = scan.trays || [];
    for (let i = 0; i < savedTrays.length; i++) {
      const savedTray = savedTrays[i];
      const hasBlob = savedTray.originalPhoto instanceof Blob;
      // Only hydrate the first (active) tray immediately to bound mobile canvas memory.
      let canvas = null;
      if (hasBlob && i === 0) {
        try { canvas = await blobToCanvas(savedTray.originalPhoto); } catch (_) { canvas = null; }
      }
      let raw = deserializeRawDetections(savedTray.rawDetections || [], { prefix: savedTray.id || 'det' });
      if (!raw.length && Array.isArray(savedTray.detections) && savedTray.detections.length) raw = fromSpecDetections(savedTray.detections);
      const idp = savedTray.identifiedPill ? {
        cropBlob: savedTray.identifiedPill.cropBlob instanceof Blob ? savedTray.identifiedPill.cropBlob : null,
        cropWidth: savedTray.identifiedPill.cropWidth ?? null,
        cropHeight: savedTray.identifiedPill.cropHeight ?? null,
        suggestions: savedTray.identifiedPill.suggestions || [],
        confirmedLabel: savedTray.identifiedPill.confirmedLabel || '',
        notes: savedTray.identifiedPill.notes || '',
        selectedDetectionId: savedTray.identifiedPill.selectedDetectionId || null,
        status: savedTray.identifiedPill.status === 'ready' || (savedTray.identifiedPill.suggestions || []).length ? 'ready' : 'idle',
        error: null
      } : null;
      e.trays.push({
        id: savedTray.id || uid('tray'),
        width: savedTray.width || (canvas ? canvas.width : 1),
        height: savedTray.height || (canvas ? canvas.height : 1),
        sourceCanvas: canvas,
        originalPhoto: hasBlob ? savedTray.originalPhoto : null,
        thumbnail: savedTray.thumbnail instanceof Blob ? savedTray.thumbnail : null,
        rawDetections: raw,
        roi: normalizeRoiRect(savedTray.roi || null, savedTray.width || (canvas ? canvas.width : 1), savedTray.height || (canvas ? canvas.height : 1)),
        detections: [],
        count: 0,
        quality: null,
        qualityDismissed: true,
        detectionMode: hasBlob ? 'ai' : null,
        identifiedPill: idp,
        photoPurged: !hasBlob,
        _previewUrl: null
      });
    }
    e.activeIndex = e.trays.length ? 0 : -1;
    state.editor = e;
    for (const tray of e.trays) refreshTrayDerived(tray);
    persistDebounced.cancel?.();
    state.tab = 'scan';
    renderCurrentTab();
    persistDebounced();
  } catch (err) {
    toast(`Could not open scan: ${err?.message || err}`, 'error', 5000);
  } finally {
    setBusy(null);
  }
}

// ---------------------------------------------------------------------------
// Export helpers
// ---------------------------------------------------------------------------

function exportCurrentPng() {
  const active = activeTray();
  if (!active) { toast('No active tray to export.', 'info'); return; }
  if (!active.sourceCanvas || !state.viewer) { toast('This tray has no full-resolution photo to export.', 'info'); return; }
  try {
    const canvas = state.viewer.getAnnotatedCanvas({
      showNumbers: state.editor.showNumbers,
      markerStyle: state.editor.overlayStyle || 'dots',
      markerPalette: state.prefs?.markerPalette || 'default',
      markerSize: state.prefs?.markerSize || 'md',
      dotSizeScale: clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0),
      dotColor: normalizeHexColor(state.prefs?.dotColor || ''),
      includeSelection: false
    });
    canvasToPngBlob(canvas).then((blob) => {
      const name = `${safeFilenamePart(state.editor.label || 'beanscanner')}-${localDateKey()}-${active.count}pills.png`;
      downloadBlob(blob, name);
      toast('Annotated PNG exported. Overlay is baked in; metadata is stripped.', 'success');
    }).catch((err) => toast(`PNG export failed: ${err?.message || err}`, 'error'));
  } catch (err) {
    toast(`PNG export failed: ${err?.message || err}`, 'error');
  }
}

async function exportScanPng(scan) {
  const tray = scan?.trays?.[0];
  if (!tray || !(tray.originalPhoto instanceof Blob)) { toast('This scan has no full-resolution photo (removed by storage cleanup).', 'info'); return; }
  try {
    const canvas = await blobToCanvas(tray.originalPhoto);
    const raw = deserializeRawDetections(tray.rawDetections || [], { prefix: tray.id || 'det' });
    const threshold = clamp(Number(scan.confidenceThreshold ?? CONFIDENCE_DEFAULT), CONFIDENCE_MIN, CONFIDENCE_MAX);
    const visibleAll = visibleDetections(raw, threshold, null);
    const visible = tray.roi ? visibleDetections(raw, threshold, tray.roi) : visibleAll;
    const includedIds = new Set(visible.map((d) => d.id));
    const excludedDetections = tray.roi ? visibleAll.filter((d) => !includedIds.has(d.id)) : [];
    const out = document.createElement('canvas');
    out.width = canvas.width;
    out.height = canvas.height;
    const ctx = out.getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    if (visible.length || excludedDetections.length) {
      const markerStyle = state.prefs?.overlayStyle === 'boxes' ? 'boxes' : 'dots';
      drawOverlayToContext(ctx, {
        width: out.width, height: out.height, detections: visible, excludedDetections,
        showNumbers: markerStyle !== 'dots', markerStyle,
        markerPalette: state.prefs?.markerPalette || 'default',
        markerSize: state.prefs?.markerSize || 'md',
        dotSizeScale: clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0),
        dotColor: normalizeHexColor(state.prefs?.dotColor || ''),
        opacity: 1, selectedId: null,
        threshold, roi: tray.roi || null,
        viewScale: 1200 / Math.max(out.width, out.height),
        clear: false
      });
    }
    const blob = await canvasToPngBlob(out);
    downloadBlob(blob, `${safeFilenamePart(scan.label || 'beanscanner')}-${localDateKey(scan.timestamp)}-${scan.count}pills.png`);
    toast('Annotated PNG exported.', 'success');
  } catch (err) {
    toast(`PNG export failed: ${err?.message || err}`, 'error', 5000);
  }
}

async function shareCurrentPng() {
  const active = activeTray();
  if (!active || !active.sourceCanvas || !state.viewer) { toast('No active tray photo to share.', 'info'); return; }
  try {
    const canvas = state.viewer.getAnnotatedCanvas({
      showNumbers: state.editor.showNumbers,
      markerStyle: state.editor.overlayStyle || 'dots',
      markerPalette: state.prefs?.markerPalette || 'default',
      markerSize: state.prefs?.markerSize || 'md',
      dotSizeScale: clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0),
      dotColor: normalizeHexColor(state.prefs?.dotColor || ''),
      includeSelection: false
    });
    const blob = await canvasToPngBlob(canvas);
    const filename = `${safeFilenamePart(state.editor.label || 'beanscanner')}-${localDateKey()}-${active.count}pills.png`;
    await shareOrDownloadBlob({ blob, filename, title: `BeanScanner.ca · ${active.count} pills`, downloadBlob });
  } catch (err) {
    toast(`Share failed: ${err?.message || err}`, 'error');
  }
}

async function canvasToJpegBytes(canvas, maxSide = 1280, quality = 0.82) {
  if (!canvas) return null;
  const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  let out = canvas;
  if (scale < 1) {
    out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    if (ctx) ctx.drawImage(canvas, 0, 0, w, h);
  }
  try {
    const blob = await canvasToBlob(out, 'image/jpeg', quality);
    return { bytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
  } finally {
    if (out !== canvas) releaseCanvas(out);
  }
}

async function renderTrayAnnotatedJpeg(tray, { threshold, showNumbers = false, markerStyle = 'dots', markerPalette = 'default', markerSize = 'md', dotSizeScale = 1, dotColor = '' }) {
  if (!tray) return null;
  let ownedCanvas = null;
  let src = tray.sourceCanvas || null;
  if (!src && tray.originalPhoto instanceof Blob) {
    ownedCanvas = await blobToCanvas(tray.originalPhoto);
    src = ownedCanvas;
  }
  if (!src) return null;
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  try {
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(src, 0, 0);
    const raw = deserializeRawDetections(tray.rawDetections || [], { prefix: tray.id || 'det' });
    const visibleAll = visibleDetections(raw, threshold, null);
    const visible = tray.roi ? visibleDetections(raw, threshold, tray.roi) : visibleAll;
    const includedIds = new Set(visible.map((d) => d.id));
    const excludedDetections = tray.roi ? visibleAll.filter((d) => !includedIds.has(d.id)) : [];
    if (visible.length || excludedDetections.length) {
      drawOverlayToContext(ctx, {
        width: out.width, height: out.height, detections: visible, excludedDetections,
        showNumbers, markerStyle, markerPalette, markerSize, dotSizeScale, dotColor,
        opacity: 1, selectedId: null, threshold, roi: tray.roi || null,
        viewScale: 1200 / Math.max(out.width, out.height),
        clear: false
      });
    }
    return await canvasToJpegBytes(out);
  } finally {
    releaseCanvas(out);
    if (ownedCanvas) releaseCanvas(ownedCanvas);
  }
}

async function exportCurrentPdf() {
  const active = activeTray();
  if (!active) { toast('No active tray to export.', 'info'); return; }
  try {
    const e = state.editor;
    const markerStyle = e.overlayStyle || 'dots';
    const markerPalette = state.prefs?.markerPalette || 'default';
    const markerSize = state.prefs?.markerSize || 'md';
    const dotSizeScale = clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0);
    const dotColor = normalizeHexColor(state.prefs?.dotColor || '');
    const showNumbers = e.showNumbers;
    const trayJpegs = [];
    for (let i = 0; i < e.trays.length; i++) {
      const t = e.trays[i];
      if (t === active && active.sourceCanvas && state.viewer) {
        const annotated = state.viewer.getAnnotatedCanvas({ showNumbers, markerStyle, markerPalette, markerSize, dotSizeScale, dotColor, includeSelection: false });
        try { trayJpegs.push(await canvasToJpegBytes(annotated)); } finally { releaseCanvas(annotated); }
      } else {
        trayJpegs.push(await renderTrayAnnotatedJpeg(t, { threshold: e.threshold, showNumbers, markerStyle, markerPalette, markerSize, dotSizeScale, dotColor }));
      }
    }
    const total = editorTotalCount();
    const tabletTotal = editorTabletTotal();
    const wholeTotal = e.trays.reduce((s, t) => s + (Number(t.wholeCount ?? t.count) || 0), 0);
    const halfTotal = e.trays.reduce((s, t) => s + (Number(t.halfCount) || 0), 0);
    const outlierTotal = e.trays.reduce((s, t) => s + (t.detections || []).filter((d) => d.outlier).length, 0);
    const target = Number(e.targetCount) > 0 ? Number(e.targetCount) : null;
    const delta = target ? (tabletTotal - target).toFixed(1) : null;
    const rows = [
      ['Medication', e.label.trim() || 'Unlabeled'],
      ['Date / Time', formatDateTime(e.timestamp || new Date().toISOString())],
      ['Piece Count', `${total} across ${e.trays.length} tray${e.trays.length === 1 ? '' : 's'}`],
      ['Whole / Half', `${wholeTotal} whole / ${halfTotal} half`],
      ['Tablet Total', formatTabletNumber(tabletTotal)]
    ];
    if (target) rows.push(['Target / Delta', `${formatTabletNumber(target)} (${Number(delta) > 0 ? '+' : ''}${formatTabletNumber(delta)})`]);
    if (outlierTotal > 0) rows.push(['Outliers', `${outlierTotal} flagged for inspection`]);
    if (e.verifierInitials?.trim()) rows.push(['Verifier', e.verifierInitials.trim()]);
    if (e.doubleCountVerified) rows.push(['Double-Count', e.secondVerifierInitials?.trim() ? `Verified (${e.secondVerifierInitials.trim()})` : 'Verified']);
    if (e.notes.trim()) rows.push(['Notes', e.notes.trim()]);
    const extraPages = e.trays.slice(1).map((t, idx) => ({
      title: `Tray ${idx + 2} of ${e.trays.length}`,
      subtitle: `${e.label.trim() || 'Unlabeled scan'} · ${t.count} piece${t.count === 1 ? '' : 's'}`,
      rows: [
        ['Tray Piece Count', `${t.count} (${t.wholeCount ?? t.count} whole / ${t.halfCount || 0} half)`],
        ['Tablet Total', formatTabletNumber(t.tabletTotal ?? t.count)]
      ],
      jpegBytes: trayJpegs[idx + 1]?.bytes || null,
      jpegWidth: trayJpegs[idx + 1]?.width || 0,
      jpegHeight: trayJpegs[idx + 1]?.height || 0
    }));
    const blob = buildAuditPdfBlob({
      title: 'BeanScanner.ca Count Verification Sheet',
      subtitle: `${e.label.trim() || 'Unlabeled scan'} · Generated offline`,
      rows,
      jpegBytes: trayJpegs[0]?.bytes || null,
      jpegWidth: trayJpegs[0]?.width || 0,
      jpegHeight: trayJpegs[0]?.height || 0,
      extraPages
    });
    const fn = `${safeFilenamePart(e.label || 'beanscanner')}-${localDateKey()}-${total}pills.pdf`;
    downloadBlob(blob, fn);
    toast(extraPages.length ? `Audit PDF exported (${extraPages.length + 1} pages).` : 'Audit PDF exported.', 'success');
  } catch (err) {
    toast(`PDF export failed: ${err?.message || err}`, 'error');
  }
}

async function exportScanPdf(scan) {
  if (!scan) return;
  try {
    const trays = scan.trays || [];
    const threshold = clamp(Number(scan.confidenceThreshold ?? CONFIDENCE_DEFAULT), CONFIDENCE_MIN, CONFIDENCE_MAX);
    const markerStyle = state.prefs?.overlayStyle === 'boxes' ? 'boxes' : 'dots';
    const markerPalette = state.prefs?.markerPalette || 'default';
    const markerSize = state.prefs?.markerSize || 'md';
    const dotSizeScale = clamp(Number(state.prefs?.dotSizeScale ?? 1) || 1, 0.5, 2.0);
    const dotColor = normalizeHexColor(state.prefs?.dotColor || '');
    const showNumbers = markerStyle !== 'dots';
    const trayJpegs = [];
    for (const t of trays) {
      trayJpegs.push(await renderTrayAnnotatedJpeg(t, { threshold, showNumbers, markerStyle, markerPalette, markerSize, dotSizeScale, dotColor }));
    }
    const halfCount = Number(scan.halfCount) || 0;
    const tabletTotal = Number(scan.tabletTotal ?? scan.count) || 0;
    const outlierTotal = Number(scan.outlierCount) || 0;
    const rows = [
      ['Medication', scan.label || 'Unlabeled'],
      ['Date / Time', formatDateTime(scan.timestamp)],
      ['Piece Count', `${scan.count} across ${scan.trayCount || trays.length || 1} tray${(scan.trayCount || trays.length || 1) === 1 ? '' : 's'}`],
      ['Whole / Half', `${scan.count - halfCount} whole / ${halfCount} half`],
      ['Tablet Total', formatTabletNumber(tabletTotal)]
    ];
    if (Number(scan.targetCount) > 0) {
      const diff = Number((tabletTotal - scan.targetCount).toFixed(1));
      rows.push(['Target / Delta', `${formatTabletNumber(scan.targetCount)} (${diff > 0 ? '+' : ''}${formatTabletNumber(diff)})`]);
    }
    if (outlierTotal > 0) rows.push(['Outliers', `${outlierTotal} flagged for inspection`]);
    if (scan.verifierInitials) rows.push(['Verifier', scan.verifierInitials]);
    if (scan.doubleCountVerified) rows.push(['Double-Count', scan.secondVerifierInitials ? `Verified (${scan.secondVerifierInitials})` : 'Verified']);
    if (scan.notes) rows.push(['Notes', scan.notes]);
    const extraPages = trays.slice(1).map((t, idx) => ({
      title: `Tray ${idx + 2} of ${trays.length}`,
      subtitle: `${scan.label || 'Unlabeled scan'} · ${t.count ?? 0} piece${t.count === 1 ? '' : 's'}`,
      rows: [
        ['Tray Piece Count', `${t.count ?? 0} (${(t.count ?? 0) - (Number(t.halfCount) || 0)} whole / ${Number(t.halfCount) || 0} half)`],
        ['Tablet Total', formatTabletNumber(t.tabletTotal ?? t.count ?? 0)]
      ],
      jpegBytes: trayJpegs[idx + 1]?.bytes || null,
      jpegWidth: trayJpegs[idx + 1]?.width || 0,
      jpegHeight: trayJpegs[idx + 1]?.height || 0
    }));
    const blob = buildAuditPdfBlob({
      title: 'BeanScanner.ca Count Verification Sheet',
      subtitle: `${scan.label || 'Unlabeled scan'} · Generated offline`,
      rows,
      jpegBytes: trayJpegs[0]?.bytes || null,
      jpegWidth: trayJpegs[0]?.width || 0,
      jpegHeight: trayJpegs[0]?.height || 0,
      extraPages
    });
    downloadBlob(blob, `${safeFilenamePart(scan.label || 'beanscanner')}-${localDateKey(scan.timestamp)}-${scan.count}pills.pdf`);
    toast(extraPages.length ? `Audit PDF exported (${extraPages.length + 1} pages).` : 'Audit PDF exported.', 'success');
  } catch (err) {
    toast(`PDF export failed: ${err?.message || err}`, 'error', 5000);
  }
}

function exportHistoryCsv() {
  if (!state.scans.length) { toast('No saved scans to export.', 'info'); return; }
  const blob = new Blob([buildScansCsv(state.scans)], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, `beanscanner-history-${localDateKey()}.csv`);
  toast(`Exported ${state.scans.length} scan${state.scans.length === 1 ? '' : 's'} to CSV.`, 'success');
}

function exportHistoryPdf() {
  if (!state.scans.length) { toast('No saved scans to export.', 'info'); return; }
  const totalPills = state.scans.reduce((s, r) => s + (Number(r.count) || 0), 0);
  const blob = buildAuditPdfBlob({
    title: 'BeanScanner.ca History Audit Summary',
    subtitle: `Generated offline ${formatDateTime(new Date().toISOString())}`,
    rows: [
      ['Saved scans', String(state.scans.length)],
      ['Total pieces', String(totalPills)]
    ],
    tableHeaders: ['Date', 'Medication', 'Pieces', 'Tablets', 'Target', 'Trays'],
    tableRows: state.scans.slice(0, 40).map((s) => [
      formatShortDate(s.timestamp),
      s.label || 'Unlabeled',
      String(s.count),
      formatTabletNumber(s.tabletTotal ?? s.count),
      Number(s.targetCount) > 0 ? formatTabletNumber(s.targetCount) : '-',
      String(s.trayCount || s.trays?.length || 1)
    ])
  });
  downloadBlob(blob, `beanscanner-audit-${localDateKey()}.pdf`);
  toast('History audit PDF exported.', 'success');
}

function openBarcodeScanner({ getStructured, applyMatch, initialCode = '' }) {
  return openBarcodeScannerModal({
    showModal,
    canUseLiveCamera,
    loadPhotoFile,
    getReferences: () => state.references || [],
    getCustomDrugs: () => state.customDrugs || [],
    getCurrentStructured: getStructured,
    preferredCameraId: state.prefs?.preferredCameraId || '',
    onSaveCameraPrefs: (patch) => {
      state.prefs = { ...(state.prefs || {}), ...patch };
      db.savePreferences(patch).catch(() => {});
    },
    initialCode,
    onApplyDrug: (match) => {
      applyMatch?.(match);
      toast(`Applied ${match.label || match.name}.`, 'success', 2200);
    },
    onLinkBarcode: async (code, current) => {
      try {
        await db.saveCustomDrug({
          name: current.name,
          doseValue: current.doseValue,
          doseUnit: current.doseUnit,
          barcode: code
        });
        await refreshData();
        broadcastDataChanged('custom-drugs');
        toast(`Linked barcode ${code} to ${current.name}.`, 'success', 3000);
      } catch (err) {
        toast(`Could not link barcode: ${err?.message || err}`, 'error');
      }
    },
    toast
  });
}

function openBarcodeForLanding() {
  return openBarcodeScanner({
    getStructured: () => ({ name: state.editor.label || '', doseValue: '', doseUnit: 'mg' }),
    applyMatch: (match) => {
      state.editor.label = match.label || match.name || '';
      toast(`Ready to count ${state.editor.label}. Tap Camera or Upload photo.`, 'info', 3500);
      launchCameraCapture();
    }
  });
}

function openCycleCount() {
  return openCycleCountModal({
    db, showModal, confirmDialog, downloadBlob, toast,
    onStartItemCount: (item) => {
      state.editor.label = item.label || '';
      state.editor.targetCount = Number(item.expectedCount) > 0 ? Number(item.expectedCount) : null;
      state.editor.cycleItemId = item.id;
      state.editor.targetExactLatched = false;
      switchTab('scan');
      toast(`Cycle count loaded: ${item.label} (target ${formatTabletNumber(item.expectedCount)}).`, 'info', 3500);
    }
  });
}

function handleUsbBarcodeScan(code) {
  const match = matchBarcodeOffline(code, {
    references: [...(state.references || []), ...(state.imprintEntries || [])],
    customDrugs: state.customDrugs || []
  });
  if (match) {
    const label = match.label || match.name || '';
    state.editor.label = label;
    if (dom.labelField?.setValue) dom.labelField.setValue(label);
    const preview = document.getElementById('details-preview');
    if (preview) preview.textContent = label ? truncate(label, 28) : 'Optional';
    persistDebounced();
    haptic(15);
    toast(`Barcode matched: ${label}`, 'success', 3000);
    return;
  }
  openBarcodeScanner({
    initialCode: code,
    getStructured: () => dom.labelField?.getStructured?.() || { name: state.editor.label || '', doseValue: '', doseUnit: 'mg' },
    applyMatch: (m) => {
      const label = m.label || m.name || '';
      state.editor.label = label;
      if (dom.labelField?.setValue) dom.labelField.setValue(label);
      const preview = document.getElementById('details-preview');
      if (preview) preview.textContent = label ? truncate(label, 28) : 'Optional';
      persistDebounced();
    }
  });
}

let shortcutsBound = false;
let barcodeWedge = null;
function initKeyboardShortcuts() {
  if (shortcutsBound || typeof window === 'undefined') return;
  shortcutsBound = true;
  barcodeWedge = createBarcodeWedgeDetector({ onScan: (code) => handleUsbBarcodeScan(code) });
  window.addEventListener('keydown', (e) => {
    if (!state.entered || state.locked || state.busy) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('.modal-backdrop')) return;
    const tag = String(e.target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    if (state.tab !== 'scan') return;

    if (barcodeWedge?.feed(e.key, e.timeStamp || Date.now())) {
      e.preventDefault();
      return;
    }

    const hasTrays = state.editor.trays.length > 0;
    const key = e.key.toLowerCase();
    if (e.key === ' ' && !hasTrays && document.activeElement === document.body) {
      e.preventDefault();
      launchCameraCapture();
    } else if (key === 'b' && hasTrays && !state.editor.awaitingTray) {
      e.preventDefault();
      addTrayToCount();
    } else if (key === 's' && hasTrays) {
      e.preventDefault();
      saveScanNow();
    } else if (key === 'i' && hasTrays && !state.editor.awaitingTray) {
      e.preventDefault();
      setMode(state.editor.mode === 'identify' ? 'adjust' : 'identify');
    } else if (key === 'h' && hasTrays && !state.editor.awaitingTray) {
      e.preventDefault();
      setMode(state.editor.mode === 'half' ? 'adjust' : 'half');
    } else if (key === 'z' && hasTrays && !state.editor.awaitingTray) {
      e.preventDefault();
      undoLastDetectionEdit();
    }
  });
}

async function enrollPasskey() {
  const passInp = el('input', {
    type: 'password', id: 'passkey-enroll-pass', class: 'input', autocomplete: 'current-password',
    placeholder: 'Current vault passphrase'
  });
  const errEl = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const res = await showModal({
    title: 'Add Passkey / biometric unlock', size: 'sm',
    body: el('div', { class: 'form-stack' },
      el('p', { class: 'field-help', text: 'Confirm your vault passphrase once to wrap the AES-256-GCM key with your device authenticator (WebAuthn PRF). Your passphrase still works as a fallback.' }),
      el('label', { class: 'field', for: 'passkey-enroll-pass' }, el('span', { class: 'field-label', text: 'Vault passphrase' }), passInp),
      errEl
    ),
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      {
        label: 'Enroll Passkey', value: 'ok', class: 'btn-primary', submit: true,
        onClick: async () => {
          try {
            state.vaultRecord = await db.enrollVaultPasskey(passInp.value || '');
            return true;
          } catch (err) {
            errEl.textContent = err?.message || 'Could not enroll passkey.';
            errEl.hidden = false;
            return false;
          }
        }
      }
    ]
  });
  if (res) {
    toast('Passkey unlock enabled for your encrypted vault.', 'success');
    if (state.tab === 'settings') renderCurrentTab();
  }
}

async function removePasskey() {
  const ok = await confirmDialog({
    title: 'Remove Passkey unlock?',
    message: 'Your vault remains encrypted with your passphrase. You can re-add a passkey at any time.',
    confirmLabel: 'Remove Passkey',
    danger: false
  });
  if (!ok) return;
  state.vaultRecord = await db.removeVaultPasskey();
  toast('Passkey unlock removed.', 'info');
  if (state.tab === 'settings') renderCurrentTab();
}

function getViewCtx() {
  return {
    state, db, panel, settingRow, selectInput, applyTheme, applyMarkerPalette, syncViewerOptions,
    showModal, confirmDialog, setBusy, toast, downloadBlob,
    refreshData, broadcastDataChanged, clearActiveSessionQueued,
    resetEditor, renderCurrentTab, renderScanView, switchTab,
    revokeThumbUrls, revokeEditorThumbUrls, revokeRefThumbUrls,
    thumbUrlFor, refThumbUrlFor, reloadReferences,
    openScanInEditor, exportScanPng, exportScanPdf, exportHistoryCsv, exportHistoryPdf,
    openCycleCount, reloadDetector, useDemoMode,
    canUseLiveCamera, loadPhotoFile,
    onSaveCameraPrefs: (patch) => {
      state.prefs = { ...(state.prefs || {}), ...patch };
      db.savePreferences(patch).catch(() => {});
    },
    verifyIdentifierModel, updateSettingsModelPanel, applyAppUpdate, checkAndReloadApp,
    changeRetention, applyRetentionIfNeeded, lockApp,
    openPinDialog, openVaultDialog, enrollPasskey, removePasskey, resetAutoLockTimer,
    rebuildStatsWithFeedback, resetStatsWithConfirm, copyDiagnostics,
    getDrugAutofillCatalog, saveCustomDrugFromField, openManageCustomDrugs
  };
}

const exportBackupJson = () => runExportBackupJson(getViewCtx());
const buildHistoryView = () => renderHistoryView(getViewCtx());
const buildStatsView = () => renderStatsView(getViewCtx());
const buildSettingsView = () => renderSettingsView(getViewCtx());
const renderModelPanelBody = () => createModelPanelBody(getViewCtx());
const renderOfflinePanelBody = () => createOfflinePanelBody(getViewCtx());
const renderStoragePanelBody = () => createStoragePanelBody(getViewCtx());

function updateSettingsModelPanel() {
  const holder = document.getElementById('model-panel-body');
  if (holder) mount(holder, renderModelPanelBody());
}

async function verifyIdentifierModel() {
  if (!state.identifier) return;
  setBusy('Verifying and loading the on-device identifier…');
  try {
    const summary = await state.identifier.init();
    toast(summary.mode === 'ai' ? `Identifier ready (${String(state.identifier.provider || '').toUpperCase()}).` : (state.identifier.error || state.identifier.missingReason || summary.label), summary.mode === 'ai' ? 'success' : 'warning', 5000);
  } catch (err) {
    toast(`Identifier failed: ${err?.message || err}`, 'error', 5000);
  } finally {
    setBusy(null);
    updateSettingsModelPanel();
  }
}

function refreshOfflinePanel() {
  const holder = document.getElementById('offline-panel-body');
  if (holder) mount(holder, renderOfflinePanelBody());
}

function refreshStoragePanel() {
  const holder = document.getElementById('storage-panel-body');
  if (holder) mount(holder, renderStoragePanelBody());
}

function loadSettingsDynamicData() {
  db.getStorageEstimate().then((est) => {
    state.storage = est;
    refreshStoragePanel();
  }).catch(() => {});
  if (state.pwaState?.registered && !state.pwaState.checkingCache) {
    state.pwa?.checkCache({ precacheIfNeeded: false });
  }
  updateSettingsModelPanel();
}

async function changeRetention(days) {
  const value = Number(days) || 0;
  state.prefs = await db.savePreferences({ retentionDays: value });
  if (value > 0) {
    const eligible = await db.getRemovablePhotoStats(value);
    if (eligible.scans > 0) {
      const ok = await confirmDialog({
        title: 'Clean up old photos now?',
        message: `${eligible.scans} scan${eligible.scans === 1 ? '' : 's'} older than ${value} days will lose their full-resolution photo and crop blobs. Counts, boxes, thumbnails and stats stay.`,
        confirmLabel: 'Clean up now', cancelLabel: 'Keep for now'
      });
      if (ok) {
        const res = await db.purgeOldPhotos(value);
        if (res.purged > 0) toast(`Removed full-resolution photos from ${res.purged} scan${res.purged === 1 ? '' : 's'}.`, 'success');
      }
    }
  }
  await refreshData();
  refreshStoragePanel();
}

async function applyRetentionIfNeeded(manual = false) {
  const days = Number(state.prefs?.retentionDays) || 0;
  if (days <= 0) { if (manual) toast('Choose a photo retention period first.', 'info'); return; }
  if (manual) {
    const eligible = await db.getRemovablePhotoStats(days);
    if (!eligible.scans) { toast('No full-resolution photos are older than the retention period.', 'info'); return; }
    const ok = await confirmDialog({
      title: 'Remove old full-resolution photos?',
      message: `${eligible.scans} scan${eligible.scans === 1 ? '' : 's'} older than ${days} days will lose their full-resolution photo and crop blobs. Counts, boxes, thumbnails, labels and stats are kept.`,
      confirmLabel: 'Clean up photos', danger: true
    });
    if (!ok) return;
  }
  try {
    const res = await db.purgeOldPhotos(days);
    await refreshData();
    if (res.purged > 0) {
      toast(`Removed full-resolution photos from ${res.purged} scan${res.purged === 1 ? '' : 's'}. Counts and stats were kept.`, 'success');
    } else if (manual) {
      toast('No photos needed cleanup.', 'info');
    }
    if (state.tab === 'settings') refreshStoragePanel();
    if (state.tab === 'history') renderCurrentTab();
  } catch (err) {
    toast(`Photo cleanup failed: ${err?.message || err}`, 'error');
  }
}

async function rebuildStatsWithFeedback() {
  try {
    const res = await db.rebuildStatsFromScans();
    await refreshData();
    broadcastDataChanged('stats-rebuilt');
    if (state.tab === 'stats' || state.tab === 'settings') renderCurrentTab();
    toast(res.drifted
      ? `Stats repaired from ${res.scansProcessed} saved scan${res.scansProcessed === 1 ? '' : 's'}.`
      : `Stats verified – all ${res.scansProcessed} saved scan${res.scansProcessed === 1 ? '' : 's'} match.`, 'success');
  } catch (err) {
    toast(`Could not rebuild stats: ${err?.message || err}`, 'error');
  }
}

async function copyDiagnostics() {
  const report = buildDiagnosticsReport();
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(report);
      toast('Diagnostics copied to clipboard (no photos or labels included).', 'success');
      return;
    }
  } catch (_) { /* fall through to modal */ }
  await showModal({
    title: 'Local diagnostics', size: 'sm',
    body: el('pre', { class: 'fatal-detail', text: report }),
    actions: [{ label: 'Close', value: null, class: 'btn-primary' }]
  });
}

async function resetStatsWithConfirm() {
  const ok = await confirmDialog({
    title: 'Reset cumulative stats?',
    message: 'Lifetime pills, total scans, daily totals and top pill types will be zeroed. Saved scans and photos are kept, and future scans will start counting again from zero.',
    confirmLabel: 'Reset stats', danger: true
  });
  if (!ok) return;
  try {
    await db.resetStats();
    await refreshData();
    broadcastDataChanged('stats-reset');
    if (state.tab === 'stats' || state.tab === 'settings') renderCurrentTab();
    toast('Cumulative stats reset. Scans and photos are unchanged.', 'success');
  } catch (err) {
    toast(`Could not reset stats: ${err?.message || err}`, 'error');
  }
}

function lockApp() {
  if (!isLockEnabled()) return;
  clearAutoLockTimer();
  state.locked = true;
  persistDebounced?.flush?.();
  try { activeCameraStop?.(); } catch (_) { /* ignore */ }
  try { closeActiveModal?.(); } catch (_) { /* ignore */ }
  resetEditor();
  state.scans = [];
  state.stats = db.emptyStats();
  state.lastSaved = null;
  state.restoreChecked = false;
  revokeThumbUrls();
  revokeEditorThumbUrls();
  revokeRefThumbUrls();
  state.refThumbPack = null;
  db.lockVault();
  destroyViewer();
  clearScanDomRefs();
  renderLockScreen();
}

function renderLockScreen() {
  return renderLockScreenView({
    root: document.getElementById('app'),
    state, db, clearNode: clear,
    onUnlocked: async () => {
      state.pinRecord = await db.getPinRecord();
      state.vaultRecord = await db.getVaultRecord();
      state.locked = false;
      await enterApp();
    }
  });
}

function openVaultDialog(mode) {
  return openVaultDialogModal({
    mode, db, showModal, setBusy,
    onUpdated: async (message) => {
      state.vaultRecord = await db.getVaultRecord();
      updateHeader();
      resetAutoLockTimer();
      toast(message, 'success');
      if (state.tab === 'settings') renderCurrentTab();
    }
  });
}

function openPinDialog(mode) {
  return openPinDialogModal({
    mode, db, showModal,
    onUpdated: async (message) => {
      state.pinRecord = await db.getPinRecord();
      updateHeader();
      toast(message, 'success');
      if (state.tab === 'settings') renderCurrentTab();
    }
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function enterApp() {
  if (state.entering) return;
  state.entering = true;
  try {
    state.locked = false;
    state.entered = false;
    if (!state.pwa) {
      state.pwa = createPwa(onPwaChange);
      state.pwaState = { ...state.pwa.state };
    }
    initCrossTabSync();
    initAutoLockListeners();
    initKeyboardShortcuts();
    state.prefs = await db.getPreferences();
    applyMarkerPalette(state.prefs?.markerPalette || 'default');
    if (!state.editor.trays.length) {
      if (state.prefs?.overlayStyle === 'boxes') {
        state.editor.overlayStyle = 'boxes';
        state.editor.showNumbers = true;
      } else {
        state.editor.overlayStyle = 'dots';
        state.editor.showNumbers = false;
      }
    }
    state.pinRecord = await db.getPinRecord();
    state.vaultRecord = await db.getVaultRecord();
    await refreshData();

    if (!state.detector) {
      state.detector = new DetectorEngine({
        highResZoom: state.prefs?.highResZoom !== false,
        highDensityTiling: state.prefs?.highDensityTiling !== false
      });
      state.identifier = new IdentifierEngine();
    } else {
      state.detector.setOptions({
        highResZoom: state.prefs?.highResZoom !== false,
        highDensityTiling: state.prefs?.highDensityTiling !== false
      });
    }
    state.detectorReady = state.detector.init().catch((err) => ({ mode: 'error', label: 'Detector error', detail: err?.message || String(err) }));
    state.identifierReady = state.detectorReady.then(() => {
      if (!state.identifier || state.locked) return null;
      return state.identifier.init().catch((err) => ({ mode: 'error', label: 'Identifier error', detail: err?.message || String(err) }));
    }).then((summary) => {
      if (!state.entered || state.locked) return summary;
      if (state.tab === 'settings') updateSettingsModelPanel();
      return summary;
    });

    ensureReferences().then(() => {
      const text = document.querySelector('.about-copy p:last-child');
      if (text && state.referenceCount) {
        text.textContent = `On-device models: 2-class YOLO pill detector (ONNX, embedded NMS) and MobileNetV3-Small embedder (ONNX) with ${state.referenceCount} local reference vectors across ${new Set((state.references || []).map((r) => r.label)).size} pill classes. Model provenance and licenses are documented in THIRD-PARTY-NOTICES.md.`;
      }
    });

    if (!state.restoreChecked) {
      state.restoreChecked = true;
      try {
        const session = await db.getActiveSession();
        if (session) await restoreEditorFromSession(session);
      } catch (err) {
        console.warn('[BeanScanner] could not restore active session', err);
      }
    }

    if (Number(state.prefs.retentionDays) > 0) {
      try {
        const res = await db.purgeOldPhotos(state.prefs.retentionDays);
        if (res.purged > 0) {
          await refreshData();
          setTimeout(() => toast(`Cleaned up full-resolution photos from ${res.purged} older scan${res.purged === 1 ? '' : 's'}. Counts and stats were kept.`, 'info', 5000), 700);
        }
      } catch (err) {
        console.warn('[BeanScanner] retention cleanup failed', err);
      }
    }

    renderShell();
    state.ready = true;
    resetAutoLockTimer();
    renderCurrentTab();

    state.detectorReady.then(() => {
      if (!state.entered || state.locked) return;
      if (state.tab === 'scan') {
        if (state.editor.trays.length || state.editor.awaitingTray) { renderEditorBanners(); updateEditorChrome(); }
        else refreshScanStatusOnly();
      }
      if (state.tab === 'settings') updateSettingsModelPanel();
    });
  } catch (err) {
    console.error('[BeanScanner] boot failed', err);
    renderFatalError(err);
  } finally {
    state.entering = false;
  }
}

export async function boot() {
  try {
    if (typeof location !== 'undefined' && location.search && window.history?.replaceState) {
      const cleaned = new URL(location.href);
      if (cleaned.searchParams.has('_reload')) {
        cleaned.searchParams.delete('_reload');
        window.history.replaceState(null, '', cleaned.pathname + cleaned.search + cleaned.hash);
      }
    }
  } catch (_) { /* ignore */ }
  state.theme = storedTheme();
  applyTheme(state.theme, { persist: false });
  try {
    state.pinRecord = await db.getPinRecord();
    state.vaultRecord = await db.getVaultRecord();
  } catch (err) {
    state.pinRecord = { enabled: false };
    state.vaultRecord = { enabled: false };
    console.warn('[BeanScanner] could not read lock settings', err);
  }
  if (state.vaultRecord.enabled && !db.isVaultUnlocked()) {
    state.locked = true;
    renderLockScreen();
    return;
  }
  if (state.pinRecord.enabled) {
    state.locked = true;
    renderLockScreen();
    return;
  }
  await enterApp();
}

// Exposed for tests / debugging only.
export const __app = { state, dom, applyTheme, switchTab };