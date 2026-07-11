// Background service worker for the SynapseLearn Companion extension.
//
// Responsibilities:
//   1. Open the side panel when the toolbar icon is clicked or the
//      keyboard shortcut fires. MV3 requires this to be wired from
//      the service worker — chrome.sidePanel.open() can't be called
//      from the side panel itself.
//   2. Watch the access_token cookie on http://localhost:8000 and
//      mirror new values into chrome.storage.local so a desktop-app
//      login propagates to the extension without the user having
//      to log in twice. The backend already sets this cookie on
//      successful /auth/users/login.
//   3. Reply to "getAuth" messages from the side panel with the
//      current { token, email, role } so the panel can hydrate its
//      view on demand.
//
// Why chrome.storage (not in-memory): service workers are torn
// down aggressively by Chrome between events. The token MUST live
// in chrome.storage to survive a worker eviction. The side panel
// reads from the same store directly; the worker never keeps a
// cached copy.

const COOKIE_URL = 'http://localhost:8000';
const COOKIE_NAME = 'access_token';
const STORAGE_KEY = 'synapse';

// --- Toolbar click → side panel -----------------------------------------------
chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (err) {
    // Fail silently — surface in the worker console for the user to
    // discover via chrome://extensions → service worker → inspect.
    console.error('[synapse] sidePanel.open failed:', err);
  }
});

// --- Cookie sync --------------------------------------------------------------
// The backend's /auth/users/login route calls create_cookie() which
// writes an `access_token` cookie scoped to localhost:8000. We listen
// for changes to that cookie and mirror them into chrome.storage so
// the side panel sees the token on its next read.
//
// We also poll once on install/startup in case the cookie was set
// before the listener was registered (race during browser startup).
chrome.cookies.onChanged.addListener(async (changeInfo) => {
  try {
    if (!changeInfo.cookie) return;
    if (changeInfo.cookie.name !== COOKIE_NAME) return;
    const host = changeInfo.cookie.domain || '';
    if (!host.includes('localhost') && !host.includes('127.0.0.1')) return;

    if (changeInfo.removed) {
      // User logged out (backend also calls response.delete_cookie).
      // Wipe our copy too so the side panel doesn't keep a stale
      // token alive in storage.
      await chrome.storage.local.remove(STORAGE_KEY);
      return;
    }

    const token = changeInfo.cookie.value;
    if (!token) return;
    await mirrorTokenToStorage(token);
  } catch (err) {
    console.error('[synapse] cookie sync failed:', err);
  }
});

async function mirrorTokenToStorage(token) {
  // We only know the JWT itself, not the email / role — those would
  // need a /auth/users/profile round-trip. The side panel already
  // hydrates email/role on its first authenticated fetch, so we
  // store just the token here and let the panel fill in the rest.
  const current = await chrome.storage.local.get(STORAGE_KEY);
  const existing = current[STORAGE_KEY] || {};
  await chrome.storage.local.set({
    [STORAGE_KEY]: { ...existing, token },
  });
}

// --- Initial cookie probe -----------------------------------------------------
// On install / startup, proactively pull the current cookie in case
// the user logged in on the desktop *before* opening Chrome (or before
// the listener registered). Idempotent — if no cookie is set, this
// is a no-op.
async function probeCookieOnStartup() {
  try {
    const cookie = await chrome.cookies.get({
      url: COOKIE_URL,
      name: COOKIE_NAME,
    });
    if (cookie && cookie.value) {
      await mirrorTokenToStorage(cookie.value);
    }
  } catch (err) {
    // Backend not running on localhost:8000 — that's fine, the side
    // panel will show the "no backend" view on its first /health
    // probe. Don't log loudly; this fires on every cold start.
  }
}

chrome.runtime.onInstalled.addListener(() => { probeCookieOnStartup(); });
chrome.runtime.onStartup.addListener(() => { probeCookieOnStartup(); });

// --- Side panel messages ------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'getAuth') {
    chrome.storage.local.get(STORAGE_KEY).then((data) => {
      sendResponse({ ok: true, session: data[STORAGE_KEY] || null });
    });
    return true; // async response
  }

  if (message.type === 'setAuth') {
    const session = message.session;
    if (!session || typeof session !== 'object') {
      sendResponse({ ok: false });
      return false;
    }
    chrome.storage.local
      .set({ [STORAGE_KEY]: session })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'clearAuth') {
    chrome.storage.local
      .remove(STORAGE_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  // Fallback path used when ``window.close()`` is unavailable from
  // inside the side panel (locked-down builds / future Chrome
  // changes). We need a tabId to close a specific panel; pull it
  // off the message sender so we know which one to target.
  if (message.type === 'close_side_panel') {
    const senderTabId = _sender && _sender.tab && _sender.tab.id;
    if (senderTabId) {
      chrome.sidePanel.close({ tabId: senderTabId })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    sendResponse({ ok: false, error: 'no sender tab' });
    return true;
  }

  return false;
});