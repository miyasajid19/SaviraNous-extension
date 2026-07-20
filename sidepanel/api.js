// API surface for the SynapseLearn side panel.
//
// Mirrors frontend/api.js but skips the Electron IPC bridge — the
// side panel is just a normal extension page, so we can call
// fetch() directly. The token comes from chrome.storage.local
// (mirrored there by background.js's cookie listener or by the
// side panel's own login).
//
// All callers receive a normalised { ok, status, message, data }
// shape, the same as the desktop's synapseApi — so porting a page
// from the desktop means swapping readToken() and the call()
// helper, nothing else.
//
// Backend URL is configurable: sidepanel.js exposes a settings UI
// that stores it under chrome.storage.local.synapseBackend.
// Default: http://localhost:8000.

(function () {
  const BACKEND_KEY = 'synapseBackend';
  const DEFAULT_BACKEND = 'http://localhost:8000';

  async function getBackendBase() {
    try {
      const data = await chrome.storage.local.get(BACKEND_KEY);
      const value = data[BACKEND_KEY];
      if (typeof value === 'string' && /^https?:\/\//.test(value)) {
        // Strip trailing slash so `${base}${path}` always produces
        // one slash between base and path.
        return value.replace(/\/+$/, '');
      }
    } catch (_) { /* fall through */ }
    return DEFAULT_BACKEND;
  }

  async function setBackendBase(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(trimmed)) return false;
    try {
      await chrome.storage.local.set({ [BACKEND_KEY]: trimmed });
      return true;
    } catch (_) {
      return false;
    }
  }

  // Read token from chrome.storage each call so a cookie-driven
  // login in another window / desktop app is picked up without a
  // reload.
  async function readToken() {
    try {
      const session = await window.synapseSession.readSession();
      return session ? session.token : '';
    } catch (_) {
      return '';
    }
  }

  // Core HTTP helper. Returns the same envelope as the desktop's
  // api/call IPC handler in main.js:105-162.
  async function call(method, path, body, opts) {
    const base = await getBackendBase();
    const headers = { Accept: 'application/json' };
    let serializedBody;
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }
    // Allow callers to opt out of the Authorization header for
    // auth endpoints (login, register) by passing opts.token === null.
    const skipToken = opts && opts.token === null;
    if (!skipToken) {
      const token = await readToken();
      if (token) headers['Authorization'] = `Bearer ${token}`;
    }

    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: serializedBody,
      });
      const text = await res.text();
      let data = null;
      if (text) {
        try { data = JSON.parse(text); }
        catch (_) { data = { raw: text }; }
      }
      return {
        ok: res.ok,
        status: res.status,
        message:
          (data && (data.detail || data.message)) ||
          (res.ok ? 'OK' : `Request failed (${res.status})`),
        data: data || null,
      };
    } catch (err) {
      // Network blew up — backend probably not running.
      return {
        ok: false,
        status: 0,
        message: `Cannot reach backend at ${base}: ${err && err.message ? err.message : err}`,
        data: null,
      };
    }
  }

  // Streaming variant: returns the raw Response object so the
  // caller can iterate the body reader themselves. The desktop's
  // api/stream IPC handler does this parsing in the main process
  // (main.js:176-278) — here we hand the Response to the side
  // panel directly because it has its own thread and can stream
  // without blocking the rest of the UI.
  //
  // Errors that arrive AFTER the response has started streaming
  // (e.g. backend crashes mid-graph) are signalled by reader.read()
  // throwing — the caller handles them in its loop.
  async function stream(method, path, body, opts) {
    const base = await getBackendBase();
    const headers = { Accept: 'application/x-ndjson' };
    let serializedBody;
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }
    const skipToken = opts && opts.token === null;
    if (!skipToken) {
      const token = await readToken();
      if (token) headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: serializedBody,
    });
    if (!res.ok) {
      // Drain a bit of the body for a useful error message.
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (_) { /* leave null */ }
      }
      const err = new Error(
        (data && (data.detail || data.message)) ||
        `HTTP ${res.status}`
      );
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return res;
  }

  // --- Auth ------------------------------------------------------------------
  // Mirrors backend/app/routes/user_auth.py.
  const auth = {
    register: (payload) => call('POST', '/auth/users/register', payload),
    verifyRegistration: (payload) => call('POST', '/auth/users/register/verify', payload),
    resendRegistration: (payload) => call('POST', '/auth/users/register/resend', payload),
    login: (payload) => call('POST', '/auth/users/login', payload, { token: null }),
    adminLogin: (payload) => call('POST', '/auth/admins/login', payload, { token: null }),
    logout: () => call('GET', '/auth/users/logout'),
    forgotPassword: (payload) => call('POST', '/auth/users/forget-password', payload, { token: null }),
    verifyForgot: (payload) => call('POST', '/auth/users/forget-password/verify', payload, { token: null }),
    resetPassword: (payload) => call('POST', '/auth/users/forget-password/reset', payload, { token: null }),
  };

  // --- Users / profile -------------------------------------------------------
  // Mirrors backend/app/routes/users.py.
  const users = {
    getProfile: () => call('GET', '/auth/users/profile'),
    updateProfile: (payload) => call('PUT', '/auth/users/profile', payload),
    changePassword: (payload) => call('PATCH', '/auth/users/change-password', payload),
    deleteAccount: () => call('DELETE', '/auth/users/delete'),
  };

  // --- RAG + threads ---------------------------------------------------------
  // Mirrors backend/app/routes/rag.py.
  //
  // rag.chat.stream returns the raw Response — see stream() above.
  // The non-streaming rag.chat (used by the desktop for some flows)
  // is omitted in v1 because the side panel always streams.
  const rag = {
    newThreadId: () => call('GET', '/rag/new_thread_id'),
    activeThread: {
      get: () => call('GET', '/rag/chat/active_thread'),
      delete: () => call('DELETE', '/rag/chat/active_thread'),
    },
    loadPastConversation: (threadId) =>
      call('GET', `/rag/load_past_conversation?thread_id=${encodeURIComponent(threadId)}`),
    chat: {
      stream: (body) => stream('POST', '/rag/chat/stream', body),
    },
    threads: {
      list: (opts) => {
        const limit = opts && opts.limit ? opts.limit : 50;
        const offset = opts && opts.offset ? opts.offset : 0;
        const qs = `limit=${encodeURIComponent(limit)}`
          + `&offset=${encodeURIComponent(offset)}`;
        return call('GET', `/rag/chat/threads?${qs}`);
      },
      rename: (threadId, payload) =>
        call('PATCH', `/rag/chat/threads/${encodeURIComponent(threadId)}`, payload),
      delete: (threadId) =>
        call('DELETE', `/rag/chat/threads/${encodeURIComponent(threadId)}`),
    },
  };

  // --- Ollama ----------------------------------------------------------------
  // Mirrors backend/app/routes/ollama_route.py (prefix /api/ollama).
  const ollama = {
    listModels: () => call('GET', '/api/ollama/get_models'),
    getModelDetails: (modelName) =>
      call('GET', `/api/ollama/get_model_details/${encodeURIComponent(modelName)}`),
    showModel: (modelName) =>
      call('GET', `/api/ollama/show_model/${encodeURIComponent(modelName)}`),
    listEmbeddingModels: () => call('GET', '/api/ollama/embedding_models'),
    getEmbeddingModelDetails: (modelName) =>
      call('GET', `/api/ollama/embedding_model_details/${encodeURIComponent(modelName)}`),
  };

  // --- Profile (personalization) ---------------------------------------------
  // Mirrors backend/app/routes/profile.py. Out of scope for v1 (no
  // profile page in the side panel) but exposed so future surfaces
  // don't have to touch this file.
  const profile = {
    getMyProfile: () => call('GET', '/profile/me'),
    getMyProfileHistory: (topic, limit) => {
      const qs = new URLSearchParams();
      if (topic) qs.set('topic', topic);
      if (limit) qs.set('limit', String(limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return call('GET', `/profile/me/history${suffix}`);
    },
    deleteMyProfile: () => call('DELETE', '/profile/me'),
  };

  // --- Quiz ------------------------------------------------------------------
  // Mirrors backend/app/routes/quiz.py. Out of scope for v1 but
  // exposed for the same reason as profile.
  const quiz = {
    generate: (payload) => call('POST', '/quiz/generate', payload),
    get: (quizId) => call('GET', `/quiz/${encodeURIComponent(quizId)}`),
    listMy: (opts) => {
      const limit = opts && opts.limit ? opts.limit : 50;
      const offset = opts && opts.offset ? opts.offset : 0;
      const qs = `limit=${encodeURIComponent(limit)}`
        + `&offset=${encodeURIComponent(offset)}`;
      return call('GET', `/quiz/me?${qs}`);
    },
    getLatestAttempt: (quizId) =>
      call('GET', `/quiz/${encodeURIComponent(quizId)}/latest-attempt`),
    submit: (quizId, payload) =>
      call('POST', `/quiz/${encodeURIComponent(quizId)}/submit`, payload),
    delete: (quizId) => call('DELETE', `/quiz/${encodeURIComponent(quizId)}`),
  };

  // --- Resource handoff (extension tab → desktop chat) ------------------------
  // Mirrors backend/app/routes/resource_handoff.py.
  //
  // The extension never auto-publishes a tab — the user must press
  // "Send current page to desktop". ``publish`` stores a one-shot
  // record for the authenticated user; the desktop's source modal
  // later calls ``consume`` (using its own auth context) to drain
  // the value via GETDEL.
  const resources = {
    handoff: {
      publish: (payload) => call('POST', '/resources/handoff', payload),
    },
  };

  // --- Health ----------------------------------------------------------------
  // Mirrors backend/app/routes/health.py. Used by the side panel's
  // startup probe to decide between #view-no-backend and #view-login.
  const health = {
    root: () => call('GET', '/'),
    check: () => call('GET', '/health'),
  };

  window.synapseApi = { auth, users, rag, ollama, profile, quiz, resources, health };
  window.synapseApiSettings = {
    getBackendBase,
    setBackendBase,
  };
})();