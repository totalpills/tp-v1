import { clamp, roundRectPath } from '../utils/format.js';
import { el, icon } from '../utils/dom.js';
import {
  CONFIDENCE_DEFAULT, median, detectionWidth, detectionHeight,
  normalizeRoiRect, isHalfDetection, isUncertainDetection, hitTest
} from '../vision/detections.js';
import { releaseCanvas } from '../vision/canvas-helper.js';

export const OVERLAY_PALETTES = {
  default: null,
  colorblind: {
    ai: '#0072B2',
    manual: '#E69F00',
    selected: '#56B4E9',
    outlier: '#D55E00',
    half: '#CC79A7',
    uncertain: '#F0E442',
    roi: '#56B4E9',
    numberBg: 'rgba(15,17,23,0.92)',
    numberText: '#ffffff',
    fillAi: 'rgba(0,114,178,0.16)',
    fillManual: 'rgba(230,159,0,0.18)',
    fillSelected: 'rgba(86,180,233,0.24)',
    fillHalf: 'rgba(204,121,167,0.20)'
  },
  'high-contrast': {
    ai: '#00FF66',
    manual: '#FFE600',
    selected: '#00E5FF',
    outlier: '#FF2A85',
    half: '#D580FF',
    uncertain: '#FF9900',
    roi: '#00E5FF',
    numberBg: 'rgba(0,0,0,0.96)',
    numberText: '#ffffff',
    fillAi: 'rgba(0,255,102,0.18)',
    fillManual: 'rgba(255,230,0,0.20)',
    fillSelected: 'rgba(0,229,255,0.26)',
    fillHalf: 'rgba(213,128,255,0.22)'
  }
};

export const MARKER_SIZE_SCALES = {
  sm: 0.78,
  md: 1.0,
  lg: 1.32
};

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function normalizeHexColor(color) {
  const s = String(color || '').trim();
  return HEX_COLOR_RE.test(s) ? s.toLowerCase() : '';
}

function hexToRgba(hex, alpha = 0.16) {
  const clean = normalizeHexColor(hex);
  if (!clean) return '';
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

export function readOverlayColors(palette = 'default', dotColor = '') {
  let colors;
  if (palette && OVERLAY_PALETTES[palette]) {
    colors = { ...OVERLAY_PALETTES[palette] };
  } else {
    let css = null;
    try { css = getComputedStyle(document.documentElement); } catch (_) { /* tests */ }
    const get = (name, fallback) => (css ? css.getPropertyValue(name).trim() || fallback : fallback);
    colors = {
      ai: get('--overlay-ai', '#22c55e'),
      manual: get('--overlay-manual', '#f59e0b'),
      selected: get('--overlay-selected', '#3b82f6'),
      outlier: get('--overlay-outlier', '#fb7185'),
      half: '#a855f7',
      uncertain: '#f59e0b',
      roi: '#38bdf8',
      numberBg: get('--overlay-number-bg', 'rgba(15,17,23,0.9)'),
      numberText: get('--overlay-number-text', '#ffffff'),
      fillAi: get('--overlay-fill-ai', 'rgba(34,197,94,0.12)'),
      fillManual: get('--overlay-fill-manual', 'rgba(245,158,11,0.14)'),
      fillSelected: get('--overlay-fill-selected', 'rgba(59,130,246,0.22)'),
      fillHalf: 'rgba(168,85,247,0.18)'
    };
  }
  const customHex = normalizeHexColor(dotColor);
  if (customHex) {
    colors.ai = customHex;
    colors.fillAi = hexToRgba(customHex, 0.16);
  }
  return colors;
}

function drawRoiMask(ctx, roi, width, height, s, colors) {
  if (!roi) return;
  const rx1 = clamp(Math.min(roi.x1, roi.x2), 0, width);
  const ry1 = clamp(Math.min(roi.y1, roi.y2), 0, height);
  const rx2 = clamp(Math.max(roi.x1, roi.x2), 0, width);
  const ry2 = clamp(Math.max(roi.y1, roi.y2), 0, height);
  const rw = Math.max(0, rx2 - rx1);
  const rh = Math.max(0, ry2 - ry1);
  if (rw < 4 || rh < 4) return;

  ctx.save();
  ctx.fillStyle = 'rgba(8, 10, 15, 0.50)';
  // Top strip
  if (ry1 > 0) ctx.fillRect(0, 0, width, ry1);
  // Bottom strip
  if (ry2 < height) ctx.fillRect(0, ry2, width, height - ry2);
  // Left & right strips
  if (rx1 > 0) ctx.fillRect(0, ry1, rx1, rh);
  if (rx2 < width) ctx.fillRect(rx2, ry1, width - rx2, rh);

  const lineW = clamp(2.2, 1.5, 4) / s;
  ctx.strokeStyle = colors.roi;
  ctx.lineWidth = lineW;
  ctx.setLineDash([lineW * 4, lineW * 2.5]);
  ctx.strokeRect(rx1, ry1, rw, rh);
  ctx.setLineDash([]);

  // Corner handles for visual clarity
  const tick = Math.min(22 / s, rw * 0.25, rh * 0.25);
  ctx.lineWidth = lineW * 1.65;
  ctx.beginPath();
  ctx.moveTo(rx1, ry1 + tick); ctx.lineTo(rx1, ry1); ctx.lineTo(rx1 + tick, ry1);
  ctx.moveTo(rx2 - tick, ry1); ctx.lineTo(rx2, ry1); ctx.lineTo(rx2, ry1 + tick);
  ctx.moveTo(rx1, ry2 - tick); ctx.lineTo(rx1, ry2); ctx.lineTo(rx1 + tick, ry2);
  ctx.moveTo(rx2 - tick, ry2); ctx.lineTo(rx2, ry2); ctx.lineTo(rx2, ry2 - tick);
  ctx.stroke();
  ctx.restore();
}

/**
 * Draw the numbered overlay (plus optional ROI counting zone, half-tablet violet
 * indicators, and dashed amber uncertain-detection halos) in native image coordinates.
 */
export function drawOverlayToContext(ctx, opts = {}) {
  const {
    width, height, detections = [], excludedDetections = [], showNumbers = true, opacity = 1,
    selectedId = null, reviewId = null, threshold = CONFIDENCE_DEFAULT,
    roi = null, viewScale = 1, clear = true, markerStyle = 'boxes',
    markerPalette = 'default', markerSize = 'md', dotSizeScale = 1, dotColor = ''
  } = opts;
  if (clear) ctx.clearRect(0, 0, width, height);
  if (opacity <= 0) return;
  if (!detections.length && !excludedDetections.length && !roi) return;

  const colors = readOverlayColors(markerPalette, dotColor);
  const s = Math.max(0.0001, viewScale || 1);
  const clampedOpacity = clamp(opacity, 0, 1);
  const dotsOnly = markerStyle === 'dots';
  const sizeScale = MARKER_SIZE_SCALES[markerSize] || 1.0;
  const dotScale = clamp(Number(dotSizeScale) || 1, 0.5, 2.0);

  if (roi) {
    drawRoiMask(ctx, roi, width, height, s, colors);
  }
  if (!detections.length && !excludedDetections.length) return;

  const allForScale = detections.length ? detections : excludedDetections;
  const mins = allForScale.map((d) => Math.min(detectionWidth(d), detectionHeight(d))).filter((v) => v > 0);
  const medMin = median(mins) || 40;
  const screenFont = clamp(medMin * s * 0.32 * sizeScale, 9, 26);
  const fontSize = screenFont / s;
  const badgeRadius = Math.min(fontSize * 0.72, medMin * 0.52);
  const baseLine = clamp(medMin * s * 0.045 * Math.sqrt(sizeScale), 1.4, 4.8) / s;
  const dotRadius = Math.min(clamp(medMin * s * 0.14 * sizeScale * dotScale, 2.8, 28) / s, medMin * 0.48);

  ctx.save();
  ctx.globalAlpha = clampedOpacity;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  if (excludedDetections.length) {
    for (const d of excludedDetections) {
      const cx = (d.x1 + d.x2) / 2;
      const cy = (d.y1 + d.y2) / 2;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, dotRadius, 0, Math.PI * 2);
      ctx.fillStyle = '#090b10';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.lineWidth = Math.max(baseLine * 0.75, 1.2 / s);
      ctx.stroke();
      ctx.restore();
    }
  }

  if (!dotsOnly) {
    for (const d of detections) {
      const selected = Boolean(selectedId && d.id === selectedId);
      const isReview = Boolean(reviewId && d.id === reviewId);
      const half = isHalfDetection(d);
      const uncertain = isUncertainDetection(d, threshold);
      const outlier = Boolean(d.outlier);
      const w = detectionWidth(d);
      const h = detectionHeight(d);
      const stroke = selected
        ? colors.selected
        : half
          ? colors.half
          : outlier
            ? colors.outlier
            : d.manual
              ? colors.manual
              : colors.ai;
      const fill = selected
        ? colors.fillSelected
        : half
          ? colors.fillHalf
          : d.manual
            ? colors.fillManual
            : colors.fillAi;

      if ((uncertain || isReview) && !selected) {
        ctx.save();
        const pad = baseLine * 2.2;
        roundRectPath(ctx, d.x1 - pad, d.y1 - pad, w + pad * 2, h + pad * 2, Math.min(w, h) * 0.22);
        ctx.strokeStyle = colors.uncertain;
        ctx.lineWidth = isReview ? baseLine * 1.45 : baseLine * 0.95;
        ctx.setLineDash([baseLine * 3, baseLine * 2.2]);
        if (isReview) {
          ctx.shadowColor = colors.uncertain;
          ctx.shadowBlur = baseLine * 5;
        }
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      if (selected) {
        ctx.shadowColor = colors.selected;
        ctx.shadowBlur = baseLine * 5;
      }
      roundRectPath(ctx, d.x1, d.y1, w, h, Math.min(w, h) * 0.16);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = selected ? baseLine * 1.35 : baseLine;
      if ((outlier || half) && !selected) ctx.setLineDash([baseLine * 3.4, baseLine * 2.6]);
      ctx.stroke();
      ctx.restore();
    }
  } else if (!showNumbers) {
    for (const d of detections) {
      const selected = Boolean(selectedId && d.id === selectedId);
      const isReview = Boolean(reviewId && d.id === reviewId);
      const half = isHalfDetection(d);
      const uncertain = isUncertainDetection(d, threshold);
      const outlier = Boolean(d.outlier);
      const cx = (d.x1 + d.x2) / 2;
      const cy = (d.y1 + d.y2) / 2;
      const stroke = selected
        ? colors.selected
        : half
          ? colors.half
          : outlier
            ? colors.outlier
            : d.manual
              ? colors.manual
              : colors.ai;
      const r = selected ? dotRadius * 1.3 : dotRadius;

      if ((uncertain || isReview) && !selected) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, r + baseLine * 2.1, 0, Math.PI * 2);
        ctx.strokeStyle = colors.uncertain;
        ctx.lineWidth = isReview ? baseLine * 1.35 : baseLine * 0.9;
        ctx.setLineDash([baseLine * 2.6, baseLine * 2]);
        if (isReview) {
          ctx.shadowColor = colors.uncertain;
          ctx.shadowBlur = baseLine * 5;
        }
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      if (selected) {
        ctx.shadowColor = colors.selected;
        ctx.shadowBlur = baseLine * 5;
      }
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = stroke;
      ctx.fill();
      ctx.strokeStyle = colors.numberBg;
      ctx.lineWidth = Math.max(baseLine * 0.9, 1.4 / s);
      ctx.stroke();
      ctx.restore();
    }
  }

  if (showNumbers) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif`;
    for (const d of detections) {
      const selected = Boolean(selectedId && d.id === selectedId);
      const isReview = Boolean(reviewId && d.id === reviewId);
      const half = isHalfDetection(d);
      const uncertain = isUncertainDetection(d, threshold);
      const outlier = Boolean(d.outlier);
      const stroke = selected ? colors.selected : half ? colors.half : outlier ? colors.outlier : d.manual ? colors.manual : colors.ai;
      const cx = (d.x1 + d.x2) / 2;
      const cy = (d.y1 + d.y2) / 2;
      const label = half ? `${d.number ?? ''}½` : String(d.number ?? '');
      const radius = half ? badgeRadius * 1.18 : badgeRadius;

      if (dotsOnly && (uncertain || isReview) && !selected) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius + baseLine * 2, 0, Math.PI * 2);
        ctx.strokeStyle = colors.uncertain;
        ctx.lineWidth = isReview ? baseLine * 1.35 : baseLine * 0.9;
        ctx.setLineDash([baseLine * 2.6, baseLine * 2]);
        if (isReview) {
          ctx.shadowColor = colors.uncertain;
          ctx.shadowBlur = baseLine * 5;
        }
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      if (dotsOnly && selected) {
        ctx.shadowColor = colors.selected;
        ctx.shadowBlur = baseLine * 5;
      }
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = colors.numberBg;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = selected && dotsOnly ? baseLine * 1.25 : baseLine * 0.85;
      ctx.stroke();
      ctx.fillStyle = colors.numberText;
      ctx.fillText(label, cx, cy + fontSize * 0.04);
      ctx.restore();
    }
  }
  ctx.restore();
}

const LOUPE_SIZE = 120;
const LOUPE_ZOOM = 2.4;

/**
 * Dual-canvas photo viewer: `photoCanvas` holds the untouched native pixels,
 * `overlayCanvas` shares its pixel dimensions and draws boxes/numbers/ROI. Both
 * share a CSS transform stage for pinch/wheel zoom, drag pan, ROI drag-to-draw,
 * and an offset touch magnifying loupe for thumb-free mobile editing.
 */
export class DualCanvasViewer {
  constructor({ container, onTap = null, onZoomChange = null, onRoiChange = null, onMoveDetection = null, showZoomControls = true } = {}) {
    if (!container) throw new Error('DualCanvasViewer requires a container element');
    this.container = container;
    this.onTap = onTap;
    this.onZoomChange = onZoomChange;
    this.onRoiChange = onRoiChange;
    this.onMoveDetection = onMoveDetection;
    this.hasImage = false;
    this.imageWidth = 0;
    this.imageHeight = 0;
    this.view = { scale: 1, fitScale: 1, tx: 0, ty: 0, zoom: 1 };
    this.options = {
      detections: [],
      excludedDetections: [],
      showOverlay: true,
      showNumbers: false,
      markerStyle: 'dots',
      markerPalette: 'default',
      markerSize: 'md',
      dotSizeScale: 1,
      dotColor: '',
      opacity: 1,
      selectedId: null,
      reviewId: null,
      threshold: CONFIDENCE_DEFAULT,
      roi: null,
      mode: 'adjust'
    };
    this.pointers = new Map();
    this.gestureHadMulti = false;
    this._draftRoi = null;
    this._roiStart = null;
    this._dragDet = null;
    this.stage = el('div', { class: 'viewer-stage' });
    this.photoCanvas = el('canvas', { class: 'photo-canvas', 'aria-label': 'Photo canvas' });
    this.overlayCanvas = el('canvas', { class: 'overlay-canvas', 'aria-hidden': 'true' });
    this.stage.append(this.photoCanvas, this.overlayCanvas);
    this.loupeCanvas = el('canvas', {
      class: 'viewer-loupe', width: LOUPE_SIZE, height: LOUPE_SIZE, hidden: true, 'aria-hidden': 'true'
    });
    this.minimapCanvas = el('canvas', {
      class: 'viewer-minimap', width: 96, height: 72, hidden: true, 'aria-label': 'Zoom minimap',
      on: {
        pointerdown: (e) => {
          e.stopPropagation();
          e.preventDefault();
          this._panFromMinimap(e.clientX, e.clientY);
        }
      }
    });
    this.viewport = el('div', {
      class: 'viewer-viewport', tabindex: '0',
      'aria-label': 'Photo viewer. Pinch or use plus and minus to zoom, drag to pan.'
    }, this.stage, this.loupeCanvas, this.minimapCanvas);

    if (showZoomControls) {
      this.zoomBar = el('div', { class: 'viewer-zoom', role: 'group', 'aria-label': 'Zoom controls' },
        this._zoomButton('zoomIn', 'Zoom in', () => this.zoomBy(1.35)),
        this._zoomButton('zoomOut', 'Zoom out', () => this.zoomBy(1 / 1.35)),
        el('button', {
          type: 'button', class: 'icon-btn viewer-zoom-btn viewer-zoom-text', 'aria-label': 'Fit photo', title: 'Fit photo',
          on: {
            pointerdown: (e) => e.stopPropagation(),
            click: (e) => { e.stopPropagation(); this.resetZoom(); }
          }
        }, 'Fit')
      );
      this.viewport.appendChild(this.zoomBar);
    }

    this._onDown = this._onPointerDown.bind(this);
    this._onMove = this._onPointerMove.bind(this);
    this._onUp = this._onPointerUp.bind(this);
    this._onWheel = this._onWheelEvent.bind(this);
    this.viewport.addEventListener('pointerdown', this._onDown);
    this.viewport.addEventListener('pointermove', this._onMove);
    this.viewport.addEventListener('pointerup', this._onUp);
    this.viewport.addEventListener('pointercancel', this._onUp);
    this.viewport.addEventListener('lostpointercapture', this._onUp);
    this.viewport.addEventListener('wheel', this._onWheel, { passive: false });
    this.viewport.addEventListener('contextmenu', (e) => e.preventDefault());
    this.viewport.addEventListener('keydown', (e) => {
      if (!this.hasImage) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); this.zoomBy(1.3); }
      else if (e.key === '-') { e.preventDefault(); this.zoomBy(1 / 1.3); }
      else if (e.key === '0') { e.preventDefault(); this.resetZoom(); }
    });

    this.resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this._handleResize());
      this.resizeObserver.observe(this.viewport);
    }
    this.container.appendChild(this.viewport);
  }

  _zoomButton(name, label, fn) {
    return el('button', {
      type: 'button', class: 'icon-btn viewer-zoom-btn', 'aria-label': label, title: label,
      on: {
        pointerdown: (e) => e.stopPropagation(),
        click: (e) => { e.stopPropagation(); fn(); }
      }
    }, icon(name, 18));
  }

  setImage(sourceCanvas) {
    if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return;
    this.imageWidth = sourceCanvas.width;
    this.imageHeight = sourceCanvas.height;
    this.photoCanvas.width = this.imageWidth;
    this.photoCanvas.height = this.imageHeight;
    this.overlayCanvas.width = this.imageWidth;
    this.overlayCanvas.height = this.imageHeight;
    const ctx = this.photoCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, this.imageWidth, this.imageHeight);
    ctx.drawImage(sourceCanvas, 0, 0);
    this.stage.style.width = `${this.imageWidth}px`;
    this.stage.style.height = `${this.imageHeight}px`;
    this.hasImage = true;
    this.viewport.classList.add('has-image');
    this.fit();
  }

  clear() {
    this.hasImage = false;
    this.imageWidth = 0;
    this.imageHeight = 0;
    this._draftRoi = null;
    this._roiStart = null;
    this._dragDet = null;
    this._hideLoupe();
    if (this.minimapCanvas) this.minimapCanvas.hidden = true;
    releaseCanvas(this.photoCanvas);
    releaseCanvas(this.overlayCanvas);
    releaseCanvas(this.minimapCanvas);
    this.viewport.classList.remove('has-image');
    this.view = { scale: 1, fitScale: 1, tx: 0, ty: 0, zoom: 1 };
    this.stage.style.transform = 'translate(0px, 0px) scale(1)';
  }

  getPhotoCanvas() { return this.photoCanvas; }
  getOverlayCanvas() { return this.overlayCanvas; }

  setOptions(patch = {}) {
    Object.assign(this.options, patch);
    this.viewport.classList.toggle('mode-roi', this.options.mode === 'roi');
    this._redraw();
    return this;
  }

  _redraw() {
    if (!this.hasImage) return;
    const ctx = this.overlayCanvas.getContext('2d');
    if (!ctx) return;
    let detections = this.options.showOverlay ? this.options.detections : [];
    let selectedId = this.options.selectedId;
    if (this._dragDet && this._dragDet.active && detections.length) {
      const { id, dx, dy } = this._dragDet;
      detections = detections.map((d) => (d.id === id
        ? { ...d, x1: d.x1 + dx, y1: d.y1 + dy, x2: d.x2 + dx, y2: d.y2 + dy }
        : d));
      selectedId = id;
    }
    drawOverlayToContext(ctx, {
      width: this.imageWidth,
      height: this.imageHeight,
      detections,
      excludedDetections: this.options.showOverlay ? this.options.excludedDetections : [],
      showNumbers: this.options.showNumbers,
      markerStyle: this.options.markerStyle,
      markerPalette: this.options.markerPalette,
      markerSize: this.options.markerSize,
      dotSizeScale: this.options.dotSizeScale,
      dotColor: this.options.dotColor,
      opacity: this.options.opacity,
      selectedId,
      reviewId: this.options.reviewId,
      threshold: this.options.threshold,
      roi: this._draftRoi || this.options.roi,
      viewScale: this.view.scale
    });
    this._drawMinimap();
  }

  _drawMinimap() {
    if (!this.minimapCanvas) return;
    const detCount = this.options.detections?.length || 0;
    const shouldShow = this.hasImage && (this.view.zoom > 1.18 || (detCount >= 50 && this.view.zoom > 1.02));
    this.minimapCanvas.hidden = !shouldShow;
    if (!shouldShow) return;

    const mw = 96;
    const mh = 72;
    if (this.minimapCanvas.width !== mw || this.minimapCanvas.height !== mh) {
      this.minimapCanvas.width = mw;
      this.minimapCanvas.height = mh;
    }
    const ctx = this.minimapCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, mw, mh);
    ctx.fillStyle = 'rgba(15, 17, 23, 0.88)';
    ctx.fillRect(0, 0, mw, mh);

    const scale = Math.min(mw / this.imageWidth, mh / this.imageHeight);
    const dw = this.imageWidth * scale;
    const dh = this.imageHeight * scale;
    const ox = (mw - dw) / 2;
    const oy = (mh - dh) / 2;
    ctx.drawImage(this.photoCanvas, ox, oy, dw, dh);

    if (this.options.showOverlay && detCount > 0) {
      ctx.fillStyle = readOverlayColors(this.options.markerPalette, this.options.dotColor).ai;
      for (const d of this.options.detections) {
        const cx = ox + ((d.x1 + d.x2) / 2) * scale;
        const cy = oy + ((d.y1 + d.y2) / 2) * scale;
        ctx.fillRect(cx - 1, cy - 1, 2, 2);
      }
    }

    const vw = Math.max(1, this.viewport.clientWidth);
    const vh = Math.max(1, this.viewport.clientHeight);
    const vx1 = clamp((-this.view.tx) / this.view.scale, 0, this.imageWidth);
    const vy1 = clamp((-this.view.ty) / this.view.scale, 0, this.imageHeight);
    const vx2 = clamp((vw - this.view.tx) / this.view.scale, 0, this.imageWidth);
    const vy2 = clamp((vh - this.view.ty) / this.view.scale, 0, this.imageHeight);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(ox + vx1 * scale, oy + vy1 * scale, Math.max(4, (vx2 - vx1) * scale), Math.max(4, (vy2 - vy1) * scale));
  }

  _panFromMinimap(clientX, clientY) {
    if (!this.hasImage || !this.minimapCanvas) return;
    const rect = this.minimapCanvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const scale = Math.min(rect.width / this.imageWidth, rect.height / this.imageHeight);
    const dw = this.imageWidth * scale;
    const dh = this.imageHeight * scale;
    const ox = (rect.width - dw) / 2;
    const oy = (rect.height - dh) / 2;
    const imgX = clamp((mx - ox) / scale, 0, this.imageWidth);
    const imgY = clamp((my - oy) / scale, 0, this.imageHeight);
    const vw = Math.max(1, this.viewport.clientWidth);
    const vh = Math.max(1, this.viewport.clientHeight);
    this._setView(this.view.scale, vw / 2 - imgX * this.view.scale, vh / 2 - imgY * this.view.scale);
  }

  fit() {
    if (!this.hasImage) return;
    const vw = Math.max(1, this.viewport.clientWidth);
    const vh = Math.max(1, this.viewport.clientHeight);
    const fitScale = Math.min(vw / this.imageWidth, vh / this.imageHeight);
    const scale = fitScale;
    this.view = {
      scale, fitScale, zoom: 1,
      tx: (vw - this.imageWidth * scale) / 2,
      ty: (vh - this.imageHeight * scale) / 2
    };
    this._applyTransform();
    this._redraw();
    this.onZoomChange?.(1);
  }

  resetZoom() { this.fit(); }

  focusDetection(box) {
    if (!this.hasImage || !box) return;
    const vw = Math.max(1, this.viewport.clientWidth);
    const vh = Math.max(1, this.viewport.clientHeight);
    const cx = (box.x1 + box.x2) / 2;
    const cy = (box.y1 + box.y2) / 2;
    const targetZoom = clamp(Math.max(this.view.zoom || 1, 2.2), 1, 6);
    const scale = this.view.fitScale * targetZoom;
    const tx = vw / 2 - cx * scale;
    const ty = vh / 2 - cy * scale;
    this._setView(scale, tx, ty);
  }

  zoomBy(factor, focal = null) {
    if (!this.hasImage) return;
    const vp = this.viewport;
    const fx = focal ? focal.x : vp.clientWidth / 2;
    const fy = focal ? focal.y : vp.clientHeight / 2;
    const minScale = this.view.fitScale;
    const maxScale = this.view.fitScale * 8;
    const scale = clamp(this.view.scale * factor, minScale, maxScale);
    if (scale === this.view.scale) return;
    const tx = fx - (fx - this.view.tx) * (scale / this.view.scale);
    const ty = fy - (fy - this.view.ty) * (scale / this.view.scale);
    this._setView(scale, tx, ty);
  }

  _setView(scale, tx, ty) {
    const vw = Math.max(1, this.viewport.clientWidth);
    const vh = Math.max(1, this.viewport.clientHeight);
    const fitScale = this.view.fitScale;
    const s = clamp(scale, fitScale, fitScale * 8);
    const Ws = this.imageWidth * s;
    const Hs = this.imageHeight * s;
    let nx = tx;
    let ny = ty;
    nx = Ws <= vw + 0.5 ? (vw - Ws) / 2 : clamp(nx, vw - Ws, 0);
    ny = Hs <= vh + 0.5 ? (vh - Hs) / 2 : clamp(ny, vh - Hs, 0);
    this.view = { scale: s, fitScale, zoom: s / fitScale, tx: nx, ty: ny };
    this._applyTransform();
    this._redraw();
    this.onZoomChange?.(this.view.zoom);
  }

  _applyTransform() {
    const { scale, tx, ty } = this.view;
    this.stage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }

  _handleResize() {
    if (!this.hasImage) return;
    const vw = Math.max(1, this.viewport.clientWidth);
    const vh = Math.max(1, this.viewport.clientHeight);
    const zoom = this.view.zoom || 1;
    const fitScale = Math.min(vw / this.imageWidth, vh / this.imageHeight);
    if (zoom <= 1.01) {
      this.fit();
    } else {
      const scale = fitScale * zoom;
      this.view = { ...this.view, fitScale, scale };
      this._setView(scale, (vw - this.imageWidth * scale) / 2, (vh - this.imageHeight * scale) / 2);
    }
  }

  screenToImage(clientX, clientY) {
    const rect = this.viewport.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    return {
      x: (px - this.view.tx) / this.view.scale,
      y: (py - this.view.ty) / this.view.scale,
      px, py
    };
  }

  imageToScreen(x, y) {
    return { x: x * this.view.scale + this.view.tx, y: y * this.view.scale + this.view.ty };
  }

  _updateLoupe(clientX, clientY) {
    if (!this.hasImage || !this.loupeCanvas) return;
    if (this.loupeCanvas.width !== LOUPE_SIZE || this.loupeCanvas.height !== LOUPE_SIZE) {
      this.loupeCanvas.width = LOUPE_SIZE;
      this.loupeCanvas.height = LOUPE_SIZE;
    }
    const ctx = this.loupeCanvas.getContext('2d');
    if (!ctx) return;
    const { x, y, px, py } = this.screenToImage(clientX, clientY);
    if (x < 0 || y < 0 || x > this.imageWidth || y > this.imageHeight) {
      this._hideLoupe();
      return;
    }
    const srcSpan = LOUPE_SIZE / (Math.max(0.0001, this.view.scale) * LOUPE_ZOOM);
    const sx = x - srcSpan / 2;
    const sy = y - srcSpan / 2;

    ctx.save();
    ctx.clearRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
    ctx.beginPath();
    ctx.arc(LOUPE_SIZE / 2, LOUPE_SIZE / 2, LOUPE_SIZE / 2 - 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#0f1117';
    ctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
    ctx.drawImage(this.photoCanvas, sx, sy, srcSpan, srcSpan, 0, 0, LOUPE_SIZE, LOUPE_SIZE);
    ctx.drawImage(this.overlayCanvas, sx, sy, srcSpan, srcSpan, 0, 0, LOUPE_SIZE, LOUPE_SIZE);
    // Crisp crosshair
    const mid = LOUPE_SIZE / 2;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(mid - 10, mid); ctx.lineTo(mid - 3, mid);
    ctx.moveTo(mid + 3, mid); ctx.lineTo(mid + 10, mid);
    ctx.moveTo(mid, mid - 10); ctx.lineTo(mid, mid - 3);
    ctx.moveTo(mid, mid + 3); ctx.lineTo(mid, mid + 10);
    ctx.stroke();
    ctx.restore();

    const vw = Math.max(LOUPE_SIZE + 8, this.viewport.clientWidth);
    const vh = Math.max(LOUPE_SIZE + 8, this.viewport.clientHeight);
    const left = clamp(px - LOUPE_SIZE / 2, 6, vw - LOUPE_SIZE - 6);
    const preferredTop = py - LOUPE_SIZE - 34;
    const top = preferredTop >= 6 ? preferredTop : clamp(py + 34, 6, vh - LOUPE_SIZE - 6);
    this.loupeCanvas.style.left = `${left}px`;
    this.loupeCanvas.style.top = `${top}px`;
    this.loupeCanvas.hidden = false;
  }

  _hideLoupe() {
    if (this.loupeCanvas) this.loupeCanvas.hidden = true;
  }

  _onPointerDown(e) {
    if (!this.hasImage) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    try { this.viewport.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    this.pointers.set(e.pointerId, {
      x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY,
      lastX: e.clientX, lastY: e.clientY, moved: false, pointerType: e.pointerType
    });
    if (this.pointers.size === 2) {
      this.gestureHadMulti = true;
      this._roiStart = null;
      this._draftRoi = null;
      this._dragDet = null;
      this._hideLoupe();
      this._pinch = this._pinchState();
    } else if (this.pointers.size === 1) {
      if (this.options.mode === 'roi') {
        const pt = this.screenToImage(e.clientX, e.clientY);
        this._roiStart = {
          x: clamp(pt.x, 0, this.imageWidth),
          y: clamp(pt.y, 0, this.imageHeight),
          clientX: e.clientX,
          clientY: e.clientY
        };
        this._draftRoi = null;
        this._updateLoupe(e.clientX, e.clientY);
      } else {
        if (this.options.mode === 'adjust' && this.options.showOverlay && typeof this.onMoveDetection === 'function') {
          const pt = this.screenToImage(e.clientX, e.clientY);
          const hit = hitTest(this.options.detections || [], pt.x, pt.y);
          this._dragDet = hit
            ? { id: hit.id, startImgX: pt.x, startImgY: pt.y, orig: hit, active: false, dx: 0, dy: 0 }
            : null;
        } else {
          this._dragDet = null;
        }
        if (e.pointerType === 'touch') {
          this._updateLoupe(e.clientX, e.clientY);
        }
      }
    }
    e.preventDefault();
  }

  _pinchState() {
    const pts = [...this.pointers.values()];
    if (pts.length < 2) return null;
    const [a, b] = pts;
    const rect = this.viewport.getBoundingClientRect();
    return {
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      midX: (a.x + b.x) / 2 - rect.left,
      midY: (a.y + b.y) / 2 - rect.top,
      scale: this.view.scale,
      tx: this.view.tx,
      ty: this.view.ty
    };
  }

  _onPointerMove(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this.pointers.get(e.pointerId);
    p.x = e.clientX;
    p.y = e.clientY;
    if (this.pointers.size === 1) {
      if (this.options.mode === 'roi' && this._roiStart && !this.gestureHadMulti) {
        const pt = this.screenToImage(e.clientX, e.clientY);
        if (!p.moved && Math.hypot(p.x - p.startX, p.y - p.startY) > 6) p.moved = true;
        this._draftRoi = {
          x1: this._roiStart.x,
          y1: this._roiStart.y,
          x2: clamp(pt.x, 0, this.imageWidth),
          y2: clamp(pt.y, 0, this.imageHeight)
        };
        this._redraw();
        this._updateLoupe(e.clientX, e.clientY);
        e.preventDefault();
        return;
      }
      if (this._dragDet && !this.gestureHadMulti) {
        const dragScreenDist = Math.hypot(p.x - p.startX, p.y - p.startY);
        if (!this._dragDet.active && dragScreenDist > 8) {
          this._dragDet.active = true;
          p.moved = true;
        }
        if (this._dragDet.active) {
          const pt = this.screenToImage(e.clientX, e.clientY);
          const { orig, startImgX, startImgY } = this._dragDet;
          this._dragDet.dx = clamp(pt.x - startImgX, -orig.x1, this.imageWidth - orig.x2);
          this._dragDet.dy = clamp(pt.y - startImgY, -orig.y1, this.imageHeight - orig.y2);
          this._redraw();
          this._updateLoupe(e.clientX, e.clientY);
          e.preventDefault();
          return;
        }
      }
      const dx = p.x - p.lastX;
      const dy = p.y - p.lastY;
      if (!p.moved && Math.hypot(p.x - p.startX, p.y - p.startY) > 6) p.moved = true;
      if (p.moved) {
        p.lastX = p.x;
        p.lastY = p.y;
        this._setView(this.view.scale, this.view.tx + dx, this.view.ty + dy);
      }
      if (p.pointerType === 'touch') this._updateLoupe(e.clientX, e.clientY);
    } else if (this.pointers.size >= 2) {
      this._hideLoupe();
      const now = this._pinchState();
      if (this._pinch && now) {
        const ratio = now.distance / this._pinch.distance;
        const minScale = this.view.fitScale;
        const maxScale = this.view.fitScale * 8;
        const scale = clamp(this._pinch.scale * ratio, minScale, maxScale);
        const midPrevX = this._pinch.midX;
        const midPrevY = this._pinch.midY;
        const midNowX = now.midX;
        const midNowY = now.midY;
        const tx = midNowX - (midPrevX - this._pinch.tx) * (scale / this._pinch.scale);
        const ty = midNowY - (midPrevY - this._pinch.ty) * (scale / this._pinch.scale);
        this._setView(scale, tx, ty);
      }
    }
    e.preventDefault();
  }

  _onPointerUp(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 0) {
      this._hideLoupe();
      const wasRoiDrag = this.options.mode === 'roi' && this._roiStart && this._draftRoi && !this.gestureHadMulti && e.type === 'pointerup';
      if (wasRoiDrag) {
        const dragPx = Math.hypot(p.x - p.startX, p.y - p.startY);
        const draft = this._draftRoi;
        this._roiStart = null;
        this._draftRoi = null;
        this.gestureHadMulti = false;
        this._pinch = null;
        if (dragPx >= 12) {
          const rect = normalizeRoiRect(draft, this.imageWidth, this.imageHeight);
          if (rect && this.onRoiChange) {
            this.onRoiChange(rect);
          } else {
            this._redraw();
          }
        } else {
          this._redraw();
        }
        return;
      }
      if (this._dragDet && this._dragDet.active && !this.gestureHadMulti && e.type === 'pointerup') {
        const moved = { id: this._dragDet.id, dx: this._dragDet.dx, dy: this._dragDet.dy };
        this._dragDet = null;
        this._roiStart = null;
        this._draftRoi = null;
        this.gestureHadMulti = false;
        this._pinch = null;
        this._redraw();
        if (typeof this.onMoveDetection === 'function') {
          this.onMoveDetection(moved);
        }
        return;
      }
      this._dragDet = null;
      this._roiStart = null;
      this._draftRoi = null;
      const wasTap = !p.moved && !this.gestureHadMulti && (e.type === 'pointerup');
      this.gestureHadMulti = false;
      this._pinch = null;
      if (wasTap && this.onTap) {
        const { x, y } = this.screenToImage(e.clientX, e.clientY);
        if (x >= 0 && y >= 0 && x <= this.imageWidth && y <= this.imageHeight) {
          this.onTap({ x, y, clientX: e.clientX, clientY: e.clientY });
        }
      }
    } else if (this.pointers.size === 1) {
      this._pinch = null;
      this._roiStart = null;
      this._draftRoi = null;
      this._dragDet = null;
      this._hideLoupe();
      const only = [...this.pointers.values()][0];
      only.lastX = only.x;
      only.lastY = only.y;
      only.moved = true; // never treat the tail of a pinch as a tap
    }
  }

  _onWheelEvent(e) {
    if (!this.hasImage) return;
    e.preventDefault();
    const rect = this.viewport.getBoundingClientRect();
    const focal = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    this.zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, focal);
  }

  /** Native-resolution composite of photo + overlay for PNG export. */
  getAnnotatedCanvas({
    showNumbers = true,
    includeSelection = false,
    markerStyle = this.options.markerStyle,
    markerPalette = this.options.markerPalette,
    markerSize = this.options.markerSize,
    dotSizeScale = this.options.dotSizeScale,
    dotColor = this.options.dotColor
  } = {}) {
    if (!this.hasImage) return null;
    const c = document.createElement('canvas');
    c.width = this.imageWidth;
    c.height = this.imageHeight;
    const ctx = c.getContext('2d');
    if (!ctx) { releaseCanvas(c); return null; }
    ctx.drawImage(this.photoCanvas, 0, 0);
    drawOverlayToContext(ctx, {
      width: this.imageWidth,
      height: this.imageHeight,
      detections: this.options.detections,
      excludedDetections: this.options.excludedDetections,
      showNumbers,
      markerStyle,
      markerPalette,
      markerSize,
      dotSizeScale,
      dotColor,
      opacity: 1,
      selectedId: includeSelection ? this.options.selectedId : null,
      reviewId: null,
      threshold: this.options.threshold,
      roi: this.options.roi,
      viewScale: 1200 / Math.max(this.imageWidth, this.imageHeight),
      clear: false
    });
    return c;
  }

  destroy() {
    try { this.resizeObserver?.disconnect(); } catch (_) { /* ignore */ }
    this.viewport.removeEventListener('pointerdown', this._onDown);
    this.viewport.removeEventListener('pointermove', this._onMove);
    this.viewport.removeEventListener('pointerup', this._onUp);
    this.viewport.removeEventListener('pointercancel', this._onUp);
    this.viewport.removeEventListener('lostpointercapture', this._onUp);
    this.viewport.removeEventListener('wheel', this._onWheel);
    releaseCanvas(this.photoCanvas);
    releaseCanvas(this.overlayCanvas);
    releaseCanvas(this.loupeCanvas);
    releaseCanvas(this.minimapCanvas);
    this.viewport.remove();
  }
}
