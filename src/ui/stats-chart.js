import { svgEl, el, clear } from '../utils/dom.js';
import { localDateKey } from '../utils/format.js';

export function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

export function addDays(d, n) {
  const x = startOfDay(d);
  x.setDate(x.getDate() + n);
  return x;
}

export function startOfWeek(d) {
  const x = startOfDay(d);
  const offset = (x.getDay() + 6) % 7; // Monday
  x.setDate(x.getDate() - offset);
  return x;
}

function bucketSum(dailyTotals, keys) {
  let pills = 0;
  let scans = 0;
  for (const key of keys) {
    const day = dailyTotals[key];
    if (!day) continue;
    pills += Number(day.pillsCounted) || 0;
    scans += Number(day.scanCount) || 0;
  }
  return { pills, scans };
}

/** Aggregate local-date stats into Daily (14d) / Weekly (12w) / Monthly (12m) buckets. */
export function buildChartBuckets(dailyTotals = {}, period = 'daily', now = new Date()) {
  const map = dailyTotals && typeof dailyTotals === 'object' ? dailyTotals : {};
  const today = startOfDay(now);
  const buckets = [];

  if (period === 'weekly') {
    const thisWeek = startOfWeek(today);
    for (let i = 11; i >= 0; i--) {
      const start = addDays(thisWeek, -7 * i);
      const keys = [];
      for (let j = 0; j < 7; j++) keys.push(localDateKey(addDays(start, j)));
      const { pills, scans } = bucketSum(map, keys);
      buckets.push({
        key: localDateKey(start),
        label: start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
        fullLabel: `Week of ${start.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`,
        pills, scans, startDate: start
      });
    }
    return buckets;
  }

  if (period === 'monthly') {
    const base = new Date(today.getFullYear(), today.getMonth(), 1);
    for (let i = 11; i >= 0; i--) {
      const start = new Date(base.getFullYear(), base.getMonth() - i, 1);
      const prefix = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`;
      const keys = Object.keys(map).filter((k) => k.startsWith(prefix));
      const { pills, scans } = bucketSum(map, keys);
      buckets.push({
        key: prefix,
        label: start.toLocaleDateString(undefined, { month: 'short' }),
        fullLabel: start.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
        pills, scans, startDate: start
      });
    }
    return buckets;
  }

  // daily – last 14 days including today
  for (let i = 13; i >= 0; i--) {
    const day = addDays(today, -i);
    const key = localDateKey(day);
    const { pills, scans } = bucketSum(map, [key]);
    buckets.push({
      key,
      label: String(day.getDate()),
      fullLabel: day.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
      pills, scans, startDate: day
    });
  }
  return buckets;
}

export function summarizeBuckets(buckets) {
  let pills = 0;
  let scans = 0;
  let peak = null;
  for (const b of buckets) {
    pills += b.pills;
    scans += b.scans;
    if (!peak || b.pills > peak.pills) peak = b;
  }
  return { pills, scans, peak };
}

function niceCeil(value) {
  if (value <= 1) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  const frac = value / base;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * base;
}

function compactNumber(n) {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

/** Render an accessible inline SVG bar chart into `container`. */
export function renderBarChart(container, buckets, { period = 'daily' } = {}) {
  clear(container);
  const W = 640;
  const H = 236;
  const margin = { top: 20, right: 10, bottom: 34, left: 38 };
  const plotW = W - margin.left - margin.right;
  const plotH = H - margin.top - margin.bottom;
  const maxVal = Math.max(1, ...buckets.map((b) => b.pills));
  const yMax = niceCeil(maxVal);
  const summary = summarizeBuckets(buckets);

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'chart-svg',
    role: 'img',
    'aria-label': `${period} pill count chart. ${summary.pills} pills across ${summary.scans} scans in this period.`
  });
  svg.appendChild(svgEl('title', { text: `${period} chart` }));
  svg.appendChild(svgEl('desc', { text: summary.peak && summary.peak.pills > 0 ? `Peak: ${summary.peak.fullLabel} with ${summary.peak.pills} pills.` : 'No pills counted in this period yet.' }));

  // Horizontal grid + y ticks
  const ticks = 4;
  for (let t = 0; t <= ticks; t++) {
    const val = (yMax / ticks) * t;
    const y = margin.top + plotH - (plotH * t) / ticks;
    svg.appendChild(svgEl('line', {
      x1: margin.left, x2: W - margin.right, y1: y, y2: y,
      class: t === 0 ? 'chart-axis-line' : 'chart-grid-line'
    }));
    svg.appendChild(svgEl('text', {
      x: margin.left - 8, y: y + 3.5, 'text-anchor': 'end', class: 'chart-tick-text'
    }, compactNumber(Math.round(val * 10) / 10)));
  }

  const n = Math.max(1, buckets.length);
  const slot = plotW / n;
  const barW = Math.min(30, slot * 0.62);
  const labelStep = period === 'daily' ? 2 : period === 'weekly' ? 2 : 1;

  buckets.forEach((b, i) => {
    const x = margin.left + i * slot + (slot - barW) / 2;
    const h = b.pills > 0 ? Math.max(3, (b.pills / yMax) * plotH) : 0;
    const y = margin.top + plotH - h;
    const g = svgEl('g', { class: 'chart-bar-group' });
    g.appendChild(svgEl('title', { text: `${b.fullLabel}: ${b.pills} pill${b.pills === 1 ? '' : 's'}, ${b.scans} scan${b.scans === 1 ? '' : 's'}` }));
    // Invisible hit area for easier hover on mobile.
    g.appendChild(svgEl('rect', { x: margin.left + i * slot, y: margin.top, width: slot, height: plotH, class: 'chart-hit' }));
    if (h > 0) {
      g.appendChild(svgEl('rect', {
        x, y, width: barW, height: h, rx: Math.min(5, barW / 3), class: 'chart-bar'
      }));
      if (period === 'daily' || b.pills > 0) {
        const showValue = period === 'monthly' || period === 'weekly' ? true : (n <= 14 && b.pills > 0);
        if (showValue && barW >= 10) {
          g.appendChild(svgEl('text', {
            x: x + barW / 2, y: Math.max(margin.top - 4, y - 5), 'text-anchor': 'middle', class: 'chart-value-text'
          }, compactNumber(b.pills)));
        }
      }
    }
    if (i % labelStep === 0) {
      g.appendChild(svgEl('text', {
        x: margin.left + i * slot + slot / 2, y: H - 11, 'text-anchor': 'middle', class: 'chart-tick-text'
      }, b.label));
    }
    svg.appendChild(g);
  });

  container.appendChild(svg);
  if (summary.pills === 0 && summary.scans === 0) {
    container.appendChild(el('p', { class: 'chart-empty-note', text: 'No completed scans in this period yet. Saved scans will appear here.' }));
  }
  return svg;
}
