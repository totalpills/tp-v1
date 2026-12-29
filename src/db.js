import { openDB } from 'idb';
import {
  CONFIDENCE_DEFAULT, CONFIDENCE_MIN, CONFIDENCE_MAX,
  fromSpecDetections, serializeRawDetections, deserializeRawDetections,
  visibleDetections, toSpecDetections, normalizeRoiRect, summarizeTabletCounts
} from './vision/detections.js';
import { decodeEmbedding } from './vision/embedding.js';
import { localDateKey, uid, clamp } from './utils/format.js';
import {
  VAULT_ITERATIONS, VaultLockedError, isValidPassphrase,
  deriveVaultKey, randomSaltHex,
  setActiveVaultKey, getActiveVaultKey, clearActiveVaultKey, isVaultUnlocked,
  encryptEnvelope, decryptEnvelope, isEncryptedEnvelope,
  isEncryptedBackup, encryptBackupPayload, decryptBackupPayload
} from './security/vault.js';
import {
  isWebAuthnPrfSupported, createPasskeyVaultWrap, unlockVaultKeyWithPasskeyMeta
} from './security/passkey.js';

export {
  VAULT_ITERATIONS, VaultLockedError, isValidPassphrase,
  isVaultUnlocked, isEncryptedBackup, encryptBackupPayload, decryptBackupPayload,
  isWebAuthnPrfSupported
};

export const DB_NAME = 'beanscanner';
export const DB_VERSION = 1;
export const BACKUP_SCHEMA_VERSION = 1;
export const STORE_NAMES = ['scans', 'stats', 'activeSession', 'settings', 'references'];

export class BackupValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackupValidationError';
  }
}

let dbPromise = null;

function hasIndexedDb() {
  return typeof indexedDB !== 'undefined';
}

export function resetDbConnection() {
  dbPromise = null;
}

export function openDb() {
  if (!hasIndexedDb()) return Promise.reject(new Error('IndexedDB is not available on this device.'));
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('scans')) {
          const scans = db.createObjectStore('scans', { keyPath: 'id' });
          scans.createIndex('byTimestamp', 'timestamp');
        }
        if (!db.objectStoreNames.contains('stats')) db.createObjectStore('stats', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('activeSession')) db.createObjectStore('activeSession', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('references')) db.createObjectStore('references', { keyPath: 'id' });
      },
      blocked() {
        try {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('beanscanner:db-blocked'));
          }
        } catch (_) { /* ignore */ }
      },
      blocking() {
        try { dbPromise?.then((d) => d.close?.()).catch(() => {}); } catch (_) { /* ignore */ }
        dbPromise = null;
      },
      terminated() { dbPromise = null; }
    }).catch((err) => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

export function emptyStats() {
  return {
    key: 'global',
    lifetimeTotalPills: 0,
    totalScans: 0,
    dailyTotals: {},
    pillTypeCounts: {},
    resetAt: null,
    updatedAt: null
  };
}

export function normalizeLabelKey(label) {
  return String(label || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function computeStatsContribution(scan) {
  const count = Math.max(0, Math.round(Number(scan.count) || 0));
  const timestamp = scan.timestamp || new Date().toISOString();
  const dateKey = localDateKey(new Date(timestamp));
  const labels = new Map();
  const addLabel = (rawLabel, pills) => {
    const label = String(rawLabel || '').trim().slice(0, 200);
    if (!label || pills <= 0) return;
    const key = normalizeLabelKey(label);
    const prev = labels.get(key) || { label, pills: 0 };
    prev.label = label;
    prev.pills += pills;
    labels.set(key, prev);
  };

  if (String(scan.label || '').trim()) {
    addLabel(scan.label, count);
  } else {
    const trays = Array.isArray(scan.trays) && scan.trays.length ? scan.trays : [];
    for (const tray of trays) {
      const identified = tray && tray.identifiedPill;
      if (identified && String(identified.confirmedLabel || '').trim()) {
        addLabel(identified.confirmedLabel, 1);
      }
    }
    if (!trays.length && scan.identifiedPill && String(scan.identifiedPill.confirmedLabel || '').trim()) {
      addLabel(scan.identifiedPill.confirmedLabel, 1);
    }
  }

  return { count, dateKey, timestamp, labels: [...labels.values()] };
}

/** Apply (+1) or reverse (-1) a scan's contribution against a stats object. */
export function applyStatsContribution(statsInput, contribution, sign = 1) {
  const stats = statsInput ? { ...statsInput } : emptyStats();
  stats.dailyTotals = { ...(stats.dailyTotals || {}) };
  stats.pillTypeCounts = { ...(stats.pillTypeCounts || {}) };
  if (!contribution) return stats;

  const count = Math.max(0, Math.round(Number(contribution.count) || 0));
  stats.lifetimeTotalPills = Math.max(0, (Number(stats.lifetimeTotalPills) || 0) + sign * count);
  stats.totalScans = Math.max(0, (Number(stats.totalScans) || 0) + sign);

  if (contribution.dateKey) {
    const prevDay = stats.dailyTotals[contribution.dateKey] || { pillsCounted: 0, scanCount: 0 };
    const nextDay = {
      pillsCounted: Math.max(0, (Number(prevDay.pillsCounted) || 0) + sign * count),
      scanCount: Math.max(0, (Number(prevDay.scanCount) || 0) + sign)
    };
    if (nextDay.pillsCounted === 0 && nextDay.scanCount === 0) delete stats.dailyTotals[contribution.dateKey];
    else stats.dailyTotals[contribution.dateKey] = nextDay;
  }

  for (const item of contribution.labels || []) {
    const key = normalizeLabelKey(item.label);
    if (!key) continue;
    const prev = stats.pillTypeCounts[key] || { label: item.label, scanCount: 0, totalPills: 0, lastSeen: null };
    const next = {
      label: String(item.label).slice(0, 200),
      scanCount: Math.max(0, (Number(prev.scanCount) || 0) + sign),
      totalPills: Math.max(0, (Number(prev.totalPills) || 0) + sign * Math.max(0, Math.round(Number(item.pills) || 0))),
      lastSeen: sign > 0 ? (contribution.timestamp || new Date().toISOString()) : prev.lastSeen
    };
    if (next.scanCount === 0 && next.totalPills === 0) delete stats.pillTypeCounts[key];
    else stats.pillTypeCounts[key] = next;
  }
  stats.updatedAt = new Date().toISOString();
  return stats;
}

async function isVaultEnabledInternal() {
  const db = await openDb();
  const row = await db.get('settings', 'vault');
  return Boolean(row && row.value && row.value.enabled);
}

function requireUnlockedKey() {
  const key = getActiveVaultKey();
  if (!key) throw new VaultLockedError();
  return key;
}

async function decodeScanRow(row, vaultEnabled, key) {
  if (!row) return null;
  if (isEncryptedEnvelope(row)) {
    if (!key) throw new VaultLockedError();
    return decryptEnvelope(key, `scans:${row.id}`, row);
  }
  if (vaultEnabled && !key) throw new VaultLockedError();
  return row;
}

async function decodeStatsRow(row, vaultEnabled, key) {
  if (!row) return emptyStats();
  if (isEncryptedEnvelope(row)) {
    if (!key) throw new VaultLockedError();
    const dec = await decryptEnvelope(key, 'stats:global', row);
    return { ...emptyStats(), ...dec, dailyTotals: { ...(dec.dailyTotals || {}) }, pillTypeCounts: { ...(dec.pillTypeCounts || {}) } };
  }
  if (vaultEnabled && !key) throw new VaultLockedError();
  return { ...emptyStats(), ...row, dailyTotals: { ...(row.dailyTotals || {}) }, pillTypeCounts: { ...(row.pillTypeCounts || {}) } };
}

async function encodeScanRow(record, vaultEnabled, key) {
  if (!vaultEnabled) return record;
  if (!key) throw new VaultLockedError();
  const env = await encryptEnvelope(key, `scans:${record.id}`, record);
  return { id: record.id, timestamp: record.timestamp, ...env };
}

async function encodeStatsRow(stats, vaultEnabled, key) {
  if (!vaultEnabled) return stats;
  if (!key) throw new VaultLockedError();
  const env = await encryptEnvelope(key, 'stats:global', stats);
  return { key: 'global', ...env };
}

export async function getStats() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const stats = await db.get('stats', 'global');
  return decodeStatsRow(stats, vaultEnabled, key);
}

/** Normalise a tray from editor/save input, keeping blobs when provided. */
export function normalizeTray(tray, threshold = CONFIDENCE_DEFAULT, existing = null) {
  const width = Math.max(1, Math.round(Number(tray.width) || existing?.width || 1));
  const height = Math.max(1, Math.round(Number(tray.height) || existing?.height || 1));
  let raw;
  if (Array.isArray(tray.rawDetections) && tray.rawDetections.length) {
    raw = deserializeRawDetections(tray.rawDetections, { prefix: tray.id || uid('det') });
  } else if (Array.isArray(tray.rawDetections)) {
    raw = [];
  } else if (Array.isArray(tray.detections)) {
    raw = fromSpecDetections(tray.detections);
  } else if (existing && Array.isArray(existing.rawDetections)) {
    raw = deserializeRawDetections(existing.rawDetections, { prefix: existing.id || 'det' });
  } else {
    raw = [];
  }
  const clamped = raw.map((d) => ({
    ...d,
    x1: clamp(d.x1, 0, width), y1: clamp(d.y1, 0, height),
    x2: clamp(d.x2, 0, width), y2: clamp(d.y2, 0, height)
  })).filter((d) => d.x2 > d.x1 && d.y2 > d.y1);
  const roi = normalizeRoiRect(tray.roi ?? existing?.roi ?? null, width, height);
  const visible = visibleDetections(clamped, threshold, roi);
  const summary = summarizeTabletCounts(visible);
  const originalPhoto = tray.originalPhoto instanceof Blob ? tray.originalPhoto : (existing?.originalPhoto instanceof Blob ? existing.originalPhoto : null);
  const thumbnail = tray.thumbnail instanceof Blob ? tray.thumbnail : (existing?.thumbnail instanceof Blob ? existing.thumbnail : null);

  let identifiedPill = null;
  const srcId = tray.identifiedPill;
  if (srcId && typeof srcId === 'object') {
    identifiedPill = {
      cropBlob: srcId.cropBlob instanceof Blob ? srcId.cropBlob : (existing?.identifiedPill?.cropBlob instanceof Blob ? existing.identifiedPill.cropBlob : null),
      cropWidth: Number.isFinite(Number(srcId.cropWidth)) ? Number(srcId.cropWidth) : (existing?.identifiedPill?.cropWidth ?? null),
      cropHeight: Number.isFinite(Number(srcId.cropHeight)) ? Number(srcId.cropHeight) : (existing?.identifiedPill?.cropHeight ?? null),
      suggestions: Array.isArray(srcId.suggestions) ? srcId.suggestions.slice(0, 10) : [],
      confirmedLabel: String(srcId.confirmedLabel || '').slice(0, 200),
      notes: String(srcId.notes || '').slice(0, 2000),
      selectedDetectionId: srcId.selectedDetectionId || null,
      status: srcId.status || 'idle'
    };
  }

  return {
    id: tray.id || existing?.id || uid('tray'),
    width,
    height,
    originalPhoto,
    thumbnail,
    rawDetections: serializeRawDetections(clamped),
    detections: toSpecDetections(visible),
    count: summary.count,
    wholeCount: summary.wholeCount,
    halfCount: summary.halfCount,
    tabletTotal: summary.tabletTotal,
    roi,
    identifiedPill
  };
}

/** Build a full IndexedDB scan record (top-level aliases included for spec compliance). */
export function buildScanRecord(scan, existing = null) {
  const threshold = clamp(Number(scan.confidenceThreshold ?? existing?.confidenceThreshold ?? CONFIDENCE_DEFAULT), CONFIDENCE_MIN, CONFIDENCE_MAX);
  const incomingTrays = Array.isArray(scan.trays) && scan.trays.length ? scan.trays : null;
  let trays = [];
  if (incomingTrays) {
    trays = incomingTrays.map((t, i) => normalizeTray(t, threshold, existing?.trays?.[i] || null));
  } else if (existing?.trays?.length) {
    trays = existing.trays.map((t) => normalizeTray(t, threshold, t));
  }
  const now = new Date().toISOString();
  const count = trays.reduce((sum, t) => sum + t.count, 0);
  const halfCount = trays.reduce((sum, t) => sum + (Number(t.halfCount) || 0), 0);
  const tabletTotal = Number(trays.reduce((sum, t) => sum + (Number(t.tabletTotal ?? t.count) || 0), 0).toFixed(1));
  const rawTarget = scan.targetCount !== undefined ? scan.targetCount : existing?.targetCount;
  const targetCount = Number(rawTarget) > 0 ? Number(Number(rawTarget).toFixed(1)) : null;
  const verifierInitials = String(scan.verifierInitials ?? existing?.verifierInitials ?? '').trim().slice(0, 16);
  const doubleCountVerified = Boolean(scan.doubleCountVerified ?? existing?.doubleCountVerified ?? false);
  const secondVerifierInitials = doubleCountVerified
    ? String(scan.secondVerifierInitials ?? existing?.secondVerifierInitials ?? '').trim().slice(0, 16)
    : '';
  const outlierCount = trays.reduce((sum, t) => {
    const raw = deserializeRawDetections(t.rawDetections || [], { prefix: t.id || 'det' });
    const vis = visibleDetections(raw, threshold, t.roi || null);
    return sum + vis.filter((d) => d.outlier).length;
  }, 0);
  const first = trays[0] || null;
  return {
    id: scan.id || existing?.id || uid('scan'),
    timestamp: scan.timestamp || existing?.timestamp || now,
    createdAt: existing?.createdAt || scan.createdAt || now,
    updatedAt: now,
    label: String(scan.label ?? existing?.label ?? '').slice(0, 200).trim(),
    notes: String(scan.notes ?? existing?.notes ?? '').slice(0, 2000).trim(),
    verifierInitials,
    doubleCountVerified,
    secondVerifierInitials,
    outlierCount,
    count,
    halfCount,
    tabletTotal,
    targetCount,
    confidenceThreshold: threshold,
    batchId: scan.batchId || existing?.batchId || null,
    trays,
    // Spec-shaped top-level aliases (first tray) for quick consumers.
    originalPhoto: first?.originalPhoto || null,
    thumbnail: first?.thumbnail || null,
    detections: first?.detections || [],
    trayCount: trays.length,
    photoPurged: Boolean(existing?.photoPurged && !trays.some((t) => t.originalPhoto)),
    photoPurgedAt: existing?.photoPurgedAt || null,
    statsContribution: null
  };
}

export async function saveScan(scan) {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const existingRaw = scan.id ? await db.get('scans', scan.id) : null;
  const existing = existingRaw ? await decodeScanRow(existingRaw, vaultEnabled, key) : null;
  const record = buildScanRecord(scan, existing || null);
  const statsRaw = await db.get('stats', 'global');
  let stats = await decodeStatsRow(statsRaw, vaultEnabled, key);
  if (existing?.statsContribution) stats = applyStatsContribution(stats, existing.statsContribution, -1);
  const contribution = computeStatsContribution(record);
  stats = applyStatsContribution(stats, contribution, +1);
  record.statsContribution = contribution;
  const encodedRecord = await encodeScanRow(record, vaultEnabled, key);
  const encodedStats = await encodeStatsRow(stats, vaultEnabled, key);
  const tx = db.transaction(['scans', 'stats'], 'readwrite');
  await tx.objectStore('scans').put(encodedRecord);
  await tx.objectStore('stats').put(encodedStats);
  await tx.done;
  return record;
}

export async function getScan(id) {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const row = await db.get('scans', id);
  return decodeScanRow(row, vaultEnabled, key);
}

export async function getAllScans() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const rows = await db.getAll('scans');
  const scans = [];
  for (const row of rows) {
    scans.push(await decodeScanRow(row, vaultEnabled, key));
  }
  return scans.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

export async function saveScanDetails(id, { label, notes, verifierInitials, doubleCountVerified, secondVerifierInitials }) {
  const existing = await getScan(id);
  if (!existing) throw new Error('Scan not found');
  const next = { ...existing, label, notes, trays: existing.trays };
  if (verifierInitials !== undefined) next.verifierInitials = verifierInitials;
  if (doubleCountVerified !== undefined) next.doubleCountVerified = Boolean(doubleCountVerified);
  if (secondVerifierInitials !== undefined) next.secondVerifierInitials = secondVerifierInitials;
  return saveScan(next);
}

export async function deleteScan(id) {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const existingRaw = await db.get('scans', id);
  if (!existingRaw) return false;
  const existing = await decodeScanRow(existingRaw, vaultEnabled, key);
  const statsRaw = await db.get('stats', 'global');
  let stats = await decodeStatsRow(statsRaw, vaultEnabled, key);
  if (existing.statsContribution) stats = applyStatsContribution(stats, existing.statsContribution, -1);
  const encodedStats = await encodeStatsRow(stats, vaultEnabled, key);
  const tx = db.transaction(['scans', 'stats'], 'readwrite');
  await tx.objectStore('stats').put(encodedStats);
  await tx.objectStore('scans').delete(id);
  await tx.done;
  return true;
}

export async function resetStats() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const rawScans = await db.getAll('scans');
  const updates = [];
  for (const row of rawScans) {
    const scan = await decodeScanRow(row, vaultEnabled, key);
    if (scan.statsContribution) {
      scan.statsContribution = null;
      updates.push(await encodeScanRow(scan, vaultEnabled, key));
    }
  }
  const fresh = emptyStats();
  fresh.resetAt = new Date().toISOString();
  fresh.updatedAt = fresh.resetAt;
  const encodedStats = await encodeStatsRow(fresh, vaultEnabled, key);
  const tx = db.transaction(['scans', 'stats'], 'readwrite');
  const scansStore = tx.objectStore('scans');
  for (const rec of updates) await scansStore.put(rec);
  await tx.objectStore('stats').put(encodedStats);
  await tx.done;
  return fresh;
}

/** Recompute cumulative stats strictly from saved scans to heal any delta drift. */
export async function rebuildStatsFromScans() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const prevRaw = await db.get('stats', 'global');
  const prev = await decodeStatsRow(prevRaw, vaultEnabled, key);
  const rawScans = await db.getAll('scans');
  let fresh = emptyStats();
  fresh.resetAt = prev.resetAt || null;

  let scansProcessed = 0;
  const updates = [];
  for (const row of rawScans) {
    const scan = await decodeScanRow(row, vaultEnabled, key);
    const contribution = computeStatsContribution(scan);
    fresh = applyStatsContribution(fresh, contribution, +1);
    const prevJson = JSON.stringify(scan.statsContribution || null);
    const nextJson = JSON.stringify(contribution);
    if (prevJson !== nextJson) {
      scan.statsContribution = contribution;
      updates.push(await encodeScanRow(scan, vaultEnabled, key));
    }
    scansProcessed += 1;
  }

  const drifted = (
    Number(prev.lifetimeTotalPills || 0) !== Number(fresh.lifetimeTotalPills || 0) ||
    Number(prev.totalScans || 0) !== Number(fresh.totalScans || 0)
  );
  fresh.updatedAt = new Date().toISOString();
  const encodedStats = await encodeStatsRow(fresh, vaultEnabled, key);
  const tx = db.transaction(['scans', 'stats'], 'readwrite');
  const scansStore = tx.objectStore('scans');
  for (const rec of updates) await scansStore.put(rec);
  await tx.objectStore('stats').put(encodedStats);
  await tx.done;
  return { stats: fresh, scansProcessed, drifted };
}

/** Remove full-resolution blobs older than `days`, keeping counts, stats and thumbnails. */
export async function purgeOldPhotos(days) {
  const cutoffDays = Number(days);
  if (!Number.isFinite(cutoffDays) || cutoffDays <= 0) return { purged: 0, freedScans: 0 };
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const cutoff = Date.now() - cutoffDays * 86400000;
  const rawScans = await db.getAll('scans');
  const updates = [];
  let purged = 0;
  let freedScans = 0;
  for (const row of rawScans) {
    const scan = await decodeScanRow(row, vaultEnabled, key);
    const scanTime = new Date(scan.timestamp).getTime();
    if (scanTime < cutoff && !scan.photoPurged) {
      let hadFullRes = false;
      const trays = (scan.trays || []).map((tray) => {
        const next = { ...tray };
        if (next.originalPhoto) { next.originalPhoto = null; hadFullRes = true; }
        if (next.identifiedPill?.cropBlob) {
          next.identifiedPill = { ...next.identifiedPill, cropBlob: null };
          hadFullRes = true;
        }
        return next;
      });
      if (hadFullRes) {
        scan.trays = trays;
        scan.originalPhoto = null;
        scan.photoPurged = true;
        scan.photoPurgedAt = new Date().toISOString();
        updates.push(await encodeScanRow(scan, vaultEnabled, key));
        purged += 1;
        freedScans += 1;
      }
    }
  }
  if (updates.length) {
    const tx = db.transaction('scans', 'readwrite');
    const scansStore = tx.objectStore('scans');
    for (const rec of updates) await scansStore.put(rec);
    await tx.done;
  }
  return { purged, freedScans };
}

export async function getRemovablePhotoStats(days) {
  const scans = await getAllScans();
  const cutoffDays = Number(days);
  if (!Number.isFinite(cutoffDays) || cutoffDays <= 0) return { scans: 0 };
  const cutoff = Date.now() - cutoffDays * 86400000;
  return { scans: scans.filter((s) => new Date(s.timestamp).getTime() < cutoff && !s.photoPurged).length };
}

// ---------------------------------------------------------------------------
// Active session auto-restore
// ---------------------------------------------------------------------------

export async function saveActiveSession(session) {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const payload = { ...session, key: 'active', updatedAt: new Date().toISOString() };
  if (vaultEnabled) {
    const key = requireUnlockedKey();
    const env = await encryptEnvelope(key, 'activeSession:active', payload);
    await db.put('activeSession', { key: 'active', ...env });
    return;
  }
  await db.put('activeSession', payload);
}

export async function getActiveSession() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const row = await db.get('activeSession', 'active');
  if (!row) return null;
  if (isEncryptedEnvelope(row)) {
    const key = requireUnlockedKey();
    return decryptEnvelope(key, 'activeSession:active', row);
  }
  if (vaultEnabled && !getActiveVaultKey()) throw new VaultLockedError();
  return row;
}

export async function clearActiveSession() {
  const db = await openDb();
  await db.delete('activeSession', 'active');
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getSetting(key, fallback = null) {
  const db = await openDb();
  const row = await db.get('settings', key);
  return row ? row.value : fallback;
}

export async function setSetting(key, value) {
  const db = await openDb();
  await db.put('settings', { key, value });
  return value;
}

export async function getPreferences() {
  const prefs = await getSetting('preferences', {});
  return {
    retentionDays: 0,
    autoLockMinutes: 0,
    highResZoom: true,
    overlayStyle: 'dots',
    dotSizeScale: 1,
    dotColor: '',
    markerPalette: 'default',
    markerSize: 'md',
    preferredCameraId: '',
    cameraRotation: 0,
    cameraMirror: false,
    stickyRoi: false,
    savedRoiNorm: null,
    ...(prefs && typeof prefs === 'object' ? prefs : {})
  };
}

export async function savePreferences(patch) {
  const current = await getPreferences();
  const next = { ...current, ...patch };
  await setSetting('preferences', next);
  return next;
}

// ---------------------------------------------------------------------------
// Custom Medications (user-defined autofill drug catalog; vault-encrypted)
// ---------------------------------------------------------------------------

async function decodeCustomDrugsRow(row, vaultEnabled, key) {
  if (!row || !row.value) return [];
  if (isEncryptedEnvelope(row.value)) {
    if (!key) throw new VaultLockedError();
    const dec = await decryptEnvelope(key, 'settings:customDrugs', row.value);
    return Array.isArray(dec) ? dec : [];
  }
  if (vaultEnabled && !key) throw new VaultLockedError();
  return Array.isArray(row.value) ? row.value : [];
}

export async function getCustomDrugs() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const row = await db.get('settings', 'customDrugs');
  const list = await decodeCustomDrugsRow(row, vaultEnabled, key);
  return list.sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
}

export async function saveCustomDrug(entry) {
  const name = String(entry?.name || '').trim().slice(0, 160);
  if (!name) throw new Error('Medication name is required.');
  const doseValue = String(entry?.doseValue || '').trim().slice(0, 20);
  const doseUnit = String(entry?.doseUnit || 'mg').trim().slice(0, 16) || 'mg';
  const brandName = String(entry?.brandName || '').trim().slice(0, 120);
  const drugClass = String(entry?.drugClass || '').trim().slice(0, 80);
  const imprint = String(entry?.imprint || '').trim().slice(0, 120);
  const notes = String(entry?.notes || '').trim().slice(0, 500);
  const now = new Date().toISOString();

  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const row = await db.get('settings', 'customDrugs');
  const list = await decodeCustomDrugsRow(row, vaultEnabled, key);

  const matchKey = `${name.toLowerCase()}|${doseValue.toLowerCase()}|${doseUnit.toLowerCase()}`;
  const idx = list.findIndex((item) =>
    (entry?.id && item.id === entry.id) ||
    (`${String(item.name || '').toLowerCase()}|${String(item.doseValue || '').toLowerCase()}|${String(item.doseUnit || 'mg').toLowerCase()}` === matchKey)
  );

  const saved = {
    id: idx >= 0 ? list[idx].id : (entry?.id || uid('cdrug')),
    name,
    brandName,
    drugClass,
    doseValue,
    doseUnit,
    imprint,
    barcode: String(entry?.barcode !== undefined ? entry.barcode : (idx >= 0 ? (list[idx].barcode || '') : '')).trim().slice(0, 80),
    notes,
    createdAt: idx >= 0 ? (list[idx].createdAt || now) : now,
    updatedAt: now
  };
  const next = [...list];
  if (idx >= 0) next[idx] = saved;
  else next.push(saved);

  if (vaultEnabled) {
    const env = await encryptEnvelope(key, 'settings:customDrugs', next);
    await db.put('settings', { key: 'customDrugs', value: env });
  } else {
    await db.put('settings', { key: 'customDrugs', value: next });
  }
  return saved;
}

export async function deleteCustomDrug(id) {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const row = await db.get('settings', 'customDrugs');
  const list = await decodeCustomDrugsRow(row, vaultEnabled, key);
  const next = list.filter((item) => item.id !== id);
  if (next.length === list.length) return false;
  if (vaultEnabled) {
    const env = await encryptEnvelope(key, 'settings:customDrugs', next);
    await db.put('settings', { key: 'customDrugs', value: env });
  } else {
    await db.put('settings', { key: 'customDrugs', value: next });
  }
  return true;
}

// ---------------------------------------------------------------------------
// Cycle-count checklist session (optionally encrypted inside vault)
// ---------------------------------------------------------------------------

async function decodeCycleCountRow(row, vaultEnabled, key) {
  if (!row || !row.value) return null;
  if (isEncryptedEnvelope(row.value)) {
    if (!key) throw new VaultLockedError();
    const dec = await decryptEnvelope(key, 'settings:cycleCountSession', row.value);
    return dec && typeof dec === 'object' ? dec : null;
  }
  if (vaultEnabled && !key) throw new VaultLockedError();
  return row.value && typeof row.value === 'object' ? row.value : null;
}

export async function getCycleCountSession() {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  const row = await db.get('settings', 'cycleCountSession');
  return decodeCycleCountRow(row, vaultEnabled, key);
}

export async function saveCycleCountSession(session) {
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;
  if (!session) {
    await db.delete('settings', 'cycleCountSession');
    return null;
  }
  if (vaultEnabled) {
    const env = await encryptEnvelope(key, 'settings:cycleCountSession', session);
    await db.put('settings', { key: 'cycleCountSession', value: env });
  } else {
    await db.put('settings', { key: 'cycleCountSession', value: session });
  }
  return session;
}

export async function clearCycleCountSession() {
  const db = await openDb();
  await db.delete('settings', 'cycleCountSession');
}

// ---------------------------------------------------------------------------
// Reference catalog
// ---------------------------------------------------------------------------

export async function seedReferences(payload) {
  if (!payload || !Array.isArray(payload.entries)) return 0;
  const db = await openDb();
  const packHash = payload.thumbnailPack?.sha256 ? payload.thumbnailPack.sha256.slice(0, 12) : '';
  const signature = `v${payload.schemaVersion || 1}:${payload.generatedAt || 'v1'}:${payload.entries.length}:${payload.embeddingDimension || ''}:${packHash}`;
  const storedSig = await getSetting('referencesSignature', null);
  const existing = await db.getAll('references');
  const builtinCount = existing.filter((r) => r && r.source !== 'user').length;
  if (builtinCount > 0 && storedSig === signature) return existing.length;

  const tx = db.transaction('references', 'readwrite');
  const store = tx.objectStore('references');
  // Delete only built-in entries so user-saved "My Pills" references survive upgrades.
  for (const row of existing) {
    if (row && row.source !== 'user') await store.delete(row.id);
  }
  for (const entry of payload.entries) {
    const embedding = decodeEmbedding(entry);
    await store.put({
      id: String(entry.id),
      source: 'builtin',
      ndc: entry.ndc || '',
      label: entry.label || '',
      genericName: entry.genericName || '',
      brandName: entry.brandName || '',
      strength: entry.strength || '',
      imprint: entry.imprint || '',
      manufacturer: entry.manufacturer || '',
      color: entry.color || '',
      colors: Array.isArray(entry.colors) ? entry.colors : [],
      shape: entry.shape || '',
      sizeMm: Number.isFinite(Number(entry.sizeMm)) ? Number(entry.sizeMm) : null,
      aspectRatio: Number.isFinite(Number(entry.aspectRatio)) ? Number(entry.aspectRatio) : null,
      labColors: Array.isArray(entry.labColors) ? entry.labColors : [],
      thumbnail: entry.thumbnail || '',
      thumbnailSlice: Array.isArray(entry.thumbnailSlice) ? entry.thumbnailSlice : null,
      embedding
    });
  }
  await tx.done;
  await setSetting('referencesSignature', signature);
  return payload.entries.length;
}

function normalizeVec(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function vecCos(a, b) {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot;
}

function mergePrototypeEmbeddings(existingList, incomingList, maxPrototypes = 3) {
  const protos = [];
  for (const v of existingList || []) {
    const dec = decodeEmbedding(v);
    if (dec.length) protos.push(normalizeVec(dec));
  }
  for (const v of incomingList || []) {
    const dec = decodeEmbedding(v);
    if (!dec.length) continue;
    const normNew = normalizeVec(dec);
    let bestIdx = -1;
    let bestSim = -1;
    for (let i = 0; i < protos.length; i++) {
      if (protos[i].length !== normNew.length) continue;
      const s = vecCos(protos[i], normNew);
      if (s > bestSim) { bestSim = s; bestIdx = i; }
    }
    if (bestIdx >= 0 && bestSim >= 0.94) {
      // Blend very similar angle/lighting prototype in place to keep prototype bank diverse.
      const blended = new Float32Array(normNew.length);
      for (let i = 0; i < normNew.length; i++) {
        blended[i] = protos[bestIdx][i] * 0.7 + normNew[i] * 0.3;
      }
      protos[bestIdx] = normalizeVec(blended);
    } else if (protos.length < maxPrototypes) {
      protos.push(normNew);
    } else {
      protos.shift();
      protos.push(normNew);
    }
  }
  return protos;
}

export async function saveUserReference(entry) {
  if (!entry || !String(entry.label || '').trim()) throw new Error('A medication label is required.');
  const incomingVecs = [];
  if (Array.isArray(entry.embeddings) && entry.embeddings.length) {
    for (const raw of entry.embeddings) {
      const dec = decodeEmbedding(raw);
      if (dec.length) incomingVecs.push(dec);
    }
  }
  if (!incomingVecs.length) {
    const single = decodeEmbedding(entry);
    if (single.length) incomingVecs.push(single);
  }
  if (!incomingVecs.length) throw new Error('Could not save pill without an embedding vector.');

  const db = await openDb();
  const cleanLabel = String(entry.label || '').trim().slice(0, 200);
  const labelKey = cleanLabel.toLowerCase();

  // Incremental upsert: merge into an existing personal reference with the same label
  // instead of creating duplicate rows on repeated confirmations.
  let existing = null;
  if (entry.id) {
    const byId = await db.get('references', entry.id);
    if (byId && byId.source === 'user') existing = byId;
  }
  if (!existing) {
    const all = await db.getAll('references');
    existing = all.find((r) => r && r.source === 'user' && String(r.label || '').trim().toLowerCase() === labelKey) || null;
  }

  const existingVecs = existing
    ? (Array.isArray(existing.embeddings) && existing.embeddings.length ? existing.embeddings : (existing.embedding ? [existing.embedding] : []))
    : [];
  const mergedEmbeddings = mergePrototypeEmbeddings(existingVecs, incomingVecs, 3);
  const primaryEmbedding = mergedEmbeddings[0] || normalizeVec(incomingVecs[0]);

  const colors = Array.isArray(entry.colors)
    ? entry.colors.map((c) => String(c).toLowerCase()).filter(Boolean).slice(0, 3)
    : (entry.color ? [String(entry.color).toLowerCase()] : (existing?.colors || []));
  const now = new Date().toISOString();
  const record = {
    id: existing?.id || entry.id || uid('user_ref'),
    source: 'user',
    createdAt: existing?.createdAt || entry.createdAt || now,
    updatedAt: now,
    confirmCount: existing ? (Number(existing.confirmCount) || 1) + 1 : 1,
    ndc: String(entry.ndc || existing?.ndc || '').slice(0, 40),
    label: cleanLabel,
    genericName: String(entry.genericName || existing?.genericName || cleanLabel).trim().slice(0, 120),
    brandName: String(entry.brandName || existing?.brandName || '').trim().slice(0, 120),
    strength: String(entry.strength || existing?.strength || '').trim().slice(0, 60),
    drugClass: String(entry.drugClass || existing?.drugClass || '').trim().slice(0, 80),
    form: String(entry.form || existing?.form || '').trim().slice(0, 60),
    imprint: String(entry.imprint || existing?.imprint || '').trim().slice(0, 300),
    manufacturer: String(entry.manufacturer || existing?.manufacturer || '').trim().slice(0, 120),
    color: String(entry.color || colors[0] || existing?.color || '').trim().slice(0, 60),
    colors,
    shape: String(entry.shape || existing?.shape || '').trim().slice(0, 40),
    sizeMm: Number.isFinite(Number(entry.sizeMm)) ? Number(entry.sizeMm) : (existing?.sizeMm ?? null),
    aspectRatio: Number.isFinite(Number(entry.aspectRatio)) ? Number(entry.aspectRatio) : (existing?.aspectRatio ?? null),
    labColors: Array.isArray(entry.labColors) && entry.labColors.length ? entry.labColors.slice(0, 2) : (existing?.labColors || []),
    thumbnail: '',
    thumbnailBlob: entry.thumbnailBlob instanceof Blob ? entry.thumbnailBlob : (existing?.thumbnailBlob || null),
    embedding: primaryEmbedding,
    embeddings: mergedEmbeddings
  };
  await db.put('references', record);
  return { ...record, merged: Boolean(existing) };
}

export async function getUserReferences() {
  const all = await getAllReferences();
  return all
    .filter((r) => r && r.source === 'user')
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function deleteUserReference(id) {
  const db = await openDb();
  const existing = await db.get('references', id);
  if (!existing || existing.source !== 'user') return false;
  await db.delete('references', id);
  return true;
}

export async function getAllReferences() {
  const db = await openDb();
  return db.getAll('references');
}

export async function countReferences() {
  const db = await openDb();
  return db.count('references');
}

// ---------------------------------------------------------------------------
// PIN lock (local UI gate; PBKDF2-SHA-256)
// ---------------------------------------------------------------------------

const PIN_ITERATIONS = 210000;
const PIN_MAX_ATTEMPTS_BEFORE_LOCK = 3;

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const clean = String(hex || '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function timingSafeEqualHex(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export function isValidPin(pin) {
  return typeof pin === 'string' && /^\d{4,6}$/.test(pin);
}

export async function derivePinHash(pin, saltHex, iterations = PIN_ITERATIONS) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error('Secure PIN hashing is unavailable in this browser context.');
  const enc = new TextEncoder();
  const keyMaterial = await subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations },
    keyMaterial,
    256
  );
  return bytesToHex(bits);
}

export async function getPinRecord() {
  const record = await getSetting('pin', null);
  if (!record || typeof record !== 'object') return { enabled: false, salt: '', hash: '', iterations: PIN_ITERATIONS, failedAttempts: 0, lockedUntil: 0 };
  return {
    enabled: Boolean(record.enabled),
    salt: String(record.salt || ''),
    hash: String(record.hash || ''),
    iterations: Number(record.iterations) || PIN_ITERATIONS,
    failedAttempts: Number(record.failedAttempts) || 0,
    lockedUntil: Number(record.lockedUntil) || 0
  };
}

export async function setPin(pin, options = {}) {
  if (!isValidPin(pin)) throw new Error('PIN must be 4 to 6 digits.');
  const iterations = Number(options.iterations) || PIN_ITERATIONS;
  const salt = randomSaltHex();
  const hash = await derivePinHash(pin, salt, iterations);
  const record = { enabled: true, salt, hash, iterations, failedAttempts: 0, lockedUntil: 0, updatedAt: new Date().toISOString() };
  await setSetting('pin', record);
  return record;
}

export async function verifyPin(pin, options = {}) {
  const record = options.record || await getPinRecord();
  if (!record.enabled) return { ok: true, disabled: true };
  const now = Date.now();
  if (record.lockedUntil && now < record.lockedUntil) {
    return { ok: false, locked: true, retryAfterMs: record.lockedUntil - now };
  }
  if (!isValidPin(pin)) return { ok: false, error: 'Enter your 4–6 digit PIN.' };
  const computed = await derivePinHash(pin, record.salt, record.iterations || PIN_ITERATIONS);
  if (timingSafeEqualHex(computed, record.hash)) {
    if (options.persist !== false) {
      await setSetting('pin', { ...record, failedAttempts: 0, lockedUntil: 0 });
    }
    return { ok: true };
  }
  const failedAttempts = (record.failedAttempts || 0) + 1;
  let lockedUntil = 0;
  if (failedAttempts >= PIN_MAX_ATTEMPTS_BEFORE_LOCK) {
    const over = failedAttempts - PIN_MAX_ATTEMPTS_BEFORE_LOCK;
    lockedUntil = now + Math.min(60000, 15000 * 2 ** over);
  }
  if (options.persist !== false) {
    await setSetting('pin', { ...record, failedAttempts, lockedUntil });
  }
  return {
    ok: false,
    error: 'Incorrect PIN.',
    failedAttempts,
    locked: lockedUntil > now,
    retryAfterMs: Math.max(0, lockedUntil - now)
  };
}

export async function disablePin(pin) {
  const result = await verifyPin(pin);
  if (!result.ok) return result;
  const record = { enabled: false, salt: '', hash: '', iterations: PIN_ITERATIONS, failedAttempts: 0, lockedUntil: 0, updatedAt: new Date().toISOString() };
  await setSetting('pin', record);
  return { ok: true, disabled: true };
}

// ---------------------------------------------------------------------------
// Optional Encrypted Local Vault (AES-256-GCM at rest)
// ---------------------------------------------------------------------------

export async function getVaultRecord() {
  const record = await getSetting('vault', null);
  if (!record || typeof record !== 'object') {
    return { enabled: false, salt: '', iterations: VAULT_ITERATIONS, verifier: null, passkey: null, failedAttempts: 0, lockedUntil: 0 };
  }
  return {
    enabled: Boolean(record.enabled),
    salt: String(record.salt || ''),
    iterations: Number(record.iterations) || VAULT_ITERATIONS,
    verifier: record.verifier || null,
    passkey: record.passkey || null,
    failedAttempts: Number(record.failedAttempts) || 0,
    lockedUntil: Number(record.lockedUntil) || 0
  };
}

export async function enrollVaultPasskey(passphrase) {
  const record = await getVaultRecord();
  if (!record.enabled) throw new Error('Enable the encrypted vault before adding a passkey.');
  const tmpKey = await deriveVaultKey(passphrase, record.salt, record.iterations || VAULT_ITERATIONS, { extractable: true });
  const check = await decryptEnvelope(tmpKey, 'vault:verifier', record.verifier);
  if (!check || check.ok !== true || check.app !== 'BeanScanner.ca') {
    throw new Error('Incorrect vault passphrase.');
  }
  const rawBuf = await globalThis.crypto.subtle.exportKey('raw', tmpKey);
  const rawBytes = new Uint8Array(rawBuf);
  let passkeyMeta;
  try {
    passkeyMeta = await createPasskeyVaultWrap(rawBytes);
  } finally {
    rawBytes.fill(0);
  }
  const next = { ...record, passkey: passkeyMeta, updatedAt: new Date().toISOString() };
  await setSetting('vault', next);
  return next;
}

export async function removeVaultPasskey() {
  const record = await getVaultRecord();
  if (!record.enabled) return record;
  const next = { ...record, passkey: null, updatedAt: new Date().toISOString() };
  await setSetting('vault', next);
  return next;
}

export async function unlockVaultWithPasskey() {
  const record = await getVaultRecord();
  if (!record.enabled || !record.passkey) {
    return { ok: false, error: 'No passkey is enrolled for this vault.' };
  }
  try {
    const key = await unlockVaultKeyWithPasskeyMeta(record.passkey);
    const check = await decryptEnvelope(key, 'vault:verifier', record.verifier);
    if (!check || check.ok !== true || check.app !== 'BeanScanner.ca') {
      throw new Error('Passkey could not verify this vault.');
    }
    setActiveVaultKey(key);
    if (record.failedAttempts || record.lockedUntil) {
      await setSetting('vault', { ...record, failedAttempts: 0, lockedUntil: 0 });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Passkey unlock cancelled or failed.' };
  }
}

export function lockVault() {
  clearActiveVaultKey();
}

export async function enableVault(passphrase, options = {}) {
  if (!isValidPassphrase(passphrase)) {
    throw new Error('Passphrase must be 6 to 128 characters.');
  }
  const existingVault = await getVaultRecord();
  if (existingVault.enabled) throw new Error('Encrypted vault is already enabled.');

  const iterations = Number(options.iterations) || VAULT_ITERATIONS;
  const salt = randomSaltHex(16);
  const key = await deriveVaultKey(passphrase, salt, iterations);
  const verifier = await encryptEnvelope(key, 'vault:verifier', { ok: true, app: 'BeanScanner.ca' });

  const db = await openDb();
  const [rawScans, rawStats, rawSession, rawCustomDrugs, rawCycle] = await Promise.all([
    db.getAll('scans'),
    db.get('stats', 'global'),
    db.get('activeSession', 'active'),
    db.get('settings', 'customDrugs'),
    db.get('settings', 'cycleCountSession')
  ]);

  const encScans = [];
  for (const scan of rawScans) {
    if (isEncryptedEnvelope(scan)) {
      encScans.push(scan);
      continue;
    }
    encScans.push(await encodeScanRow(scan, true, key));
  }
  const encStats = rawStats && !isEncryptedEnvelope(rawStats)
    ? await encodeStatsRow(rawStats, true, key)
    : rawStats;
  const encSession = rawSession && !isEncryptedEnvelope(rawSession)
    ? { key: 'active', ...(await encryptEnvelope(key, 'activeSession:active', rawSession)) }
    : rawSession;
  const encCustomDrugs = rawCustomDrugs && rawCustomDrugs.value && !isEncryptedEnvelope(rawCustomDrugs.value)
    ? { key: 'customDrugs', value: await encryptEnvelope(key, 'settings:customDrugs', rawCustomDrugs.value) }
    : rawCustomDrugs;
  const encCycle = rawCycle && rawCycle.value && !isEncryptedEnvelope(rawCycle.value)
    ? { key: 'cycleCountSession', value: await encryptEnvelope(key, 'settings:cycleCountSession', rawCycle.value) }
    : rawCycle;

  const vaultRecord = {
    enabled: true, salt, iterations, verifier,
    failedAttempts: 0, lockedUntil: 0,
    updatedAt: new Date().toISOString()
  };

  // Single atomic IndexedDB write after all async Web Crypto operations finish.
  const tx = db.transaction(['scans', 'stats', 'activeSession', 'settings'], 'readwrite');
  const scansStore = tx.objectStore('scans');
  for (const rec of encScans) await scansStore.put(rec);
  if (encStats) await tx.objectStore('stats').put(encStats);
  if (encSession) await tx.objectStore('activeSession').put(encSession);
  if (encCustomDrugs) await tx.objectStore('settings').put(encCustomDrugs);
  if (encCycle) await tx.objectStore('settings').put(encCycle);
  await tx.objectStore('settings').put({ key: 'vault', value: vaultRecord });
  await tx.done;

  setActiveVaultKey(key);
  return vaultRecord;
}

export async function unlockVault(passphrase, options = {}) {
  const record = options.record || await getVaultRecord();
  if (!record.enabled) return { ok: true, disabled: true };
  const now = Date.now();
  if (record.lockedUntil && now < record.lockedUntil) {
    return { ok: false, locked: true, retryAfterMs: record.lockedUntil - now };
  }
  if (typeof passphrase !== 'string' || !passphrase.length) {
    return { ok: false, error: 'Enter your vault passphrase.' };
  }
  try {
    const key = await deriveVaultKey(passphrase, record.salt, record.iterations || VAULT_ITERATIONS);
    const check = await decryptEnvelope(key, 'vault:verifier', record.verifier);
    if (!check || check.ok !== true || check.app !== 'BeanScanner.ca') {
      throw new Error('Invalid verifier.');
    }
    setActiveVaultKey(key);
    if (options.persist !== false) {
      await setSetting('vault', { ...record, failedAttempts: 0, lockedUntil: 0 });
    }
    return { ok: true };
  } catch (_) {
    const failedAttempts = (record.failedAttempts || 0) + 1;
    let lockedUntil = 0;
    if (failedAttempts >= PIN_MAX_ATTEMPTS_BEFORE_LOCK) {
      const over = failedAttempts - PIN_MAX_ATTEMPTS_BEFORE_LOCK;
      lockedUntil = now + Math.min(60000, 15000 * 2 ** over);
    }
    if (options.persist !== false) {
      await setSetting('vault', { ...record, failedAttempts, lockedUntil });
    }
    return {
      ok: false,
      error: 'Incorrect passphrase.',
      failedAttempts,
      locked: lockedUntil > now,
      retryAfterMs: Math.max(0, lockedUntil - now)
    };
  }
}

export async function changeVaultPassphrase(currentPassphrase, newPassphrase, options = {}) {
  if (!isValidPassphrase(newPassphrase)) {
    throw new Error('New passphrase must be 6 to 128 characters.');
  }
  const verify = await unlockVault(currentPassphrase);
  if (!verify.ok) return verify;
  const oldKey = requireUnlockedKey();
  const iterations = Number(options.iterations) || VAULT_ITERATIONS;
  const salt = randomSaltHex(16);
  const newKey = await deriveVaultKey(newPassphrase, salt, iterations);
  const verifier = await encryptEnvelope(newKey, 'vault:verifier', { ok: true, app: 'BeanScanner.ca' });

  const db = await openDb();
  const [rawScans, rawStats, rawSession, rawCustomDrugs, rawCycle] = await Promise.all([
    db.getAll('scans'),
    db.get('stats', 'global'),
    db.get('activeSession', 'active'),
    db.get('settings', 'customDrugs'),
    db.get('settings', 'cycleCountSession')
  ]);

  const encScans = [];
  for (const row of rawScans) {
    const plain = await decodeScanRow(row, true, oldKey);
    encScans.push(await encodeScanRow(plain, true, newKey));
  }
  const encStats = rawStats
    ? await encodeStatsRow(await decodeStatsRow(rawStats, true, oldKey), true, newKey)
    : null;
  let encSession = null;
  if (rawSession) {
    const plainSession = isEncryptedEnvelope(rawSession)
      ? await decryptEnvelope(oldKey, 'activeSession:active', rawSession)
      : rawSession;
    encSession = { key: 'active', ...(await encryptEnvelope(newKey, 'activeSession:active', plainSession)) };
  }
  let encCustomDrugs = null;
  if (rawCustomDrugs && rawCustomDrugs.value) {
    const plainCustom = await decodeCustomDrugsRow(rawCustomDrugs, true, oldKey);
    encCustomDrugs = { key: 'customDrugs', value: await encryptEnvelope(newKey, 'settings:customDrugs', plainCustom) };
  }
  let encCycle = null;
  if (rawCycle && rawCycle.value) {
    const plainCycle = await decodeCycleCountRow(rawCycle, true, oldKey);
    if (plainCycle) encCycle = { key: 'cycleCountSession', value: await encryptEnvelope(newKey, 'settings:cycleCountSession', plainCycle) };
  }

  const vaultRecord = {
    enabled: true, salt, iterations, verifier,
    failedAttempts: 0, lockedUntil: 0,
    updatedAt: new Date().toISOString()
  };

  const tx = db.transaction(['scans', 'stats', 'activeSession', 'settings'], 'readwrite');
  const scansStore = tx.objectStore('scans');
  for (const rec of encScans) await scansStore.put(rec);
  if (encStats) await tx.objectStore('stats').put(encStats);
  if (encSession) await tx.objectStore('activeSession').put(encSession);
  if (encCustomDrugs) await tx.objectStore('settings').put(encCustomDrugs);
  if (encCycle) await tx.objectStore('settings').put(encCycle);
  await tx.objectStore('settings').put({ key: 'vault', value: vaultRecord });
  await tx.done;

  setActiveVaultKey(newKey);
  return { ok: true, vault: vaultRecord };
}

export async function disableVault(passphrase) {
  const record = await getVaultRecord();
  if (!record.enabled) {
    clearActiveVaultKey();
    return { ok: true, disabled: true };
  }
  const verify = await unlockVault(passphrase, { record });
  if (!verify.ok) return verify;
  const oldKey = requireUnlockedKey();

  const db = await openDb();
  const [rawScans, rawStats, rawSession, rawCustomDrugs, rawCycle] = await Promise.all([
    db.getAll('scans'),
    db.get('stats', 'global'),
    db.get('activeSession', 'active'),
    db.get('settings', 'customDrugs'),
    db.get('settings', 'cycleCountSession')
  ]);

  const plainScans = [];
  for (const row of rawScans) {
    plainScans.push(await decodeScanRow(row, true, oldKey));
  }
  const plainStats = rawStats ? await decodeStatsRow(rawStats, true, oldKey) : null;
  const plainSession = rawSession
    ? (isEncryptedEnvelope(rawSession) ? await decryptEnvelope(oldKey, 'activeSession:active', rawSession) : rawSession)
    : null;
  const plainCustomDrugs = rawCustomDrugs && rawCustomDrugs.value
    ? { key: 'customDrugs', value: await decodeCustomDrugsRow(rawCustomDrugs, true, oldKey) }
    : null;
  const plainCycle = rawCycle && rawCycle.value
    ? { key: 'cycleCountSession', value: await decodeCycleCountRow(rawCycle, true, oldKey) }
    : null;

  const disabledRecord = {
    enabled: false, salt: '', iterations: VAULT_ITERATIONS, verifier: null, passkey: null,
    failedAttempts: 0, lockedUntil: 0,
    updatedAt: new Date().toISOString()
  };

  const tx = db.transaction(['scans', 'stats', 'activeSession', 'settings'], 'readwrite');
  const scansStore = tx.objectStore('scans');
  for (const rec of plainScans) await scansStore.put(rec);
  if (plainStats) await tx.objectStore('stats').put(plainStats);
  if (plainSession) await tx.objectStore('activeSession').put(plainSession);
  if (plainCustomDrugs) await tx.objectStore('settings').put(plainCustomDrugs);
  if (plainCycle) await tx.objectStore('settings').put(plainCycle);
  await tx.objectStore('settings').put({ key: 'vault', value: disabledRecord });
  await tx.done;

  clearActiveVaultKey();
  return { ok: true, disabled: true };
}

// ---------------------------------------------------------------------------
// Backup export / import + validation
// ---------------------------------------------------------------------------

export async function buildBackup() {
  const [scans, stats] = await Promise.all([getAllScans(), getStats()]);
  const cleaned = scans.map((scan) => ({
    id: scan.id,
    timestamp: scan.timestamp,
    createdAt: scan.createdAt || scan.timestamp,
    updatedAt: scan.updatedAt || scan.timestamp,
    label: scan.label || '',
    notes: scan.notes || '',
    verifierInitials: scan.verifierInitials || '',
    doubleCountVerified: Boolean(scan.doubleCountVerified),
    secondVerifierInitials: scan.secondVerifierInitials || '',
    count: scan.count,
    halfCount: Number(scan.halfCount) || 0,
    tabletTotal: Number(scan.tabletTotal ?? scan.count) || 0,
    targetCount: Number(scan.targetCount) > 0 ? Number(scan.targetCount) : null,
    confidenceThreshold: scan.confidenceThreshold,
    batchId: scan.batchId || null,
    photoPurged: true,
    trayCount: scan.trayCount || scan.trays?.length || 0,
    trays: (scan.trays || []).map((tray) => ({
      id: tray.id,
      width: tray.width,
      height: tray.height,
      roi: tray.roi || null,
      rawDetections: tray.rawDetections || [],
      detections: tray.detections || [],
      count: tray.count,
      halfCount: Number(tray.halfCount) || 0,
      tabletTotal: Number(tray.tabletTotal ?? tray.count) || 0,
      identifiedPill: tray.identifiedPill ? {
        confirmedLabel: tray.identifiedPill.confirmedLabel || '',
        notes: tray.identifiedPill.notes || '',
        suggestions: (tray.identifiedPill.suggestions || []).map((s) => ({
          rank: s.rank, id: s.id, label: s.label, score: s.score, confidence: s.confidence,
          genericName: s.genericName || '', strength: s.strength || '', imprint: s.imprint || ''
        }))
      } : null
    })),
    statsContribution: scan.statsContribution || null
  }));
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: 'BeanScanner.ca',
    exportedAt: new Date().toISOString(),
    note: 'Metadata backup only – photos, thumbnails and crops are not embedded.',
    stats: {
      lifetimeTotalPills: stats.lifetimeTotalPills,
      totalScans: stats.totalScans,
      dailyTotals: stats.dailyTotals,
      pillTypeCounts: stats.pillTypeCounts,
      resetAt: stats.resetAt || null,
      updatedAt: stats.updatedAt || null
    },
    scans: cleaned
  };
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,120}$/;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TOTAL_DETECTIONS = 50000;
const MAX_BACKUP_DEPTH = 20;

function assertNoDangerousKeys(value, path = 'backup', depth = 0) {
  if (depth > MAX_BACKUP_DEPTH) {
    throw new BackupValidationError(`${path} exceeds maximum nesting depth.`);
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoDangerousKeys(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      throw new BackupValidationError(`${path} contains a disallowed key.`);
    }
    assertNoDangerousKeys(value[key], `${path}.${key}`, depth + 1);
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeString(value, max, field, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new BackupValidationError(`${field} is required.`);
    return '';
  }
  if (typeof value !== 'string') throw new BackupValidationError(`${field} must be text.`);
  if (value.length > max) throw new BackupValidationError(`${field} is too long (max ${max} characters).`);
  return value;
}

function safeNumber(value, min, max, field, fallback = undefined) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw new BackupValidationError(`${field} is required.`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new BackupValidationError(`${field} is out of range.`);
  return n;
}

function safeIso(value, field) {
  if (typeof value !== 'string') throw new BackupValidationError(`${field} must be an ISO date string.`);
  const t = Date.parse(value);
  if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1) || t > Date.UTC(2200, 0, 1)) {
    throw new BackupValidationError(`${field} is not a valid date.`);
  }
  return new Date(t).toISOString();
}

function safeBoolFlag(value, field) {
  if (value === undefined || value === null) return false;
  if (value === 0 || value === false) return false;
  if (value === 1 || value === true) return true;
  throw new BackupValidationError(`${field} must be 0 or 1.`);
}

function sanitizeDetectionArray(value, field, width, height) {
  if (!Array.isArray(value)) throw new BackupValidationError(`${field} must be an array.`);
  if (value.length > 5000) throw new BackupValidationError(`${field} has too many detections (max 5000).`);
  return value.map((row, i) => {
    if (!Array.isArray(row) || row.length < 5 || row.length > 12) {
      throw new BackupValidationError(`${field}[${i}] has an unexpected shape.`);
    }
    const vals = row.slice(0, 5).map((v) => Number(v));
    if (!vals.every(Number.isFinite)) throw new BackupValidationError(`${field}[${i}] contains non-numeric values.`);
    const x1 = clamp(vals[0], 0, width);
    const y1 = clamp(vals[1], 0, height);
    const x2 = clamp(vals[2], 0, width);
    const y2 = clamp(vals[3], 0, height);
    const score = clamp(vals[4], 0, 1);
    const manual = safeBoolFlag(row[5], `${field}[${i}][5]`) ? 1 : 0;
    const removed = safeBoolFlag(row[6], `${field}[${i}][6]`) ? 1 : 0;
    const id = typeof row[7] === 'string' && ID_RE.test(row[7]) ? row[7] : `det_${i}`;
    const outlier = safeBoolFlag(row[8], `${field}[${i}][8]`) ? 1 : 0;
    const broken = safeBoolFlag(row[9], `${field}[${i}][9]`) ? 1 : 0;
    let halfOverride = -1;
    if (row[10] === 0 || row[10] === 1 || row[10] === -1) halfOverride = row[10];
    else if (row[10] !== undefined && row[10] !== null) {
      throw new BackupValidationError(`${field}[${i}][10] must be -1, 0, or 1.`);
    }
    const reviewed = safeBoolFlag(row[11], `${field}[${i}][11]`) ? 1 : 0;
    return [x1, y1, x2, y2, score, manual, removed, id, outlier, broken, halfOverride, reviewed];
  });
}

function sanitizeSuggestions(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BackupValidationError(`${field} must be an array.`);
  if (value.length > 10) throw new BackupValidationError(`${field} has too many entries.`);
  return value.map((s, i) => {
    if (!isPlainObject(s)) throw new BackupValidationError(`${field}[${i}] must be an object.`);
    return {
      rank: safeNumber(s.rank, 1, 10, `${field}[${i}].rank`, i + 1),
      id: safeString(s.id, 120, `${field}[${i}].id`),
      label: safeString(s.label, 200, `${field}[${i}].label`, { required: true }),
      score: safeNumber(s.score, 0, 1, `${field}[${i}].score`, 0),
      confidence: ['strong', 'possible', 'weak'].includes(s.confidence) ? s.confidence : 'weak',
      genericName: safeString(s.genericName, 100, `${field}[${i}].genericName`),
      strength: safeString(s.strength, 60, `${field}[${i}].strength`),
      imprint: safeString(s.imprint, 300, `${field}[${i}].imprint`),
      color: safeString(s.color, 60, `${field}[${i}].color`),
      shape: safeString(s.shape, 40, `${field}[${i}].shape`),
      reasons: Array.isArray(s.reasons) ? s.reasons.slice(0, 6).map((r) => safeString(r, 40, `${field}[${i}].reasons`)) : []
    };
  });
}

function sanitizeContribution(value, scan, field) {
  if (value === undefined || value === null) return computeStatsContribution(scan);
  if (!isPlainObject(value)) throw new BackupValidationError(`${field} must be an object.`);
  const count = Math.round(safeNumber(value.count, 0, 200000, `${field}.count`, scan.count));
  const dateKey = typeof value.dateKey === 'string' && DATE_KEY_RE.test(value.dateKey) ? value.dateKey : localDateKey(new Date(scan.timestamp));
  const timestamp = value.timestamp ? safeIso(value.timestamp, `${field}.timestamp`) : scan.timestamp;
  if (value.labels !== undefined && !Array.isArray(value.labels)) throw new BackupValidationError(`${field}.labels must be an array.`);
  const labels = (value.labels || []).slice(0, 100).map((item, i) => {
    if (!isPlainObject(item)) throw new BackupValidationError(`${field}.labels[${i}] must be an object.`);
    return {
      label: safeString(item.label, 200, `${field}.labels[${i}].label`, { required: true }).trim(),
      pills: Math.round(safeNumber(item.pills, 0, 200000, `${field}.labels[${i}].pills`, 0))
    };
  }).filter((l) => l.label.length > 0);
  return { count, dateKey, timestamp, labels };
}

function sanitizeScan(raw, index) {
  const field = `scans[${index}]`;
  if (!isPlainObject(raw)) throw new BackupValidationError(`${field} must be an object.`);
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key)) throw new BackupValidationError(`${field} contains a disallowed key.`);
  }
  const id = safeString(raw.id, 120, `${field}.id`, { required: true });
  if (!ID_RE.test(id)) throw new BackupValidationError(`${field}.id contains invalid characters.`);
  const timestamp = safeIso(raw.timestamp, `${field}.timestamp`);
  const threshold = clamp(safeNumber(raw.confidenceThreshold, CONFIDENCE_MIN, CONFIDENCE_MAX, `${field}.confidenceThreshold`, CONFIDENCE_DEFAULT), CONFIDENCE_MIN, CONFIDENCE_MAX);
  if (!Array.isArray(raw.trays) || raw.trays.length < 1 || raw.trays.length > 100) {
    throw new BackupValidationError(`${field}.trays must contain 1 to 100 trays.`);
  }
  const trays = raw.trays.map((tray, ti) => {
    const tf = `${field}.trays[${ti}]`;
    if (!isPlainObject(tray)) throw new BackupValidationError(`${tf} must be an object.`);
    const width = Math.round(safeNumber(tray.width, 1, 50000, `${tf}.width`));
    const height = Math.round(safeNumber(tray.height, 1, 50000, `${tf}.height`));
    const rawDetections = sanitizeDetectionArray(tray.rawDetections || [], `${tf}.rawDetections`, width, height);
    const roi = tray.roi == null ? null : normalizeRoiRect(tray.roi, width, height);
    const detections = visibleDetections(deserializeRawDetections(rawDetections, { prefix: `${id}_${ti}` }), threshold, roi);
    const summary = summarizeTabletCounts(detections);
    let identifiedPill = null;
    if (tray.identifiedPill !== undefined && tray.identifiedPill !== null) {
      if (!isPlainObject(tray.identifiedPill)) throw new BackupValidationError(`${tf}.identifiedPill must be an object or null.`);
      identifiedPill = {
        cropBlob: null,
        cropWidth: tray.identifiedPill.cropWidth == null ? null : Math.round(safeNumber(tray.identifiedPill.cropWidth, 1, 50000, `${tf}.identifiedPill.cropWidth`)),
        cropHeight: tray.identifiedPill.cropHeight == null ? null : Math.round(safeNumber(tray.identifiedPill.cropHeight, 1, 50000, `${tf}.identifiedPill.cropHeight`)),
        suggestions: sanitizeSuggestions(tray.identifiedPill.suggestions, `${tf}.identifiedPill.suggestions`),
        confirmedLabel: safeString(tray.identifiedPill.confirmedLabel, 200, `${tf}.identifiedPill.confirmedLabel`).trim(),
        notes: safeString(tray.identifiedPill.notes, 2000, `${tf}.identifiedPill.notes`).trim(),
        selectedDetectionId: typeof tray.identifiedPill.selectedDetectionId === 'string' && ID_RE.test(tray.identifiedPill.selectedDetectionId) ? tray.identifiedPill.selectedDetectionId : null,
        status: 'idle'
      };
    }
    return {
      id: typeof tray.id === 'string' && ID_RE.test(tray.id) ? tray.id : `${id}_tray_${ti}`,
      width, height,
      originalPhoto: null,
      thumbnail: null,
      rawDetections,
      detections: toSpecDetections(detections),
      count: summary.count,
      wholeCount: summary.wholeCount,
      halfCount: summary.halfCount,
      tabletTotal: summary.tabletTotal,
      roi,
      identifiedPill
    };
  });
  const count = trays.reduce((n, t) => n + t.count, 0);
  const halfCount = trays.reduce((n, t) => n + (Number(t.halfCount) || 0), 0);
  const tabletTotal = Number(trays.reduce((n, t) => n + (Number(t.tabletTotal ?? t.count) || 0), 0).toFixed(1));
  const targetCount = raw.targetCount == null ? null : (() => {
    const t = safeNumber(raw.targetCount, 0.5, 5000, `${field}.targetCount`, null);
    return t == null ? null : Number(t.toFixed(1));
  })();
  const scan = {
    id, timestamp,
    createdAt: raw.createdAt ? safeIso(raw.createdAt, `${field}.createdAt`) : timestamp,
    updatedAt: raw.updatedAt ? safeIso(raw.updatedAt, `${field}.updatedAt`) : timestamp,
    label: safeString(raw.label, 200, `${field}.label`).trim(),
    notes: safeString(raw.notes, 2000, `${field}.notes`).trim(),
    verifierInitials: safeString(raw.verifierInitials, 16, `${field}.verifierInitials`).trim(),
    doubleCountVerified: Boolean(raw.doubleCountVerified),
    secondVerifierInitials: raw.doubleCountVerified
      ? safeString(raw.secondVerifierInitials, 16, `${field}.secondVerifierInitials`).trim()
      : '',
    outlierCount: trays.reduce((n, t) => {
      const raw = deserializeRawDetections(t.rawDetections || [], { prefix: t.id || 'det' });
      const vis = visibleDetections(raw, threshold, t.roi || null);
      return n + vis.filter((d) => d.outlier).length;
    }, 0),
    count,
    halfCount,
    tabletTotal,
    targetCount,
    confidenceThreshold: threshold,
    batchId: raw.batchId == null ? null : (() => {
      const b = safeString(raw.batchId, 120, `${field}.batchId`);
      if (b && !ID_RE.test(b)) throw new BackupValidationError(`${field}.batchId contains invalid characters.`);
      return b || null;
    })(),
    trays,
    originalPhoto: null,
    thumbnail: null,
    detections: trays[0].detections,
    trayCount: trays.length,
    photoPurged: true,
    photoPurgedAt: new Date().toISOString(),
    statsContribution: null
  };
  // Never trust statsContribution from an imported file – always recompute from sanitized data.
  scan.statsContribution = computeStatsContribution(scan);
  return scan;
}

function sanitizeStats(raw) {
  if (!isPlainObject(raw)) throw new BackupValidationError('stats must be an object.');
  const out = emptyStats();
  out.lifetimeTotalPills = Math.round(safeNumber(raw.lifetimeTotalPills, 0, 1e9, 'stats.lifetimeTotalPills', 0));
  out.totalScans = Math.round(safeNumber(raw.totalScans, 0, 1e7, 'stats.totalScans', 0));
  out.resetAt = raw.resetAt ? safeIso(raw.resetAt, 'stats.resetAt') : null;
  out.updatedAt = raw.updatedAt ? safeIso(raw.updatedAt, 'stats.updatedAt') : null;

  if (raw.dailyTotals !== undefined) {
    if (!isPlainObject(raw.dailyTotals)) throw new BackupValidationError('stats.dailyTotals must be an object.');
    const keys = Object.keys(raw.dailyTotals);
    if (keys.length > 10000) throw new BackupValidationError('stats.dailyTotals has too many entries.');
    for (const key of keys) {
      if (!DATE_KEY_RE.test(key)) throw new BackupValidationError(`stats.dailyTotals key "${key}" is not a YYYY-MM-DD date.`);
      const day = raw.dailyTotals[key];
      if (!isPlainObject(day)) throw new BackupValidationError(`stats.dailyTotals["${key}"] must be an object.`);
      out.dailyTotals[key] = {
        pillsCounted: Math.round(safeNumber(day.pillsCounted, 0, 1e9, `stats.dailyTotals["${key}"].pillsCounted`, 0)),
        scanCount: Math.round(safeNumber(day.scanCount, 0, 1e7, `stats.dailyTotals["${key}"].scanCount`, 0))
      };
    }
  }

  if (raw.pillTypeCounts !== undefined) {
    if (!isPlainObject(raw.pillTypeCounts)) throw new BackupValidationError('stats.pillTypeCounts must be an object.');
    const keys = Object.keys(raw.pillTypeCounts);
    if (keys.length > 5000) throw new BackupValidationError('stats.pillTypeCounts has too many entries.');
    for (const key of keys) {
      if (DANGEROUS_KEYS.has(key)) throw new BackupValidationError('stats.pillTypeCounts contains a disallowed key.');
      const item = raw.pillTypeCounts[key];
      if (!isPlainObject(item)) throw new BackupValidationError(`stats.pillTypeCounts["${key}"] must be an object.`);
      const normKey = normalizeLabelKey(key);
      if (!normKey) continue;
      out.pillTypeCounts[normKey] = {
        label: safeString(item.label, 200, `stats.pillTypeCounts["${key}"].label`, { required: true }).trim() || key,
        scanCount: Math.round(safeNumber(item.scanCount, 0, 1e7, `stats.pillTypeCounts["${key}"].scanCount`, 0)),
        totalPills: Math.round(safeNumber(item.totalPills, 0, 1e9, `stats.pillTypeCounts["${key}"].totalPills`, 0)),
        lastSeen: item.lastSeen ? safeIso(item.lastSeen, `stats.pillTypeCounts["${key}"].lastSeen`) : null
      };
    }
  }
  return out;
}

export function validateBackup(data) {
  if (!isPlainObject(data)) throw new BackupValidationError('Backup file must contain a JSON object.');
  assertNoDangerousKeys(data, 'backup', 0);
  if (data.app !== undefined && data.app !== 'BeanScanner.ca') throw new BackupValidationError('This file is not a BeanScanner.ca backup.');
  if (data.schemaVersion !== BACKUP_SCHEMA_VERSION) throw new BackupValidationError(`Unsupported backup version (expected ${BACKUP_SCHEMA_VERSION}).`);
  if (!Array.isArray(data.scans)) throw new BackupValidationError('Backup is missing a scans array.');
  if (data.scans.length > 2000) throw new BackupValidationError('Backup contains too many scans (max 2000).');
  const stats = sanitizeStats(data.stats);
  const seenIds = new Set();
  let totalDetections = 0;
  const scans = data.scans.map((s, i) => {
    const clean = sanitizeScan(s, i);
    if (seenIds.has(clean.id)) {
      throw new BackupValidationError(`Duplicate scan id "${clean.id}" found in backup.`);
    }
    seenIds.add(clean.id);
    for (const tray of clean.trays) {
      totalDetections += tray.rawDetections.length;
    }
    if (totalDetections > MAX_TOTAL_DETECTIONS) {
      throw new BackupValidationError(`Backup exceeds maximum total detection count (${MAX_TOTAL_DETECTIONS}).`);
    }
    return clean;
  });
  return { schemaVersion: BACKUP_SCHEMA_VERSION, app: 'BeanScanner.ca', stats, scans };
}

/** Import validated metadata. mode='replace' wipes scans/stats first; 'merge' skips existing ids. */
export async function importBackup(data, { mode = 'replace' } = {}) {
  const clean = validateBackup(data);
  const db = await openDb();
  const vaultEnabled = await isVaultEnabledInternal();
  const key = vaultEnabled ? requireUnlockedKey() : null;

  let stats;
  let imported = 0;
  const toPut = [];

  if (mode === 'replace') {
    // Recompute stats strictly from sanitized scans so crafted backups cannot forge totals.
    stats = emptyStats();
    stats.resetAt = clean.stats.resetAt || null;
    for (const scan of clean.scans) {
      const rec = { ...scan, statsContribution: computeStatsContribution(scan) };
      stats = applyStatsContribution(stats, rec.statsContribution, +1);
      toPut.push(await encodeScanRow(rec, vaultEnabled, key));
      imported += 1;
    }
  } else {
    const statsRaw = await db.get('stats', 'global');
    stats = await decodeStatsRow(statsRaw, vaultEnabled, key);
    const existingKeys = new Set(await db.getAllKeys('scans'));
    for (const scan of clean.scans) {
      if (existingKeys.has(scan.id)) continue;
      const rec = { ...scan, statsContribution: computeStatsContribution(scan) };
      stats = applyStatsContribution(stats, rec.statsContribution, +1);
      toPut.push(await encodeScanRow(rec, vaultEnabled, key));
      imported += 1;
    }
  }
  stats.updatedAt = new Date().toISOString();
  const encodedStats = await encodeStatsRow(stats, vaultEnabled, key);

  const tx = db.transaction(['scans', 'stats'], 'readwrite');
  const scansStore = tx.objectStore('scans');
  if (mode === 'replace') await scansStore.clear();
  for (const rec of toPut) await scansStore.put(rec);
  await tx.objectStore('stats').put(encodedStats);
  await tx.done;
  return { imported, stats };
}

// ---------------------------------------------------------------------------
// Complete local wipe + storage helpers
// ---------------------------------------------------------------------------

export async function clearAllData({ includeCaches = false, includeLocalStorage = true } = {}) {
  clearActiveVaultKey();
  const db = await openDb();
  const tx = db.transaction(STORE_NAMES, 'readwrite');
  await Promise.all(STORE_NAMES.map((name) => tx.objectStore(name).clear()));
  await tx.done;

  if (includeLocalStorage && typeof localStorage !== 'undefined') {
    for (const key of ['beanscanner.theme', 'beanscanner.install-dismissed']) {
      try { localStorage.removeItem(key); } catch (_) { /* ignore */ }
    }
  }
  let clearedCaches = 0;
  if (includeCaches && typeof caches !== 'undefined') {
    const keys = await caches.keys();
    for (const key of keys) {
      if (key.startsWith('beanscanner-')) {
        if (await caches.delete(key)) clearedCaches += 1;
      }
    }
  }
  return { clearedCaches };
}

export async function requestPersistentStorage() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
      return await navigator.storage.persist();
    }
  } catch (_) { /* private mode */ }
  return false;
}

export async function getStorageEstimate() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      let persisted = false;
      try {
        if (typeof navigator.storage.persisted === 'function') persisted = await navigator.storage.persisted();
      } catch (_) { /* ignore */ }
      return { usage: Number(est.usage) || 0, quota: Number(est.quota) || 0, persisted };
    }
  } catch (_) { /* ignore */ }
  return { usage: 0, quota: 0, persisted: false };
}

/** Pre-flight check against browser storage quota before large saves or precaches. */
export async function checkStorageQuota(requiredBytes = 0) {
  const est = await getStorageEstimate();
  const remaining = est.quota > 0 ? Math.max(0, est.quota - est.usage) : null;
  const need = Math.max(0, Number(requiredBytes) || 0);
  const ok = remaining === null ? true : remaining >= need;
  return { ok, usage: est.usage, quota: est.quota, remaining, persisted: est.persisted };
}
