/**
 * Client-side CSV & real PDF 1.4 audit sheet exports, cycle-count CSV
 * reconciliation, and mobile Web Share Sheet helper.
 * 100% offline, zero external dependencies, no external URLs.
 */
import { uid } from './format.js';
import { formatTabletNumber } from '../vision/detections.js';

/** Prefix spreadsheet formula-trigger characters so CSV exports open safely in Excel/Sheets. */
export function neutralizeFormulaCell(val) {
  const s = String(val ?? '');
  if (!s) return '';
  if (/^\s*[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

export function escapeCsvCell(val, { protectFormula = true } = {}) {
  const raw = protectFormula ? neutralizeFormulaCell(val) : String(val ?? '');
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replaceAll('"', '""')}"`;
  }
  return raw;
}

export function buildScansCsv(scans = []) {
  const headers = [
    'Scan ID', 'Timestamp', 'Medication', 'Piece Count', 'Whole Count',
    'Half Count', 'Tablet Total', 'Target Count', 'Variance', 'Trays',
    'Confidence Threshold', 'Notes', 'Verifier', 'Double-Count', '2nd Verifier', 'Outliers'
  ];
  const lines = [headers.map((h) => escapeCsvCell(h, { protectFormula: false })).join(',')];
  for (const s of scans || []) {
    if (!s) continue;
    const count = Number(s.count) || 0;
    const halfCount = Number(s.halfCount) || 0;
    const wholeCount = count - halfCount;
    const tabletTotal = Number(s.tabletTotal ?? count);
    const target = Number(s.targetCount) > 0 ? Number(s.targetCount) : null;
    const variance = target !== null ? Number((tabletTotal - target).toFixed(1)) : '';
    const row = [
      s.id || '',
      s.timestamp || '',
      s.label || '',
      count,
      wholeCount,
      halfCount,
      formatTabletNumber(tabletTotal),
      target !== null ? formatTabletNumber(target) : '',
      variance === '' ? '' : formatTabletNumber(variance),
      Number(s.trayCount || s.trays?.length || 1),
      Number(s.confidenceThreshold ?? 0.50).toFixed(2),
      s.notes || '',
      s.verifierInitials || '',
      s.doubleCountVerified ? 'Yes' : 'No',
      s.doubleCountVerified ? (s.secondVerifierInitials || '') : '',
      Number(s.outlierCount ?? 0)
    ];
    lines.push(row.map((cell, idx) => {
      // Do not prefix numeric variance/count values like "-2" with an apostrophe when strictly numeric.
      const isNum = [3, 4, 5, 6, 7, 8, 9, 10, 15].includes(idx);
      return escapeCsvCell(cell, { protectFormula: !isNum });
    }).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export function buildCycleCountCsv(session) {
  const headers = ['Item', 'Expected', 'Counted', 'Variance', 'Status', 'Discrepancy Note', 'Counted At'];
  const lines = [headers.map((h) => escapeCsvCell(h, { protectFormula: false })).join(',')];
  for (const item of session?.items || []) {
    if (!item) continue;
    const row = [
      item.label || '',
      formatTabletNumber(item.expectedCount),
      item.countedTotal === null || item.countedTotal === undefined ? '' : formatTabletNumber(item.countedTotal),
      item.variance === null || item.variance === undefined ? '' : formatTabletNumber(item.variance),
      item.status || 'pending',
      item.note || '',
      item.countedAt || ''
    ];
    lines.push(row.map((cell, idx) => escapeCsvCell(cell, { protectFormula: ![1, 2, 3].includes(idx) })).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** RFC-4180 CSV parser supporting quoted fields, escaped quotes, and CRLF/LF. */
export function parseCsvRows(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ',') { row.push(field.trim()); field = ''; continue; }
    if (ch === '\r') {
      if (src[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
      continue;
    }
    if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += ch;
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

export function parseCycleCountCsv(csvText, title = 'Imported checklist') {
  const rows = parseCsvRows(csvText);
  if (!rows.length) throw new Error('CSV file is empty.');

  const firstLower = rows[0].map((c) => c.toLowerCase());
  const looksLikeHeader = firstLower.some((c) =>
    /^(medication|drug|label|name|item|expected|target|qty|quantity|count|strength|dose)/.test(c)
  );

  let nameCol = 0;
  let strengthCol = -1;
  let qtyCol = 1;
  let startRow = 0;

  if (looksLikeHeader) {
    startRow = 1;
    const findIdx = (re) => firstLower.findIndex((h) => re.test(h));
    const nIdx = findIdx(/^(medication|drug|label|name|item)/);
    const sIdx = findIdx(/^(strength|dose)/);
    const qIdx = findIdx(/^(expected|target|qty|quantity|count)/);
    if (nIdx >= 0) nameCol = nIdx;
    if (sIdx >= 0) strengthCol = sIdx;
    if (qIdx >= 0) qtyCol = qIdx;
    else if (rows[0].length >= 3 && sIdx === 1) qtyCol = 2;
  } else if (rows[0].length >= 3) {
    strengthCol = 1;
    qtyCol = 2;
  }

  const items = [];
  for (let i = startRow; i < rows.length && items.length < 500; i++) {
    const r = rows[i];
    const baseName = String(r[nameCol] || '').trim().slice(0, 160);
    if (!baseName) continue;
    const strength = strengthCol >= 0 ? String(r[strengthCol] || '').trim().slice(0, 40) : '';
    const label = strength && !baseName.toLowerCase().includes(strength.toLowerCase())
      ? `${baseName} ${strength}`.trim()
      : baseName;
    const rawQty = Number(String(r[qtyCol] ?? '').replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(rawQty) || rawQty <= 0) continue;
    items.push({
      id: uid('cyc'),
      label,
      expectedCount: Number(Math.min(5000, rawQty).toFixed(1)),
      countedTotal: null,
      variance: null,
      status: 'pending',
      note: '',
      scanId: null,
      countedAt: null
    });
  }

  if (!items.length) {
    throw new Error('No valid medication rows with positive expected counts were found.');
  }

  return {
    id: uid('cc'),
    title: String(title || 'Cycle count').slice(0, 120),
    createdAt: new Date().toISOString(),
    items
  };
}

export function reconcileCycleItem(session, itemId, { countedTotal, note, scanId = null, timestamp = null } = {}) {
  if (!session || !Array.isArray(session.items)) return session;
  const now = timestamp || new Date().toISOString();
  return {
    ...session,
    items: session.items.map((item) => {
      if (item.id !== itemId) return item;
      const nextNote = note !== undefined ? String(note || '').slice(0, 500) : (item.note || '');
      if (countedTotal === undefined || countedTotal === null) {
        return { ...item, note: nextNote };
      }
      const counted = Number(Number(countedTotal).toFixed(1));
      const variance = Number((counted - Number(item.expectedCount || 0)).toFixed(1));
      const status = Math.abs(variance) < 1e-6 ? 'exact' : 'discrepancy';
      return {
        ...item,
        countedTotal: counted,
        variance,
        status,
        note: nextNote,
        scanId: scanId || item.scanId || null,
        countedAt: now
      };
    })
  };
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency PDF 1.4 generator (optional embedded JPEG image)
// ---------------------------------------------------------------------------

function toPdfSafeAscii(text, maxLen = 140) {
  return String(text ?? '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00BD/g, '1/2')
    .replace(/\u00B5/g, 'u')
    .replace(/[^\x20-\x7E]/g, ' ')
    .slice(0, maxLen)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function concatUint8(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Build a valid PDF 1.4 audit sheet Blob completely on device.
 * Supports optional embedded JPEG tray image (`jpegBytes`, `jpegWidth`, `jpegHeight`)
 * and optional `extraPages` for multi-tray batches.
 */
export function buildAuditPdfBlob({
  title = 'BeanScanner.ca Audit Report',
  subtitle = '',
  rows = [],
  tableHeaders = null,
  tableRows = [],
  footer = 'Decision-support count record generated offline on device by BeanScanner.ca. Not medical verification.',
  jpegBytes = null,
  jpegWidth = 0,
  jpegHeight = 0,
  extraPages = []
} = {}) {
  const enc = new TextEncoder();
  const pageW = 612;
  const pageH = 792;
  const margin = 44;

  const renderPage = (spec) => {
    const pHasImg = spec.jpegBytes instanceof Uint8Array && spec.jpegBytes.length > 0 && spec.jpegWidth > 0 && spec.jpegHeight > 0;
    const ops = [];
    let y = pageH - margin;

    // Header band
    ops.push('0.09 0.11 0.16 rg');
    ops.push(`${margin} ${y - 46} ${pageW - margin * 2} 48 re f`);
    ops.push('1 1 1 rg');
    ops.push(`BT /F2 17 Tf ${margin + 14} ${y - 24} Td (${toPdfSafeAscii(spec.title, 68)}) Tj ET`);
    if (spec.subtitle) {
      ops.push('0.75 0.80 0.88 rg');
      ops.push(`BT /F1 9.5 Tf ${margin + 14} ${y - 38} Td (${toPdfSafeAscii(spec.subtitle, 96)}) Tj ET`);
    }
    y -= 66;

    // Key/value summary lines
    ops.push('0.12 0.15 0.20 rg');
    for (const [k, v] of spec.rows || []) {
      if (y < margin + 90) break;
      ops.push(`BT /F2 10 Tf ${margin} ${y} Td (${toPdfSafeAscii(k, 32)}:) Tj ET`);
      ops.push(`BT /F1 10 Tf ${margin + 135} ${y} Td (${toPdfSafeAscii(v, 76)}) Tj ET`);
      y -= 16;
    }

    // Optional embedded tray image
    if (pHasImg && y > 220) {
      y -= 8;
      const maxImgW = pageW - margin * 2;
      const maxImgH = Math.min(spec.isExtra ? 520 : 310, y - 90);
      const scale = Math.min(maxImgW / spec.jpegWidth, maxImgH / spec.jpegHeight);
      const drawW = Math.max(10, spec.jpegWidth * scale);
      const drawH = Math.max(10, spec.jpegHeight * scale);
      const drawX = margin + (maxImgW - drawW) / 2;
      const drawY = y - drawH;
      ops.push('q');
      ops.push(`${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm`);
      ops.push('/Im1 Do');
      ops.push('Q');
      ops.push('0.78 0.82 0.88 RG 0.75 w');
      ops.push(`${drawX.toFixed(2)} ${drawY.toFixed(2)} ${drawW.toFixed(2)} ${drawH.toFixed(2)} re S`);
      y = drawY - 20;
    }

    // Optional compact tabular section
    if (Array.isArray(spec.tableHeaders) && spec.tableHeaders.length && Array.isArray(spec.tableRows) && spec.tableRows.length && y > margin + 60) {
      y -= 6;
      const usableW = pageW - margin * 2;
      const colW = usableW / spec.tableHeaders.length;
      ops.push('0.92 0.94 0.97 rg');
      ops.push(`${margin} ${y - 4} ${usableW} 16 re f`);
      ops.push('0.09 0.11 0.16 rg');
      spec.tableHeaders.forEach((h, i) => {
        ops.push(`BT /F2 8.5 Tf ${(margin + i * colW + 3).toFixed(1)} ${y + 1} Td (${toPdfSafeAscii(h, 24)}) Tj ET`);
      });
      y -= 16;

      for (const trow of spec.tableRows) {
        if (y < margin + 36) {
          ops.push('0.45 0.48 0.54 rg');
          ops.push(`BT /F1 8 Tf ${margin} ${y} Td (... additional rows omitted on page 1; export CSV for full log) Tj ET`);
          break;
        }
        ops.push('0.15 0.18 0.24 rg');
        trow.forEach((cell, i) => {
          ops.push(`BT /F1 8 Tf ${(margin + i * colW + 3).toFixed(1)} ${y} Td (${toPdfSafeAscii(cell, 24)}) Tj ET`);
        });
        ops.push('0.88 0.90 0.93 RG 0.5 w');
        ops.push(`${margin} ${y - 4} m ${pageW - margin} ${y - 4} l S`);
        y -= 14;
      }
    }

    // Footer
    ops.push('0.42 0.46 0.52 rg');
    ops.push(`BT /F1 8 Tf ${margin} ${margin - 8} Td (${toPdfSafeAscii(spec.footer || footer, 118)}) Tj ET`);

    return {
      hasImg: pHasImg,
      contentBytes: enc.encode(ops.join('\n') + '\n'),
      jpegBytes: spec.jpegBytes,
      jpegWidth: spec.jpegWidth,
      jpegHeight: spec.jpegHeight
    };
  };

  const pageSpecs = [
    { title, subtitle, rows, tableHeaders, tableRows, footer, jpegBytes, jpegWidth, jpegHeight, isExtra: false },
    ...(Array.isArray(extraPages) ? extraPages.filter(Boolean).map((p) => ({ ...p, isExtra: true })) : [])
  ];
  const rendered = pageSpecs.map(renderPage);

  // Allocate object IDs dynamically:
  // 1: Catalog, 2: Pages, 3: F1 (Helvetica), 4: F2 (Helvetica-Bold)
  // For each page: Page obj, Contents obj, optional Image XObject
  const objects = new Array(4);
  objects[0] = enc.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects[2] = enc.encode('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  objects[3] = enc.encode('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');

  const pageIds = [];
  let nextId = 5;
  for (const p of rendered) {
    const pageId = nextId++;
    const contentId = nextId++;
    const imgId = p.hasImg ? nextId++ : null;
    pageIds.push(pageId);

    const xObjEntry = imgId ? ` /XObject << /Im1 ${imgId} 0 R >>` : '';
    objects.push(enc.encode(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xObjEntry} >> /Contents ${contentId} 0 R >>\nendobj\n`
    ));
    objects.push(concatUint8([
      enc.encode(`${contentId} 0 obj\n<< /Length ${p.contentBytes.length} >>\nstream\n`),
      p.contentBytes,
      enc.encode('\nendstream\nendobj\n')
    ]));
    if (imgId) {
      objects.push(concatUint8([
        enc.encode(
          `${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${Math.round(p.jpegWidth)} ` +
          `/Height ${Math.round(p.jpegHeight)} /ColorSpace /DeviceRGB /BitsPerComponent 8 ` +
          `/Filter /DCTDecode /Length ${p.jpegBytes.length} >>\nstream\n`
        ),
        p.jpegBytes,
        enc.encode('\nendstream\nendobj\n')
      ]));
    }
  }
  const kids = pageIds.map((id) => `${id} 0 R`).join(' ');
  objects[1] = enc.encode(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageIds.length} >>\nendobj\n`);

  const header = enc.encode('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');
  const chunks = [header];
  const offsets = [0];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    chunks.push(obj);
    cursor += obj.length;
  }
  const xrefPos = cursor;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(enc.encode(xref));

  return new Blob([concatUint8(chunks)], { type: 'application/pdf' });
}

export function canShareFiles() {
  try {
    return Boolean(typeof navigator !== 'undefined' && typeof navigator.share === 'function');
  } catch (_) {
    return false;
  }
}

export async function shareOrDownloadBlob({ blob, filename, title = 'BeanScanner.ca Export', downloadBlob }) {
  if (!(blob instanceof Blob)) return 'none';
  try {
    if (typeof File === 'function' && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
      const canNative = typeof navigator.canShare === 'function' ? navigator.canShare({ files: [file] }) : true;
      if (canNative) {
        await navigator.share({ title, files: [file] });
        return 'shared';
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError') return 'cancelled';
    /* fall back to file download */
  }
  downloadBlob?.(blob, filename);
  return 'downloaded';
}
