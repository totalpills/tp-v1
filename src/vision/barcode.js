/**
 * Offline bottle barcode / NDC / DIN parser, local catalog matcher, and
 * pure-JS 1D barcode decoder fallback (EAN-13 / UPC-A / Code 128) for browsers
 * without native BarcodeDetector support (Firefox, Safari).
 * Zero network calls, zero external dependencies.
 */
import {
  MultiFormatOneDReader,
  QRCodeReader,
  DataMatrixReader,
  PDF417Reader,
  AztecCodeReader,
  BarcodeFormat,
  DecodeHintType,
  RGBLuminanceSource,
  BinaryBitmap,
  HybridBinarizer,
  GlobalHistogramBinarizer
} from '@zxing/library';
import { parseDrugLabel, formatDrugLabel } from '../utils/drug-catalog.js';
import { releaseCanvas } from './canvas-helper.js';

const ZXING_FORMAT_NAMES = {
  [BarcodeFormat.AZTEC]: 'aztec',
  [BarcodeFormat.CODABAR]: 'codabar',
  [BarcodeFormat.CODE_39]: 'code_39',
  [BarcodeFormat.CODE_93]: 'code_93',
  [BarcodeFormat.CODE_128]: 'code_128',
  [BarcodeFormat.DATA_MATRIX]: 'data_matrix',
  [BarcodeFormat.EAN_8]: 'ean_8',
  [BarcodeFormat.EAN_13]: 'ean_13',
  [BarcodeFormat.ITF]: 'itf',
  [BarcodeFormat.PDF_417]: 'pdf_417',
  [BarcodeFormat.QR_CODE]: 'qr_code',
  [BarcodeFormat.RSS_14]: 'rss_14',
  [BarcodeFormat.UPC_A]: 'upc_a',
  [BarcodeFormat.UPC_E]: 'upc_e'
};

let zxingReaders = null;
function getZxingReaders() {
  if (zxingReaders) return zxingReaders;
  const oneDHints = new Map([
    [DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.UPC_A,
      BarcodeFormat.UPC_E,
      BarcodeFormat.EAN_13,
      BarcodeFormat.EAN_8,
      BarcodeFormat.CODE_128,
      BarcodeFormat.CODE_39,
      BarcodeFormat.CODE_93,
      BarcodeFormat.CODABAR,
      BarcodeFormat.ITF,
      BarcodeFormat.RSS_14
    ]],
    [DecodeHintType.TRY_HARDER, true],
    [DecodeHintType.ALSO_INVERTED, true]
  ]);
  const twoDHints = new Map([
    [DecodeHintType.TRY_HARDER, true],
    [DecodeHintType.ALSO_INVERTED, true]
  ]);
  zxingReaders = {
    oneD: new MultiFormatOneDReader(oneDHints),
    oneDHints,
    twoD: [
      new DataMatrixReader(),
      new QRCodeReader(),
      new PDF417Reader(),
      new AztecCodeReader()
    ],
    twoDHints
  };
  return zxingReaders;
}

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
const PARITY_MAP = new Map(EAN_PARITY.map((p, i) => [p, i]));

function bitsToRunWidths(bits) {
  const out = [];
  let cur = bits[0];
  let len = 1;
  for (let i = 1; i < bits.length; i++) {
    if (bits[i] === cur) len += 1;
    else {
      out.push(len);
      cur = bits[i];
      len = 1;
    }
  }
  out.push(len);
  return out;
}

const EAN_L_WIDTHS = EAN_L.map(bitsToRunWidths);
const EAN_G_WIDTHS = EAN_G.map(bitsToRunWidths);
const EAN_R_WIDTHS = EAN_R.map(bitsToRunWidths);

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
const CODE128_WIDTHS = CODE128_PATTERNS.map((p) => Array.from(p, Number));
const CODE128_DATA_WIDTHS = CODE128_WIDTHS.slice(0, 106);

// Standard Code 39 9-element (5 bars + 4 spaces) narrow='0'/wide='1' table.
const CODE39_TABLE = {
  '0': '000110100', '1': '100100001', '2': '001100001', '3': '101100000',
  '4': '000110001', '5': '100110000', '6': '001110000', '7': '000100101',
  '8': '100100100', '9': '001100100', 'A': '100001001', 'B': '001001001',
  'C': '101001000', 'D': '000011001', 'E': '100011000', 'F': '001011000',
  'G': '000001101', 'H': '100001100', 'I': '001001100', 'J': '000011100',
  'K': '100000011', 'L': '001000011', 'M': '101000010', 'N': '000010011',
  'O': '100010010', 'P': '001010010', 'Q': '000000111', 'R': '100000110',
  'S': '001000110', 'T': '000010110', 'U': '110000001', 'V': '011000001',
  'W': '111000000', 'X': '010010001', 'Y': '110010000', 'Z': '011010000',
  '-': '010000101', '.': '110000100', ' ': '011000100', '$': '010101000',
  '/': '010100010', '+': '010001010', '%': '000101010', '*': '010010100'
};
const CODE39_MAP = new Map(Object.entries(CODE39_TABLE).map(([ch, pat]) => [pat, ch]));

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

/** Verify EAN-8 Mod-10 check digit. */
function isValidEan8Checksum(digits) {
  if (!/^\d{8}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    sum += Number(digits[i]) * (i % 2 === 0 ? 3 : 1);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[7]);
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

/** Encode uppercase alphanumeric text as a Code 39 binary module string ('1' = black bar). */
export function encodeCode39Pattern(text) {
  const raw = String(text || '').toUpperCase().replace(/^\*+|\*+$/g, '');
  const chars = ['*', ...raw, '*'];
  let bits = '';
  for (let c = 0; c < chars.length; c++) {
    const pat = CODE39_TABLE[chars[c]];
    if (!pat) throw new Error(`Unsupported Code 39 character "${chars[c]}"`);
    for (let j = 0; j < 9; j++) {
      const isBar = j % 2 === 0;
      const w = pat[j] === '1' ? 3 : 1;
      bits += (isBar ? '1' : '0').repeat(w);
    }
    if (c < chars.length - 1) bits += '0'; // narrow inter-character gap
  }
  return bits;
}

function extractBandGray(rgba, width, height, index, horizontal = true) {
  const len = horizontal ? width : height;
  const out = new Float32Array(len);
  const maxOther = (horizontal ? height : width) - 1;
  const offsets = [-1, 0, 1].map((d) => Math.min(maxOther, Math.max(0, index + d)));

  if (horizontal) {
    const r0 = offsets[0] * width * 4;
    const r1 = offsets[1] * width * 4;
    const r2 = offsets[2] * width * 4;
    for (let x = 0; x < width; x++) {
      const k = x * 4;
      const g0 = 0.299 * rgba[r0 + k] + 0.587 * rgba[r0 + k + 1] + 0.114 * rgba[r0 + k + 2];
      const g1 = 0.299 * rgba[r1 + k] + 0.587 * rgba[r1 + k + 1] + 0.114 * rgba[r1 + k + 2];
      const g2 = 0.299 * rgba[r2 + k] + 0.587 * rgba[r2 + k + 1] + 0.114 * rgba[r2 + k + 2];
      out[x] = (g0 + g1 + g2) / 3;
    }
  } else {
    const c0 = offsets[0] * 4;
    const c1 = offsets[1] * 4;
    const c2 = offsets[2] * 4;
    const stride = width * 4;
    for (let y = 0; y < height; y++) {
      const row = y * stride;
      const g0 = 0.299 * rgba[row + c0] + 0.587 * rgba[row + c0 + 1] + 0.114 * rgba[row + c0 + 2];
      const g1 = 0.299 * rgba[row + c1] + 0.587 * rgba[row + c1 + 1] + 0.114 * rgba[row + c1 + 2];
      const g2 = 0.299 * rgba[row + c2] + 0.587 * rgba[row + c2 + 1] + 0.114 * rgba[row + c2 + 2];
      out[y] = (g0 + g1 + g2) / 3;
    }
  }
  return out;
}

function rowToAdaptiveRuns(gray, len, halfWin, bias = 5) {
  let minV = 255;
  let maxV = 0;
  const prefix = new Float64Array(len + 1);
  for (let i = 0; i < len; i++) {
    const v = gray[i];
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    prefix[i + 1] = prefix[i] + v;
  }
  if (maxV - minV < 24) return [];

  const runs = [];
  let cur = -1;
  let runLen = 0;
  for (let i = 0; i < len; i++) {
    const l = i > halfWin ? i - halfWin : 0;
    const r = i + halfWin < len ? i + halfWin : len - 1;
    const mean = (prefix[r + 1] - prefix[l]) / (r - l + 1);
    const b = gray[i] < (mean - bias) ? 1 : 0;
    if (b === cur) {
      runLen += 1;
    } else {
      if (cur !== -1) runs.push({ isBar: cur === 1, len: runLen });
      cur = b;
      runLen = 1;
    }
  }
  if (cur !== -1) runs.push({ isBar: cur === 1, len: runLen });
  return runs;
}

function isGuard(runs, startIdx, expectedWidths, maxSingleErr = 0.68, maxTotalErr = 1.2) {
  const count = expectedWidths.length;
  let totalModules = 0;
  let totalPx = 0;
  for (let j = 0; j < count; j++) {
    totalModules += expectedWidths[j];
    totalPx += runs[startIdx + j].len;
  }
  if (totalPx < totalModules * 0.45) return false;
  const unit = totalPx / totalModules;
  let totalErr = 0;
  for (let j = 0; j < count; j++) {
    const err = Math.abs(runs[startIdx + j].len / unit - expectedWidths[j]);
    if (err > maxSingleErr) return false;
    totalErr += err;
  }
  return totalErr <= maxTotalErr;
}

function matchNormalizedPattern(runs, startIdx, table, totalModules, maxSingleErr = 0.65, maxTotalErr = 1.15) {
  const count = table[0].length;
  let totalPx = 0;
  for (let j = 0; j < count; j++) totalPx += runs[startIdx + j].len;
  if (totalPx < totalModules * 0.45) return null;
  const unit = totalPx / totalModules;

  let bestIdx = -1;
  let bestErr = maxTotalErr + 0.0001;
  for (let k = 0; k < table.length; k++) {
    const pat = table[k];
    let errSum = 0;
    let maxErr = 0;
    for (let j = 0; j < count; j++) {
      const e = Math.abs(runs[startIdx + j].len / unit - pat[j]);
      if (e > maxSingleErr) { maxErr = e; break; }
      if (e > maxErr) maxErr = e;
      errSum += e;
    }
    if (maxErr <= maxSingleErr && errSum < bestErr) {
      bestErr = errSum;
      bestIdx = k;
    }
  }
  return bestIdx >= 0 ? { index: bestIdx, error: bestErr } : null;
}

function decodeEan13FromRuns(runs) {
  // 59 runs for EAN-13/UPC-A: 3 (start) + 24 (L/G) + 5 (mid) + 24 (R) + 3 (end)
  for (let i = 0; i <= runs.length - 59; i++) {
    if (!runs[i].isBar) continue;
    if (!isGuard(runs, i, [1, 1, 1])) continue;
    if (!isGuard(runs, i + 27, [1, 1, 1, 1, 1])) continue;
    if (!isGuard(runs, i + 56, [1, 1, 1])) continue;

    let parity = '';
    let leftDigits = '';
    let ok = true;
    for (let d = 0; d < 6; d++) {
      const idx = i + 3 + d * 4;
      const mL = matchNormalizedPattern(runs, idx, EAN_L_WIDTHS, 7, 0.65, 1.15);
      const mG = matchNormalizedPattern(runs, idx, EAN_G_WIDTHS, 7, 0.65, 1.15);
      if (!mL && !mG) { ok = false; break; }
      if (mL && (!mG || mL.error <= mG.error)) {
        parity += 'L';
        leftDigits += mL.index;
      } else {
        parity += 'G';
        leftDigits += mG.index;
      }
    }
    if (!ok || !PARITY_MAP.has(parity)) continue;
    const firstDigit = PARITY_MAP.get(parity);

    let rightDigits = '';
    for (let d = 0; d < 6; d++) {
      const mR = matchNormalizedPattern(runs, i + 32 + d * 4, EAN_R_WIDTHS, 7, 0.65, 1.15);
      if (!mR) { ok = false; break; }
      rightDigits += mR.index;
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

function decodeEan8FromRuns(runs) {
  // 43 runs for EAN-8: 3 (start) + 16 (L) + 5 (mid) + 16 (R) + 3 (end)
  for (let i = 0; i <= runs.length - 43; i++) {
    if (!runs[i].isBar) continue;
    if (!isGuard(runs, i, [1, 1, 1])) continue;
    if (!isGuard(runs, i + 19, [1, 1, 1, 1, 1])) continue;
    if (!isGuard(runs, i + 40, [1, 1, 1])) continue;

    let digits = '';
    let ok = true;
    for (let d = 0; d < 4; d++) {
      const mL = matchNormalizedPattern(runs, i + 3 + d * 4, EAN_L_WIDTHS, 7, 0.65, 1.15);
      if (!mL) { ok = false; break; }
      digits += mL.index;
    }
    if (!ok) continue;
    for (let d = 0; d < 4; d++) {
      const mR = matchNormalizedPattern(runs, i + 24 + d * 4, EAN_R_WIDTHS, 7, 0.65, 1.15);
      if (!mR) { ok = false; break; }
      digits += mR.index;
    }
    if (!ok) continue;
    if (isValidEan8Checksum(digits)) {
      return { rawValue: digits, format: 'ean_8' };
    }
  }
  return null;
}

function decodeCode128FromRuns(runs) {
  for (let i = 0; i <= runs.length - 19; i++) {
    if (!runs[i].isBar) continue;
    const startMatch = matchNormalizedPattern(runs, i, CODE128_DATA_WIDTHS, 11, 0.68, 1.25);
    if (!startMatch) continue;
    const startSym = startMatch.index;
    if (startSym !== 103 && startSym !== 104 && startSym !== 105) continue;

    let mode = startSym === 105 ? 'C' : (startSym === 103 ? 'A' : 'B');
    const symbols = [startSym];
    let pos = i + 6;
    let foundStop = false;

    while (pos + 6 < runs.length && symbols.length < 80) {
      if (pos + 7 <= runs.length && isGuard(runs, pos, CODE128_WIDTHS[106], 0.72, 1.4)) {
        foundStop = true;
        break;
      }
      const m = matchNormalizedPattern(runs, pos, CODE128_DATA_WIDTHS, 11, 0.68, 1.25);
      if (!m) break;
      symbols.push(m.index);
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
      if (sym === 101) { mode = 'A'; continue; }
      if (sym === 100) { mode = 'B'; continue; }
      if (sym === 99) { mode = 'C'; continue; }
      if (sym === 102) { out += '(01)'; continue; } // FNC1 GS1 marker
      if (mode === 'C' && sym >= 0 && sym <= 99) {
        out += String(sym).padStart(2, '0');
      } else if (mode === 'B' && sym >= 0 && sym <= 94) {
        out += String.fromCharCode(sym + 32);
      } else if (mode === 'A' && sym >= 0 && sym <= 63) {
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

function classifyCode39Char(runs, startIdx) {
  if (startIdx + 9 > runs.length || !runs[startIdx].isBar) return null;
  const lens = [
    runs[startIdx].len, runs[startIdx + 1].len, runs[startIdx + 2].len,
    runs[startIdx + 3].len, runs[startIdx + 4].len, runs[startIdx + 5].len,
    runs[startIdx + 6].len, runs[startIdx + 7].len, runs[startIdx + 8].len
  ];
  const sorted = [...lens].sort((a, b) => a - b);
  const maxNarrow = sorted[5];
  const minWide = sorted[6];
  if (minWide / Math.max(0.5, maxNarrow) < 1.35) return null;
  if (sorted[8] / Math.max(0.5, minWide) > 2.4) return null;
  if (maxNarrow / Math.max(0.5, sorted[0]) > 2.4) return null;
  let pat = '';
  for (let j = 0; j < 9; j++) pat += lens[j] >= minWide ? '1' : '0';
  const ch = CODE39_MAP.get(pat);
  return ch ? { ch, maxNarrow } : null;
}

function decodeCode39FromRuns(runs) {
  // Minimum 4 data chars + start '*' + stop '*' = 6 chars * 10 - 1 = 59 runs
  for (let i = 0; i <= runs.length - 59; i++) {
    if (!runs[i].isBar) continue;
    const start = classifyCode39Char(runs, i);
    if (!start || start.ch !== '*') continue;
    let pos = i + 9;
    let text = '';
    let valid = false;
    while (pos + 10 <= runs.length && text.length < 48) {
      // Inter-character space must be narrow relative to symbol
      const gap = runs[pos];
      if (gap.isBar || gap.len > start.maxNarrow * 2.2) break;
      pos += 1;
      const next = classifyCode39Char(runs, pos);
      if (!next) break;
      if (next.ch === '*') {
        valid = true;
        break;
      }
      text += next.ch;
      pos += 9;
    }
    if (valid && text.trim().length >= 4) {
      return { rawValue: text.trim(), format: 'code_39' };
    }
  }
  return null;
}

function tryDecodeRuns(runs) {
  if (runs.length < 19) return null;
  const fwd = decodeEan13FromRuns(runs)
    || decodeCode128FromRuns(runs)
    || decodeEan8FromRuns(runs)
    || decodeCode39FromRuns(runs);
  if (fwd) return fwd;

  const revRuns = [...runs].reverse();
  return decodeEan13FromRuns(revRuns)
    || decodeCode128FromRuns(revRuns)
    || decodeEan8FromRuns(revRuns)
    || decodeCode39FromRuns(revRuns);
}

/**
 * Pure-JS 1D/2D barcode decoder operating on RGBA pixels.
 * Uses ZXing MultiFormatReader (all major pharmacy & retail 1D/2D symbologies)
 * enhanced with qrfixer-style preprocessing passes (contrast stretch, Otsu,
 * Sauvola adaptive threshold, unsharp mask, downscale, 90° rotation, center crop),
 * falling back to our lightweight 1D scanline decoder.
 */
function rgbaToGray(rgba, width, height) {
  const n = width * height;
  const out = new Uint8ClampedArray(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    out[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
  }
  return out;
}

function rotateGray90(gray, w, h) {
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const dstCol = h - 1 - y;
    for (let x = 0; x < w; x++) {
      out[x * h + dstCol] = gray[rowOff + x];
    }
  }
  return { data: out, w: h, h: w };
}

function cropGrayCenter(gray, w, h, ratio = 0.65) {
  const cw = Math.max(16, Math.round(w * ratio));
  const ch = Math.max(16, Math.round(h * ratio));
  const x0 = Math.floor((w - cw) / 2);
  const y0 = Math.floor((h - ch) / 2);
  const out = new Uint8ClampedArray(cw * ch);
  for (let y = 0; y < ch; y++) {
    const srcOff = (y0 + y) * w + x0;
    out.set(gray.subarray(srcOff, srcOff + cw), y * cw);
  }
  return { data: out, w: cw, h: ch };
}

function downsampleGray(gray, w, h, scale) {
  const nw = Math.max(16, Math.round(w * scale));
  const nh = Math.max(16, Math.round(h * scale));
  const out = new Uint8ClampedArray(nw * nh);
  const sx = w / nw;
  const sy = h / nh;
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let sum = 0;
      let count = 0;
      for (let yy = y0; yy < y1; yy++) {
        const ro = yy * w;
        for (let xx = x0; xx < x1; xx++) {
          sum += gray[ro + xx];
          count += 1;
        }
      }
      out[y * nw + x] = count ? Math.round(sum / count) : 0;
    }
  }
  return { data: out, w: nw, h: nh };
}

function stretchGray(gray) {
  const hist = new Uint32Array(256);
  const n = gray.length;
  for (let i = 0; i < n; i++) hist[gray[i]] += 1;
  let acc = 0;
  let lo = 0;
  while (lo < 255 && acc < n * 0.015) { acc += hist[lo]; lo += 1; }
  acc = 0;
  let hi = 255;
  while (hi > 0 && acc < n * 0.015) { acc += hist[hi]; hi -= 1; }
  if (hi - lo < 12) return gray;
  const span = hi - lo;
  const out = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) {
    const v = ((gray[i] - lo) / span) * 255;
    out[i] = v < 0 ? 0 : (v > 255 ? 255 : Math.round(v));
  }
  return out;
}

function unsharpGray(gray, w, h) {
  const out = new Uint8ClampedArray(w * h);
  out.set(gray);
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w;
    const r1 = y * w;
    const r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const lap = (
        gray[r0 + x - 1] + gray[r0 + x] + gray[r0 + x + 1] +
        gray[r1 + x - 1] + gray[r1 + x] + gray[r1 + x + 1] +
        gray[r2 + x - 1] + gray[r2 + x] + gray[r2 + x + 1]
      ) / 9;
      const v = gray[r1 + x] + (gray[r1 + x] - lap) * 1.15;
      out[r1 + x] = v < 0 ? 0 : (v > 255 ? 255 : Math.round(v));
    }
  }
  return out;
}

function otsuThreshold(gray) {
  const hist = new Uint32Array(256);
  const n = gray.length;
  for (let i = 0; i < n; i++) hist[gray[i]] += 1;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = -1;
  let thresh = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thresh = i; }
  }
  return thresh;
}

function otsuBinarize(gray) {
  const t = otsuThreshold(gray);
  const out = new Uint8ClampedArray(gray.length);
  for (let i = 0; i < gray.length; i++) out[i] = gray[i] <= t ? 0 : 255;
  return out;
}

function sauvolaBinarize(gray, w, h, win = 31, k = 0.2) {
  const W = w + 1;
  const integral = new Float64Array(W * (h + 1));
  const integralSq = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let rSum = 0;
    let rSq = 0;
    const rowOff = y * w;
    const curOff = (y + 1) * W;
    const prevOff = y * W;
    for (let x = 0; x < w; x++) {
      const v = gray[rowOff + x];
      rSum += v;
      rSq += v * v;
      integral[curOff + x + 1] = integral[prevOff + x + 1] + rSum;
      integralSq[curOff + x + 1] = integralSq[prevOff + x + 1] + rSq;
    }
  }
  const half = win >> 1;
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(h - 1, y + half);
    const o0 = y0 * W;
    const o1 = (y1 + 1) * W;
    const outRow = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(w - 1, x + half);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum = integral[o1 + x1 + 1] - integral[o0 + x1 + 1] - integral[o1 + x0] + integral[o0 + x0];
      const sq = integralSq[o1 + x1 + 1] - integralSq[o0 + x1 + 1] - integralSq[o1 + x0] + integralSq[o0 + x0];
      const mean = sum / area;
      const variance = Math.max(0, sq / area - mean * mean);
      const sd = Math.sqrt(variance);
      const thresh = mean * (1 + k * (sd / 128 - 1));
      out[outRow + x] = gray[outRow + x] < thresh ? 0 : 255;
    }
  }
  return out;
}

function formatZxingResult(result) {
  if (!result) return null;
  const rawValue = String(result.getText?.() || '').trim();
  if (!rawValue) return null;
  const fmtEnum = result.getBarcodeFormat?.();
  return { rawValue, format: ZXING_FORMAT_NAMES[fmtEnum] || 'code' };
}

function tryZxingGray(gray, w, h) {
  if (!gray || w < 20 || h < 8) return null;
  const { oneD, oneDHints, twoD, twoDHints } = getZxingReaders();
  const source = new RGBLuminanceSource(gray, w, h);
  for (const Binarizer of [GlobalHistogramBinarizer, HybridBinarizer]) {
    const bitmap = new BinaryBitmap(new Binarizer(source));
    try {
      const res = formatZxingResult(oneD.decode(bitmap, oneDHints));
      if (res) return res;
    } catch (_) {
      /* no 1D match */
    } finally {
      try { oneD.reset(); } catch (_) { /* ignore */ }
    }
  }
  const hybridBitmap = new BinaryBitmap(new HybridBinarizer(source));
  for (const reader of twoD) {
    try {
      const res = formatZxingResult(reader.decode(hybridBitmap, twoDHints));
      if (res) return res;
    } catch (_) {
      /* no 2D match */
    } finally {
      try { reader.reset(); } catch (_) { /* ignore */ }
    }
  }
  return null;
}

function tryZxingBothOrientations(gray, w, h) {
  const hit = tryZxingGray(gray, w, h);
  if (hit) return hit;
  const rot = rotateGray90(gray, w, h);
  return tryZxingGray(rot.data, rot.w, rot.h);
}

function decode1DFallbackFromRgba(rgba, width, height, { fast = false } = {}) {
  const hFracs = fast
    ? [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.15, 0.85]
    : [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.25, 0.75, 0.2, 0.8, 0.16, 0.84, 0.12, 0.88, 0.08, 0.92];
  const vFracs = fast
    ? [0.5, 0.4, 0.6, 0.3, 0.7, 0.22, 0.78, 0.18, 0.82]
    : hFracs;

  const scanOrientation = (horizontal, fracs) => {
    const len = horizontal ? width : height;
    const span = horizontal ? height : width;
    if (len < 60 || span < 8) return null;
    const winA = Math.min(46, Math.max(14, Math.round(len * 0.035)));
    const winB = Math.min(64, Math.max(20, Math.round(len * 0.06)));

    for (const frac of fracs) {
      const idx = Math.min(span - 1, Math.max(0, Math.round(span * frac)));
      const gray = extractBandGray(rgba, width, height, idx, horizontal);
      const runsA = rowToAdaptiveRuns(gray, len, winA, 5);
      const hitA = tryDecodeRuns(runsA);
      if (hitA) return hitA;

      const runsB = rowToAdaptiveRuns(gray, len, winB, 1);
      const hitB = tryDecodeRuns(runsB);
      if (hitB) return hitB;
    }
    return null;
  };

  return scanOrientation(true, hFracs) || scanOrientation(false, vFracs);
}

export function decode1DBarcodeFromRgba(rgba, width, height, { fast = false } = {}) {
  if (!rgba || width < 48 || height < 8) return null;

  const gray = rgbaToGray(rgba, width, height);

  // Fast live-camera pass order: raw -> 90° -> contrast stretch -> macro downscale -> scanline fallback
  if (fast) {
    const hitRaw = tryZxingBothOrientations(gray, width, height);
    if (hitRaw) return hitRaw;

    const stretched = stretchGray(gray);
    const hitStretch = tryZxingGray(stretched, width, height);
    if (hitStretch) return hitStretch;

    if (Math.max(width, height) >= 480) {
      const ds = downsampleGray(gray, width, height, 0.6);
      const hitDs = tryZxingGray(ds.data, ds.w, ds.h);
      if (hitDs) return hitDs;
    }

    return decode1DFallbackFromRgba(rgba, width, height, { fast: true });
  }

  // Thorough photo-import pass order (qrfixer-inspired preprocessing pipeline)
  const hitRaw = tryZxingBothOrientations(gray, width, height);
  if (hitRaw) return hitRaw;

  if (Math.max(width, height) >= 480) {
    const ds = downsampleGray(gray, width, height, 0.55);
    const hitDs = tryZxingBothOrientations(ds.data, ds.w, ds.h);
    if (hitDs) return hitDs;
  }

  const stretched = stretchGray(gray);
  const hitStretch = tryZxingBothOrientations(stretched, width, height);
  if (hitStretch) return hitStretch;

  const otsu = otsuBinarize(stretched);
  const hitOtsu = tryZxingBothOrientations(otsu, width, height);
  if (hitOtsu) return hitOtsu;

  const sharp = unsharpGray(stretched, width, height);
  const hitSharp = tryZxingGray(sharp, width, height);
  if (hitSharp) return hitSharp;

  const sauvola = sauvolaBinarize(gray, width, height, 31, 0.2);
  const hitSauvola = tryZxingBothOrientations(sauvola, width, height);
  if (hitSauvola) return hitSauvola;

  const crop = cropGrayCenter(gray, width, height, 0.65);
  const hitCrop = tryZxingBothOrientations(crop.data, crop.w, crop.h)
    || tryZxingBothOrientations(stretchGray(crop.data), crop.w, crop.h);
  if (hitCrop) return hitCrop;

  return decode1DFallbackFromRgba(rgba, width, height, { fast: false });
}

export const decodeBarcodeFromRgba = decode1DBarcodeFromRgba;

let cachedNativeDetector = undefined;

async function getNativeBarcodeDetector() {
  if (cachedNativeDetector !== undefined) return cachedNativeDetector;
  if (typeof globalThis.BarcodeDetector !== 'function') {
    cachedNativeDetector = null;
    return null;
  }
  const desired = ['ean_13', 'upc_a', 'upc_e', 'ean_8', 'code_128', 'code_39', 'itf', 'codabar', 'data_matrix', 'qr_code'];
  try {
    let formats = desired;
    if (typeof globalThis.BarcodeDetector.getSupportedFormats === 'function') {
      const supported = await globalThis.BarcodeDetector.getSupportedFormats();
      if (!Array.isArray(supported) || !supported.length) {
        cachedNativeDetector = null;
        return null;
      }
      const allowed = new Set(supported);
      formats = desired.filter((f) => allowed.has(f));
      if (!formats.length) {
        cachedNativeDetector = null;
        return null;
      }
    }
    cachedNativeDetector = new globalThis.BarcodeDetector({ formats });
    return cachedNativeDetector;
  } catch (_) {
    cachedNativeDetector = null;
    return null;
  }
}

function renderCropToCanvas(sourceCanvas, cropRatio = 1, maxEdge = 1500) {
  const sw = Math.max(1, Math.round(sourceCanvas.width * cropRatio));
  const sh = Math.max(1, Math.round(sourceCanvas.height * cropRatio));
  const sx = Math.round((sourceCanvas.width - sw) / 2);
  const sy = Math.round((sourceCanvas.height - sh) / 2);
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  const ctx = work.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    releaseCanvas(work);
    return null;
  }
  ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, w, h);
  return { work, ctx, w, h };
}

/**
 * Detect a barcode from a canvas using filtered native BarcodeDetector when available,
 * falling back to ZXing + qrfixer multi-pass preprocessing offline.
 */
export async function detectBarcodeFromCanvas(sourceCanvas, { fast = false } = {}) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return null;

  const nativeDetector = await getNativeBarcodeDetector();
  if (nativeDetector) {
    try {
      const found = await nativeDetector.detect(sourceCanvas);
      if (Array.isArray(found) && found.length && found[0]?.rawValue) {
        return { rawValue: String(found[0].rawValue).trim(), format: String(found[0].format || 'native') };
      }
    } catch (_) {
      /* fall through */
    }
  }

  const maxEdge = fast ? 1024 : 1500;
  const full = renderCropToCanvas(sourceCanvas, 1, maxEdge);
  if (full) {
    try {
      const frame = full.ctx.getImageData(0, 0, full.w, full.h);
      return decode1DBarcodeFromRgba(frame.data, full.w, full.h, { fast });
    } catch (_) {
      return null;
    } finally {
      releaseCanvas(full.work);
    }
  }

  return null;
}
