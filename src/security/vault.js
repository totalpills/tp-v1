// Pure Web Crypto API helpers for BeanScanner.ca's optional AES-256-GCM local vault
// and passphrase-encrypted backup envelopes. Zero external dependencies.

export const VAULT_ITERATIONS = 310000;
export const VAULT_MIN_PASSPHRASE = 6;
export const VAULT_MAX_PASSPHRASE = 128;
export const BACKUP_AAD = 'beanscanner:backup:v1';

export class VaultLockedError extends Error {
  constructor(message = 'Encrypted vault is locked. Unlock to access your local scans.') {
    super(message);
    this.name = 'VaultLockedError';
  }
}

let activeVaultKey = null;

function requireSubtle() {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error('Web Crypto API is unavailable in this browser context.');
  return subtle;
}

export function isValidPassphrase(passphrase) {
  return (
    typeof passphrase === 'string' &&
    passphrase.length >= VAULT_MIN_PASSPHRASE &&
    passphrase.length <= VAULT_MAX_PASSPHRASE
  );
}

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += chunkSize) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const binary = atob(String(b64 || ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex) {
  const clean = String(hex || '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error('Invalid hex salt.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomSaltHex(byteLength = 16) {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * Derive a non-extractable 256-bit AES-GCM CryptoKey from a passphrase via PBKDF2-SHA-256.
 */
export async function deriveVaultKey(passphrase, saltHex, iterations = VAULT_ITERATIONS, { extractable = false } = {}) {
  const subtle = requireSubtle();
  const enc = new TextEncoder();
  const iter = Math.round(Number(iterations));
  if (!Number.isFinite(iter) || iter < 1000 || iter > 2000000) {
    throw new Error('Invalid key derivation iteration count.');
  }
  const salt = hexToBytes(saltHex);
  const keyMaterial = await subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    Boolean(extractable),
    ['encrypt', 'decrypt']
  );
}

export function setActiveVaultKey(key) {
  activeVaultKey = key || null;
}

export function getActiveVaultKey() {
  return activeVaultKey;
}

export function clearActiveVaultKey() {
  activeVaultKey = null;
}

export function isVaultUnlocked() {
  return activeVaultKey !== null;
}

export function isEncryptedEnvelope(value) {
  return Boolean(value && typeof value === 'object' && value.__bcEncrypted === 1 && typeof value.iv === 'string' && typeof value.ct === 'string');
}

/** Recursively convert Blob instances to JSON-serializable base64 descriptors. */
export async function serializeForEncryption(value) {
  if (value === null || value === undefined) return value;
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    const buf = new Uint8Array(await value.arrayBuffer());
    return { __bcBlob: true, type: value.type || 'application/octet-stream', data: bytesToBase64(buf) };
  }
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = await serializeForEncryption(value[i]);
    return out;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = await serializeForEncryption(value[key]);
    }
    return out;
  }
  return value;
}

/** Recursively restore Blob instances from serialized descriptors. */
export function deserializeFromEncryption(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(deserializeFromEncryption);
  if (typeof value === 'object') {
    if (value.__bcBlob === true && typeof value.data === 'string') {
      return new Blob([base64ToBytes(value.data)], { type: typeof value.type === 'string' ? value.type : 'application/octet-stream' });
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = deserializeFromEncryption(value[key]);
    }
    return out;
  }
  return value;
}

export async function encryptEnvelope(key, aad, plaintextObj) {
  const subtle = requireSubtle();
  if (!key) throw new VaultLockedError();
  const enc = new TextEncoder();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const prepared = await serializeForEncryption(plaintextObj);
  const plaintext = enc.encode(JSON.stringify(prepared));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(String(aad || '')) },
    key,
    plaintext
  );
  return {
    __bcEncrypted: 1,
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(ct))
  };
}

export async function decryptEnvelope(key, aad, envelope) {
  const subtle = requireSubtle();
  if (!key) throw new VaultLockedError();
  if (!isEncryptedEnvelope(envelope)) throw new Error('Encrypted record is malformed.');
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  let plaintext;
  try {
    plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(String(aad || '')) },
      key,
      ct
    );
  } catch (_) {
    throw new Error('Could not decrypt data. Check your passphrase.');
  }
  const parsed = JSON.parse(dec.decode(plaintext));
  return deserializeFromEncryption(parsed);
}

// ---------------------------------------------------------------------------
// Encrypted Backup Helpers
// ---------------------------------------------------------------------------

export function isEncryptedBackup(data) {
  return Boolean(
    data &&
    typeof data === 'object' &&
    data.encrypted === true &&
    data.app === 'BeanScanner.ca' &&
    data.schemaVersion === 1
  );
}

export async function encryptBackupPayload(backupObj, passphrase, { iterations = VAULT_ITERATIONS } = {}) {
  if (!isValidPassphrase(passphrase)) {
    throw new Error(`Passphrase must be ${VAULT_MIN_PASSPHRASE}–${VAULT_MAX_PASSPHRASE} characters.`);
  }
  const salt = randomSaltHex(16);
  const iter = Math.round(Number(iterations) || VAULT_ITERATIONS);
  const key = await deriveVaultKey(passphrase, salt, iter);
  const env = await encryptEnvelope(key, BACKUP_AAD, backupObj);
  return {
    schemaVersion: 1,
    app: 'BeanScanner.ca',
    encrypted: true,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: iter, salt },
    iv: env.iv,
    ct: env.ct
  };
}

export async function decryptBackupPayload(envelope, passphrase) {
  if (!isEncryptedBackup(envelope)) throw new Error('File is not a valid encrypted BeanScanner.ca backup.');
  if (typeof passphrase !== 'string' || !passphrase.length) {
    throw new Error('Enter the backup passphrase.');
  }
  const kdf = envelope.kdf;
  if (!kdf || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') {
    throw new Error('Unsupported backup encryption format.');
  }
  const iter = Number(kdf.iterations);
  if (!Number.isFinite(iter) || iter < 1000 || iter > 2000000) {
    throw new Error('Invalid backup key derivation settings.');
  }
  const key = await deriveVaultKey(passphrase, kdf.salt, iter);
  return decryptEnvelope(key, BACKUP_AAD, { __bcEncrypted: 1, v: 1, iv: envelope.iv, ct: envelope.ct });
}
