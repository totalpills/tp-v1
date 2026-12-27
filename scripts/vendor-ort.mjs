// Copies the pinned ONNX Runtime Web "all" bundle into public/lib/ort so the
// runtime is served from our own origin and precached by the service worker.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const pkgDir = path.join(root, 'node_modules', 'onnxruntime-web');
const outDir = path.join(root, 'public', 'lib', 'ort');
const pkg = JSON.parse(await fs.readFile(path.join(pkgDir, 'package.json'), 'utf8'));

const files = [
  'ort.all.min.mjs',
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm'
];

await fs.mkdir(outDir, { recursive: true });

const lines = [
  `# ONNX Runtime Web ${pkg.version}`,
  '',
  'Vendored from the `onnxruntime-web` npm package (MIT License, see `LICENSE` in this folder).',
  'Only the browser "all" bundle and its JSEP WebAssembly binary are copied; nothing is loaded from a CDN.',
  '',
  '| File | Bytes | SHA-256 |',
  '| --- | ---: | --- |'
];

for (const name of files) {
  const src = path.join(pkgDir, 'dist', name);
  const dst = path.join(outDir, name);
  const bytes = await fs.readFile(src);
  await fs.writeFile(dst, bytes);
  const sha = createHash('sha256').update(bytes).digest('hex');
  lines.push(`| ${name} | ${bytes.length} | \`${sha}\` |`);
  console.log(`copied ${name} (${(bytes.length / 1048576).toFixed(2)} MB)`);
}

const licenseCandidates = [
  path.join(pkgDir, 'LICENSE'),
  path.join(pkgDir, 'LICENSE.txt'),
  path.join(outDir, 'LICENSE')
];
for (const candidate of licenseCandidates) {
  try {
    await fs.access(candidate);
    if (candidate !== path.join(outDir, 'LICENSE')) {
      await fs.copyFile(candidate, path.join(outDir, 'LICENSE'));
    }
    break;
  } catch (_) { /* try next */ }
}
lines.push('', `Package version: ${pkg.version}`, '');
await fs.writeFile(path.join(outDir, 'README.md'), lines.join('\n'));

const meta = {
  package: 'onnxruntime-web',
  version: pkg.version,
  bundle: 'ort.all.min.mjs',
  wasm: ['ort-wasm-simd-threaded.jsep.wasm', 'ort-wasm-simd-threaded.jsep.mjs'],
  files: {}
};
for (const name of files) {
  const bytes = await fs.readFile(path.join(outDir, name));
  meta.files[name] = {
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex')
  };
}
await fs.writeFile(path.join(outDir, 'runtime-manifest.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(`wrote ${path.relative(root, path.join(outDir, 'runtime-manifest.json'))}`);
