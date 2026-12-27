import { el, icon, clear } from '../utils/dom.js';
import { uid, localDateKey, formatDateTime } from '../utils/format.js';
import { formatTabletNumber } from '../vision/detections.js';
import {
  parseCycleCountCsv, reconcileCycleItem, buildCycleCountCsv,
  buildAuditPdfBlob, canShareFiles, shareOrDownloadBlob
} from '../utils/audit-export.js';

export async function openCycleCountModal(ctx) {
  const { db, showModal, confirmDialog, downloadBlob, onStartItemCount, toast } = ctx;
  let session = await db.getCycleCountSession();
  let closeModal = null;

  const summaryWrap = el('div', { class: 'cycle-summary-row' });
  const listWrap = el('div', { class: 'cycle-list' });
  const csvInput = el('input', {
    type: 'file',
    id: 'cycle-csv-input',
    class: 'visually-hidden',
    accept: '.csv,text/csv,text/plain',
    tabindex: '-1',
    'aria-hidden': 'true'
  });

  const addLabel = el('input', {
    type: 'text', id: 'cycle-add-label', class: 'input', maxlength: '160',
    placeholder: 'Medication name & dose'
  });
  const addQty = el('input', {
    type: 'number', id: 'cycle-add-qty', class: 'input cycle-qty-input',
    min: '0.5', max: '5000', step: '0.5', inputmode: 'decimal', placeholder: 'Qty'
  });

  const persist = async () => {
    if (session) await db.saveCycleCountSession(session);
    else await db.clearCycleCountSession();
  };

  const render = () => {
    clear(summaryWrap);
    clear(listWrap);
    const items = session?.items || [];
    const counted = items.filter((x) => x.status !== 'pending').length;
    const exact = items.filter((x) => x.status === 'exact').length;
    const disc = items.filter((x) => x.status === 'discrepancy').length;

    summaryWrap.append(
      el('span', { class: 'pill-badge', text: `${items.length} total` }),
      el('span', { class: 'pill-badge badge-accent', text: `${counted} counted` }),
      el('span', { class: 'pill-badge badge-exact', text: `${exact} exact` }),
      disc > 0 ? el('span', { class: 'pill-badge badge-danger', text: `${disc} discrepancy` }) : null
    );

    if (!items.length) {
      listWrap.appendChild(el('p', {
        class: 'field-help',
        text: 'Import a local CSV checklist (columns: medication, expected) or add items above to run an offline cycle-count audit.'
      }));
      return;
    }

    for (const item of items) {
      const statusBadge = item.status === 'exact'
        ? el('span', { class: 'pill-badge badge-exact', text: 'Exact' })
        : item.status === 'discrepancy'
          ? el('span', {
              class: 'pill-badge badge-danger',
              text: `${item.variance > 0 ? '+' : ''}${formatTabletNumber(item.variance)}`
            })
          : el('span', { class: 'pill-badge', text: 'Pending' });

      const noteInput = el('input', {
        type: 'text',
        class: 'input cycle-note-input',
        placeholder: 'Discrepancy reason / note',
        maxlength: '300',
        value: item.note || '',
        on: {
          change: async (ev) => {
            session = reconcileCycleItem(session, item.id, { note: ev.target.value });
            await persist();
          }
        }
      });

      listWrap.appendChild(el('div', { class: `cycle-item-row is-${item.status}` },
        el('div', { class: 'cycle-item-top' },
          el('div', { class: 'cycle-item-title' },
            el('strong', { text: item.label }),
            el('span', {
              class: 'muted-small',
              text: item.countedTotal === null
                ? `Expected ${formatTabletNumber(item.expectedCount)}`
                : `Expected ${formatTabletNumber(item.expectedCount)} · Counted ${formatTabletNumber(item.countedTotal)}`
            })
          ),
          el('div', { class: 'cycle-item-actions' },
            statusBadge,
            el('button', {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              text: 'Count',
              on: {
                click: () => {
                  onStartItemCount?.(item);
                  closeModal?.('count');
                }
              }
            })
          )
        ),
        noteInput
      ));
    }
  };

  csvInput.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      session = parseCycleCountCsv(text, file.name.replace(/\.csv$/i, ''));
      await persist();
      render();
      toast?.(`Imported ${session.items.length} checklist item${session.items.length === 1 ? '' : 's'}.`, 'success');
    } catch (err) {
      toast?.(`Could not import CSV: ${err?.message || err}`, 'error', 5000);
    }
  });

  const addForm = el('form', {
    class: 'cycle-add-row',
    on: {
      submit: async (ev) => {
        ev.preventDefault();
        const label = String(addLabel.value || '').trim();
        const qty = Number(addQty.value);
        if (!label || !Number.isFinite(qty) || qty <= 0) {
          toast?.('Enter a medication label and positive expected count.', 'warning');
          return;
        }
        if (!session) {
          session = { id: uid('cc'), title: 'Cycle count', createdAt: new Date().toISOString(), items: [] };
        }
        session = {
          ...session,
          items: [
            ...session.items,
            {
              id: uid('cyc'), label, expectedCount: Number(qty.toFixed(1)),
              countedTotal: null, variance: null, status: 'pending',
              note: '', scanId: null, countedAt: null
            }
          ]
        };
        addLabel.value = '';
        addQty.value = '';
        await persist();
        render();
      }
    }
  },
    addLabel,
    addQty,
    el('button', { type: 'submit', class: 'btn btn-secondary btn-sm', text: 'Add' })
  );

  const exportCsvBtn = el('button', {
    type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-cycle-export-csv',
    on: {
      click: async () => {
        if (!session?.items?.length) { toast?.('No checklist items to export.', 'info'); return; }
        const blob = new Blob([buildCycleCountCsv(session)], { type: 'text/csv;charset=utf-8' });
        const fn = `beanscanner-cycle-count-${localDateKey()}.csv`;
        downloadBlob(blob, fn);
        toast?.('Cycle-count CSV exported.', 'success');
      }
    }
  }, icon('download', 15), el('span', { text: 'Export CSV' }));

  const exportPdfBtn = el('button', {
    type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-cycle-export-pdf',
    on: {
      click: async () => {
        if (!session?.items?.length) { toast?.('No checklist items to export.', 'info'); return; }
        const counted = session.items.filter((x) => x.status !== 'pending').length;
        const disc = session.items.filter((x) => x.status === 'discrepancy').length;
        const pdf = buildAuditPdfBlob({
          title: 'Cycle-Count Reconciliation Report',
          subtitle: `${session.title || 'Checklist'} · Generated ${formatDateTime(new Date().toISOString())}`,
          rows: [
            ['Total items', String(session.items.length)],
            ['Counted', `${counted} / ${session.items.length}`],
            ['Discrepancies', String(disc)]
          ],
          tableHeaders: ['Medication', 'Expected', 'Counted', 'Variance', 'Status', 'Note'],
          tableRows: session.items.map((it) => [
            it.label,
            formatTabletNumber(it.expectedCount),
            it.countedTotal === null ? '-' : formatTabletNumber(it.countedTotal),
            it.variance === null ? '-' : formatTabletNumber(it.variance),
            it.status,
            it.note || ''
          ])
        });
        downloadBlob(pdf, `beanscanner-cycle-count-${localDateKey()}.pdf`);
        toast?.('Cycle-count PDF exported.', 'success');
      }
    }
  }, icon('fileText', 15), el('span', { text: 'Export PDF' }));

  const shareCsvBtn = canShareFiles() ? el('button', {
    type: 'button', class: 'btn btn-secondary btn-sm',
    on: {
      click: async () => {
        if (!session?.items?.length) return;
        const blob = new Blob([buildCycleCountCsv(session)], { type: 'text/csv;charset=utf-8' });
        await shareOrDownloadBlob({
          blob, filename: `beanscanner-cycle-count-${localDateKey()}.csv`,
          title: 'BeanScanner.ca Cycle Count', downloadBlob
        });
      }
    }
  }, icon('share', 15), el('span', { text: 'Share CSV' })) : null;

  const clearBtn = el('button', {
    type: 'button', class: 'btn btn-danger-soft btn-sm',
    on: {
      click: async () => {
        if (!session?.items?.length) return;
        const ok = await confirmDialog({
          title: 'Clear cycle-count list?',
          message: 'Remove all checklist items and variance notes from this device? Saved scans remain in History.',
          confirmLabel: 'Clear list', danger: true
        });
        if (!ok) return;
        session = null;
        await persist();
        render();
      }
    }
  }, el('span', { text: 'Clear list' }));

  render();

  const body = el('div', { class: 'form-stack' },
    el('div', { class: 'button-row wrap' },
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-cycle-import-csv', on: { click: () => csvInput.click() } },
        icon('upload', 15), el('span', { text: 'Import CSV checklist' })
      ),
      csvInput,
      exportCsvBtn,
      exportPdfBtn,
      shareCsvBtn,
      clearBtn
    ),
    summaryWrap,
    addForm,
    listWrap
  );

  await showModal({
    title: 'Offline cycle-count reconciliation',
    size: 'md',
    body,
    actions: [{ label: 'Done', value: null, class: 'btn-primary' }],
    onOpen: ({ close }) => { closeModal = close; }
  });
}
