import { el, icon, clear } from '../utils/dom.js';
import {
  DOSE_UNITS, normalizeDoseUnit, parseDrugLabel, formatDrugLabel,
  filterDrugSuggestions
} from '../utils/drug-catalog.js';

/**
 * Reusable structured medication label input with:
 * - Autofill drug name dropdown (custom medications -> My Pills -> built-in catalog)
 * - Quick-dose strength chips when a matched drug has multiple strengths
 * - Separate numeric dose amount & unit selector (`mg`, `mcg (µg)`, `g`, `mL`, `IU`, `mEq`, `%`, `units`, `mg/mL`)
 * - Optional "+ Save custom" and "Manage custom" actions
 *
 * Preserves the caller-specified `nameInputId` for E2E & accessibility compatibility.
 */
export function createDrugLabelField({
  idPrefix,
  nameInputId,
  initialLabel = '',
  placeholder = 'e.g., Dexedrine Spansule, Lisinopril',
  nameLabel = 'Drug / medication name',
  getCatalog,
  onChange,
  onSaveCustom,
  onManageCustom,
  onScanBarcode,
  showActions = true,
  compact = false
}) {
  const initParsed = parseDrugLabel(initialLabel);
  // If the label has trailing suffix text (e.g. "Test Med 10 mg (confirmed)"),
  // keep the whole label in nameInput so nothing is silently dropped.
  const parsed = initParsed.suffix
    ? { name: String(initialLabel || '').trim(), doseValue: '', doseUnit: 'mg', suffix: '' }
    : initParsed;
  let lastRawName = parsed.name || '';
  let userEditedDose = Boolean(parsed.doseValue);

  const root = el('div', { class: `drug-field-stack ${compact ? 'is-compact' : ''}`.trim() });

  const nameInput = el('input', {
    type: 'text',
    id: nameInputId,
    class: 'input',
    maxlength: '160',
    placeholder,
    value: parsed.name,
    autocomplete: 'off',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': `${idPrefix}-listbox`
  });

  const listbox = el('div', {
    id: `${idPrefix}-listbox`,
    class: 'drug-suggestions',
    role: 'listbox',
    hidden: true
  });

  const doseInput = el('input', {
    type: 'text',
    id: `${idPrefix}-dose-value`,
    class: 'input dose-value-input',
    inputmode: 'decimal',
    maxlength: '20',
    placeholder: 'e.g., 15',
    value: parsed.doseValue,
    'aria-label': 'Dose amount',
    autocomplete: 'off'
  });

  const unitSelect = el('select', {
    id: `${idPrefix}-dose-unit`,
    class: 'input select-input dose-unit-select',
    'aria-label': 'Dose unit'
  }, ...DOSE_UNITS.map((u) => {
    const opt = el('option', { value: u.value, text: u.label });
    if (u.value === parsed.doseUnit) opt.selected = true;
    return opt;
  }));

  const quickDosesRow = el('div', { class: 'quick-doses-row', hidden: true });

  function getStructured() {
    const rawName = String(nameInput.value || '').trim();
    const rawDose = String(doseInput.value || '').trim();
    const unit = normalizeDoseUnit(unitSelect.value);
    const reParsed = parseDrugLabel(rawName);
    // If the user typed a complete label including dose directly into nameInput
    // (even if doseInput had an older value), preserve the exact typed label.
    if (reParsed.doseValue) {
      return { name: reParsed.name, doseValue: reParsed.doseValue, doseUnit: reParsed.doseUnit, label: rawName };
    }
    if (!rawDose) {
      return { name: rawName, doseValue: '', doseUnit: unit, label: rawName };
    }
    return { name: rawName, doseValue: rawDose, doseUnit: unit, label: formatDrugLabel(rawName, rawDose, unit) };
  }

  function getValue() {
    return getStructured().label;
  }

  function emitChange() {
    if (typeof onChange === 'function') onChange(getValue(), getStructured());
  }

  function setValue(nextLabel) {
    const raw = parseDrugLabel(nextLabel);
    const p = raw.suffix
      ? { name: String(nextLabel || '').trim(), doseValue: '', doseUnit: 'mg', suffix: '' }
      : raw;
    nameInput.value = p.name;
    doseInput.value = p.doseValue;
    unitSelect.value = normalizeDoseUnit(p.doseUnit);
    lastRawName = p.name;
    userEditedDose = Boolean(p.doseValue);
    closeListbox();
    updateQuickDoses(null);
  }

  function closeListbox() {
    listbox.hidden = true;
    nameInput.setAttribute('aria-expanded', 'false');
    clear(listbox);
  }

  function updateQuickDoses(entry) {
    clear(quickDosesRow);
    const doses = entry?.doses || [];
    if (doses.length < 2) {
      quickDosesRow.hidden = true;
      return;
    }
    quickDosesRow.appendChild(el('span', { class: 'muted-small quick-dose-label', text: 'Common doses:' }));
    for (const d of doses.slice(0, 6)) {
      quickDosesRow.appendChild(el('button', {
        type: 'button',
        class: 'dose-chip',
        text: d.label,
        on: {
          click: () => {
            doseInput.value = d.value;
            unitSelect.value = normalizeDoseUnit(d.unit);
            userEditedDose = true;
            emitChange();
          }
        }
      }));
    }
    quickDosesRow.hidden = false;
  }

  function applySuggestion(entry) {
    nameInput.value = entry.name;
    lastRawName = entry.name;
    if (entry.doses && entry.doses.length >= 1) {
      doseInput.value = entry.doses[0].value;
      unitSelect.value = normalizeDoseUnit(entry.doses[0].unit);
      userEditedDose = true;
    }
    updateQuickDoses(entry);
    closeListbox();
    emitChange();
  }

  let activeIdx = -1;
  let currentMatches = [];

  function renderSuggestions() {
    const catalog = typeof getCatalog === 'function' ? getCatalog() : [];
    const matches = filterDrugSuggestions(catalog, nameInput.value, 8);
    currentMatches = matches;
    activeIdx = -1;
    clear(listbox);
    if (!matches.length) {
      closeListbox();
      return;
    }
    matches.forEach((entry, idx) => {
      const metaParts = [];
      if (entry.source === 'custom') metaParts.push('Custom');
      else if (entry.source === 'user') metaParts.push('My Pills');
      if (entry.doses?.length) {
        const preview = entry.doses.slice(0, 4).map((d) => d.label).join(', ');
        metaParts.push(preview);
      }
      if (entry.drugClass) metaParts.push(entry.drugClass);

      const option = el('button', {
        type: 'button',
        class: 'drug-suggestion-item',
        role: 'option',
        'aria-selected': 'false',
        dataset: { idx: String(idx) },
        on: {
          mousedown: (ev) => {
            // Prevent input blur before selection runs.
            ev.preventDefault();
            applySuggestion(entry);
          }
        }
      },
        el('div', { class: 'drug-suggestion-main' },
          el('strong', { text: entry.name }),
          entry.source === 'custom' ? el('span', { class: 'pill-badge badge-accent', text: 'Custom' }) :
          entry.source === 'user' ? el('span', { class: 'pill-badge badge-success', text: 'Saved' }) : null
        ),
        metaParts.length ? el('span', { class: 'drug-suggestion-meta', text: metaParts.join(' · ') }) : null
      );
      listbox.appendChild(option);
    });
    listbox.hidden = false;
    nameInput.setAttribute('aria-expanded', 'true');
  }

  function highlightActive() {
    const items = listbox.querySelectorAll('.drug-suggestion-item');
    items.forEach((node, i) => {
      const isAct = i === activeIdx;
      node.classList.toggle('is-active', isAct);
      node.setAttribute('aria-selected', String(isAct));
      if (isAct) node.scrollIntoView?.({ block: 'nearest' });
    });
  }

  nameInput.addEventListener('focus', () => renderSuggestions());
  nameInput.addEventListener('input', () => {
    if (!userEditedDose || nameInput.value !== lastRawName) {
      updateQuickDoses(null);
    }
    lastRawName = nameInput.value;
    renderSuggestions();
    emitChange();
  });
  nameInput.addEventListener('keydown', (ev) => {
    if (listbox.hidden || !currentMatches.length) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      activeIdx = (activeIdx + 1) % currentMatches.length;
      highlightActive();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      activeIdx = activeIdx <= 0 ? currentMatches.length - 1 : activeIdx - 1;
      highlightActive();
    } else if (ev.key === 'Enter' && activeIdx >= 0 && currentMatches[activeIdx]) {
      ev.preventDefault();
      applySuggestion(currentMatches[activeIdx]);
    } else if (ev.key === 'Escape') {
      closeListbox();
    }
  });
  nameInput.addEventListener('blur', () => {
    setTimeout(() => closeListbox(), 120);
  });

  doseInput.addEventListener('input', () => {
    doseInput.value = doseInput.value.replace(/[^0-9./]/g, '').slice(0, 20);
    userEditedDose = Boolean(doseInput.value);
    emitChange();
  });
  unitSelect.addEventListener('change', () => {
    emitChange();
  });

  const autocompleteWrap = el('div', { class: 'drug-autocomplete-wrap' }, nameInput, listbox);
  const nameField = el('label', { class: 'field', for: nameInputId },
    el('span', { class: 'field-label', text: nameLabel }),
    autocompleteWrap
  );

  const doseRow = el('div', { class: 'dose-row' },
    el('label', { class: 'field dose-amount-field', for: `${idPrefix}-dose-value` },
      el('span', { class: 'field-label', text: 'Dose size' }),
      doseInput
    ),
    el('label', { class: 'field dose-unit-field', for: `${idPrefix}-dose-unit` },
      el('span', { class: 'field-label', text: 'Unit' }),
      unitSelect
    )
  );

  root.append(nameField, doseRow, quickDosesRow);

  if (showActions && (onSaveCustom || onManageCustom || onScanBarcode)) {
    const actionsRow = el('div', { class: 'drug-actions-row' });
    if (onScanBarcode) {
      actionsRow.appendChild(el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        id: `${idPrefix}-scan-barcode`,
        on: { click: () => onScanBarcode({ getStructured, applyMatch: (m) => {
          nameInput.value = m.name || m.label || '';
          if (m.doseValue) doseInput.value = m.doseValue;
          if (m.doseUnit) unitSelect.value = normalizeDoseUnit(m.doseUnit);
          lastRawName = nameInput.value;
          userEditedDose = Boolean(doseInput.value);
          closeListbox();
          emitChange();
        } }) }
      }, icon('barcode', 14), el('span', { text: 'Scan barcode' })));
    }
    if (onSaveCustom) {
      actionsRow.appendChild(el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        id: `${idPrefix}-save-custom-drug`,
        on: {
          click: () => onSaveCustom(getStructured())
        }
      }, icon('plus', 14), el('span', { text: 'Save custom drug' })));
    }
    if (onManageCustom) {
      actionsRow.appendChild(el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        id: `${idPrefix}-manage-custom-drugs`,
        on: { click: () => onManageCustom() }
      }, el('span', { text: 'Manage custom drugs' })));
    }
    root.appendChild(actionsRow);
  }

  return { root, nameInput, doseInput, unitSelect, getValue, setValue, getStructured, closeListbox };
}
