(function () {
  try {
    var stored = localStorage.getItem('beancounter.theme');
    var theme = stored === 'light' || stored === 'dark' ? stored : 'dark';
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f8fafc' : '#0f1117');
  } catch (e) {
    /* localStorage unavailable */
  }

  function showBootRecovery(reason) {
    var boot = document.getElementById('boot-screen');
    var recovery = document.getElementById('boot-recovery');
    if (!boot || !recovery) return;
    if (reason) {
      var textEl = document.getElementById('boot-recovery-text');
      if (textEl) textEl.textContent = reason;
    }
    recovery.hidden = false;
  }

  function buildBustUrl() {
    try {
      var url = new URL(window.location.href);
      url.searchParams.set('_reload', String(Date.now()));
      return url.toString();
    } catch (e) {
      return '';
    }
  }

  function forceCleanReload(btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Updating & reloading…';
    }
    var online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    var tasks = [];
    if (online) {
      try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
          tasks.push(
            navigator.serviceWorker.getRegistrations().then(function (regs) {
              return Promise.all(regs.map(function (reg) {
                try {
                  if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                } catch (e) { /* ignore */ }
                return reg.unregister();
              }));
            })
          );
        }
      } catch (e) { /* ignore */ }
      try {
        if (typeof caches !== 'undefined') {
          tasks.push(
            caches.keys().then(function (keys) {
              return Promise.all(
                keys.filter(function (k) { return k.indexOf('beancounter-') === 0; })
                  .map(function (k) { return caches.delete(k); })
              );
            })
          );
        }
      } catch (e) { /* ignore */ }
    }
    var finish = function () {
      if (online) {
        var next = buildBustUrl();
        if (next) {
          window.location.replace(next);
          return;
        }
      }
      window.location.reload();
    };
    if (tasks.length) {
      Promise.allSettled(tasks).then(finish, finish);
    } else {
      finish();
    }
  }

  function initBootRecovery() {
    var btn = document.getElementById('boot-reload-btn');
    if (btn) {
      btn.addEventListener('click', function () { forceCleanReload(btn); });
    }
    window.setTimeout(function () { showBootRecovery(); }, 4500);
    window.addEventListener('error', function (event) {
      if (!document.getElementById('boot-screen')) return;
      var target = event && event.target;
      var tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      if (tag === 'SCRIPT' || tag === 'LINK') {
        showBootRecovery('A cached app file failed to load. Reload to download the latest update.');
      }
    }, true);
  }

  // Capture beforeinstallprompt early (Chrome/Edge/Brave/Samsung Internet can fire it before async boot).
  try {
    window.__deferredInstallPrompt = null;
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      window.__deferredInstallPrompt = e;
    });
    window.addEventListener('appinstalled', function () {
      window.__deferredInstallPrompt = null;
    });
  } catch (e) { /* ignore */ }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBootRecovery, { once: true });
  } else {
    initBootRecovery();
  }
})();
