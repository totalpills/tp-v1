import { el, icon, iconButton, clear, mount } from '../utils/dom.js';
import { formatBytes, localDateKey } from '../utils/format.js';
import { DOSE_UNITS, formatDrugLabel } from '../utils/drug-catalog.js';
import { APP_VERSION_LABEL } from '../utils/version.js';

function capitalizeWord(s) {
  const text = String(s || '').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

export async function exportBackupJson(ctx) {
  const { db, showModal, downloadBlob, toast } = ctx;
  const passInput = el('input', {
    type: 'password', id: 'backup-export-pass', class: 'input', autocomplete: 'new-password',
    placeholder: 'Optional – 6+ characters for AES-256-GCM encryption'
  });
  const confirmInput = el('input', {
    type: 'password', id: 'backup-export-confirm', class: 'input', autocomplete: 'new-password',
    placeholder: 'Confirm passphrase'
  });
  const errEl = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const body = el('div', { class: 'form-stack' },
    el('p', { class: 'field-help', text: 'Leave the passphrase blank to export a plain metadata JSON file, or enter a passphrase (6+ characters) to wrap it in an AES-256-GCM encrypted envelope safe for cloud storage.' }),
    el('label', { class: 'field', for: 'backup-export-pass' }, el('span', { class: 'field-label', text: 'Backup passphrase (optional)' }), passInput),
    el('label', { class: 'field', for: 'backup-export-confirm' }, el('span', { class: 'field-label', text: 'Confirm passphrase' }), confirmInput),
    errEl
  );
  const res = await showModal({
    title: 'Export backup JSON', size: 'sm', body,
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      {
        label: 'Export backup', value: 'export', class: 'btn-primary', submit: true,
        onClick: () => {
          const pass = passInput.value || '';
          const conf = confirmInput.value || '';
          if (pass.length > 0) {
            if (!db.isValidPassphrase(pass)) { errEl.textContent = 'Passphrase must be 6–128 characters.'; errEl.hidden = false; return false; }
            if (pass !== conf) { errEl.textContent = 'Passphrases do not match.'; errEl.hidden = false; return false; }
          }
          return { passphrase: pass };
        }
      }
    ]
  });
  if (!res || typeof res !== 'object') return;
  try {
    const backup = await db.buildBackup();
    const useEncryption = res.passphrase.length > 0;
    const payload = useEncryption
      ? await db.encryptBackupPayload(backup, res.passphrase)
      : backup;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const suffix = useEncryption ? '-encrypted' : '';
    downloadBlob(blob, `beanscanner-backup${suffix}-${localDateKey()}.json`);
    toast(
      useEncryption
        ? `Encrypted backup exported (${backup.scans.length} scan${backup.scans.length === 1 ? '' : 's'}). Keep your passphrase safe – it cannot be recovered.`
        : `Backup exported (${backup.scans.length} scan${backup.scans.length === 1 ? '' : 's'}). Photos are not included.`,
      'success',
      useEncryption ? 6000 : 4000
    );
  } catch (err) {
    toast(`Backup export failed: ${err?.message || err}`, 'error');
  }
}

export function renderModelPanelBody(ctx) {
  const { state, db, settingRow, reloadDetector, useDemoMode, verifyIdentifierModel, updateSettingsModelPanel, toast } = ctx;
  const d = state.detector;
  const id = state.identifier;
  const ds = d ? d.statusSummary() : { mode: 'idle', label: 'Detector not loaded', detail: '' };
  const ids = id ? id.statusSummary() : { mode: 'idle', label: 'Identifier loading…', detail: '' };
  const refs = state.references || [];
  const builtinRefs = refs.filter((r) => r && r.source !== 'user').length;
  const userRefs = refs.filter((r) => r && r.source === 'user').length;
  const badgeClass = (mode) => mode === 'ai' ? 'badge-success' : mode === 'demo' || mode === 'missing' ? 'badge-warning' : mode === 'error' ? 'badge-danger' : 'badge-muted';
  return el('div', { class: 'model-list' },
    el('div', { class: 'model-row' },
      el('div', { class: 'model-info' },
        el('div', { class: 'model-name-row' }, el('strong', { text: 'Stage 1 · Pill counter' }), el('span', { class: `pill-badge ${badgeClass(ds.mode)}`, text: ds.mode === 'ai' ? 'AI ready' : ds.mode === 'demo' ? 'Demo' : ds.mode })),
        el('p', { class: 'model-detail', text: ds.detail || ds.label })
      ),
      el('div', { class: 'button-row wrap' },
        d && d.state !== 'demo' ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', on: { click: () => reloadDetector() } }, icon('refresh', 15), el('span', { text: 'Verify & reload' })) : null,
        d && d.state !== 'demo' ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', on: { click: () => { useDemoMode(); } } }, el('span', { text: 'Use Demo mode' })) : null,
        d && d.state === 'demo' ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', on: { click: () => reloadDetector() } }, icon('refresh', 15), el('span', { text: 'Retry AI model' })) : null
      )
    ),
    el('div', { class: 'model-row' },
      el('div', { class: 'model-info' },
        el('div', { class: 'model-name-row' }, el('strong', { text: 'Stage 2 · Pill identifier' }), el('span', { class: `pill-badge ${badgeClass(ids.mode)}`, text: ids.mode === 'ai' ? 'AI ready' : ids.mode })),
        el('p', { class: 'model-detail', text: ids.detail || ids.label })
      ),
      el('div', { class: 'button-row wrap' },
        id && ids.mode !== 'ai' ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', on: { click: () => verifyIdentifierModel() } }, icon('refresh', 15), el('span', { text: 'Load & verify' })) : null
      )
    ),
    el('div', { class: 'model-row' },
      el('div', { class: 'model-info' },
        el('div', { class: 'model-name-row' },
          el('strong', { text: 'Reference catalog & My Pills' }),
          el('span', { class: 'pill-badge badge-muted', text: `${userRefs} saved` })
        ),
        el('p', { class: 'model-detail', text: `${builtinRefs} built-in reference vectors · ${userRefs} personal saved pill${userRefs === 1 ? '' : 's'}.` })
      ),
      el('div', { class: 'button-row wrap' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-manage-my-pills', on: { click: () => openManageMyPillsModal(ctx) } }, el('span', { text: 'Manage My Pills' }))
      )
    ),
    el('div', { class: 'model-row' },
      el('div', { class: 'model-info' },
        el('div', { class: 'model-name-row' },
          el('strong', { text: 'Custom medications' }),
          el('span', { class: 'pill-badge badge-muted', text: `${(state.customDrugs || []).length} saved` })
        ),
        el('p', { class: 'model-detail', text: 'Custom drug names, doses and units added to your autofill dropdown.' })
      ),
      el('div', { class: 'button-row wrap' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-manage-custom-drugs', on: { click: () => openManageCustomDrugsModal(ctx) } }, el('span', { text: 'Manage custom drugs' }))
      )
    ),
    settingRow(
      'High-resolution cluster zoom',
      el('button', {
        type: 'button',
        id: 'btn-toggle-highres-zoom',
        class: `toggle-btn ${(state.prefs?.highResZoom !== false) ? 'is-active' : ''}`.trim(),
        'aria-pressed': String(state.prefs?.highResZoom !== false),
        on: {
          click: async () => {
            const next = !(state.prefs?.highResZoom !== false);
            state.prefs = await db.savePreferences({ highResZoom: next });
            state.detector?.setOptions?.({ highResZoom: next });
            updateSettingsModelPanel?.();
            toast(next ? 'High-resolution cluster zoom enabled.' : 'High-resolution cluster zoom disabled.', 'info');
          }
        }
      }, el('span', { text: state.prefs?.highResZoom !== false ? 'On' : 'Off' })),
      'Automatically re-scans compact or multi-pile clusters at native photo resolution using the same single model.'
    ),
    settingRow(
      'High-density 2×2 tiling (100–500+ pills)',
      el('button', {
        type: 'button',
        id: 'btn-toggle-tiling',
        class: `toggle-btn ${(state.prefs?.highDensityTiling !== false) ? 'is-active' : ''}`.trim(),
        'aria-pressed': String(state.prefs?.highDensityTiling !== false),
        on: {
          click: async () => {
            const next = !(state.prefs?.highDensityTiling !== false);
            state.prefs = await db.savePreferences({ highDensityTiling: next });
            state.detector?.setOptions?.({ highDensityTiling: next });
            updateSettingsModelPanel?.();
            toast(next ? 'High-density 2×2 tiling enabled.' : 'High-density 2×2 tiling disabled.', 'info');
          }
        }
      }, el('span', { text: state.prefs?.highDensityTiling !== false ? 'On' : 'Off' })),
      'Automatically runs overlapping 2×2 tile passes with seam merging when 60+ or very small pills fill the tray.'
    ),
    el('p', { class: 'field-help', text: 'Models are bundled locally and checked against model-manifest.json (SHA-256) before initialization. Execution provider fallback order: WebGPU → WebGL → WASM.' })
  );
}

export async function openManageMyPillsModal(ctx) {
  const { db, refThumbUrlFor, reloadReferences, updateSettingsModelPanel, showModal, toast } = ctx;
  const userRefs = await db.getUserReferences();
  const listWrap = el('div', { class: 'my-pills-list' });
  const renderList = (items) => {
    clear(listWrap);
    if (!items.length) {
      listWrap.appendChild(el('p', { class: 'field-help', text: 'No personal pills saved yet. In Identify mode, enter a label and click “Save to My Pills library” to teach BeanScanner.ca your own medications.' }));
      return;
    }
    for (const item of items) {
      const url = refThumbUrlFor(item);
      listWrap.appendChild(el('div', { class: 'my-pill-row' },
        el('div', { class: 'my-pill-thumb-wrap' },
          url ? el('img', { class: 'my-pill-thumb', src: url, alt: '' }) : icon('pill', 18)
        ),
        el('div', { class: 'my-pill-info' },
          el('strong', { text: item.label }),
          el('span', { class: 'muted-small', text: [item.imprint ? `Imprint: ${item.imprint}` : '', capitalizeWord(item.color), capitalizeWord(item.shape)].filter(Boolean).join(' · ') || 'Personal reference' })
        ),
        iconButton('trash', `Delete ${item.label}`, async () => {
          await db.deleteUserReference(item.id);
          await reloadReferences();
          const remaining = await db.getUserReferences();
          renderList(remaining);
          updateSettingsModelPanel();
          toast('Removed from My Pills.', 'info');
        }, { size: 16, class: 'icon-btn-danger' })
      ));
    }
  };
  renderList(userRefs);
  await showModal({
    title: 'My Pills library', size: 'sm', body: listWrap,
    actions: [{ label: 'Done', value: null, class: 'btn-primary' }]
  });
}

export async function openManageCustomDrugsModal(ctx) {
  const { db, state, refreshData, broadcastDataChanged, updateSettingsModelPanel, showModal, toast } = ctx;
  let editingId = null;

  const nameInp = el('input', { type: 'text', id: 'cdrug-name', class: 'input', maxlength: '160', placeholder: 'e.g., Dexedrine Spansule' });
  const brandInp = el('input', { type: 'text', id: 'cdrug-brand', class: 'input', maxlength: '120', placeholder: 'Optional alias / brand' });
  const doseInp = el('input', { type: 'text', id: 'cdrug-dose', class: 'input dose-value-input', inputmode: 'decimal', maxlength: '20', placeholder: 'e.g., 15' });
  const unitSel = el('select', { id: 'cdrug-unit', class: 'input select-input dose-unit-select', 'aria-label': 'Dose unit' },
    ...DOSE_UNITS.map((u) => el('option', { value: u.value, text: u.label }))
  );
  const imprintInp = el('input', { type: 'text', id: 'cdrug-imprint', class: 'input', maxlength: '120', placeholder: 'Optional imprint (e.g., SB 3514)' });
  const barcodeInp = el('input', { type: 'text', id: 'cdrug-barcode', class: 'input', maxlength: '80', placeholder: 'Optional bottle barcode / NDC / DIN' });
  const errEl = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const saveBtn = el('button', { type: 'submit', class: 'btn btn-primary btn-sm', id: 'cdrug-save-btn', text: 'Add custom drug' });
  const cancelEditBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', hidden: true, text: 'Cancel edit', on: { click: () => resetForm() } });

  const listWrap = el('div', { class: 'custom-drugs-list' });

  function resetForm() {
    editingId = null;
    nameInp.value = '';
    brandInp.value = '';
    doseInp.value = '';
    unitSel.value = 'mg';
    imprintInp.value = '';
    barcodeInp.value = '';
    errEl.hidden = true;
    saveBtn.textContent = 'Add custom drug';
    cancelEditBtn.hidden = true;
  }

  function renderList(items) {
    clear(listWrap);
    if (!items.length) {
      listWrap.appendChild(el('p', { class: 'field-help', text: 'No custom medications saved yet. Add one above or use “Save custom drug” while labeling a scan.' }));
      return;
    }
    for (const item of items) {
      const display = formatDrugLabel(item.name, item.doseValue, item.doseUnit);
      const subParts = [
        item.brandName || '',
        item.imprint ? `Imprint: ${item.imprint}` : '',
        item.barcode ? `Code: ${item.barcode}` : ''
      ].filter(Boolean);
      listWrap.appendChild(el('div', { class: 'custom-drug-row' },
        el('div', { class: 'my-pill-info' },
          el('strong', { text: display }),
          subParts.length ? el('span', { class: 'muted-small', text: subParts.join(' · ') }) : null
        ),
        el('div', { class: 'button-row' },
          iconButton('edit', `Edit ${display}`, () => {
            editingId = item.id;
            nameInp.value = item.name || '';
            brandInp.value = item.brandName || '';
            doseInp.value = item.doseValue || '';
            unitSel.value = item.doseUnit || 'mg';
            imprintInp.value = item.imprint || '';
            barcodeInp.value = item.barcode || '';
            errEl.hidden = true;
            saveBtn.textContent = 'Save changes';
            cancelEditBtn.hidden = false;
            nameInp.focus();
          }, { size: 15 }),
          iconButton('trash', `Delete ${display}`, async () => {
            await db.deleteCustomDrug(item.id);
            await refreshData();
            broadcastDataChanged('custom-drugs');
            renderList(state.customDrugs || []);
            updateSettingsModelPanel?.();
            if (editingId === item.id) resetForm();
            toast('Custom medication deleted.', 'info');
          }, { size: 15, class: 'icon-btn-danger' })
        )
      ));
    }
  }

  const form = el('form', {
    class: 'form-stack custom-drug-form',
    on: {
      submit: async (ev) => {
        ev.preventDefault();
        errEl.hidden = true;
        try {
          await db.saveCustomDrug({
            id: editingId || undefined,
            name: nameInp.value,
            brandName: brandInp.value,
            doseValue: doseInp.value,
            doseUnit: unitSel.value,
            imprint: imprintInp.value,
            barcode: barcodeInp.value
          });
          await refreshData();
          broadcastDataChanged('custom-drugs');
          const wasEdit = Boolean(editingId);
          resetForm();
          renderList(state.customDrugs || []);
          updateSettingsModelPanel?.();
          toast(wasEdit ? 'Custom medication updated.' : 'Custom medication added to autofill.', 'success');
        } catch (err) {
          errEl.textContent = err?.message || 'Could not save custom medication.';
          errEl.hidden = false;
        }
      }
    }
  },
    el('label', { class: 'field', for: 'cdrug-name' }, el('span', { class: 'field-label', text: 'Medication name' }), nameInp),
    el('div', { class: 'dose-row' },
      el('label', { class: 'field dose-amount-field', for: 'cdrug-dose' }, el('span', { class: 'field-label', text: 'Dose size' }), doseInp),
      el('label', { class: 'field dose-unit-field', for: 'cdrug-unit' }, el('span', { class: 'field-label', text: 'Unit' }), unitSel)
    ),
    el('div', { class: 'dose-row' },
      el('label', { class: 'field', for: 'cdrug-brand' }, el('span', { class: 'field-label', text: 'Brand / alias (optional)' }), brandInp),
      el('label', { class: 'field', for: 'cdrug-imprint' }, el('span', { class: 'field-label', text: 'Imprint (optional)' }), imprintInp)
    ),
    el('label', { class: 'field', for: 'cdrug-barcode' }, el('span', { class: 'field-label', text: 'Bottle barcode / NDC / DIN (optional)' }), barcodeInp),
    errEl,
    el('div', { class: 'button-row' }, saveBtn, cancelEditBtn)
  );

  renderList(await db.getCustomDrugs());

  const body = el('div', { class: 'form-stack' }, form, el('hr', { class: 'modal-divider' }), listWrap);
  await showModal({
    title: 'Manage custom medications', size: 'md', body,
    actions: [{ label: 'Done', value: null, class: 'btn-primary' }]
  });
}

export function renderOfflinePanelBody(ctx) {
  const { state, settingRow, setBusy, toast, applyAppUpdate, checkAndReloadApp } = ctx;
  const pwa = state.pwaState || { online: state.online, supported: false, production: false, registered: false, active: false, checkingCache: false, cache: { cached: 0, total: 0, complete: false, known: false }, installAvailable: false, updateReady: false, error: null };
  const cacheText = pwa.cache.known
    ? `${pwa.cache.cached} / ${pwa.cache.total} files cached${pwa.cache.complete ? ' – offline ready' : ''}`
    : (pwa.production ? 'Checking cache…' : 'Available in production build');
  const nodes = [
    settingRow('Connection', el('span', { class: `pill-badge ${pwa.online ? 'badge-success' : 'badge-warning'}`.trim(), text: pwa.online ? 'Online' : 'Offline' }), pwa.online ? 'A connection is available; BeanScanner.ca still runs inference locally.' : 'No connection – the cached app shell and models keep working.'),
    settingRow('Service worker', el('span', { class: `pill-badge ${pwa.registered ? 'badge-success' : 'badge-muted'}`.trim(), text: pwa.registered ? (pwa.active ? 'Active' : 'Registered') : (pwa.production ? 'Not registered' : 'Production only') }),
      pwa.error ? `Registration error: ${pwa.error}` : (!pwa.production ? 'The service worker registers in the built app (npm run build && npm run preview or any HTTPS host).' : 'Precaches the app shell, ONNX Runtime WASM, models, reference catalog and icons.')),
    settingRow('Offline cache', el('span', { class: `pill-badge ${pwa.cache.complete ? 'badge-success' : pwa.checkingCache ? 'badge-muted' : 'badge-warning'}`.trim(), text: pwa.checkingCache ? 'Checking…' : pwa.cache.complete ? 'Offline ready' : cacheText }), pwa.cache.version ? `Cache version: ${pwa.cache.version}` : 'Install the app once online to download all files into Cache Storage.'),
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-check-updates', disabled: !pwa.online || Boolean(pwa.checkingUpdate), on: { click: () => checkAndReloadApp?.() } }, icon('refresh', 17), el('span', { text: pwa.checkingUpdate ? 'Checking…' : 'Check for updates & reload' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-verify-cache', disabled: !pwa.registered || pwa.checkingCache, on: { click: async () => { if (!state.pwa) return; await state.pwa.checkCache({ precacheIfNeeded: false }); toast(state.pwaState?.cache?.complete ? 'All app files are cached for offline use.' : 'Cache is incomplete – reconnect and try “Cache offline files”.', state.pwaState?.cache?.complete ? 'success' : 'warning'); } } }, icon('cloudCheck', 17), el('span', { text: 'Verify offline cache' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-cache-all', disabled: !pwa.registered || pwa.checkingCache, on: { click: async () => { if (!state.pwa) return; setBusy('Caching app, models and references for offline use…'); try { const res = await state.pwa.checkCache({ precacheIfNeeded: true }); toast(res.complete ? 'Offline files are cached and ready.' : `Cached ${res.cached}/${res.total} files – reconnect and retry if incomplete.`, res.complete ? 'success' : 'warning'); } finally { setBusy(null); } } } }, icon('download', 17), el('span', { text: 'Cache offline files' })),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'btn-install-app', disabled: !pwa.installAvailable || Boolean(pwa.installed), on: { click: async () => { const ok = await state.pwa?.promptInstall(); if (ok) toast('BeanScanner.ca installed.', 'success'); } } }, icon('download', 17), el('span', { text: pwa.installed ? 'App installed' : (pwa.installAvailable ? 'Install app' : 'Install from browser menu') }))
    ),
    el('p', { class: 'field-help', text: 'Offline service workers require HTTPS. On iPhone/iPad use Share → Add to Home Screen; on Android/Chrome use the browser menu → Install app.' })
  ];
  if (pwa.updateReady) {
    nodes.push(el('div', { class: 'notice notice-info update-ready-notice' },
      icon('refresh', 16),
      el('span', { text: 'An app update is ready. Finish any active count, then apply it to reload.' }),
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', id: 'btn-apply-sw-update', text: 'Apply update & reload', on: { click: () => applyAppUpdate() } })
    ));
  }
  return el('div', { class: 'settings-stack' }, ...nodes);
}

export function renderStoragePanelBody(ctx) {
  const { state, settingRow, selectInput, changeRetention, applyRetentionIfNeeded } = ctx;
  const days = Number(state.prefs?.retentionDays) || 0;
  const usageText = state.storage.quota > 0
    ? `${formatBytes(state.storage.usage)} used of ~${formatBytes(state.storage.quota)} available${state.storage.persisted ? ' · persistent storage granted' : ''}`
    : 'Calculating…';
  return el('div', { class: 'settings-stack' },
    settingRow('Local storage', el('span', { class: 'storage-text', id: 'storage-usage-text', text: usageText }), 'Scans, thumbnails, references, settings and stats live in IndexedDB / Cache Storage on this device. Persistent storage is requested on first save so the browser is less likely to evict data.'),
    settingRow('Photo retention', selectInput([
      { value: 0, label: 'Keep photos forever' },
      { value: 7, label: 'Delete full-res photos after 7 days' },
      { value: 30, label: 'Delete full-res photos after 30 days' },
      { value: 90, label: 'Delete full-res photos after 90 days' }
    ], days, (value) => changeRetention(Number(value)), 'Photo retention'),
      'Cleanup removes only original photo blobs and crop images. Counts, bounding boxes, thumbnails, labels and all stats stay intact.'),
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-cleanup-photos', disabled: days <= 0, on: { click: () => applyRetentionIfNeeded(true) } }, icon('trash', 17), el('span', { text: days > 0 ? `Clean up photos older than ${days} days${state.eligibleRetention ? ` (${state.eligibleRetention})` : ''}` : 'Select a retention period first' }))
    ),
    el('p', { class: 'field-help', text: 'Storage writes are guarded: if the disk is full or IndexedDB fails, BeanScanner.ca keeps your in-memory count, shows a clear error, and tries to preserve an active-session recovery copy.' })
  );
}

export function openClearAllModal(ctx) {
  const { db, state, showModal, setBusy, revokeThumbUrls, revokeEditorThumbUrls, revokeRefThumbUrls, toast } = ctx;
  const checkbox = el('input', { type: 'checkbox', id: 'clear-include-caches', checked: true });
  const body = el('div', { class: 'form-stack' },
    el('p', { class: 'modal-text', text: 'This permanently deletes every scan, photo, thumbnail, label, stat, active session, PIN setting and reference catalog from this browser. This cannot be undone.' }),
    el('label', { class: 'checkbox-row', for: 'clear-include-caches' }, checkbox, el('span', { text: 'Also delete cached app, runtime and model files so BeanScanner.ca must reconnect online before reopening.' })),
    el('p', { class: 'field-help', text: 'BeanScanner.ca reloads to a fresh state after clearing.' })
  );
  showModal({
    title: 'Clear all local data?', size: 'sm', body,
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      {
        label: 'Clear everything', value: 'clear', class: 'btn-danger', submit: true,
        onClick: async ({ modal }) => {
          const includeCaches = Boolean(modal.querySelector('#clear-include-caches')?.checked);
          try {
            setBusy('Clearing local data…');
            revokeThumbUrls();
            revokeEditorThumbUrls();
            revokeRefThumbUrls();
            await db.clearAllData({ includeCaches, includeLocalStorage: true });
            if (includeCaches && state.pwa) await state.pwa.unregisterAndClear();
            return { clear: true, includeCaches };
          } catch (err) {
            toast(`Could not clear all data: ${err?.message || err}`, 'error', 6000);
            return false;
          } finally {
            setBusy(null);
          }
        }
      }
    ]
  }).then((res) => {
    if (res && res.clear) {
      toast('All local data cleared. Reloading…', 'success');
      setTimeout(() => location.reload(), 500);
    }
  });
}

export async function onImportFileChange(ev, ctx) {
  const { db, showModal, confirmDialog, refreshData, resetEditor, clearActiveSessionQueued, broadcastDataChanged, renderCurrentTab, toast } = ctx;
  const input = ev.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { toast('Backup file is too large (max 5 MB for metadata JSON).', 'error'); return; }
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    toast('That file is not valid JSON.', 'error'); return;
  }
  if (db.isEncryptedBackup(data)) {
    const passInput = el('input', { type: 'password', id: 'backup-import-pass', class: 'input', autocomplete: 'current-password', placeholder: 'Enter backup passphrase' });
    const errEl = el('p', { class: 'form-error', role: 'alert', hidden: true });
    let decrypted = null;
    const ok = await showModal({
      title: 'Unlock encrypted backup', size: 'sm',
      body: el('div', { class: 'form-stack' },
        el('p', { class: 'modal-text', text: `“${file.name}” is encrypted with AES-256-GCM.` }),
        el('label', { class: 'field', for: 'backup-import-pass' }, el('span', { class: 'field-label', text: 'Backup passphrase' }), passInput),
        errEl
      ),
      actions: [
        { label: 'Cancel', value: null, class: 'btn-secondary' },
        {
          label: 'Decrypt & validate', value: 'ok', class: 'btn-primary', submit: true,
          onClick: async () => {
            try {
              decrypted = await db.decryptBackupPayload(data, passInput.value || '');
              return true;
            } catch (err) {
              errEl.textContent = err?.message || 'Could not decrypt backup.';
              errEl.hidden = false;
              return false;
            }
          }
        }
      ]
    });
    if (!ok || !decrypted) return;
    data = decrypted;
  }
  let clean;
  try {
    clean = db.validateBackup(data);
  } catch (err) {
    toast(`Backup rejected: ${err?.message || err}`, 'error', 6500); return;
  }
  const body = el('div', { class: 'form-stack' },
    el('p', { class: 'modal-text', text: `“${file.name}” passed validation.` }),
    el('div', { class: 'import-summary' },
      el('div', null, el('strong', { text: String(clean.scans.length) }), el('span', { text: 'saved scans' })),
      el('div', null, el('strong', { text: clean.stats.lifetimeTotalPills.toLocaleString() }), el('span', { text: 'lifetime pills' })),
      el('div', null, el('strong', { text: String(Object.keys(clean.stats.pillTypeCounts).length) }), el('span', { text: 'pill types' }))
    ),
    el('p', { class: 'field-help', text: 'Replace wipes current scans and stats (settings and cache stay). Merge keeps your current data and skips scan IDs that already exist. Imported scans contain metadata only – photos are not included.' })
  );
  const choice = await showModal({
    title: 'Import backup?', size: 'sm', body,
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      { label: 'Merge with current', value: 'merge', class: 'btn-secondary' },
      { label: 'Replace all scans & stats', value: 'replace', class: 'btn-danger', submit: true, onClick: () => 'replace' }
    ]
  });
  if (choice !== 'merge' && choice !== 'replace') return;
  if (choice === 'replace') {
    const ok = await confirmDialog({ title: 'Replace current scans and stats?', message: 'Your existing saved scans and cumulative stats will be deleted and replaced by the backup metadata.', confirmLabel: 'Replace', danger: true });
    if (!ok) return;
  }
  try {
    const res = await db.importBackup(data, { mode: choice });
    await refreshData();
    resetEditor();
    await clearActiveSessionQueued();
    broadcastDataChanged('backup-imported');
    renderCurrentTab();
    toast(`Backup imported (${res.imported} scan${res.imported === 1 ? '' : 's'}).`, 'success');
  } catch (err) {
    toast(`Import failed: ${err?.message || err}`, 'error', 6000);
  }
}

export function buildSettingsView(ctx) {
  const {
    state, db, panel, settingRow, selectInput, applyTheme,
    exportScanPng, lockApp, openPinDialog, openVaultDialog,
    resetAutoLockTimer, rebuildStatsWithFeedback, resetStatsWithConfirm,
    copyDiagnostics, toast
  } = ctx;

  const section = el('section', { class: 'view settings-view', id: 'settings-view' });
  section.appendChild(el('div', { class: 'section-head' },
    el('div', null,
      el('h2', { text: 'Settings' }),
      el('p', { class: 'section-sub', text: 'Models, offline cache, storage and local privacy controls.' })
    )
  ));

  const curPalette = state.prefs?.markerPalette || 'default';
  const curSize = state.prefs?.markerSize || 'md';
  section.appendChild(panel('Appearance', 'Dark default · light option',
    settingRow('Theme', el('div', { class: 'segmented-control small', role: 'group', 'aria-label': 'Theme' },
      el('button', { type: 'button', class: `seg-btn ${state.theme === 'dark' ? 'active' : ''}`.trim(), 'aria-pressed': String(state.theme === 'dark'), on: { click: () => applyTheme('dark') } }, icon('moon', 15), el('span', { text: 'Dark' })),
      el('button', { type: 'button', class: `seg-btn ${state.theme === 'light' ? 'active' : ''}`.trim(), 'aria-pressed': String(state.theme === 'light'), on: { click: () => applyTheme('light') } }, icon('sun', 15), el('span', { text: 'Light' }))
    ), 'Dark matte surfaces from bb-v2 / Cross-Canvas; light palette from TagVouch.'),
    settingRow('Overlay palette', el('div', { class: 'segmented-control small', id: 'pref-marker-palette', role: 'group', 'aria-label': 'Overlay palette' },
      ...[
        { id: 'default', label: 'Default' },
        { id: 'colorblind', label: 'Colorblind' },
        { id: 'high-contrast', label: 'High contrast' }
      ].map((opt) => el('button', {
        type: 'button',
        class: `seg-btn ${curPalette === opt.id ? 'active' : ''}`.trim(),
        'aria-pressed': String(curPalette === opt.id),
        text: opt.label,
        on: {
          click: async () => {
            state.prefs = await db.savePreferences({ markerPalette: opt.id });
            ctx.applyMarkerPalette?.(opt.id);
            ctx.syncViewerOptions?.();
            ctx.renderCurrentTab?.();
          }
        }
      }))
    ), 'Colorblind uses the Okabe-Ito palette for clear contrast across boxes and center dots.'),
    settingRow('Marker size', el('div', { class: 'segmented-control small', id: 'pref-marker-size', role: 'group', 'aria-label': 'Marker size' },
      ...[
        { id: 'sm', label: 'Small' },
        { id: 'md', label: 'Medium' },
        { id: 'lg', label: 'Large' }
      ].map((opt) => el('button', {
        type: 'button',
        class: `seg-btn ${curSize === opt.id ? 'active' : ''}`.trim(),
        'aria-pressed': String(curSize === opt.id),
        text: opt.label,
        on: {
          click: async () => {
            state.prefs = await db.savePreferences({ markerSize: opt.id });
            ctx.syncViewerOptions?.();
            ctx.renderCurrentTab?.();
          }
        }
      }))
    ), 'Scales dot radius, line width, and number badges on both screen and exported PNG/PDF sheets.')
  ));

  const modelBody = el('div', { id: 'model-panel-body' });
  section.appendChild(panel('On-device models', 'SHA-256 verified before use', modelBody));
  mount(modelBody, renderModelPanelBody(ctx));

  const offlineBody = el('div', { id: 'offline-panel-body' });
  section.appendChild(panel('Offline & installation', 'Service worker cache', offlineBody));
  mount(offlineBody, renderOfflinePanelBody(ctx));

  const storageBody = el('div', { id: 'storage-panel-body' });
  section.appendChild(panel('Storage & retention', 'Local device only', storageBody));
  mount(storageBody, renderStoragePanelBody(ctx));

  const importInput = el('input', {
    type: 'file', id: 'import-backup-input', class: 'visually-hidden', accept: '.json,application/json', tabindex: '-1', 'aria-hidden': 'true',
    on: { change: (ev) => onImportFileChange(ev, ctx) }
  });
  section.appendChild(panel('Backup & export', 'Metadata JSON, CSV & PDF reports',
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-export-backup', on: { click: () => exportBackupJson(ctx) } }, icon('download', 17), el('span', { text: 'Export backup JSON' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-import-backup', on: { click: () => importInput.click() } }, icon('upload', 17), el('span', { text: 'Import backup JSON' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-settings-export-csv', disabled: !state.scans.length, on: { click: () => ctx.exportHistoryCsv?.() } }, icon('download', 17), el('span', { text: 'Export history CSV' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-settings-export-pdf', disabled: !state.scans.length, on: { click: () => ctx.exportHistoryPdf?.() } }, icon('fileText', 17), el('span', { text: 'Export audit PDF' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-settings-cycle-count', on: { click: () => ctx.openCycleCount?.() } }, icon('clipboard', 17), el('span', { text: 'Cycle-count checklist' })),
      el('button', {
        type: 'button', class: 'btn btn-secondary', id: 'btn-export-latest-png', disabled: !state.scans.some((s) => s.trays?.[0]?.originalPhoto instanceof Blob),
        on: { click: () => { const scan = state.scans.find((s) => s.trays?.[0]?.originalPhoto instanceof Blob); if (scan) exportScanPng(scan); } }
      }, icon('image', 17), el('span', { text: 'Export latest annotated PNG' })),
      importInput
    ),
    el('p', { class: 'field-help', text: 'Backups include scan metadata (boxes, counts, labels, notes, stats) but not photos. CSV and PDF audit reports are generated 100% locally in your browser. Annotated PNGs bake the numbered overlay into the photo and strip metadata.' })
  ));

  const pinEnabled = Boolean(state.pinRecord?.enabled);
  const vaultEnabled = Boolean(state.vaultRecord?.enabled);
  const autoLockValue = Number(state.prefs?.autoLockMinutes) || 0;
  const pinButtons = el('div', { class: 'button-row wrap' },
    !pinEnabled
      ? el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-enable-pin', on: { click: () => openPinDialog('enable') } }, icon('lock', 17), el('span', { text: 'Enable PIN lock' }))
      : [
          el('button', { type: 'button', class: 'btn btn-primary', id: 'btn-lock-now', on: { click: () => lockApp() } }, icon('lock', 17), el('span', { text: 'Lock now' })),
          el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-change-pin', on: { click: () => openPinDialog('change') } }, el('span', { text: 'Change PIN' })),
          el('button', { type: 'button', class: 'btn btn-danger-soft', id: 'btn-disable-pin', on: { click: () => openPinDialog('disable') } }, el('span', { text: 'Turn off PIN lock' }))
        ]
  );
  const passkeyEnrolled = Boolean(vaultEnabled && state.vaultRecord?.passkey);
  const canPasskey = Boolean(vaultEnabled && db.isWebAuthnPrfSupported?.());
  const vaultButtons = el('div', { class: 'button-row wrap' },
    !vaultEnabled
      ? el('button', { type: 'button', class: 'btn btn-primary', id: 'btn-enable-vault', on: { click: () => openVaultDialog('enable') } }, icon('shield', 17), el('span', { text: 'Enable encrypted vault' }))
      : [
          el('button', { type: 'button', class: 'btn btn-primary', id: 'btn-lock-vault', on: { click: () => lockApp() } }, icon('lock', 17), el('span', { text: 'Lock vault' })),
          el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-change-vault', on: { click: () => openVaultDialog('change') } }, el('span', { text: 'Change passphrase' })),
          canPasskey && !passkeyEnrolled ? el('button', {
            type: 'button', class: 'btn btn-secondary', id: 'btn-enroll-passkey',
            on: { click: () => ctx.enrollPasskey?.() }
          }, icon('shield', 16), el('span', { text: 'Add Passkey unlock' })) : null,
          passkeyEnrolled ? el('button', {
            type: 'button', class: 'btn btn-secondary', id: 'btn-remove-passkey',
            on: { click: () => ctx.removePasskey?.() }
          }, el('span', { text: 'Remove Passkey' })) : null,
          el('button', { type: 'button', class: 'btn btn-danger-soft', id: 'btn-disable-vault', on: { click: () => openVaultDialog('disable') } }, el('span', { text: 'Turn off encryption' }))
        ]
  );
  section.appendChild(panel('Privacy & security', vaultEnabled ? 'Encrypted vault active' : 'Optional vault & local PIN',
    settingRow('Encrypted local vault', el('span', { class: `pill-badge ${vaultEnabled ? 'badge-success' : ''}`.trim(), text: vaultEnabled ? 'AES-256-GCM' : 'Off' }), 'Encrypts all scans, photos, active session, and stats at rest in IndexedDB using PBKDF2-SHA-256 (310,000 iterations) + AES-256-GCM. If you forget the passphrase, data can only be wiped.'),
    vaultButtons,
    settingRow('PIN lock', el('span', { class: `pill-badge ${pinEnabled ? 'badge-success' : ''}`.trim(), text: pinEnabled ? 'On' : 'Off' }), 'A quick 4–6 digit UI gate hashed with PBKDF2-SHA-256. For at-rest encryption, enable the Encrypted local vault above.'),
    pinButtons,
    settingRow('Auto-lock', selectInput([
      { value: 0, label: 'Off' },
      { value: -1, label: 'Immediately when switching apps' },
      { value: 1, label: 'After 1 minute idle' },
      { value: 5, label: 'After 5 minutes idle' },
      { value: 15, label: 'After 15 minutes idle' }
    ], autoLockValue, async (value) => {
      state.prefs = await db.savePreferences({ autoLockMinutes: Number(value) });
      resetAutoLockTimer();
      toast('Auto-lock setting saved.', 'success');
    }, 'Auto-lock'), 'When locked, BeanScanner.ca clears in-memory scans, photos, canvases, object URLs, and any unlocked vault key.'),
    el('div', { class: 'privacy-points' },
      el('p', null, icon('check', 15), ' Strict same-origin CSP: no CDN, analytics, fonts, or external API calls.'),
      el('p', null, icon('check', 15), ' Photos are re-encoded through canvas before storage/export so EXIF and GPS metadata are stripped.'),
      el('p', null, icon('check', 15), ' User text is rendered with textContent; backups are recursively validated and stats recomputed on import.')
    )
  ));

  section.appendChild(panel('Data & reset', 'Destructive actions ask first',
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-rebuild-stats', on: { click: () => rebuildStatsWithFeedback() } }, el('span', { text: 'Verify & rebuild stats' })),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'btn-reset-stats', on: { click: () => resetStatsWithConfirm() } }, el('span', { text: 'Reset stats only' })),
      el('button', { type: 'button', class: 'btn btn-danger', id: 'btn-clear-all', on: { click: () => openClearAllModal(ctx) } }, icon('trash', 17), el('span', { text: 'Clear all local data' }))
    ),
    el('p', { class: 'field-help', text: 'Verify & rebuild stats recalculates totals directly from saved scans. Reset stats keeps scans/photos. Clear all local data wipes scans, stats, settings, references, active session, and (optionally) cached app/model files.' })
  ));

  section.appendChild(panel('About BeanScanner.ca', `${APP_VERSION_LABEL} · offline-first PWA`,
    el('div', { class: 'about-copy' },
      el('p', null, el('strong', { text: 'Medical disclaimer: ' }), 'BeanScanner.ca is a counting and decision-support tool, not a medical device. It does not verify medication. Always check the imprint and appearance of a pill and consult a pharmacist or prescriber when unsure.'),
      el('p', null, el('strong', { text: 'Privacy: ' }), 'Photos, crops, counts, labels and stats stay in this browser. Nothing is uploaded, synced or sent to any server.'),
      el('p', null, el('strong', { text: 'Accuracy & limits: ' }), 'Benchmarked at 28/28 exact (100%) on the local 28-photo held-out test suite (translucent omega-3 softgels, two-tone/glossy capsules, and small white/broken tablets). Best results come from a single flat layer on a matte contrasting tray; heavily stacked multi-layer piles or intense direct flash glare on clear gelcaps should be spread or tilted and visually verified.'),
      el('p', { text: `On-device models: 2-class YOLO11s detector (v8, 960px, ONNX embedded NMS) and fine-tuned MobileNetV3-Small embedder (ONNX) with ${state.referenceCount || 'a built-in'} local reference vectors. Model provenance and licenses are documented in THIRD-PARTY-NOTICES.md.` }),
      el('div', { class: 'button-row wrap' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-copy-diagnostics', on: { click: () => copyDiagnostics() } }, icon('info', 15), el('span', { text: 'Copy diagnostics' }))
      )
    )
  ));

  section.appendChild(panel('Contact & owner', 'Feedback & support',
    settingRow('Created by', el('strong', { text: 'JonesCKevin' })),
    settingRow('Contact', el('a', { href: 'mailto:contact@beanscanner.ca', text: 'contact@beanscanner.ca' }), 'Questions, bug reports, or feedback? BeanScanner.ca never sends telemetry or messages automatically.'),
    el('div', { class: 'button-row wrap' },
      el('a', { class: 'btn btn-secondary btn-sm', id: 'btn-email-contact', href: 'mailto:contact@beanscanner.ca' }, el('span', { text: 'Email contact@beanscanner.ca' })),
      el('button', {
        type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-copy-contact-email',
        on: {
          click: async () => {
            try {
              if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText('contact@beanscanner.ca');
                toast('Contact email copied.', 'success');
              } else {
                toast('Email: contact@beanscanner.ca', 'info', 5000);
              }
            } catch (_) {
              toast('Could not copy automatically. Email: contact@beanscanner.ca', 'warning', 5000);
            }
          }
        }
      }, el('span', { text: 'Copy email' }))
    )
  ));
  return section;
}
