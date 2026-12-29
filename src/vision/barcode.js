/**
 * Offline bottle barcode / NDC / DIN parser, local catalog matcher, and
 * pure-JS 1D barcode decoder fallback (EAN-13 / UPC-A / Code 128) for browsers
 * without native BarcodeDetector support (Firefox, Safari).
 * Zero network calls, zero external dependencies.
 */
import { parseDrugLabel, formatDrugLabel } from '../utils/drug-catalog.js';
import { releaseCanvas } from './canvas-helper.js';

// Official EAN-13 / UPC-A 7-module L/G/R bit patterns.
const EAN_L = [
  '0001101', '0011001', '0010011', '0111101', '0100011',
  '0110001', '0101111', '0111011', '0110111', '0001011'
];
const EAN_G = [
  '0100111', '0110011', '0011011', '0100001', '0011101',
  '0111001', '0000101', '0010001', '0001001', '0010111'
];
const EAN_R = [
  '1110010', '1100110', '1101100', '1000010', '1011100',
  '1001110', '1010000', '1000100', '1001000', '1110100'
];
const EAN_PARITY = [
  'LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG',
  'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'
];
const L_MAP = new Map(EAN_L.map((p, i) => [p, i]));
const G_MAP = new Map(EAN_G.map((p, i) => [p, i]));
const R_MAP = new Map(EAN_R.map((p, i) => [p, i]));
const PARITY_MAP = new Map(EAN_PARITY.map((p, i) => [p, i]));

// Official Code 128 bar/space width patterns (symbols 0..106).
const CODE128_PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'
];
const CODE128_MAP = new Map(CODE128_PATTERNS.map((p, i) => [p, i]));

/** Convert a hyphenated or bare 10/11-digit NDC into candidate 11-digit 5-4-2 strings. */
export function normalizeNdcCandidates(raw) {
  const clean = String(raw || '').trim();
  const hyphenMatch = clean.match(/^(\d{4,5})-(\d{3,4})-(\d{1,2})$/);
  if (hyphenMatch) {
    const [, a, b, c] = hyphenMatch;
    const d11 = a.padStart(5, '0') + b.padStart(4, '0') + c.padStart(2, '0');
    if (d11.length === 11) return [d11];
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length === 11) return [digits];
  if (digits.length === 10) {
    // 10-digit unhyphenated NDC can be 4-4-2, 5-3-2, or 5-4-1.
    return [
      '0' + digits,
      digits.slice(0, 5) + '0' + digits.slice(5),
      digits.slice(0, 9) + '0' + digits.slice(9)
    ];
  }
  return [];
}

/** Parse GS1 DataMatrix / GS1-128 / GTIN-14, EAN-13, UPC-A, NDC, or Canadian DIN barcode strings. */
export function parseMedicationBarcode(rawCode) {
  let clean = String(rawCode || '').trim().replace(/\s+/g, '');
  if (!clean) return { raw: '', format: 'unknown', ndcCandidates: [], productPrefixes: [], din: null };

  // Strip optional AIM symbology identifier prefixes (e.g. ]d2 DataMatrix, ]C1 GS1-128, ]E0 EAN, ]Q3 QR).
  clean = clean.replace(/^\](?:d2|C1|E0|Q3)/i, '').replace(/^\x1d+/, '');
  if (!clean) return { raw: '', format: 'unknown', ndcCandidates: [], productPrefixes: [], din: null };

  const primarySegment = clean.split('\x1d')[0];
  const digitsOnly = primarySegment.replace(/\D/g, '');
  let format = 'code';
  const ndcCandidates = new Set();
  let din = null;

  // Canadian DIN (e.g. DIN 02242900 or bare 8 digits)
  if (/^DIN[:\s-]?\d{8}$/i.test(primarySegment) || (/^\d{8}$/.test(primarySegment) && !primarySegment.includes('-'))) {
    din = digitsOnly.slice(-8);
    format = 'din';
  }

  // 2D GS1 DataMatrix / GS1-128 AI (01) GTIN-14 extraction (works even with trailing alphanumeric lot/serial segments).
  const gs1Match = clean.match(/^(?:\(01\)|01)(\d{14})(?=$|\(|17\d{6}|10|21|\x1d)/);
  if (gs1Match) {
    format = 'gs1';
    const gtin = gs1Match[1];
    // Standard US pharma GTIN-14: indicator (1 digit) + '03' + 10-digit NDC + check digit.
    if (gtin.slice(1, 3) === '03') {
      for (const c of normalizeNdcCandidates(gtin.slice(3, 13))) ndcCandidates.add(c);
    } else if (gtin.startsWith('000000')) {
      // Fallback: 8-digit Canadian DIN zero-padded inside GTIN-14
      const maybeDin = gtin.slice(5, 13);
      if (/^\d{8}$/.test(maybeDin)) din = maybeDin;
    }
  } else if (/^\d{4,5}-\d{3,4}-\d{1,2}$/.test(primarySegment)) {
    // Direct hyphenated NDC (e.g. 00069-1540-68)
    format = 'ndc';
    for (const c of normalizeNdcCandidates(primarySegment)) ndcCandidates.add(c);
  } else if (digitsOnly.length === 11 && /^\d+$/.test(primarySegment)) {
    format = 'ndc11';
    ndcCandidates.add(digitsOnly);
  } else if (digitsOnly.length === 10 && /^\d+$/.test(primarySegment)) {
    format = 'ndc10';
    for (const c of normalizeNdcCandidates(digitsOnly)) ndcCandidates.add(c);
  } else if (digitsOnly.length === 12 && digitsOnly.startsWith('3')) {
    // Standard US pharma UPC-A: '3' + 10-digit NDC + check digit
    format = 'upc_a';
    for (const c of normalizeNdcCandidates(digitsOnly.slice(1, 11))) ndcCandidates.add(c);
  } else if (digitsOnly.length === 13 && digitsOnly.startsWith('03')) {
    // EAN-13 encoding of US pharma UPC-A: '03' + 10-digit NDC + check digit
    format = 'ean_13';
    for (const c of normalizeNdcCandidates(digitsOnly.slice(2, 12))) ndcCandidates.add(c);
  }

  const candArr = [...ndcCandidates];
  const productPrefixes = [...new Set(candArr.map((c) => c.slice(0, 9)))];
  return { raw: clean.replaceAll('\x1d', ' ').trim(), format, ndcCandidates: candArr, productPrefixes, din };
}

const WEDGE_CHAR_RE = /^[0-9A-Za-z()\-.\]\x1d]$/;
const WEDGE_MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock']);

/**
 * Pure stateful keystroke-burst detector for USB HID keyboard-wedge barcode scanners.
 * Distinguishes rapid scanner bursts (< maxGapMs per char) from human typing.
 */
export function createBarcodeWedgeDetector({ onScan = null, maxGapMs = 90, minLength = 8 } = {}) {
  let buffer = '';
  let lastTs = 0;

  const reset = () => {
    buffer = '';
    lastTs = 0;
  };

  const feed = (key, nowMs = Date.now()) => {
    if (!key || WEDGE_MODIFIERS.has(key)) return false;
    const t = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (key === 'Enter' || key === 'Tab') {
      const code = buffer.trim();
      const gapOk = lastTs > 0 && (t - lastTs) <= maxGapMs * 2;
      reset();
      if (gapOk && code.length >= minLength && (code.match(/\d/g) || []).length >= 6) {
        onScan?.(code);
        return true;
      }
      return false;
    }
    if (typeof key === 'string' && key.length === 1 && WEDGE_CHAR_RE.test(key)) {
      if (lastTs > 0 && (t - lastTs) > maxGapMs) {
        buffer = '';
      }
      buffer += key;
      lastTs = t;
      if (buffer.length > 128) reset();
      return false;
    }
    reset();
    return false;
  };

  return { feed, reset };
}

function formatCatalogMatch(ref, source, matchedCode, matchType) {
  const parsed = parseDrugLabel(ref.label || ref.genericName || '');
  const doseFromField = ref.doseValue !== undefined && ref.doseValue !== null && String(ref.doseValue) !== ''
    ? String(ref.doseValue)
    : '';
  const doseValue = doseFromField || parsed.doseValue || '';
  const doseUnit = ref.doseUnit || parsed.doseUnit || 'mg';
  const name = ref.name || parsed.name || ref.genericName || ref.label || '';
  const label = ref.label || formatDrugLabel(name, doseValue, doseUnit);
  return {
    source,
    matchType,
    matchedCode,
    label,
    name,
    doseValue,
    doseUnit,
    brandName: ref.brandName || '',
    genericName: ref.genericName || '',
    imprint: ref.imprint || '',
    ndc: ref.ndc || '',
    barcode: ref.barcode || matchedCode,
    entry: ref
  };
}

/**
 * Match a scanned barcode / NDC / DIN offline against custom drugs, My Pills,
 * and the local visual/imprint reference catalogs.
 */
export function matchBarcodeOffline(rawCode, { references = [], customDrugs = [] } = {}) {
  const parsed = parseMedicationBarcode(rawCode);
  if (!parsed.raw) return null;
  const rawLower = parsed.raw.toLowerCase();
  const rawDigits = parsed.raw.replace(/\D/g, '');

  // 1) Vault-backed custom medications (highest priority)
  for (const item of customDrugs || []) {
    if (!item) continue;
    const saved = String(item.barcode || '').trim();
    if (!saved) continue;
    if (saved.toLowerCase() === rawLower) {
      return formatCatalogMatch(item, 'custom', parsed.raw, 'exact-barcode');
    }
    const savedDigits = saved.replace(/\D/g, '');
    if (rawDigits && savedDigits && savedDigits === rawDigits) {
      return formatCatalogMatch(item, 'custom', parsed.raw, 'exact-digits');
    }
    const savedCands = normalizeNdcCandidates(saved);
    if (savedCands.some((c) => parsed.ndcCandidates.includes(c))) {
      return formatCatalogMatch(item, 'custom', parsed.raw, 'ndc');
    }
  }

  // 2) Exact 11-digit NDC match in local references (user My Pills preferred)
  if (parsed.ndcCandidates.length > 0) {
    let prefixMatch = null;
    const orderedRefs = [...(references || [])].sort((a, b) => ((b?.source === 'user' ? 1 : 0) - (a?.source === 'user' ? 1 : 0)));
    for (const ref of orderedRefs) {
      if (!ref?.ndc) continue;
      const refCands = normalizeNdcCandidates(ref.ndc);
      if (refCands.some((c) => parsed.ndcCandidates.includes(c))) {
        return formatCatalogMatch(ref, ref.source || 'builtin', parsed.raw, 'ndc-exact');
      }
      if (!prefixMatch && refCands.some((c) => parsed.productPrefixes.includes(c.slice(0, 9)))) {
        prefixMatch = formatCatalogMatch(ref, ref.source || 'builtin', parsed.raw, 'ndc-product');
      }
    }
    if (prefixMatch) return prefixMatch;
  }

  // 3) DIN substring match in local imprint/reference notes or ndc field
  if (parsed.din) {
    for (const ref of references || []) {
      const code = String(ref?.din || ref?.ndc || '').replace(/\D/g, '');
      if (code === parsed.din) {
        return formatCatalogMatch(ref, ref.source || 'builtin', parsed.raw, 'din-exact');
      }
    }
  }

  return null;
}

/** Verify EAN-13 / UPC-A Mod-10 check digit. */
function isValidEan13Checksum(digits) {
  if (!/^\d{13}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[12]);
}

/** Encode a 12-digit UPC-A string to a binary module string ('1' = black bar). */
export function encodeUpcAPattern(digits12) {
  const clean = String(digits12 || '').replace(/\D/g, '');
  if (clean.length !== 12) throw new Error('UPC-A requires 12 digits');
  let bits = '101';
  for (let i = 0; i < 6; i++) bits += EAN_L[Number(clean[i])];
  bits += '01010';
  for (let i = 6; i < 12; i++) bits += EAN_R[Number(clean[i])];
  bits += '101';
  return bits;
}

/** Encode printable ASCII text as a Code 128B binary module string ('1' = black bar). */
export function encodeCode128BPattern(text) {
  const str = String(text || '');
  const codes = [104]; // Start B
  let checksum = 104;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i) - 32;
    if (code < 0 || code > 94) throw new Error(`Unsupported Code 128B character at index ${i}`);
    codes.push(code);
    checksum += code * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop
  let bits = '';
  for (const sym of codes) {
    const pat = CODE128_PATTERNS[sym];
    for (let j = 0; j < pat.length; j++) {
      bits += (j % 2 === 0 ? '1' : '0').repeat(Number(pat[j]));
    }
  }
  return bits;
}

function rowToRuns(grayRow, width) {
  // Compute adaptive local midpoint via min/max over row.
  let minV = 255;
  let maxV = 0;
  for (let x = 0; x < width; x++) {
    const v = grayRow[x];
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (maxV - minV < 36) return [];
  const thresh = (minV + maxV) * 0.5;
  const runs = [];
  let cur = grayRow[0] < thresh ? 1 : 0;
  let len = 1;
  for (let x = 1; x < width; x++) {
    const b = grayRow[x] < thresh ? 1 : 0;
    if (b === cur) len += 1;
    else {
      runs.push({ isBar: cur === 1, len });
      cur = b;
      len = 1;
    }
  }
  runs.push({ isBar: cur === 1, len });
  return runs;
}

function sampleBitsForSymbol(runs, startIdx, runCount, totalModules) {
  let totalPx = 0;
  for (let i = 0; i < runCount; i++) totalPx += runs[startIdx + i].len;
  if (totalPx < totalModules * 0.5) return null;
  const mod = totalPx / totalModules;
  let bits = '';
  for (let i = 0; i < runCount; i++) {
    const n = Math.max(1, Math.round(runs[startIdx + i].len / mod));
    bits += (runs[startIdx + i].isBar ? '1' : '0').repeat(n);
  }
  return bits.length === totalModules ? bits : null;
}

function decodeEan13FromRuns(runs) {
  // Need 59 runs total for EAN-13/UPC-A: 3 (start) + 24 (L) + 5 (mid) + 24 (R) + 3 (end)
  for (let i = 0; i <= runs.length - 59; i++) {
    if (!runs[i].isBar) continue;
    const startBits = sampleBitsForSymbol(runs, i, 3, 3);
    if (startBits !== '101') continue;
    const midBits = sampleBitsForSymbol(runs, i + 27, 5, 5);
    if (midBits !== '01010') continue;
    const endBits = sampleBitsForSymbol(runs, i + 56, 3, 3);
    if (endBits !== '101') continue;

    let parity = '';
    let leftDigits = '';
    let ok = true;
    for (let d = 0; d < 6; d++) {
      const seg = sampleBitsForSymbol(runs, i + 3 + d * 4, 4, 7);
      if (!seg) { ok = false; break; }
      if (L_MAP.has(seg)) { parity += 'L'; leftDigits += L_MAP.get(seg); }
      else if (G_MAP.has(seg)) { parity += 'G'; leftDigits += G_MAP.get(seg); }
      else { ok = false; break; }
    }
    if (!ok || !PARITY_MAP.has(parity)) continue;
    const firstDigit = PARITY_MAP.get(parity);

    let rightDigits = '';
    for (let d = 0; d < 6; d++) {
      const seg = sampleBitsForSymbol(runs, i + 32 + d * 4, 4, 7);
      if (!seg || !R_MAP.has(seg)) { ok = false; break; }
      rightDigits += R_MAP.get(seg);
    }
    if (!ok) continue;

    const ean13 = `${firstDigit}${leftDigits}${rightDigits}`;
    if (isValidEan13Checksum(ean13)) {
      if (ean13.startsWith('0')) {
        return { rawValue: ean13.slice(1), format: 'upc_a' };
      }
      return { rawValue: ean13, format: 'ean_13' };
    }
  }
  return null;
}

function quantizeCode128Run(runs, startIdx, runCount = 6, totalModules = 11) {
  let totalPx = 0;
  for (let i = 0; i < runCount; i++) totalPx += runs[startIdx + i].len;
  if (totalPx < totalModules * 0.5) return null;
  const mod = totalPx / totalModules;
  let pat = '';
  let sum = 0;
  for (let i = 0; i < runCount; i++) {
    const q = Math.max(1, Math.min(4, Math.round(runs[startIdx + i].len / mod)));
    pat += String(q);
    sum += q;
  }
  return sum === totalModules ? pat : null;
}

function decodeCode128FromRuns(runs) {
  for (let i = 0; i <= runs.length - 19; i++) {
    if (!runs[i].isBar) continue;
    const startPat = quantizeCode128Run(runs, i, 6, 11);
    const startSym = CODE128_MAP.get(startPat);
    if (startSym !== 104 && startSym !== 105) continue;

    let mode = startSym === 105 ? 'C' : 'B';
    const symbols = [startSym];
    let pos = i + 6;
    let foundStop = false;

    while (pos + 6 < runs.length && symbols.length < 80) {
      if (pos + 7 <= runs.length) {
        const stopPat = quantizeCode128Run(runs, pos, 7, 13);
        if (stopPat === CODE128_PATTERNS[106]) {
          foundStop = true;
          break;
        }
      }
      const pat = quantizeCode128Run(runs, pos, 6, 11);
      const sym = CODE128_MAP.get(pat);
      if (sym === undefined) break;
      symbols.push(sym);
      pos += 6;
    }

    if (!foundStop || symbols.length < 3) continue;
    const checkSym = symbols[symbols.length - 1];
    const dataSyms = symbols.slice(1, -1);
    let sum = symbols[0];
    for (let k = 0; k < dataSyms.length; k++) sum += dataSyms[k] * (k + 1);
    if ((sum % 103) !== checkSym) continue;

    let out = '';
    for (const sym of dataSyms) {
      if (sym === 100) { mode = 'B'; continue; }
      if (sym === 99) { mode = 'C'; continue; }
      if (sym === 102) { out += '(01)'; continue; } // FNC1 marker when GS1
      if (mode === 'C' && sym >= 0 && sym <= 99) {
        out += String(sym).padStart(2, '0');
      } else if (mode === 'B' && sym >= 0 && sym <= 94) {
        out += String.fromCharCode(sym + 32);
      }
    }
    const clean = out.trim();
    if (clean.length >= 4) {
      return { rawValue: clean, format: 'code_128' };
    }
  }
  return null;
}

/**
 * Pure-JS 1D barcode decoder fallback operating on RGBA pixels.
 * Scans 7 horizontal bands (both forward and reversed) for EAN-13/UPC-A or Code 128.
 */
export function decode1DBarcodeFromRgba(rgba, width, height) {
  if (!rgba || width < 60 || height < 8) return null;
  const fractions = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74];
  const grayRow = new Float32Array(width);

  for (const frac of fractions) {
    const y = Math.min(height - 1, Math.max(0, Math.round(height * frac)));
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      const p = rowOff + x * 4;
      grayRow[x] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }
    const runs = rowToRuns(grayRow, width);
    if (runs.length < 19) continue;

    const ean = decodeEan13FromRuns(runs);
    if (ean) return ean;
    const c128 = decodeCode128FromRuns(runs);
    if (c128) return c128;

    const revRuns = [...runs].reverse();
    const revEan = decodeEan13FromRuns(revRuns);
    if (revEan) return revEan;
    const revC128 = decodeCode128FromRuns(revRuns);
    if (revC128) return revC128;
  }
  return null;
}

/**
 * Detect a barcode from a canvas using native BarcodeDetector when available,
 * falling back to our pure-JS 1D scanline decoder offline.
 */
export async function detectBarcodeFromCanvas(sourceCanvas) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return null;

  if (typeof globalThis.BarcodeDetector === 'function') {
    try {
      const detector = new globalThis.BarcodeDetector({
        formats: ['ean_13', 'upc_a', 'upc_e', 'ean_8', 'code_128', 'code_39', 'data_matrix', 'qr_code']
      });
      const found = await detector.detect(sourceCanvas);
      if (Array.isArray(found) && found.length && found[0]?.rawValue) {
        return { rawValue: String(found[0].rawValue).trim(), format: String(found[0].format || 'native') };
      }
    } catch (_) {
      /* fall through to pure-JS 1D decoder */
    }
  }

  let work = null;
  try {
    const scale = Math.min(1, 960 / sourceCanvas.width);
    const w = Math.max(1, Math.round(sourceCanvas.width * scale));
    const h = Math.max(1, Math.round(sourceCanvas.height * scale));
    work = document.createElement('canvas');
    work.width = w;
    work.height = h;
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const frame = ctx.getImageData(0, 0, w, h);
    return decode1DBarcodeFromRgba(frame.data, w, h);
  } catch (_) {
    return null;
  } finally {
    if (work) releaseCanvas(work);
  }
}
