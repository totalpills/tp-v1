import { defineConfig } from 'vite';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, promises as fs } from 'node:fs';
import path from 'node:path';

const PROD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

const DEV_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

function computeTrustedIntegrity() {
  const hashBytes = (buf) => createHash('sha256').update(buf).digest('hex');
  const readSafe = (rel) => {
    try {
      return readFileSync(path.resolve(rel));
    } catch (_) {
      return null;
    }
  };
  const modelManifestBuf = readSafe('public/models/model-manifest.json');
  const ortManifestBuf = readSafe('public/lib/ort/runtime-manifest.json');
  const refsBuf = readSafe('public/models/pill-references.json');
  const imprintIndexBuf = readSafe('public/models/imprint-index.json');

  let modelManifestSha256 = null;
  let modelManifestBytes = null;
  if (modelManifestBuf) {
    modelManifestSha256 = hashBytes(modelManifestBuf);
    modelManifestBytes = modelManifestBuf.length;
  }

  let ortFiles = null;
  if (ortManifestBuf) {
    try {
      const parsed = JSON.parse(ortManifestBuf.toString('utf8'));
      if (parsed && parsed.files && typeof parsed.files === 'object') {
        ortFiles = parsed.files;
      }
    } catch (_) { /* ignore */ }
  }

  let references = null;
  if (refsBuf) {
    references = {
      sha256: hashBytes(refsBuf),
      bytes: refsBuf.length
    };
  }

  let imprintIndex = null;
  if (imprintIndexBuf) {
    imprintIndex = {
      sha256: hashBytes(imprintIndexBuf),
      bytes: imprintIndexBuf.length
    };
  }

  return { modelManifestSha256, modelManifestBytes, ortFiles, references, imprintIndex };
}

function resolveAppVersionInfo() {
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      version = pkg.version.trim();
    }
  } catch (_) { /* ignore */ }

  let build = '';
  const ghSha = String(process.env.GITHUB_SHA || '').trim();
  if (ghSha) {
    build = ghSha.slice(0, 7);
  } else {
    try {
      build = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch (_) { /* git unavailable */ }
  }
  if (!build) {
    const iso = new Date().toISOString();
    build = `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 16).replace(':', '')}`;
  }
  return { version, build };
}

function integrityPlugin() {
  return {
    name: 'beanscanner-integrity',
    config() {
      const { version, build } = resolveAppVersionInfo();
      return {
        define: {
          __TRUSTED_INTEGRITY__: JSON.stringify(computeTrustedIntegrity()),
          __APP_VERSION__: JSON.stringify(version),
          __APP_BUILD__: JSON.stringify(build)
        }
      };
    }
  };
}

function normalizeSiteUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`;
  } catch (_) {
    return '';
  }
}

function escapeHtmlAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const DEFAULT_SITE_URL = 'https://beanscanner.ca/';

function seoPlugin() {
  const siteUrl = normalizeSiteUrl(process.env.VITE_SITE_URL || DEFAULT_SITE_URL);
  return {
    name: 'beanscanner-seo',
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        let out = html;
        if (!siteUrl) {
          return out.replace('<!-- APP_SEO_HEAD -->', '');
        }
        const safeUrl = escapeHtmlAttr(siteUrl);
        const imageUrl = `${siteUrl}icons/icon-512.png`;
        out = out.replaceAll('content="./icons/icon-512.png"', `content="${escapeHtmlAttr(imageUrl)}"`);
        const { version } = resolveAppVersionInfo();
        const jsonLd = JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'WebApplication',
          name: 'BeanScanner.ca',
          softwareVersion: version,
          description: 'BeanScanner.ca counts pills from a photo and offers decision-support pill identification entirely on your device. Offline-first, private, zero cloud uploads.',
          url: siteUrl,
          image: imageUrl,
          applicationCategory: 'UtilitiesApplication',
          operatingSystem: 'Any',
          isAccessibleForFree: true,
          offers: {
            '@type': 'Offer',
            price: '0',
            priceCurrency: 'USD'
          },
          author: {
            '@type': 'Person',
            name: 'JonesCKevin',
            email: 'mailto:contact@beanscanner.ca'
          }
        });
        const headTags = [
          `<link rel="canonical" href="${safeUrl}" />`,
          `<meta property="og:url" content="${safeUrl}" />`,
          ctx.server ? '' : `<script type="application/ld+json">${jsonLd}</script>`
        ].filter(Boolean).join('\n    ');
        return out.replace('<!-- APP_SEO_HEAD -->', headTags);
      }
    },
    async closeBundle() {
      if (!siteUrl) return;
      const dist = path.resolve('dist');
      const lastmod = new Date().toISOString().slice(0, 10);
      const sitemap = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        '  <url>',
        `    <loc>${escapeHtmlAttr(siteUrl)}</loc>`,
        `    <lastmod>${lastmod}</lastmod>`,
        '    <changefreq>weekly</changefreq>',
        '    <priority>1.0</priority>',
        '  </url>',
        '</urlset>',
        ''
      ].join('\n');
      await fs.writeFile(path.join(dist, 'sitemap.xml'), sitemap, 'utf8');
      const robots = `User-agent: *\nAllow: /\nSitemap: ${siteUrl}sitemap.xml\n`;
      await fs.writeFile(path.join(dist, 'robots.txt'), robots, 'utf8');
    }
  };
}

function cspPlugin() {
  return {
    name: 'beanscanner-csp',
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const csp = ctx.server ? DEV_CSP : PROD_CSP;
        return html.replace(
          '<!-- APP_CSP -->',
          `<meta http-equiv="Content-Security-Policy" content="${csp}">`
        );
      }
    }
  };
}

async function walk(dir, root = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, root)));
    else files.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return files;
}

function swManifestPlugin() {
  return {
    name: 'beanscanner-sw-manifest',
    apply: 'build',
    async closeBundle() {
      const dist = path.resolve('dist');
      const files = [];
      const hash = createHash('sha256');
      for (const rel of (await walk(dist)).sort()) {
        if (rel === 'sw-manifest.json' || rel === '_headers' || rel === 'CNAME' || rel === 'robots.txt' || rel === 'sitemap.xml' || rel === '.nojekyll' || rel.endsWith('.map') || rel.endsWith('README.md')) continue;
        const data = await fs.readFile(path.join(dist, rel));
        hash.update(rel);
        hash.update('\0');
        hash.update(data);
        hash.update('\0');
        files.push(rel);
      }
      const version = hash.digest('hex').slice(0, 12);
      const swPath = path.join(dist, 'sw.js');
      try {
        const swText = await fs.readFile(swPath, 'utf8');
        if (swText.includes('__BEANSCANNER_SW_VERSION__')) {
          await fs.writeFile(swPath, swText.replaceAll('__BEANSCANNER_SW_VERSION__', version), 'utf8');
        }
      } catch (_) { /* ignore if sw.js absent */ }
      const manifest = {
        version,
        files: ['./', ...files.map((f) => './' + f)]
      };
      await fs.writeFile(
        path.join(dist, 'sw-manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n'
      );
    }
  };
}

function resolveAllowedHosts() {
  const raw = (process.env.VITE_ALLOWED_HOSTS || '').trim();
  if (!raw) return undefined;
  if (raw.toLowerCase() === 'all' || raw === 'true') return true;
  return raw.split(',').map((h) => h.trim()).filter(Boolean);
}

export default defineConfig({
  base: './',
  plugins: [integrityPlugin(), seoPlugin(), cspPlugin(), swManifestPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    allowedHosts: resolveAllowedHosts(),
    watch: process.env.VITE_USE_POLLING === '1' ? { usePolling: true, interval: 300 } : undefined
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    allowedHosts: resolveAllowedHosts()
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.js'],
    passWithNoTests: false
  }
});
