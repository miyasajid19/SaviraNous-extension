// Session utilities for the SynapseLearn side panel.
//
// Mirrors frontend/session.js but reads/writes chrome.storage.local
// instead of localStorage — localStorage IS available in a side panel
// (it's a normal extension page), but using chrome.storage keeps the
// data in one place that the service worker can also read, so a
// cookie-mirrored token becomes visible to the side panel without a
// round-trip through the worker.
//
// Storage shape (single key, mirroring desktop's localStorage keys):
//   synapse = { token: string, email: string, role: 'user' | 'admin' }
//
// Why a single key instead of three:
//   - Atomic update on login/logout (no partial-write race).
//   - The worker writes { token } from the cookie listener; the side
//     panel fills in email/role on its next authenticated fetch and
//     merges them back into the same object.

(function () {
  const STORAGE_KEY = 'synapse';

  // chrome.storage.local is async (Promise-based); every helper
  // here is async. Callers in sidepanel.js await them.

  async function readSession() {
    try {
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const value = data[STORAGE_KEY];
      if (!value || typeof value !== 'object') return null;
      if (!value.token) return null;
      return {
        token: String(value.token),
        email: value.email ? String(value.email) : '',
        role: value.role ? String(value.role) : 'user',
      };
    } catch (_) {
      return null;
    }
  }

  async function writeSession(session) {
    try {
      await chrome.storage.local.set({
        [STORAGE_KEY]: {
          token: session.token || '',
          email: session.email || '',
          role: session.role || 'user',
        },
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function patchSession(patch) {
    // Merge into the existing entry — used when the cookie sync
    // already wrote { token } and we want to add email/role without
    // clobbering the token.
    const current = (await readSession()) || { token: '', email: '', role: 'user' };
    return writeSession({ ...current, ...patch });
  }

  async function clearSession() {
    try {
      await chrome.storage.local.remove(STORAGE_KEY);
    } catch (_) { /* chrome.storage may be unavailable; non-fatal */ }
  }

  // --- JWT helpers (CPU only, no I/O) ---------------------------------------
  // Same shape as frontend/session.js: we never TRUST the JWT for
  // authorization (that's the backend's job via verify_cookie); we
  // only use the payload for a UX-level "is the token still valid?"
  // check that lets us bounce to login before the user types.

  function decodeJwt(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
      // atob() is available in the side panel's extension page context.
      return JSON.parse(atob(padded));
    } catch (_) {
      return null;
    }
  }

  function isTokenValid(token) {
    const payload = decodeJwt(token);
    if (!payload) return false;
    if (typeof payload.exp !== 'number') return true; // no exp claim → non-expiring (defensive)
    const nowSeconds = Math.floor(Date.now() / 1000);
    // Skew tolerance: a few seconds of clock drift shouldn't log out mid-turn.
    return payload.exp + 5 > nowSeconds;
  }

  async function getStoredSession() {
    const session = await readSession();
    if (!session) return null;
    if (!isTokenValid(session.token)) {
      await clearSession();
      return null;
    }
    return session;
  }

  async function getActiveRole() {
    const session = await getStoredSession();
    return session ? session.role : null;
  }

  // Public surface. Kept on `window.synapseSession` for parity with
  // the desktop — every helper is async, but the call sites read the
  // same way they do in the desktop (await where needed).
  window.synapseSession = {
    decodeJwt,
    isTokenValid,
    readSession,
    writeSession,
    patchSession,
    clearSession,
    getStoredSession,
    getActiveRole,
  };
})();