import { el, clear, icon, iconButton } from '../utils/dom.js';

export function toast(message, type = 'info', duration = 3600) {
  const region = document.getElementById('toast-region');
  if (!region) return null;
  const node = el('div', { class: `toast toast-${type}`, role: 'status' },
    el('span', { class: 'toast-message', text: message }),
    iconButton('x', 'Dismiss', () => node.remove(), { size: 16, class: 'toast-close' })
  );
  region.appendChild(node);
  requestAnimationFrame(() => node.classList.add('show'));
  const timer = setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => node.remove(), 220);
  }, duration);
  node.addEventListener('click', (e) => {
    if (e.target.closest('.toast-close')) clearTimeout(timer);
  });
  return node;
}

let activeModal = null;

/** Generic accessible modal. Returns a promise resolved by an action value or null. */
export function showModal({ title, body, actions = [], dismissible = true, size = 'md', onOpen = null, className = '' }) {
  return new Promise((resolve) => {
    if (activeModal) activeModal.close(null);
    const previousFocus = document.activeElement;
    const backdrop = el('div', { class: 'modal-backdrop', role: 'presentation' });
    const titleId = `modal-title-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const close = (value) => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      if (activeModal && activeModal.backdrop === backdrop) activeModal = null;
      try { previousFocus?.focus?.(); } catch (_) { /* ignore */ }
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && dismissible) { e.preventDefault(); close(null); }
      if (e.key === 'Tab') {
        const focusable = [...modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
          .filter((n) => !n.disabled && n.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    const header = el('div', { class: 'modal-header' },
      el('h2', { class: 'modal-title', id: titleId, text: title }),
      dismissible ? iconButton('x', 'Close', () => close(null), { size: 18 }) : null
    );
    const bodyEl = el('div', { class: 'modal-body' });
    if (body instanceof Node) bodyEl.appendChild(body);
    else if (body !== undefined && body !== null) bodyEl.appendChild(el('p', { class: 'modal-text', text: String(body) }));
    const footer = actions.length ? el('div', { class: 'modal-footer' },
      ...actions.map((action) => el('button', {
        type: 'button',
        class: `btn ${action.class || 'btn-secondary'}`,
        text: action.label,
        disabled: action.disabled || false,
        on: {
          click: async (e) => {
            if (action.submit) {
              const form = modal.querySelector('form');
              if (form && !form.reportValidity()) return;
              if (typeof action.onClick === 'function') {
                const result = await action.onClick({ close, modal, event: e });
                if (result === false) return;
                close(result === undefined ? action.value : result);
              } else {
                close(action.value);
              }
            } else {
              close(action.value);
            }
          }
        }
      }))
    ) : null;
    const modal = el('div', {
      class: `modal modal-${size} ${className}`.trim(), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId
    }, header, bodyEl, footer);
    backdrop.appendChild(modal);
    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop && dismissible) close(null);
    });
    document.body.appendChild(backdrop);
    document.addEventListener('keydown', onKey);
    activeModal = { backdrop, close, modal };
    if (typeof onOpen === 'function') onOpen({ modal, close });
    requestAnimationFrame(() => {
      const target = modal.querySelector('[data-autofocus], input:not([type=hidden]), textarea, select, button.btn-primary, button.btn-danger, button');
      try { target?.focus?.(); } catch (_) { /* ignore */ }
    });
  });
}

export function confirmDialog({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
  return showModal({
    title,
    size: 'sm',
    body: el('p', { class: 'modal-text', text: message }),
    actions: [
      { label: cancelLabel, value: false, class: 'btn-secondary' },
      { label: confirmLabel, value: true, class: danger ? 'btn-danger' : 'btn-primary', submit: true, onClick: () => true }
    ]
  }).then((v) => v === true);
}

export function promptTextDialog({ title, label, initial = '', placeholder = '', maxLength = 200, multiline = false, confirmLabel = 'Save', description = '' }) {
  return new Promise((resolve) => {
    const inputId = `prompt-${Date.now()}`;
    const field = multiline
      ? el('textarea', { id: inputId, class: 'input', rows: 4, maxlength: maxLength, placeholder, value: initial })
      : el('input', { id: inputId, class: 'input', type: 'text', maxlength: maxLength, placeholder, value: initial, autocomplete: 'off' });
    const body = el('form', { class: 'form-stack', on: { submit: (e) => e.preventDefault() } },
      description ? el('p', { class: 'modal-text', text: description }) : null,
      el('label', { class: 'field', for: inputId }, el('span', { class: 'field-label', text: label }), field)
    );
    showModal({
      title, body, size: 'sm',
      actions: [
        { label: 'Cancel', value: null, class: 'btn-secondary' },
        { label: confirmLabel, value: '__submit__', class: 'btn-primary', submit: true, onClick: () => ({ value: field.value }) }
      ]
    }).then((res) => resolve(res && typeof res === 'object' ? res.value : null));
  });
}

export function closeActiveModal() {
  if (activeModal) activeModal.close(null);
}

export function modalIsOpen() {
  return Boolean(activeModal);
}
