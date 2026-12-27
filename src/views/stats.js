import { el, clear } from '../utils/dom.js';
import { formatShortDate, truncate } from '../utils/format.js';
import { buildChartBuckets, summarizeBuckets, renderBarChart } from '../ui/stats-chart.js';

function chartCaption(period, summary) {
  const range = period === 'daily' ? 'last 14 days' : period === 'weekly' ? 'last 12 weeks' : 'last 12 months';
  return `${summary.pills.toLocaleString()} pill${summary.pills === 1 ? '' : 's'} across ${summary.scans} scan${summary.scans === 1 ? '' : 's'} in the ${range}.`;
}

function topTypeSummaryNode(state) {
  const sorted = Object.values(state.stats.pillTypeCounts || {}).sort((a, b) => (b.totalPills - a.totalPills) || (b.scanCount - a.scanCount));
  if (!sorted.length) return el('strong', { class: 'stat-value stat-value-small', text: '–' });
  return el('div', null,
    el('strong', { class: 'stat-value stat-value-small', text: truncate(sorted[0].label, 26) }),
    el('span', { class: 'stat-foot', text: `${sorted[0].totalPills.toLocaleString()} pills · ${sorted[0].scanCount} scan${sorted[0].scanCount === 1 ? '' : 's'}` })
  );
}

function renderTopTypesInto(container, sorted) {
  if (!container) return;
  clear(container);
  if (!sorted.length) {
    container.appendChild(el('p', { class: 'empty-note', text: 'No pill types yet. Add a label to a scan or confirm a pill identification, and it will be ranked here by times counted and total pills.' }));
    return;
  }
  const maxPills = Math.max(1, ...sorted.map((t) => t.totalPills || 0));
  const list = el('ol', { class: 'type-list' });
  sorted.slice(0, 8).forEach((item, idx) => {
    const pct = Math.round((item.totalPills / maxPills) * 100);
    list.appendChild(el('li', { class: 'type-item' },
      el('span', { class: 'type-rank', text: String(idx + 1) }),
      el('div', { class: 'type-main' },
        el('div', { class: 'type-top' },
          el('strong', { class: 'type-label', text: item.label }),
          el('span', { class: 'type-numbers', text: `${item.totalPills.toLocaleString()} pill${item.totalPills === 1 ? '' : 's'} · ${item.scanCount} scan${item.scanCount === 1 ? '' : 's'}` })
        ),
        el('div', { class: 'type-bar', 'aria-hidden': 'true' }, el('span', { style: { width: `${pct}%` } })),
        el('span', { class: 'type-last', text: item.lastSeen ? `Last seen ${formatShortDate(item.lastSeen)}` : '' })
      )
    ));
  });
  container.appendChild(list);
}

export function updateStatsChart(state) {
  const chart = document.getElementById('stats-chart');
  if (!chart) return;
  for (const btn of document.querySelectorAll('.seg-btn')) {
    const active = btn.dataset.period === state.statsPeriod;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  const buckets = buildChartBuckets(state.stats.dailyTotals || {}, state.statsPeriod);
  renderBarChart(chart, buckets, { period: state.statsPeriod });
  const caption = document.getElementById('chart-caption');
  if (caption) caption.textContent = chartCaption(state.statsPeriod, summarizeBuckets(buckets));
}

export function buildStatsView({ state }) {
  const section = el('section', { class: 'view stats-view', id: 'stats-view' });
  section.appendChild(el('div', { class: 'section-head' },
    el('div', null,
      el('h2', { text: 'Stats' }),
      el('p', { class: 'section-sub', text: 'Cumulative counters are kept separately from photo cleanup.' })
    )
  ));

  const grid = el('div', { class: 'stat-grid' },
    el('div', { class: 'stat-card panel' },
      el('span', { class: 'stat-label', text: 'Lifetime pills counted' }),
      el('strong', { class: 'stat-value', id: 'stat-lifetime', text: (state.stats.lifetimeTotalPills || 0).toLocaleString() }),
      el('span', { class: 'stat-foot', text: 'Across every saved scan and tray' })
    ),
    el('div', { class: 'stat-card panel' },
      el('span', { class: 'stat-label', text: 'Total scans' }),
      el('strong', { class: 'stat-value', id: 'stat-total-scans', text: (state.stats.totalScans || 0).toLocaleString() }),
      el('span', { class: 'stat-foot', text: 'Batches count as one saved scan' })
    ),
    el('div', { class: 'stat-card panel stat-card-accent' },
      el('span', { class: 'stat-label', text: 'Top labeled type' }),
      topTypeSummaryNode(state)
    )
  );
  section.appendChild(grid);

  const periods = [['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']];
  const periodSwitch = el('div', { class: 'segmented-control small', role: 'group', 'aria-label': 'Chart period' },
    ...periods.map(([value, label]) => el('button', {
      type: 'button', class: `seg-btn ${state.statsPeriod === value ? 'active' : ''}`.trim(), dataset: { period: value },
      'aria-pressed': String(state.statsPeriod === value), text: label,
      on: { click: () => { state.statsPeriod = value; updateStatsChart(state); } }
    }))
  );

  const buckets = buildChartBuckets(state.stats.dailyTotals || {}, state.statsPeriod);
  const summary = summarizeBuckets(buckets);
  const chartContainer = el('div', { class: 'chart-container', id: 'stats-chart' });
  renderBarChart(chartContainer, buckets, { period: state.statsPeriod });
  const chartPanel = el('div', { class: 'panel chart-panel' },
    el('div', { class: 'panel-head' },
      el('h3', { class: 'panel-title', text: 'Pills counted over time' }),
      periodSwitch
    ),
    el('div', { class: 'panel-body' },
      el('p', { class: 'chart-caption', id: 'chart-caption', text: chartCaption(state.statsPeriod, summary) }),
      chartContainer
    )
  );
  section.appendChild(chartPanel);

  const sorted = Object.values(state.stats.pillTypeCounts || {}).sort((a, b) => (b.totalPills - a.totalPills) || (b.scanCount - a.scanCount));
  const typesPanel = el('div', { class: 'panel types-panel' },
    el('div', { class: 'panel-head' },
      el('h3', { class: 'panel-title', text: 'Top pill types' }),
      el('span', { class: 'panel-subtitle', text: 'From labels & confirmed IDs' })
    ),
    el('div', { class: 'panel-body', id: 'top-types-body' })
  );
  section.appendChild(typesPanel);
  renderTopTypesInto(typesPanel.querySelector('#top-types-body'), sorted);
  return section;
}
