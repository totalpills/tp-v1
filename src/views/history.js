import { el, icon, iconButton, createSwitchControl, syncSwitchControl } from '../utils/dom.js';
import { formatDateTime } from '../utils/format.js';
import { formatTabletNumber } from '../vision/detections.js';
import { createDrugLabelField } from '../ui/drug-input.js';

export function buildHistoryView(ctx) {
  const {
    state, revokeThumbUrls, thumbUrlFor, switchTab, openScanInEditor,
    exportScanPng, exportScanPdf, exportHistoryCsv, openCycleCount
  } = ctx;
  revokeThumbUrls();
  const section = el('section', { class: 'view history-view', id: 'history-view' });
  const head = el('div', { class: 'section-head history-head' },
    el('div', null,
      el('h2', { text: 'History' }),
      el('p', { class: 'section-sub', text: 'Saved scans stay on this device. Tap one to reopen its overlay and edit it.' })
    ),
    el('div', { class: 'history-head-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-history-cycle', on: { click: () => openCycleCount?.() } }, icon('clipboard', 15), el('span', { text: 'Cycle count' })),
      state.scans.length ? el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-history-csv', on: { click: () => exportHistoryCsv?.() } }, icon('download', 15), el('span', { text: 'CSV' })) : null,
      el('span', { class: 'pill-badge', text: `${state.scans.length} scan${state.scans.length === 1 ? '' : 's'}` })
    )
  );
  section.appendChild(head);

  if (!state.scans.length) {
    section.appendChild(el('div', { class: 'empty-state panel' },
      el('div', { class: 'hero-mark' }, icon('history', 30)),
      el('h3', { text: 'No saved scans yet' }),
      el('p', { text: 'Count a tray and tap Save scan. Your history, thumbnails and stats will build up here – all offline.' }),
      el('button', { type: 'button', class: 'btn btn-primary', on: { click: () => switchTab('scan') } }, icon('camera', 18), el('span', { text: 'Go to Scan' }))
    ));
    return section;
  }

  const list = el('div', { class: 'scan-list' });
  for (const scan of state.scans) {
    const url = thumbUrlFor(scan);
    const trayCount = scan.trays?.length || 1;
    const openBtn = el('button', { type: 'button', class: 'scan-open-btn', 'aria-label': `Open scan from ${formatDateTime(scan.timestamp)}, ${scan.count} pills`, on: { click: () => openScanInEditor(scan) } },
      el('div', { class: 'scan-thumb-wrap' },
        url ? el('img', { class: 'scan-thumb', src: url, alt: '', loading: 'lazy' }) : icon('image', 24),
        scan.photoPurged ? el('span', { class: 'thumb-flag', text: 'Photo removed' }) : null
      ),
      el('div', { class: 'scan-info' },
        el('div', { class: 'scan-title-row' },
          el('strong', { class: 'scan-count', text: `${scan.count} pill${scan.count === 1 ? '' : 's'}` }),
          Number(scan.halfCount) > 0 ? el('span', { class: 'pill-badge badge-half', text: `${formatTabletNumber(scan.tabletTotal)} tablets` }) : null,
          Number(scan.targetCount) > 0 ? el('span', {
            class: `pill-badge ${Math.abs((scan.tabletTotal ?? scan.count) - scan.targetCount) < 1e-6 ? 'badge-exact' : ''}`.trim(),
            text: Math.abs((scan.tabletTotal ?? scan.count) - scan.targetCount) < 1e-6
              ? `Exact ${formatTabletNumber(scan.targetCount)}`
              : `Target ${formatTabletNumber(scan.targetCount)}`
          }) : null,
          trayCount > 1 ? el('span', { class: 'pill-badge badge-accent', text: `${trayCount} trays` }) : null,
          scan.doubleCountVerified ? el('span', { class: 'pill-badge badge-verified', text: '2× verified' }) : null
        ),
        el('p', { class: `scan-label ${scan.label ? '' : 'is-muted'}`, text: scan.label || 'Unlabeled scan' }),
        el('p', {
          class: 'scan-meta',
          text: [
            formatDateTime(scan.timestamp),
            scan.verifierInitials ? `by ${scan.verifierInitials}` : '',
            scan.doubleCountVerified && scan.secondVerifierInitials ? `2nd: ${scan.secondVerifierInitials}` : '',
            scan.notes ? 'has notes' : ''
          ].filter(Boolean).join(' · ')
        })
      )
    );
    const actions = el('div', { class: 'scan-actions' },
      iconButton('edit', 'Edit label and notes', () => openScanDetailsModal(scan, ctx), { size: 17 }),
      iconButton('fileText', 'Export audit PDF', () => exportScanPdf?.(scan), { size: 17 }),
      iconButton('download', 'Export annotated PNG', () => exportScanPng(scan), { size: 17 }),
      iconButton('trash', 'Delete scan', () => deleteScanWithConfirm(scan, ctx), { size: 17, class: 'icon-btn-danger' })
    );
    list.appendChild(el('article', { class: 'scan-card panel', dataset: { scanId: scan.id } }, openBtn, actions));
  }
  section.appendChild(list);
  return section;
}

export function openScanDetailsModal(scan, ctx) {
  const { db, state, showModal, refreshData, broadcastDataChanged, toast, renderCurrentTab, getDrugAutofillCatalog, saveCustomDrugFromField, openManageCustomDrugs } = ctx;
  const labelId = 'history-edit-label';
  const notesId = 'history-edit-notes';
  const verifierId = 'history-edit-verifier';
  const doubleId = 'history-edit-double';
  const secondId = 'history-edit-second';
  const drugField = createDrugLabelField({
    idPrefix: 'history-edit',
    nameInputId: labelId,
    nameLabel: 'Medication / scan label',
    placeholder: 'e.g., Metformin, Dexedrine Spansule',
    initialLabel: scan.label || '',
    getCatalog: () => (typeof getDrugAutofillCatalog === 'function' ? getDrugAutofillCatalog() : []),
    onSaveCustom: saveCustomDrugFromField ? (info) => saveCustomDrugFromField(info) : null,
    onManageCustom: openManageCustomDrugs ? () => openManageCustomDrugs() : null,
    compact: true
  });
  const secondWrap = el('label', { class: 'field audit-second-field', for: secondId, hidden: !scan.doubleCountVerified },
    el('span', { class: 'field-label', text: '2nd initials' }),
    el('input', { type: 'text', id: secondId, class: 'input', maxlength: '16', placeholder: 'e.g. AB', value: scan.secondVerifierInitials || '' })
  );
  const doubleCheck = createSwitchControl({
    id: doubleId,
    label: '2nd count verified',
    checked: Boolean(scan.doubleCountVerified),
    className: 'switch-control-inline audit-switch',
    onChange: (next, btn) => {
      syncSwitchControl(btn, next);
      secondWrap.hidden = !next;
    }
  });
  const body = el('form', { class: 'form-stack', on: { submit: (e) => e.preventDefault() } },
    drugField.root,
    el('label', { class: 'field', for: notesId },
      el('span', { class: 'field-label', text: 'Notes' }),
      el('textarea', { id: notesId, class: 'input', rows: '3', maxlength: '2000', placeholder: 'Optional notes', value: scan.notes || '' })
    ),
    el('div', { class: 'audit-fields-row' },
      el('label', { class: 'field audit-verifier-field', for: verifierId },
        el('span', { class: 'field-label', text: 'Verifier initials' }),
        el('input', { type: 'text', id: verifierId, class: 'input', maxlength: '16', placeholder: 'e.g. KJ', value: scan.verifierInitials || '' })
      ),
      doubleCheck,
      secondWrap
    ),
    el('p', { class: 'field-help', text: 'Stats update automatically if you change the label. Audit initials and text stay only on this device.' })
  );
  showModal({
    title: 'Edit scan details', size: 'sm', body,
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      {
        label: 'Save details', value: 'saved', class: 'btn-primary', submit: true,
        onClick: async () => {
          const labelVal = drugField.getValue();
          const notesVal = document.getElementById(notesId)?.value || '';
          const verifierVal = document.getElementById(verifierId)?.value || '';
          const doubleEl = document.getElementById(doubleId);
          const doubleVal = doubleEl ? (doubleEl.getAttribute('aria-checked') === 'true' || Boolean(doubleEl.checked)) : false;
          const secondVal = doubleVal ? (document.getElementById(secondId)?.value || '') : '';
          try {
            await db.saveScanDetails(scan.id, {
              label: labelVal.trim(),
              notes: notesVal.trim(),
              verifierInitials: verifierVal.trim(),
              doubleCountVerified: doubleVal,
              secondVerifierInitials: secondVal.trim()
            });
            await refreshData();
            broadcastDataChanged('scan-details');
            toast('Scan details updated.', 'success');
            if (state.tab === 'history') renderCurrentTab();
            return 'saved';
          } catch (err) {
            toast(`Could not update details: ${err?.message || err}`, 'error');
            return false;
          }
        }
      }
    ]
  });
}

export async function deleteScanWithConfirm(scan, ctx) {
  const { db, state, confirmDialog, refreshData, broadcastDataChanged, clearActiveSessionQueued, resetEditor, renderCurrentTab, renderScanView, toast } = ctx;
  const ok = await confirmDialog({
    title: 'Delete this scan?',
    message: `Remove the ${formatDateTime(scan.timestamp)} scan (${scan.count} pills) from this device? Its pills and scans will also be removed from cumulative stats. This cannot be undone.`,
    confirmLabel: 'Delete scan', cancelLabel: 'Cancel', danger: true
  });
  if (!ok) return;
  try {
    await db.deleteScan(scan.id);
    await refreshData();
    broadcastDataChanged('scan-deleted');
    if (state.editor.scanId === scan.id) {
      await clearActiveSessionQueued();
      resetEditor();
    }
    if (state.tab === 'history') renderCurrentTab();
    else if (state.tab === 'scan') renderScanView();
    toast('Scan deleted.', 'success');
  } catch (err) {
    toast(`Could not delete scan: ${err?.message || err}`, 'error');
  }
}
