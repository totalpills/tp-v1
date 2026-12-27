// Structured drug name, dose/unit parsing, and autofill catalog helpers (offline).

export const DOSE_UNITS = [
  { value: 'mg', label: 'mg' },
  { value: 'mcg', label: 'mcg (µg)' },
  { value: 'g', label: 'g' },
  { value: 'mL', label: 'mL' },
  { value: 'IU', label: 'IU' },
  { value: 'mEq', label: 'mEq' },
  { value: '%', label: '%' },
  { value: 'units', label: 'units' },
  { value: 'mg/mL', label: 'mg/mL' }
];

const UNIT_ALIAS_MAP = new Map([
  ['mg', 'mg'],
  ['milligram', 'mg'],
  ['milligrams', 'mg'],
  ['mcg', 'mcg'],
  ['ug', 'mcg'],
  ['µg', 'mcg'],
  ['μg', 'mcg'],
  ['micro', 'mcg'],
  ['microgram', 'mcg'],
  ['micrograms', 'mcg'],
  ['g', 'g'],
  ['gm', 'g'],
  ['gram', 'g'],
  ['grams', 'g'],
  ['ml', 'mL'],
  ['milliliter', 'mL'],
  ['milliliters', 'mL'],
  ['iu', 'IU'],
  ['meq', 'mEq'],
  ['%', '%'],
  ['unit', 'units'],
  ['units', 'units'],
  ['mg/ml', 'mg/mL']
]);

export function normalizeDoseUnit(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return 'mg';
  return UNIT_ALIAS_MAP.get(clean) || 'mg';
}

const DOSE_TOKEN_RE = /(?:^|\s)(\d+(?:\.\d+)?)\s*(mg\/mL|mg\/ml|mcg|µg|μg|ug|micrograms?|micro|milligrams?|mg|grams?|gm|g|milliliters?|ml|iu|meq|units?|%)\b/i;

/**
 * Parse a medication label into structured `{ name, doseValue, doseUnit, suffix }`.
 * Handles examples like:
 *   "Dexedrine Spansule 15 mg" -> { name: "Dexedrine Spansule", doseValue: "15", doseUnit: "mg", suffix: "" }
 *   "Levothyroxine 50 µg"      -> { name: "Levothyroxine", doseValue: "50", doseUnit: "mcg", suffix: "" }
 *   "Vitamin D3 2000 IU"       -> { name: "Vitamin D3", doseValue: "2000", doseUnit: "IU", suffix: "" }
 *   "Lisinopril 10 mg – AM"    -> { name: "Lisinopril", doseValue: "10", doseUnit: "mg", suffix: "AM" }
 */
export function parseDrugLabel(rawLabel) {
  const text = String(rawLabel || '').trim();
  if (!text) return { name: '', doseValue: '', doseUnit: 'mg', suffix: '' };

  const match = text.match(DOSE_TOKEN_RE);
  if (!match) {
    return { name: text, doseValue: '', doseUnit: 'mg', suffix: '' };
  }

  const startIdx = match.index;
  const matchLen = match[0].length;
  const before = text.slice(0, startIdx).trim();
  const after = text.slice(startIdx + matchLen).replace(/^[\s––\-:,]+/, '').trim();
  const doseValue = match[1];
  const doseUnit = normalizeDoseUnit(match[2]);

  if (!before) {
    return { name: text, doseValue: '', doseUnit: 'mg', suffix: '' };
  }
  return { name: before, doseValue, doseUnit, suffix: after };
}

/**
 * Combine drug name, dose amount, and unit into a clean label without duplicating
 * an already-present trailing dose inside `name`.
 */
export function formatDrugLabel(name, doseValue = '', doseUnit = 'mg') {
  const cleanName = String(name || '').trim();
  const cleanDose = String(doseValue || '').trim();
  const unit = normalizeDoseUnit(doseUnit);
  if (!cleanName && !cleanDose) return '';
  if (!cleanDose) return cleanName;
  if (!cleanName) return `${cleanDose} ${unit}`;
  // Avoid duplicating if the name already contains the exact dose + unit token.
  const escapedDose = cleanDose.replace(/\./g, '\\.');
  const escapedUnit = unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dupRe = new RegExp(`\\b${escapedDose}\\s*${escapedUnit}\\b`, 'i');
  if (dupRe.test(cleanName)) return cleanName;
  return `${cleanName} ${cleanDose} ${unit}`;
}

function cleanDisplayDrugName(ref) {
  if (!ref) return '';
  const brand = String(ref.brandName || '').trim();
  if (brand && brand.toLowerCase() !== 'generic' && brand.toLowerCase() !== 'otc supplement') {
    return brand;
  }
  const parsed = parseDrugLabel(ref.label || ref.genericName || '');
  let base = parsed.name || String(ref.genericName || '').trim();
  base = base
    .replace(/\s+(?:Delayed|Extended)\s+Release\b/gi, '')
    .replace(/\s+Oral\s+(?:Tablet|Capsule|Softgel|Solution|Caplet)\b/gi, '')
    .replace(/\s+\[.*?\]\s*$/, '')
    .trim();
  if (base && base === base.toLowerCase()) {
    base = base.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  }
  return base;
}

/**
 * Build a deduplicated autofill catalog from custom medications, user-saved My Pills,
 * and built-in visual/imprint references. User items rank first.
 */
export function buildDrugAutofillCatalog(references = [], customDrugs = []) {
  const byKey = new Map();

  const addEntry = ({ name, brandName = '', genericName = '', drugClass = '', doseValue = '', doseUnit = 'mg', source = 'catalog' }) => {
    const cleanName = String(name || '').trim();
    if (!cleanName) return;
    const key = cleanName.toLowerCase().replace(/\s+/g, ' ');
    const rank = source === 'custom' ? 3 : source === 'user' ? 2 : 1;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = {
        key,
        name: cleanName,
        brandName: String(brandName || '').trim(),
        genericName: String(genericName || '').trim(),
        drugClass: String(drugClass || '').trim(),
        source,
        _rank: rank,
        doses: []
      };
      byKey.set(key, bucket);
    } else if (rank > bucket._rank) {
      bucket.source = source;
      bucket._rank = rank;
      bucket.name = cleanName;
    }
    if (!bucket.brandName && brandName) bucket.brandName = String(brandName).trim();
    if (!bucket.genericName && genericName) bucket.genericName = String(genericName).trim();
    if (!bucket.drugClass && drugClass) bucket.drugClass = String(drugClass).trim();

    const cleanDose = String(doseValue || '').trim();
    if (cleanDose) {
      const unit = normalizeDoseUnit(doseUnit);
      const exists = bucket.doses.some((d) => d.value === cleanDose && d.unit === unit);
      if (!exists) {
        bucket.doses.push({ value: cleanDose, unit, label: `${cleanDose} ${unit}` });
      }
    }
  };

  // 1) User custom medications (highest priority)
  for (const item of customDrugs || []) {
    if (!item?.name) continue;
    addEntry({
      name: item.name,
      brandName: item.brandName || '',
      genericName: item.genericName || '',
      drugClass: item.drugClass || '',
      doseValue: item.doseValue || '',
      doseUnit: item.doseUnit || 'mg',
      source: 'custom'
    });
  }

  // 2) User My Pills references
  for (const ref of references || []) {
    if (!ref || ref.source !== 'user') continue;
    const parsed = parseDrugLabel(ref.label || '');
    const strengthParsed = ref.strength ? parseDrugLabel(`x ${ref.strength}`) : null;
    addEntry({
      name: parsed.name || ref.label,
      brandName: ref.brandName || '',
      genericName: ref.genericName || '',
      drugClass: ref.drugClass || '',
      doseValue: parsed.doseValue || strengthParsed?.doseValue || '',
      doseUnit: parsed.doseValue ? parsed.doseUnit : (strengthParsed?.doseUnit || 'mg'),
      source: 'user'
    });
  }

  // 3) Built-in visual catalog & imprint index
  for (const ref of references || []) {
    if (!ref || ref.source === 'user') continue;
    const displayName = cleanDisplayDrugName(ref);
    const doseValue = ref.doseValue !== undefined && ref.doseValue !== null && String(ref.doseValue) !== ''
      ? String(ref.doseValue)
      : (parseDrugLabel(`x ${ref.strength || ''}`).doseValue || parseDrugLabel(ref.label || '').doseValue);
    const doseUnit = ref.doseUnit
      ? normalizeDoseUnit(ref.doseUnit)
      : (parseDrugLabel(`x ${ref.strength || ''}`).doseValue ? parseDrugLabel(`x ${ref.strength || ''}`).doseUnit : parseDrugLabel(ref.label || '').doseUnit);
    addEntry({
      name: displayName,
      brandName: ref.brandName || '',
      genericName: ref.genericName || '',
      drugClass: ref.drugClass || '',
      doseValue,
      doseUnit,
      source: 'catalog'
    });
    // Also index generic name separately if brand differs (e.g. "Apo-Amphetamine XR" vs "Mixed Salts Amphetamine").
    const generic = String(ref.genericName || '').trim();
    if (generic && generic.toLowerCase() !== displayName.toLowerCase()) {
      addEntry({
        name: generic.replace(/\b[a-z]/g, (ch) => ch.toUpperCase()),
        brandName: displayName,
        genericName: generic,
        drugClass: ref.drugClass || '',
        doseValue,
        doseUnit,
        source: 'catalog'
      });
    }
  }

  return [...byKey.values()]
    .map(({ _rank, ...item }) => {
      item.doses.sort((a, b) => (parseFloat(a.value) || 0) - (parseFloat(b.value) || 0));
      return { ...item, _rank };
    })
    .sort((a, b) => (b._rank - a._rank) || a.name.localeCompare(b.name))
    .map(({ _rank, ...item }) => item);
}

/**
 * Filter autofill catalog entries matching a query across name, brand, generic, or drug class.
 */
export function filterDrugSuggestions(catalog, query, limit = 8) {
  const items = Array.isArray(catalog) ? catalog : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) {
    // Show custom/user drugs first, then top catalog items when input is focused & empty.
    return items.slice(0, limit);
  }
  const scored = [];
  for (const item of items) {
    const nameL = item.name.toLowerCase();
    const brandL = (item.brandName || '').toLowerCase();
    const genL = (item.genericName || '').toLowerCase();
    const clsL = (item.drugClass || '').toLowerCase();
    let score = 0;
    if (nameL.startsWith(q)) score = 100;
    else if (genL.startsWith(q) || brandL.startsWith(q)) score = 85;
    else if (nameL.includes(q)) score = 65;
    else if (genL.includes(q) || brandL.includes(q)) score = 55;
    else if (clsL.includes(q)) score = 35;
    if (score > 0) {
      if (item.source === 'custom') score += 30;
      else if (item.source === 'user') score += 15;
      scored.push({ item, score });
    }
  }
  return scored
    .sort((a, b) => (b.score - a.score) || a.item.name.localeCompare(b.item.name))
    .slice(0, limit)
    .map((x) => x.item);
}
