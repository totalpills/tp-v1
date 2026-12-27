/**
 * Optional local-only WebAuthn PRF / biometric Passkey vault unlock.
 * Wraps the existing AES-256-GCM vault key with a HKDF-derived wrapping key
 * from the platform authenticator's PRF extension output. Zero server required.
 */
import { bytesToBase64, base64ToBytes } from './vault.js';

const PRF_HKDF_INFO = 'beanscanner:vault-prf-wrap:v1';
const WRAP_AAD = 'beanscanner:passkey-wrap:v1';

function requireSubtle() {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error('Web Crypto API is unavailable in this browser context.');
  return subtle;
}

export function isWebAuthnPrfSupported() {
  try {
    return Boolean(
      typeof window !== 'undefined' &&
      window.isSecureContext &&
      typeof window.PublicKeyCredential === 'function' &&
      navigator?.credentials &&
      typeof navigator.credentials.create === 'function' &&
      typeof navigator.credentials.get === 'function'
    );
  } catch (_) {
    return false;
  }
}

/** Derive an AES-256-GCM wrapping CryptoKey from authenticator PRF bytes via HKDF-SHA-256. */
export async function derivePrfWrappingKey(prfSecretBytes, saltBytes) {
  const subtle = requireSubtle();
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey('raw', prfSecretBytes, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: enc.encode(PRF_HKDF_INFO)
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** Wrap raw 32-byte vault key with a PRF-derived AES-GCM key (testable pure Web Crypto helper). */
export async function wrapVaultKeyBytesWithPrf(rawVaultKeyBytes, prfSecretBytes, prfSaltBytes) {
  const subtle = requireSubtle();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const wrappingKey = await derivePrfWrappingKey(prfSecretBytes, prfSaltBytes);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(WRAP_AAD) },
    wrappingKey,
    rawVaultKeyBytes
  );
  return {
    wrapIvB64: bytesToBase64(iv),
    wrappedKeyB64: bytesToBase64(new Uint8Array(ct))
  };
}

/** Decrypt wrapped vault key bytes and import as a non-extractable AES-256-GCM CryptoKey. */
export async function unwrapVaultKeyBytesWithPrf(wrappedMeta, prfSecretBytes, prfSaltBytes) {
  const subtle = requireSubtle();
  const iv = base64ToBytes(wrappedMeta.wrapIvB64);
  const ct = base64ToBytes(wrappedMeta.wrappedKeyB64);
  const wrappingKey = await derivePrfWrappingKey(prfSecretBytes, prfSaltBytes);
  const rawBuf = await subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(WRAP_AAD) },
    wrappingKey,
    ct
  );
  const rawBytes = new Uint8Array(rawBuf);
  try {
    return await subtle.importKey(
      'raw',
      rawBytes,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  } finally {
    rawBytes.fill(0);
  }
}

export async function createPasskeyVaultWrap(rawVaultKeyBytes, { rpName = 'BeanScanner.ca' } = {}) {
  if (!isWebAuthnPrfSupported()) {
    throw new Error('Passkey PRF unlock requires HTTPS (or localhost) and a compatible browser.');
  }
  const challenge = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const userId = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const prfSalt = globalThis.crypto.getRandomValues(new Uint8Array(32));

  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: rpName, id: location.hostname },
      user: { id: userId, name: 'local-vault', displayName: 'BeanScanner.ca Local Vault' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 }
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred'
      },
      timeout: 60000,
      extensions: { prf: { eval: { first: prfSalt } } }
    }
  });
  if (!cred || !cred.rawId) throw new Error('Passkey creation was cancelled.');

  const extResults = cred.getClientExtensionResults?.() || {};
  let prfFirst = extResults.prf?.results?.first || null;
  if (!prfFirst) {
    if (!extResults.prf?.enabled) {
      throw new Error('This device authenticator does not support the WebAuthn PRF extension.');
    }
    // Many platform authenticators enable PRF on create and emit output on first get.
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: globalThis.crypto.getRandomValues(new Uint8Array(32)),
        rpId: location.hostname,
        allowCredentials: [{ type: 'public-key', id: cred.rawId }],
        userVerification: 'required',
        timeout: 60000,
        extensions: { prf: { eval: { first: prfSalt } } }
      }
    });
    prfFirst = assertion?.getClientExtensionResults?.()?.prf?.results?.first || null;
  }
  if (!prfFirst) throw new Error('Authenticator did not return a PRF secret.');

  const prfBytes = new Uint8Array(prfFirst);
  try {
    const wrapped = await wrapVaultKeyBytesWithPrf(rawVaultKeyBytes, prfBytes, prfSalt);
    return {
      credentialIdB64: bytesToBase64(new Uint8Array(cred.rawId)),
      prfSaltB64: bytesToBase64(prfSalt),
      wrapIvB64: wrapped.wrapIvB64,
      wrappedKeyB64: wrapped.wrappedKeyB64,
      createdAt: new Date().toISOString()
    };
  } finally {
    prfBytes.fill(0);
  }
}

export async function unlockVaultKeyWithPasskeyMeta(passkeyMeta) {
  if (!isWebAuthnPrfSupported()) {
    throw new Error('Passkey PRF unlock is unavailable in this browser context.');
  }
  if (!passkeyMeta?.credentialIdB64 || !passkeyMeta?.prfSaltB64 || !passkeyMeta?.wrapIvB64 || !passkeyMeta?.wrappedKeyB64) {
    throw new Error('Passkey metadata is incomplete.');
  }
  const prfSalt = base64ToBytes(passkeyMeta.prfSaltB64);
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname,
      allowCredentials: [{ type: 'public-key', id: base64ToBytes(passkeyMeta.credentialIdB64) }],
      userVerification: 'required',
      timeout: 60000,
      extensions: { prf: { eval: { first: prfSalt } } }
    }
  });
  const prfFirst = assertion?.getClientExtensionResults?.()?.prf?.results?.first || null;
  if (!prfFirst) throw new Error('Could not retrieve PRF output from the passkey.');
  const prfBytes = new Uint8Array(prfFirst);
  try {
    return await unwrapVaultKeyBytesWithPrf(passkeyMeta, prfBytes, prfSalt);
  } finally {
    prfBytes.fill(0);
  }
}
