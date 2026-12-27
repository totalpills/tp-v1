#!/usr/bin/env node
// Static security & syntax check for BeanScanner.ca (zero external dependencies).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(abs);
  }
  return out;
}

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
}

const syntaxTargets = [
  ...walk(path.join(ROOT, 'src'), ['.js', '.mjs']),
  ...walk(path.join(ROOT, 'scripts'), ['.js', '.mjs']),
  path.join(ROOT, 'public', 'sw.js')
].filter((p) => fs.existsSync(p));

let errors = 0;

for (const file of syntaxTargets) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    console.error(`[lint-security] SYNTAX ERROR in ${path.relative(ROOT, file)}:\n${err.stderr?.toString() || err.message}`);
    errors += 1;
  }
}

const securityTargets = [
  ...walk(path.join(ROOT, 'src'), ['.js', '.mjs']),
  path.join(ROOT, 'public', 'sw.js')
].filter((p) => fs.existsSync(p));

const FORBIDDEN = [
  { name: 'innerHTML sink', re: /\.innerHTML\b/ },
  { name: 'outerHTML sink', re: /\.outerHTML\b/ },
  { name: 'insertAdjacentHTML sink', re: /\binsertAdjacentHTML\s*\(/ },
  { name: 'document.write sink', re: /\bdocument\.write\s*\(/ },
  { name: 'eval()', re: /\beval\s*\(/ },
  { name: 'new Function()', re: /\bnew\s+Function\s*\(/ }
];

const URL_RE = /https?:\/\/[^\s'"`)\]]+/gi;
const ALLOWED_URL_RE = /^(?:http:\/\/www\.w3\.org\/2000\/svg|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)/i;

for (const file of securityTargets) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  const raw = fs.readFileSync(file, 'utf8');
  const clean = stripComments(raw);
  for (const rule of FORBIDDEN) {
    if (rule.re.test(clean)) {
      console.error(`[lint-security] FORBIDDEN (${rule.name}) in ${rel}`);
      errors += 1;
    }
  }
  if (rel !== 'src/main.js' && /\bwindow\.__app\s*=/.test(clean)) {
    console.error(`[lint-security] UNGUARDED window.__app assignment outside src/main.js in ${rel}`);
    errors += 1;
  }
  const urls = clean.match(URL_RE) || [];
  for (const url of urls) {
    if (!ALLOWED_URL_RE.test(url)) {
      console.error(`[lint-security] EXTERNAL URL in ${rel}: ${url}`);
      errors += 1;
    }
  }
}

if (errors > 0) {
  console.error(`[lint-security] FAILED with ${errors} issue(s).`);
  process.exit(1);
}
console.log(`[lint-security] OK – checked syntax on ${syntaxTargets.length} files, security rules on ${securityTargets.length} runtime files.`);
