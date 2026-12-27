#!/usr/bin/env node
// Verifies all model, runtime, reference catalog, imprint index, and optional dist SW manifests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return { sha256: hash.digest('hex'), bytes: data.length };
}

function fail(msg) {
  console.error(`[verify-manifests] FAIL: ${msg}`);
  process.exitCode = 1;
}

function checkFileIntegrity(label, absPath, expectedBytes, expectedSha256) {
  if (!fs.existsSync(absPath)) {
    fail(`${label}: missing file ${path.relative(ROOT, absPath)}`);
    return false;
  }
  const actual = sha256File(absPath);
  if (typeof expectedBytes === 'number' && actual.bytes !== expectedBytes) {
    fail(`${label}: byte mismatch (expected ${expectedBytes}, got ${actual.bytes})`);
    return false;
  }
  if (typeof expectedSha256 === 'string' && actual.sha256 !== expectedSha256.toLowerCase()) {
    fail(`${label}: sha256 mismatch (expected ${expectedSha256}, got ${actual.sha256})`);
    return false;
  }
  return true;
}

function verifyModelManifest() {
  const manifestPath = path.join(PUBLIC_DIR, 'models', 'model-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const models = manifest?.models || {};
  let checked = 0;
  for (const [key, meta] of Object.entries(models)) {
    if (!meta?.file || !meta?.sha256 || typeof meta?.bytes !== 'number') {
      fail(`model-manifest.json[${key}]: incomplete metadata`);
      continue;
    }
    const absPath = path.join(PUBLIC_DIR, meta.file);
    if (checkFileIntegrity(`model:${key}`, absPath, meta.bytes, meta.sha256)) checked += 1;
  }
  return checked;
}

function verifyOrtManifest() {
  const manifestPath = path.join(PUBLIC_DIR, 'lib', 'ort', 'runtime-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const files = manifest?.files || {};
  let checked = 0;
  for (const [name, meta] of Object.entries(files)) {
    const absPath = path.join(PUBLIC_DIR, 'lib', 'ort', name);
    if (checkFileIntegrity(`ort:${name}`, absPath, meta.bytes, meta.sha256)) checked += 1;
  }
  return checked;
}

function verifyReferenceCatalog() {
  const catalogPath = path.join(PUBLIC_DIR, 'models', 'pill-references.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  if (!Array.isArray(catalog?.entries) || catalog.entries.length === 0) {
    fail('pill-references.json: entries must be a non-empty array');
    return 0;
  }
  let packBytes = null;
  if (catalog.thumbnailPack) {
    const pack = catalog.thumbnailPack;
    if (!pack?.file || !/^models\/[A-Za-z0-9_.-]+\.bin$/.test(pack.file) || !pack?.sha256 || typeof pack?.bytes !== 'number') {
      fail('pill-references.json: invalid thumbnailPack metadata');
    } else {
      const packPath = path.join(PUBLIC_DIR, pack.file);
      if (checkFileIntegrity(`ref-pack:${pack.file}`, packPath, pack.bytes, pack.sha256)) {
        packBytes = pack.bytes;
      }
    }
  }
  let ok = 0;
  for (const entry of catalog.entries) {
    const id = entry?.id || '<unknown>';
    const hasVec = (typeof entry?.embeddingQ8 === 'string' && entry.embeddingQ8.length > 0) ||
      (Array.isArray(entry?.embedding) && entry.embedding.length > 0);
    if (!hasVec) {
      fail(`pill-references.json[${id}]: missing embeddingQ8/embedding`);
      continue;
    }
    if (entry.thumbnailSlice !== undefined && entry.thumbnailSlice !== null) {
      if (
        !Array.isArray(entry.thumbnailSlice) ||
        entry.thumbnailSlice.length !== 2 ||
        !Number.isInteger(entry.thumbnailSlice[0]) ||
        !Number.isInteger(entry.thumbnailSlice[1]) ||
        entry.thumbnailSlice[0] < 0 ||
        entry.thumbnailSlice[1] <= 0 ||
        (packBytes !== null && entry.thumbnailSlice[0] + entry.thumbnailSlice[1] > packBytes)
      ) {
        fail(`pill-references.json[${id}]: invalid or out-of-bounds thumbnailSlice`);
        continue;
      }
    }
    if (entry.thumbnail) {
      if (!/^models\/refs\/[A-Za-z0-9_.-]+\.(jpg|jpeg|png|webp)$/i.test(entry.thumbnail)) {
        fail(`pill-references.json[${id}]: invalid thumbnail path "${entry.thumbnail}"`);
        continue;
      }
      const thumbPath = path.join(PUBLIC_DIR, entry.thumbnail);
      if (!fs.existsSync(thumbPath)) {
        fail(`pill-references.json[${id}]: missing thumbnail ${entry.thumbnail}`);
        continue;
      }
    }
    ok += 1;
  }
  return ok;
}

function verifyImprintIndex() {
  const indexPath = path.join(PUBLIC_DIR, 'models', 'imprint-index.json');
  const data = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const entries = Array.isArray(data) ? data : data?.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    fail('imprint-index.json: must contain a non-empty array of entries');
    return 0;
  }
  let ok = 0;
  for (const entry of entries) {
    if (!entry?.label || !entry?.imprint) {
      fail(`imprint-index.json: entry missing label or imprint (${JSON.stringify(entry).slice(0, 80)})`);
      continue;
    }
    ok += 1;
  }
  return ok;
}

function verifyDistSwManifest() {
  const swManifestPath = path.join(DIST_DIR, 'sw-manifest.json');
  if (!fs.existsSync(swManifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(swManifestPath, 'utf8'));
  const files = manifest?.files || manifest?.urls || manifest?.assets || [];
  let ok = 0;
  for (const rel of files) {
    const clean = String(rel).replace(/^\.?\//, '');
    if (!clean) continue;
    const absPath = path.join(DIST_DIR, clean);
    if (!fs.existsSync(absPath)) {
      fail(`dist/sw-manifest.json: missing asset ${clean}`);
      continue;
    }
    ok += 1;
  }
  return ok;
}

const modelCount = verifyModelManifest();
const ortCount = verifyOrtManifest();
const refCount = verifyReferenceCatalog();
const imprintCount = verifyImprintIndex();
const distCount = verifyDistSwManifest();

if (process.exitCode) {
  process.exit(1);
}
console.log(
  `[verify-manifests] OK – models=${modelCount}, ort=${ortCount}, references=${refCount}, imprints=${imprintCount}` +
  (distCount !== null ? `, dist-sw=${distCount}` : '')
);
