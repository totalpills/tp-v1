import { el, icon } from '../utils/dom.js';
import { haptic } from '../utils/haptics.js';

export function isLockEnabled(state) {
  return Boolean(state?.pinRecord?.enabled || state?.vaultRecord?.enabled);
}

/**
 * Manages idle-timeout and visibilitychange auto-lock timers for PIN / Vault mode.
 */
export function createAutoLockController({ state, onLock }) {
  let bound = false;

  function clear() {
    if (state.lockTimer) {
      clearTimeout(state.lockTimer);
      state.lockTimer = null;
    }
  }

  function reset() {
    clear();
    const minutes = Number(state.prefs?.autoLockMinutes) || 0;
    if (!isLockEnabled(state) || !state.entered || state.locked || minutes <= 0) return;
    state.lockTimer = setTimeout(() => {
      if (isLockEnabled(state) && state.entered && !state.locked) onLock();
    }, minutes * 60000);
  }

  function onVisibilityChange() {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden' && isLockEnabled(state) && state.entered && !state.locked) {
      if (Number(state.prefs?.autoLockMinutes) === -1) onLock();
    } else if (document.visibilityState === 'visible') {
      reset();
    }
  }

  function bindListeners() {
    if (bound || typeof document === 'undefined') return;
    bound = true;
    const onActivity = () => reset();
    document.addEventListener('pointerdown', onActivity, { passive: true });
    document.addEventListener('keydown', onActivity, { passive: true });
    document.addEventListener('touchstart', onActivity, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return { clear, reset, bindListeners, onVisibilityChange };
}

export function renderLockScreenView({ root, state, db, clearNode, onUnlocked }) {
  if (!root) return;
  clearNode(root);
  const vaultEnabled = Boolean(state.vaultRecord?.enabled);
  const inputId = vaultEnabled ? 'lock-passphrase-input' : 'lock-pin-input';
  const errorEl = el('p', { class: 'form-error', id: 'lock-error', role: 'alert', hidden: true });
  const input = vaultEnabled
    ? el('input', {
        type: 'password', id: inputId, class: 'input', autocomplete: 'current-password',
        placeholder: 'Vault passphrase', 'aria-label': 'Vault passphrase', 'data-autofocus': 'true',
        on: { input: () => { errorEl.hidden = true; } }
      })
    : el('input', {
        type: 'password', id: inputId, class: 'input pin-input', inputmode: 'numeric', pattern: '\\d{4,6}', maxlength: '6',
        autocomplete: 'off', placeholder: '••••', 'aria-label': 'PIN', 'data-autofocus': 'true',
        on: { input: (ev) => { ev.target.value = ev.target.value.replace(/\D/g, '').slice(0, 6); errorEl.hidden = true; } }
      });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary btn-lg btn-block', id: 'lock-submit' },
    icon('unlock', 19),
    el('span', { text: vaultEnabled ? 'Unlock Vault' : 'Unlock BeanScanner.ca' })
  );
  const hintEl = el('p', {
    class: 'field-help lock-hint',
    text: vaultEnabled ? 'Enter your passphrase to decrypt your local vault.' : 'Enter your PIN to continue. A PIN is a local UI lock, not encryption.'
  });
  let busy = false;
  let countdownTimer = null;
  const showCountdown = (retryAfterMs) => {
    let remaining = Math.ceil(retryAfterMs / 1000);
    clearInterval(countdownTimer);
    input.disabled = true; submitBtn.disabled = true;
    const tick = () => {
      if (remaining <= 0) {
        clearInterval(countdownTimer);
        input.disabled = false; submitBtn.disabled = false; errorEl.hidden = true; hintEl.classList.remove('form-error');
        input.focus();
        return;
      }
      errorEl.textContent = `Too many attempts. Try again in ${remaining}s.`;
      errorEl.hidden = false;
      remaining -= 1;
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
  };
  const form = el('form', {
    class: 'lock-form', on: {
      submit: async (ev) => {
        ev.preventDefault();
        if (busy) return;
        const secret = input.value;
        if (vaultEnabled) {
          if (!secret.length) { errorEl.textContent = 'Enter your vault passphrase.'; errorEl.hidden = false; return; }
        } else if (!db.isValidPin(secret)) {
          errorEl.textContent = 'Enter your 4–6 digit PIN.'; errorEl.hidden = false; return;
        }
        busy = true; submitBtn.disabled = true;
        try {
          const res = vaultEnabled ? await db.unlockVault(secret) : await db.verifyPin(secret);
          if (res.ok) {
            clearInterval(countdownTimer);
            await onUnlocked();
            return;
          }
          input.value = '';
          errorEl.textContent = res.locked
            ? `Too many attempts. Try again in ${Math.ceil(res.retryAfterMs / 1000)}s.`
            : (res.error || (vaultEnabled ? 'Incorrect passphrase.' : 'Incorrect PIN.'));
          errorEl.hidden = false;
          if (res.locked && res.retryAfterMs > 0) showCountdown(res.retryAfterMs);
          else { input.focus(); haptic(30); }
        } catch (err) {
          errorEl.textContent = err?.message || 'Unlock failed.';
          errorEl.hidden = false;
        } finally {
          busy = false;
          if (!input.disabled) submitBtn.disabled = false;
        }
      }
    }
  }, el('label', { class: 'field', for: inputId }, el('span', { class: 'field-label', text: vaultEnabled ? 'Vault passphrase' : 'PIN' }), input), errorEl, hintEl, submitBtn);

  const passkeyBtn = (vaultEnabled && state.vaultRecord?.passkey && db.isWebAuthnPrfSupported?.())
    ? el('button', {
        type: 'button', class: 'btn btn-secondary btn-lg btn-block', id: 'lock-passkey-btn',
        on: {
          click: async () => {
            if (busy) return;
            busy = true;
            passkeyBtn.disabled = true;
            errorEl.hidden = true;
            try {
              const res = await db.unlockVaultWithPasskey();
              if (res.ok) {
                clearInterval(countdownTimer);
                await onUnlocked();
                return;
              }
              errorEl.textContent = res.error || 'Passkey unlock failed.';
              errorEl.hidden = false;
            } catch (err) {
              errorEl.textContent = err?.message || 'Passkey unlock failed.';
              errorEl.hidden = false;
            } finally {
              busy = false;
              passkeyBtn.disabled = false;
            }
          }
        }
      }, icon('shield', 18), el('span', { text: 'Unlock with Passkey' }))
    : null;

  root.appendChild(el('div', { class: 'lock-screen' },
    el('div', { class: 'lock-top' },
      el('img', { src: './icons/logo.svg', alt: '', width: 64, height: 64 }),
      el('h1', { text: 'BeanScanner.ca' }),
      el('p', { text: vaultEnabled ? 'Encrypted vault locked – enter your passphrase to decrypt local scans.' : 'Locked – enter your PIN to access local scans.' })
    ),
    el('div', { class: 'lock-card panel' }, passkeyBtn, form)
  ));
  requestAnimationFrame(() => { try { input.focus(); } catch (_) { /* ignore */ } });
}

export function openVaultDialogModal({ mode, db, showModal, setBusy, onUpdated }) {
  const isEnable = mode === 'enable';
  const isChange = mode === 'change';
  const isDisable = mode === 'disable';
  const errorEl = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const makePassField = (id, label) => el('label', { class: 'field', for: id },
    el('span', { class: 'field-label', text: label }),
    el('input', {
      type: 'password', id, class: 'input', autocomplete: id === 'vault-current' ? 'current-password' : 'new-password',
      placeholder: id === 'vault-current' ? 'Current passphrase' : '6–128 characters',
      on: { input: () => { errorEl.hidden = true; } }
    })
  );
  const children = [];
  if (isChange || isDisable) children.push(makePassField('vault-current', 'Current passphrase'));
  if (isEnable || isChange) {
    children.push(makePassField('vault-new', 'New passphrase (6+ characters)'));
    children.push(makePassField('vault-confirm', 'Confirm new passphrase'));
  }
  if (isEnable) children.push(el('p', { class: 'field-help', text: 'All saved scans, photos, active session, and stats will be encrypted at rest with AES-256-GCM. If you forget the passphrase, data cannot be recovered.' }));
  if (isDisable) children.push(el('p', { class: 'field-help', text: 'Turning off encryption decrypts all local records back to standard IndexedDB storage.' }));
  children.push(errorEl);
  const body = el('form', { class: 'form-stack', on: { submit: (e) => e.preventDefault() } }, ...children);
  const title = isEnable ? 'Enable encrypted vault' : isChange ? 'Change vault passphrase' : 'Turn off vault encryption';
  const confirmLabel = isEnable ? 'Encrypt & enable' : isChange ? 'Change passphrase' : 'Decrypt & turn off';
  return showModal({
    title, size: 'sm', body,
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      {
        label: confirmLabel, value: 'ok', class: isDisable ? 'btn-danger' : 'btn-primary', submit: true,
        onClick: async ({ modal }) => {
          const val = (id) => modal.querySelector(`#${id}`)?.value || '';
          const showErr = (msg) => { errorEl.textContent = msg; errorEl.hidden = false; };
          try {
            if (isEnable || isChange) {
              const next = val('vault-new');
              const conf = val('vault-confirm');
              if (!db.isValidPassphrase(next)) { showErr('Passphrase must be 6–128 characters.'); return false; }
              if (next !== conf) { showErr('Passphrases do not match.'); return false; }
            }
            if (isEnable) {
              setBusy('Encrypting local scans with AES-256-GCM…');
              await db.enableVault(val('vault-new'));
              return { done: true, message: 'Encrypted vault enabled. All local records are now encrypted at rest.' };
            }
            if (isChange) {
              setBusy('Re-encrypting local vault…');
              const res = await db.changeVaultPassphrase(val('vault-current'), val('vault-new'));
              if (!res.ok) { showErr(res.locked ? `Too many attempts. Try again in ${Math.ceil(res.retryAfterMs / 1000)}s.` : (res.error || 'Current passphrase is incorrect.')); return false; }
              return { done: true, message: 'Vault passphrase changed.' };
            }
            setBusy('Decrypting local vault…');
            const res = await db.disableVault(val('vault-current'));
            if (!res.ok) { showErr(res.locked ? `Too many attempts. Try again in ${Math.ceil(res.retryAfterMs / 1000)}s.` : (res.error || 'Current passphrase is incorrect.')); return false; }
            return { done: true, message: 'Vault encryption turned off.' };
          } catch (err) {
            showErr(err?.message || 'Vault operation failed.');
            return false;
          } finally {
            setBusy(null);
          }
        }
      }
    ]
  }).then(async (res) => {
    if (res && res.done) await onUpdated(res.message);
  });
}

export function openPinDialogModal({ mode, db, showModal, onUpdated }) {
  const isEnable = mode === 'enable';
  const isChange = mode === 'change';
  const isDisable = mode === 'disable';
  const errorEl = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const makePinField = (id, label) => {
    const input = el('input', {
      type: 'password', id, class: 'input pin-input', inputmode: 'numeric', pattern: '\\d{4,6}', maxlength: '6',
      autocomplete: 'off', placeholder: '4–6 digits', 'aria-label': label,
      on: { input: (ev) => { ev.target.value = ev.target.value.replace(/\D/g, '').slice(0, 6); errorEl.hidden = true; } }
    });
    return el('label', { class: 'field', for: id },
      el('span', { class: 'field-label', text: label }),
      input
    );
  };
  const children = [];
  if (isChange || isDisable) children.push(makePinField('pin-current', 'Current PIN'));
  if (isEnable || isChange) {
    children.push(makePinField('pin-new', 'New PIN (4–6 digits)'));
    children.push(makePinField('pin-confirm', 'Confirm new PIN'));
  }
  if (isDisable) children.push(el('p', { class: 'field-help', text: 'Turning off PIN lock removes the lock screen. Your scans stay on this device.' }));
  if (isEnable) children.push(el('p', { class: 'field-help', text: 'Choose 4–6 digits. The PIN is salted and stretched with PBKDF2-SHA-256. There is no recovery – clearing local data resets it.' }));
  children.push(errorEl);
  const body = el('form', { class: 'form-stack', on: { submit: (e) => e.preventDefault() } }, ...children);
  const title = isEnable ? 'Enable PIN lock' : isChange ? 'Change PIN' : 'Turn off PIN lock';
  const confirmLabel = isEnable ? 'Enable PIN' : isChange ? 'Change PIN' : 'Turn off lock';
  return showModal({
    title, size: 'sm', body,
    actions: [
      { label: 'Cancel', value: null, class: 'btn-secondary' },
      {
        label: confirmLabel, value: 'ok', class: isDisable ? 'btn-danger' : 'btn-primary', submit: true,
        onClick: async ({ modal }) => {
          const val = (id) => modal.querySelector(`#${id}`)?.value || '';
          const showErr = (msg) => { errorEl.textContent = msg; errorEl.hidden = false; };
          try {
            if (isEnable || isChange) {
              const newPin = val('pin-new');
              const confirmPin = val('pin-confirm');
              if (!db.isValidPin(newPin)) { showErr('New PIN must be 4–6 digits.'); return false; }
              if (newPin !== confirmPin) { showErr('The new PIN and confirmation do not match.'); return false; }
            }
            if (isChange) {
              const check = await db.verifyPin(val('pin-current'));
              if (!check.ok) { showErr(check.locked ? `Too many attempts. Try again in ${Math.ceil(check.retryAfterMs / 1000)}s.` : check.error || 'Current PIN is incorrect.'); return false; }
            }
            if (isDisable) {
              const res = await db.disablePin(val('pin-current'));
              if (!res.ok) { showErr(res.locked ? `Too many attempts. Try again in ${Math.ceil(res.retryAfterMs / 1000)}s.` : res.error || 'Current PIN is incorrect.'); return false; }
              return { done: true, message: 'PIN lock turned off.' };
            }
            await db.setPin(val('pin-new'));
            return { done: true, message: isChange ? 'PIN changed.' : 'PIN lock enabled. Use the lock button in the header to lock BeanScanner.ca.' };
          } catch (err) {
            showErr(err?.message || 'Could not update PIN.');
            return false;
          }
        }
      }
    ]
  }).then(async (res) => {
    if (res && res.done) await onUpdated(res.message);
  });
}
