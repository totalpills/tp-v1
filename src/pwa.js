/**
 * PWA bootstrap: production service-worker registration, install prompt,
 * online/offline state and cache verification via MessageChannel.
 */
export function createPwa(onChange = () => {}) {
  const isStandalone = () => {
    try {
      return Boolean(
        (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)')?.matches) ||
        (typeof navigator !== 'undefined' && navigator.standalone === true)
      );
    } catch (_) {
      return false;
    }
  };
  const installedInitially = isStandalone();
  const earlyPrompt = (typeof window !== 'undefined' && window.__deferredInstallPrompt) || null;
  if (earlyPrompt && typeof window !== 'undefined') window.__deferredInstallPrompt = null;

  const state = {
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    production: Boolean(import.meta.env && import.meta.env.PROD),
    registered: false,
    active: false,
    updateReady: false,
    checkingUpdate: false,
    checkingCache: false,
    cache: { cached: 0, total: 0, complete: false, known: false, version: null },
    installed: installedInitially,
    installAvailable: Boolean(earlyPrompt && !installedInitially),
    error: null
  };
  let registration = null;
  let deferredPrompt = installedInitially ? null : earlyPrompt;
  let precacheInFlight = null;

  const emit = () => {
    try { onChange({ ...state, cache: { ...state.cache } }); } catch (_) { /* ignore listener errors */ }
  };

  const onOnline = () => { state.online = true; emit(); };
  const onOffline = () => { state.online = false; emit(); };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    if (typeof window !== 'undefined') window.__deferredInstallPrompt = null;
    deferredPrompt = e;
    state.installAvailable = !state.installed;
    emit();
  });
  window.addEventListener('appinstalled', () => {
    if (typeof window !== 'undefined') window.__deferredInstallPrompt = null;
    deferredPrompt = null;
    state.installAvailable = false;
    state.installed = true;
    emit();
  });

  function askWorker(type, timeoutMs = 30000) {
    return new Promise((resolve) => {
      const worker = registration && (registration.active || navigator.serviceWorker.controller);
      if (!worker) { resolve(null); return; }
      const channel = new MessageChannel();
      const timer = setTimeout(() => { resolve(null); }, timeoutMs);
      channel.port1.onmessage = (event) => {
        const data = event.data || {};
        if (data.type === 'CACHE_STATUS_RESULT' || data.type === 'PRECACHE_DONE') {
          clearTimeout(timer);
          resolve(data);
        }
      };
      worker.postMessage({ type }, [channel.port2]);
    });
  }

  function applyCacheResult(result) {
    if (!result) return;
    state.cache = {
      cached: Number(result.cached) || 0,
      total: Number(result.total) || 0,
      complete: Boolean(result.complete),
      known: true,
      version: result.version || null
    };
  }

  async function checkCache({ precacheIfNeeded = true } = {}) {
    if (!state.production || !state.registered) return state.cache;
    if (state.checkingCache) return state.cache;
    state.checkingCache = true;
    emit();
    try {
      let result = await askWorker('CACHE_STATUS', 20000);
      applyCacheResult(result);
      if (precacheIfNeeded && result && !result.complete) {
        if (!precacheInFlight) {
          precacheInFlight = askWorker('PRECACHE_ALL', 180000).finally(() => { precacheInFlight = null; });
        }
        const done = await precacheInFlight;
        if (done) applyCacheResult(done);
        else applyCacheResult(await askWorker('CACHE_STATUS', 20000));
      }
    } finally {
      state.checkingCache = false;
      emit();
    }
    return state.cache;
  }

  async function register() {
    if (!state.production || !state.supported) { emit(); return; }
    try {
      const swUrl = new URL('sw.js', document.baseURI).href;
      const scope = new URL('./', document.baseURI).href;
      registration = await navigator.serviceWorker.register(swUrl, { scope, updateViaCache: 'none' });
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            state.updateReady = true;
            emit();
          }
        });
      });
      const readyReg = await navigator.serviceWorker.ready;
      registration = readyReg;
      state.registered = true;
      state.active = Boolean(readyReg.active);
      if (readyReg.waiting && navigator.serviceWorker.controller) {
        state.updateReady = true;
      }
      state.error = null;
      emit();
      await checkCache({ precacheIfNeeded: true });
    } catch (err) {
      state.error = err?.message || String(err);
      emit();
    }
  }

  if (state.production && state.supported) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      state.active = true;
      emit();
      checkCache({ precacheIfNeeded: false });
    });
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  } else {
    emit();
  }

  async function promptInstall() {
    if (!deferredPrompt) return false;
    const promptEvent = deferredPrompt;
    deferredPrompt = null;
    state.installAvailable = false;
    emit();
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      return choice?.outcome === 'accepted';
    } catch (_) {
      return false;
    }
  }

  async function unregisterAndClear() {
    try {
      if (state.supported) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k.startsWith('beanscanner-')).map((k) => caches.delete(k)));
      }
    } catch (_) { /* ignore */ }
  }

  async function applyUpdate() {
    const waiting = registration && registration.waiting;
    if (!waiting) return false;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', done);
        resolve();
      };
      const timer = setTimeout(done, 5000);
      navigator.serviceWorker.addEventListener('controllerchange', done);
      waiting.postMessage({ type: 'SKIP_WAITING' });
    });
    state.updateReady = false;
    emit();
    return true;
  }

  async function checkForUpdates() {
    if (state.checkingUpdate) return { status: 'busy' };
    if (!state.online) return { status: 'offline' };
    state.checkingUpdate = true;
    emit();
    try {
      if (!state.production || !state.supported) return { status: 'dev' };
      if (!registration) {
        registration = (await navigator.serviceWorker.getRegistration()) || null;
      }
      if (!registration) return { status: 'no-sw' };
      if (registration.waiting) {
        state.updateReady = true;
        emit();
        return { status: 'update-ready' };
      }
      await registration.update();
      if (registration.installing) {
        const installing = registration.installing;
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            installing.removeEventListener('statechange', onState);
            resolve();
          };
          const onState = () => {
            if (installing.state === 'installed' || installing.state === 'activated' || installing.state === 'redundant') {
              finish();
            }
          };
          const timer = setTimeout(finish, 15000);
          installing.addEventListener('statechange', onState);
          onState();
        });
      }
      if (registration.waiting) {
        state.updateReady = true;
        emit();
        return { status: 'update-ready' };
      }
      if (!state.cache.complete) {
        await checkCache({ precacheIfNeeded: true });
      }
      return { status: 'up-to-date' };
    } finally {
      state.checkingUpdate = false;
      emit();
    }
  }

  return {
    state,
    promptInstall,
    checkCache,
    checkForUpdates,
    applyUpdate,
    unregisterAndClear,
    destroy() {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    }
  };
}
