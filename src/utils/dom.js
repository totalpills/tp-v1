const SVG_NS = 'http://www.w3.org/2000/svg';
const BLOCKED_PROPS = new Set(['innerhtml', 'outerhtml', 'srcdoc']);
const URL_PROPS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
const UNSAFE_URL_RE = /^(?:javascript|vbscript):/i;

function applyProps(node, props, isSvg = false) {
  if (!props) return;
  for (const [key, value] of Object.entries(props)) {
    const lowerKey = key.toLowerCase();
    if (BLOCKED_PROPS.has(lowerKey) || (lowerKey.startsWith('on') && key !== 'on')) {
      throw new TypeError(`Unsafe DOM property "${key}" is not allowed.`);
    }
    if (value === undefined || value === null || value === false) continue;
    if (URL_PROPS.has(lowerKey)) {
      const cleaned = String(value).replace(/[\u0000-\u0020]+/g, '');
      if (UNSAFE_URL_RE.test(cleaned)) {
        throw new TypeError(`Unsafe URL scheme in "${key}" is not allowed.`);
      }
    }
    if (key === 'class') {
      if (isSvg) node.setAttribute('class', value);
      else node.className = value;
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (key === 'style' && typeof value === 'object') {
      for (const [sk, sv] of Object.entries(value)) {
        if (sv !== undefined && sv !== null) node.style.setProperty(sk, String(sv));
      }
    } else if (key === 'on' && typeof value === 'object') {
      for (const [evt, handler] of Object.entries(value)) {
        if (typeof handler === 'function') node.addEventListener(evt, handler);
      }
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'value' && !isSvg && 'value' in node) {
      node.value = value;
    } else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden' || key === 'multiple' || key === 'required') {
      node[key] = Boolean(value);
      if (value) node.setAttribute(key, '');
    } else if (key === 'ref' && typeof value === 'function') {
      value(node);
    } else if (key.startsWith('aria-') || key.startsWith('data-') || isSvg) {
      node.setAttribute(key, value === true ? '' : String(value));
    } else if (key in node) {
      try { node[key] = value; } catch (_) { node.setAttribute(key, String(value)); }
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === true) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** Create an HTML element using only safe DOM APIs (no innerHTML). */
export function el(tag, props = null, ...children) {
  const node = document.createElement(tag);
  applyProps(node, props, false);
  appendChildren(node, children);
  return node;
}

export function svgEl(tag, props = null, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  applyProps(node, props, true);
  appendChildren(node, children);
  return node;
}

export function $(selector, root = document) {
  return root.querySelector(selector);
}

export function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function mount(node, ...children) {
  clear(node);
  appendChildren(node, children);
  return node;
}

export function setText(node, text) {
  if (node) node.textContent = text == null ? '' : String(text);
}

export function announce(text, root = document) {
  const region = root.getElementById ? root.getElementById('sr-status') : document.getElementById('sr-status');
  if (!region) return;
  region.textContent = '';
  requestAnimationFrame(() => { region.textContent = text; });
}

const ICONS = {
  camera: ['M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z', 'M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
  cameraAdd: ['M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z', 'M12 17v-6', 'M9 14h6'],
  save: ['M5 3h11l4 4v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z', 'M8 3v5h8V3', 'M8 21v-7h8v7'],
  scan: ['M4 8V5a1 1 0 0 1 1-1h3', 'M16 4h3a1 1 0 0 1 1 1v3', 'M20 16v3a1 1 0 0 1-1 1h-3', 'M8 20H5a1 1 0 0 1-1-1v-3', 'M4 12h16'],
  history: ['M3 12a9 9 0 1 0 3-6.7', 'M3 4v5h5', 'M12 7v5l3 2'],
  stats: ['M4 20V10', 'M10 20V4', 'M16 20v-7', 'M22 20H2'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.3a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.7 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.7 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.7h.08A1.7 1.7 0 0 0 10.1 3.14V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.3 9v.08a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15Z'],
  image: ['M3 5h18v14H3Z', 'M3 16l5-5 4 4 3-3 6 6', 'M8.5 9.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  eyeOff: ['M3 3l18 18', 'M10.6 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.8', 'M6.5 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7c1.5 0 2.9-.4 4.1-1', 'M9.9 9.9a3 3 0 0 0 4.2 4.2'],
  hash: ['M5 9h14', 'M5 15h14', 'M10 3 8 21', 'M16 3l-2 18'],
  dot: ['M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z'],
  trash: ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 15H6L5 6', 'M10 11v6', 'M14 11v6'],
  download: ['M12 3v12', 'M7 10l5 5 5-5', 'M4 21h16'],
  upload: ['M12 21V9', 'M7 14l5-5 5 5', 'M4 3h16'],
  lock: ['M6 11h12v10H6Z', 'M8 11V7a4 4 0 0 1 8 0v4'],
  shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z', 'M9 12l2 2 4-4'],
  unlock: ['M6 11h12v10H6Z', 'M8 11V7a4 4 0 0 1 7.5-2'],
  check: ['M4 12l5 5L20 6'],
  x: ['M5 5l14 14', 'M19 5 5 19'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  zoomIn: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z', 'M21 21l-5-5', 'M8 11h6', 'M11 8v6'],
  zoomOut: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z', 'M21 21l-5-5', 'M8 11h6'],
  info: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 16v-5', 'M12 8h.01'],
  warn: ['M12 3 2 21h20L12 3Z', 'M12 10v5', 'M12 18h.01'],
  sparkles: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z', 'M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z'],
  wifiOff: ['M3 3l18 18', 'M8.5 16.5a5 5 0 0 1 5.8-1', 'M5 12.5a10 10 0 0 1 3-2.1', 'M2 9a15 15 0 0 1 4.4-2.7', 'M10.7 5.1A15 15 0 0 1 22 9', 'M16.4 10.5a10 10 0 0 1 2.6 2', 'M12 20h.01'],
  cloudCheck: ['M6.5 18a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6-1.4A4.5 4.5 0 0 1 17.5 18', 'M9 14.5l2.2 2.2L15.5 12'],
  refresh: ['M20 11a8 8 0 0 0-14.8-3', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.8 3', 'M20 20v-4h-4'],
  edit: ['M4 20h4L19 9l-4-4L4 16v4Z', 'M13.5 6.5l4 4'],
  pill: ['M8.5 15.5l7-7', 'M6 18l12-12a3.5 3.5 0 0 0-5-5L1 13a3.5 3.5 0 0 0 5 5Z'],
  batch: ['M4 7h16v12H4Z', 'M7 4h10', 'M9 12h6', 'M12 9v6'],
  sun: ['M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z', 'M12 1v2', 'M12 21v2', 'M4.2 4.2l1.4 1.4', 'M18.4 18.4l1.4 1.4', 'M1 12h2', 'M21 12h2', 'M4.2 19.8l1.4-1.4', 'M18.4 5.6l1.4-1.4'],
  moon: ['M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z'],
  chevronLeft: ['M15 18l-6-6 6-6'],
  chevronRight: ['M9 18l6-6-6-6'],
  arrowLeft: ['M19 12H5', 'M11 18l-6-6 6-6'],
  shutter: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z'],
  target: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3'],
  crop: ['M6 2v14a2 2 0 0 0 2 2h14', 'M18 22V8a2 2 0 0 0-2-2H2'],
  half: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 3v18'],
  barcode: ['M4 5v14', 'M8 5v14', 'M12 5v14', 'M15 5v14', 'M19 5v14'],
  fileText: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h6'],
  share: ['M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7', 'M16 6l-4-4-4 4', 'M12 2v13'],
  clipboard: ['M9 4h6v3H9z', 'M9 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3', 'M9 12l2 2 4-4'],
  undo: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11']
};

/** Build a stroke icon as an SVG node (trusted static path data only). */
export function icon(name, size = 20, className = '') {
  const paths = ICONS[name] || ICONS.info;
  const svg = svgEl('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.8,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
    class: `icon ${className}`.trim()
  });
  for (const d of paths) svg.appendChild(svgEl('path', { d }));
  return svg;
}

export function iconButton(name, label, onClick, opts = {}) {
  const btn = el('button', {
    type: 'button',
    class: `icon-btn ${opts.class || ''}`.trim(),
    'aria-label': label,
    title: opts.title || label,
    disabled: opts.disabled || false,
    on: { click: onClick }
  }, icon(name, opts.size || 20));
  if (opts.pressed !== undefined) btn.setAttribute('aria-pressed', String(Boolean(opts.pressed)));
  return btn;
}

/** Update a switch slider button's visual and ARIA state consistently. */
export function syncSwitchControl(btn, checked, nextLabel = null) {
  if (!btn) return;
  const on = Boolean(checked);
  btn.classList.toggle('is-on', on);
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-checked', String(on));
  btn.setAttribute('aria-pressed', String(on));
  if (nextLabel !== null) {
    const lbl = btn.querySelector('.switch-label');
    if (lbl) lbl.textContent = String(nextLabel);
  }
}

/** Build a reusable accessible colored toggle switch slider button. */
export function createSwitchControl({
  id = '', label = '', checked = false, onChange = null,
  className = '', title = '', iconName = null, ariaLabel = ''
} = {}) {
  const on = Boolean(checked);
  const children = [];
  if (iconName) children.push(icon(iconName, 15, 'switch-icon'));
  if (label) children.push(el('span', { class: 'switch-label', text: label }));
  children.push(
    el('span', { class: 'switch-track', 'aria-hidden': 'true' },
      el('span', { class: 'switch-thumb' })
    )
  );
  const btn = el('button', {
    type: 'button',
    role: 'switch',
    id: id || undefined,
    class: `switch-control ${on ? 'is-on active' : ''} ${className}`.trim(),
    'aria-checked': String(on),
    'aria-pressed': String(on),
    'aria-label': ariaLabel || undefined,
    title: title || undefined,
    on: {
      click: (ev) => {
        const next = btn.getAttribute('aria-checked') !== 'true';
        if (onChange) onChange(next, btn, ev);
        else syncSwitchControl(btn, next);
      }
    }
  }, ...children);
  return btn;
}

let helpTipListenersInstalled = false;

function closeAllHelpTooltips(except = null) {
  if (typeof document === 'undefined') return;
  for (const openWrap of document.querySelectorAll('.help-tip-wrap.is-open')) {
    if (openWrap === except) continue;
    openWrap.classList.remove('is-open');
    openWrap.querySelector('.help-tip-btn')?.setAttribute('aria-expanded', 'false');
  }
}

function installHelpTipListeners() {
  if (helpTipListenersInstalled || typeof document === 'undefined') return;
  helpTipListenersInstalled = true;
  document.addEventListener('click', (ev) => {
    const target = ev.target;
    if (target instanceof Element && target.closest('.help-tip-wrap')) return;
    closeAllHelpTooltips();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeAllHelpTooltips();
  });
}

/** Build a compact ? help tooltip button with hover/focus and tap-to-toggle popover. */
export function createHelpTooltip(text, label = 'More information') {
  installHelpTipListeners();
  const popover = el('span', { class: 'help-tip-popover', role: 'tooltip', text: String(text || '') });
  const btn = el('button', {
    type: 'button',
    class: 'help-tip-btn',
    'aria-label': label,
    'aria-expanded': 'false',
    text: '?',
    on: {
      click: (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const wrap = btn.closest('.help-tip-wrap');
        if (!wrap) return;
        const willOpen = !wrap.classList.contains('is-open');
        closeAllHelpTooltips(wrap);
        wrap.classList.toggle('is-open', willOpen);
        btn.setAttribute('aria-expanded', String(willOpen));
        if (willOpen) {
          const rect = btn.getBoundingClientRect();
          wrap.classList.toggle('align-right', rect.left > window.innerWidth * 0.52);
          wrap.classList.toggle('open-below', rect.top < 150);
        }
      },
      mouseenter: () => {
        const wrap = btn.closest('.help-tip-wrap');
        if (!wrap) return;
        const rect = btn.getBoundingClientRect();
        wrap.classList.toggle('align-right', rect.left > window.innerWidth * 0.52);
        wrap.classList.toggle('open-below', rect.top < 150);
      }
    }
  });
  return el('span', { class: 'help-tip-wrap' }, btn, popover);
}
