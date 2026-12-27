import { boot, __app, recordDiagnosticError } from './app.js';

// Debugging / automated E2E seam only (disabled in normal production builds).
const allowDebugSeam = Boolean(
  (import.meta.env && (import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEBUG_SEAM === '1')) ||
  (typeof navigator !== 'undefined' && navigator.webdriver === true)
);
if (typeof window !== 'undefined' && allowDebugSeam) {
  window.__app = Object.freeze(__app);
}

// Global error boundaries: clear stuck overlays and keep sanitized local diagnostics (no PHI/telemetry).
if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => {
    if (event?.error || event?.message) {
      recordDiagnosticError('error', event.error || event.message);
    }
  });
  window.addEventListener('unhandledrejection', (event) => {
    if (event?.reason) {
      recordDiagnosticError('unhandledrejection', event.reason);
    }
  });
}

boot().catch((err) => {
  console.error('[BeanScanner] unexpected boot error', err);
  const root = document.getElementById('app');
  if (root) {
    root.textContent = '';
    const box = document.createElement('div');
    box.className = 'fatal-screen';
    const card = document.createElement('div');
    card.className = 'panel fatal-card';
    const h = document.createElement('h1');
    h.textContent = 'BeanScanner.ca could not start';
    const p = document.createElement('p');
    p.textContent = err && err.message ? err.message : 'An unexpected error occurred while starting the app.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.textContent = 'Reload';
    btn.addEventListener('click', () => location.reload());
    card.append(h, p, btn);
    box.appendChild(card);
    root.appendChild(box);
  }
});
