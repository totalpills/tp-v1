#!/usr/bin/env node
// Packs loose JPEG thumbnails in public/models/refs/ into a single lossless binary
// file (public/models/pill-refs.bin) and updates public/models/pill-references.json
// with byte [offset, length] slices and SHA-256 integrity metadata.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CATALOG_PATH = path.join(PUBLIC_DIR, 'models', 'pill-references.json');
const PACK_REL = 'models/pill-refs.bin';
const PACK_ABS = path.join(PUBLIC_DIR, PACK_REL);

const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
if (!Array.isArray(catalog?.entries) || !catalog.entries.length) {
  console.error('[pack-ref-thumbs] pill-references.json has no entries.');
  process.exit(1);
}

const uniquePaths = [...new Set(
  catalog.entries
    .map((e) => (typeof e.thumbnail === 'string' ? e.thumbnail.trim() : ''))
    .filter(Boolean)
)].sort();

if (!uniquePaths.length) {
  console.error('[pack-ref-thumbs] No loose thumbnail paths found to pack.');
  process.exit(1);
}

const chunks = [];
const sliceByPath = new Map();
let offset = 0;

for (const rel of uniquePaths) {
  const abs = path.join(PUBLIC_DIR, rel);
  if (!fs.existsSync(abs)) {
    console.error(`[pack-ref-thumbs] Missing thumbnail file: ${rel}`);
    process.exit(1);
  }
  const buf = fs.readFileSync(abs);
  if (!buf.length) {
    console.error(`[pack-ref-thumbs] Empty thumbnail file: ${rel}`);
    process.exit(1);
  }
  chunks.push(buf);
  sliceByPath.set(rel, [offset, buf.length]);
  offset += buf.length;
}

const packed = Buffer.concat(chunks, offset);
const sha256 = crypto.createHash('sha256').update(packed).digest('hex');

fs.writeFileSync(PACK_ABS, packed);

catalog.thumbnailPack = {
  file: PACK_REL,
  mimeType: 'image/jpeg',
  bytes: packed.length,
  sha256
};

let updatedEntries = 0;
for (const entry of catalog.entries) {
  const rel = typeof entry.thumbnail === 'string' ? entry.thumbnail.trim() : '';
  if (rel && sliceByPath.has(rel)) {
    entry.thumbnailSlice = sliceByPath.get(rel);
    entry.thumbnail = '';
    updatedEntries += 1;
  }
}

fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog) + '\n', 'utf8');

console.log(
  `[pack-ref-thumbs] OK – packed ${uniquePaths.length} unique images into ${PACK_REL} ` +
  `(${packed.length} bytes, sha256=${sha256.slice(0, 12)}…) for ${updatedEntries} entries.`
);
