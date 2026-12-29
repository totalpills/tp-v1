import { el, icon } from '../utils/dom.js';
import { haptic } from '../utils/haptics.js';
import { computeTargetDelta, formatTabletNumber } from '../vision/detections.js';

const TARGET_PRESETS = [15, 30, 60, 90];

export function playExactMatchChime() {
  haptic([20, 35, 25]);
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.05, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    gain.connect(ctx.destination);

    const tone1 = ctx.createOscillator();
    tone1.type = 'sine';
    tone1.frequency.setValueAtTime(587.33, now);
    tone1.connect(gain);
    tone1.start(now);
    tone1.stop(now + 0.12);

    const tone2 = ctx.createOscillator();
    tone2.type = 'sine';
    tone2.frequency.setValueAtTime(880, now + 0.12);
    tone2.connect(gain);
    tone2.start(now + 0.12);
    tone2.stop(now + 0.26);

    setTimeout(() => { try { ctx.close(); } catch (_) { /* ignore */ } }, 400);
  } catch (_) {
    /* audio blocked or unsupported */
  }
}

export function buildTargetCountPanel({ targetCount = null, onTargetChange }) {
  const input = el('input', {
    type: 'number',
    id: 'target-count-input',
    class: 'input target-count-input',
    min: '0.5',
    max: '5000',
    step: '0.5',
    inputmode: 'decimal',
    placeholder: 'Optional (e.g. 30)',
    'aria-label': 'Target tablet count',
    value: targetCount > 0 ? String(targetCount) : '',
    on: {
      input: (ev) => {
        const raw = String(ev.target.value || '').trim();
        if (!raw) {
          onTargetChange?.(null);
          return;
        }
        const num = Number(raw);
        onTargetChange?.(Number.isFinite(num) && num > 0 ? Number(Math.min(5000, num).toFixed(1)) : null);
      }
    }
  });

  const chips = el('div', { class: 'target-presets', role: 'group', 'aria-label': 'Quick target counts' },
    ...TARGET_PRESETS.map((preset) => el('button', {
      type: 'button',
      class: 'target-chip',
      dataset: { targetPreset: String(preset) },
      text: String(preset),
      on: {
        click: () => {
          input.value = String(preset);
          onTargetChange?.(preset);
        }
      }
    })),
    el('button', {
      type: 'button',
      class: 'target-chip target-chip-clear',
      id: 'target-clear-btn',
      text: 'Clear',
      on: {
        click: () => {
          input.value = '';
          onTargetChange?.(null);
        }
      }
    })
  );

  const deltaBadge = el('span', {
    class: 'delta-badge',
    id: 'target-delta-badge',
    role: 'status',
    'aria-live': 'polite',
    hidden: true
  });

  const targetPreview = el('span', {
    class: 'details-value-preview',
    id: 'target-preview',
    text: targetCount > 0 ? `Target ${formatTabletNumber(targetCount)}` : 'Off'
  });

  const panel = el('details', { class: 'panel details-panel target-panel', id: 'target-count-panel' },
    el('summary', { class: 'details-summary target-panel-head' },
      el('div', { class: 'target-title-row' },
        icon('target', 16),
        el('span', { class: 'panel-title', text: 'Target count' })
      ),
      el('span', { class: 'details-summary-right' },
        deltaBadge,
        targetPreview
      )
    ),
    el('div', { class: 'panel-body details-body target-panel-body' },
      el('div', { class: 'target-input-row' }, input, chips)
    )
  );

  return { panel, input, deltaBadge };
}

export function updateTargetCountDom({ panel, currentTotal, targetCount, prevExact = false, onExactReached }) {
  if (!panel) return false;
  const deltaBadge = panel.querySelector('#target-delta-badge');
  const input = panel.querySelector('#target-count-input');
  const clearBtn = panel.querySelector('#target-clear-btn');
  const preview = panel.querySelector('#target-preview');
  const normalizedTarget = Number(targetCount) > 0 ? Number(Number(targetCount).toFixed(1)) : null;
  if (preview) {
    preview.textContent = normalizedTarget ? `Target ${formatTabletNumber(normalizedTarget)}` : 'Off';
  }

  if (input && document.activeElement !== input) {
    const nextVal = normalizedTarget ? formatTabletNumber(normalizedTarget) : '';
    if (input.value !== nextVal) input.value = nextVal;
  }
  if (clearBtn) clearBtn.hidden = !normalizedTarget;

  for (const btn of panel.querySelectorAll('.target-chip[data-target-preset]')) {
    const active = Boolean(normalizedTarget && Number(btn.dataset.targetPreset) === normalizedTarget);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  const info = computeTargetDelta(currentTotal, normalizedTarget);
  if (!deltaBadge) return Boolean(info && info.status === 'exact');
  if (!info) {
    deltaBadge.hidden = true;
    deltaBadge.textContent = '';
    deltaBadge.className = 'delta-badge';
    return false;
  }

  deltaBadge.hidden = false;
  deltaBadge.textContent = info.label;
  deltaBadge.className = `delta-badge delta-${info.status}`;

  const isExact = info.status === 'exact';
  if (isExact && !prevExact) {
    playExactMatchChime();
    onExactReached?.(info);
  }
  return isExact;
}

export function buildUncertainReviewBar({
  uncertain = [], outliers = [], currentId = null, onFocus, onConfirm, onRemove, onConfirmAll
}) {
  const byId = new Map();
  for (const det of outliers || []) {
    if (!det || !det.id) continue;
    byId.set(det.id, { det, isOutlier: true, isUncertain: false });
  }
  for (const det of uncertain || []) {
    if (!det || !det.id) continue;
    const existing = byId.get(det.id);
    if (existing) existing.isUncertain = true;
    else byId.set(det.id, { det, isOutlier: false, isUncertain: true });
  }

  const queue = [...byId.values()];
  if (!queue.length) return null;

  const activeItem = queue.find((item) => item.det.id === currentId) || queue[0];
  const active = activeItem.det;
  const pct = Math.round((Number(active.score) || 0) * 100);
  const outlierCount = queue.filter((item) => item.isOutlier).length;
  const uncertainCount = queue.filter((item) => item.isUncertain).length;

  let heading = 'Review uncertain detections. ';
  if (outlierCount > 0 && uncertainCount > 0) {
    heading = 'Review flagged pills. ';
  } else if (outlierCount > 0) {
    heading = outlierCount === 1 ? 'Review possible mismatch. ' : 'Review possible mismatches. ';
  }

  let activeTag = `#${active.number} · ${pct}%`;
  if (activeItem.isOutlier && activeItem.isUncertain) {
    activeTag = `#${active.number} · mismatch · ${pct}%`;
  } else if (activeItem.isOutlier) {
    activeTag = `#${active.number} · size/color outlier`;
  }

  let countText = '';
  if (queue.length === 1) {
    if (outlierCount > 0 && uncertainCount > 0) {
      countText = `1 flagged (${activeTag})`;
    } else if (outlierCount > 0) {
      countText = `1 possible mismatch (${activeTag})`;
    } else {
      countText = `1 uncertain detection (${activeTag})`;
    }
  } else {
    const parts = [];
    if (outlierCount > 0) parts.push(`${outlierCount} mismatch${outlierCount === 1 ? '' : 'es'}`);
    if (uncertainCount > 0) parts.push(`${uncertainCount} uncertain`);
    countText = `${parts.join(' · ')} – reviewing ${activeTag}`;
  }

  return el('div', { class: 'banner banner-warning uncertain-review-bar', id: 'uncertain-review-bar', role: 'status' },
    icon('warn', 18),
    el('div', { class: 'banner-copy' },
      el('strong', { text: heading }),
      el('span', { text: countText })
    ),
    el('div', { class: 'banner-actions uncertain-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-uncertain-focus', text: 'Focus', on: { click: () => onFocus?.(active) } }),
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', id: 'btn-uncertain-confirm', text: 'Confirm', on: { click: () => onConfirm?.(active) } }),
      el('button', { type: 'button', class: 'btn btn-secondary btn-sm', id: 'btn-uncertain-remove', text: 'Remove', on: { click: () => onRemove?.(active) } }),
      queue.length > 1
        ? el('button', { type: 'button', class: 'btn btn-ghost btn-sm', id: 'btn-uncertain-confirm-all', text: 'Confirm all', on: { click: () => onConfirmAll?.() } })
        : null
    )
  );
}
