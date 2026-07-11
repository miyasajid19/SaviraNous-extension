// SynapseLearn Companion — side panel controller.
//
// Boots one of three views:
//   - #view-no-backend : backend unreachable on the configured URL
//   - #view-login      : own login form (no token in storage, no cookie)
//   - #view-chat       : main chat workspace
//
// The chat view is a faithful subset of the desktop's chat experience:
//   - Streaming /rag/chat/stream responses (NDJSON, same protocol)
//   - Thinking panel with node_start / token / council_progress chips
//   - Threads sidebar (recent conversations)
//   - Model picker (loaded from /api/ollama/get_models)
//   - Backend health pill in the header
//   - Markdown rendering (reuses markdown.js verbatim)
//
// Cross-app auth:
//   - background.js mirrors the access_token cookie into storage
//   - login here writes to storage too (same key shape as desktop)
//   - Both apps validate against the same backend, so either login
//     is enough to use the agent from anywhere.

(function () {
  'use strict';

  // ----------------------------------------------------------------
  // Node label maps (mirrors frontend/chat.js:79-131)
  // ----------------------------------------------------------------
  const RESPONSE_NODE = 'response';
  const HIPPOCAMPUS_NODE = 'hippocampus_writer';
  const NODE_LABELS = {
    hydrate_ltm: 'Loading long-term memory',
    path_judger: 'Choosing approach',
    retrieval_planner: 'Planning retrieval',
    retriever: 'Searching knowledge base',
    refine_loaded: 'Refining sources',
    memory_node: 'Updating memory',
    response: 'Drafting answer',
    hippocampus_writer: 'Updating memory',
    web_search: 'Searching the web',
    tavily_search: 'Searching the web',
    scrapper: 'Reading page',
    chat_web: 'Reading page',
    chat_parametric: 'Thinking',
    load_pdf: 'Loading PDF',
    load_youtube: 'Loading YouTube transcript',
    load_website: 'Loading website',
    load_directory: 'Scanning files',
    ai_council: 'Convening AI Council',
  };
  const COUNCIL_NODE_LABELS = {
    council_context: 'Council context loaded',
    planner: 'Planning research',
    worker_analytical: 'Analytical perspective',
    worker_evidence_first: 'Evidence-first perspective',
    worker_skeptical: 'Skeptical perspective',
    judge: 'Judging',
    merger: 'Merging perspectives',
    finalize: 'Compiling final report',
    loader_ltm: 'Loading long-term memory',
    loader_profile: 'Loading learner profile',
    loader_hippocampus: 'Reading session context',
  };

  // ----------------------------------------------------------------
  // DOM refs
  // ----------------------------------------------------------------
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const viewNoBackend = $('#view-no-backend');
  const viewLogin = $('#view-login');
  const viewPasteToken = $('#view-paste-token');
  const viewChat = $('#view-chat');

  const loginForm = $('#loginForm');
  const loginEmail = $('#loginEmail');
  const loginPassword = $('#loginPassword');
  const loginError = $('#loginError');
  const loginSubmitBtn = $('#loginSubmitBtn');
  const loginPasteTokenBtn = $('#loginPasteTokenBtn');

  const pasteTokenForm = $('#pasteTokenForm');
  const pasteTokenInput = $('#pasteTokenInput');
  const pasteTokenError = $('#pasteTokenError');
  const pasteTokenCancelBtn = $('#pasteTokenCancelBtn');

  const noBackendRetryBtn = $('#noBackendRetryBtn');
  const noBackendSettingsBtn = $('#noBackendSettingsBtn');
  const noBackendDetail = $('#noBackendDetail');

  const sidebarToggleBtn = $('#sidebarToggleBtn');
  const newChatBtn = $('#newChatBtn');
  const settingsBtn = $('#settingsBtn');
  const logoutBtn = $('#logoutBtn');
  const closePanelBtn = $('#closePanelBtn');
  const backendStatus = $('#backendStatus');
  const chatHeaderTitle = $('#chatHeaderTitle');

  const threadsDrawer = $('#threadsDrawer');
  const threadsList = $('#threadsList');
  const threadsEmpty = $('#threadsEmpty');
  const threadsRefreshBtn = $('#threadsRefreshBtn');
  const threadsLoadMoreBtn = $('#threadsLoadMoreBtn');
  const threadsCloseBtn = $('#threadsCloseBtn');

  // Pagination state. ``threadsOffset`` is the next-row cursor we
  // send to the backend (rows already loaded into the list);
  // ``threadsHasMore`` mirrors the server's ``has_more`` flag so we
  // know whether to show Load-more at all; ``threadsLoading`` guards
  // against double clicks while a page is in flight.
  const THREADS_PAGE_SIZE = 20;
  let threadsOffset = 0;
  let threadsHasMore = false;
  let threadsLoading = false;

  const emptyStateEl = $('#emptyState'); // may be null — recent builds dropped the "Ask anything" empty state in favour of plain chat-only layout
  const messagesEl = $('#messages');
  const composerInput = $('#composerInput');
  const sendBtn = $('#sendBtn');
  const stopBtn = $('#stopBtn');
  const thinkingPanel = $('#thinkingPanel');
  const thinkingList = $('#thinkingList');
  const thinkingToggleBtn = $('#thinkingToggleBtn');
  const modelSelect = $('#modelSelect');
  const attachPageBtn = $('#attachPageBtn');
  const attachedUrlsEl = $('#attachedUrls');

  const settingsModal = $('#settingsModal');
  const settingsBackendInput = $('#settingsBackendInput');
  const settingsSaveBtn = $('#settingsSaveBtn');
  const settingsSignOutBtn = $('#settingsSignOutBtn');
  const settingsEmail = $('#settingsEmail');

  // ----------------------------------------------------------------
  // App state
  // ----------------------------------------------------------------
  let threadId = null;            // active thread_id for /chat/stream
  let isStreaming = false;
  let currentStreamReader = null; // AbortController would also work; we cancel the reader
  let pendingNodes = new Map();   // node name -> chip element (for council/think panel)
  let sessionsPollHandle = null;
  // Attached URLs the user has explicitly attached to the next
  // message. Cleared after each successful send. Each entry:
  //   { original: string, cleaned: string, kind: 'web'|'pdf'|'youtube'|'path'|'unsupported' }
  // `original` is the URL exactly as captured (displayed in the chip);
  // `cleaned` is what gets sent to the backend (with `file:///` stripped,
  // trailing slashes trimmed, etc.).
  let attachedUrls = [];

  // ----------------------------------------------------------------
  // View router
  // ----------------------------------------------------------------
  function showView(name) {
    for (const el of [viewNoBackend, viewLogin, viewPasteToken, viewChat]) {
      el.hidden = true;
    }
    if (name === 'no-backend') viewNoBackend.hidden = false;
    else if (name === 'login') viewLogin.hidden = false;
    else if (name === 'paste-token') viewPasteToken.hidden = false;
    else if (name === 'chat') viewChat.hidden = false;
  }

  // ----------------------------------------------------------------
  // Bootstrap
  // ----------------------------------------------------------------
  async function bootstrap() {
    wireEvents();

    // 1. Health probe — separate from auth. If the backend is down,
    //    show #view-no-backend regardless of whether we have a token.
    const health = await window.synapseApi.health.check();
    if (!health.ok) {
      noBackendDetail.textContent =
        health.status === 0
          ? `Cannot reach ${health.message.split(':')[0]}. Is the FastAPI server running?`
          : `Backend responded with HTTP ${health.status}.`;
      showView('no-backend');
      setBackendStatus('down');
      return;
    }
    setBackendStatus('ok');

    // 2. Auth gate.
    const session = await window.synapseSession.getStoredSession();
    if (session) {
      await enterChat(session);
    } else {
      showView('login');
    }

    // 3. Background health polling — every 20s, just to update the
    //    status pill. Cheap because /health is one round trip.
    if (sessionsPollHandle) clearInterval(sessionsPollHandle);
    sessionsPollHandle = setInterval(pollBackendHealth, 20000);
  }

  function setBackendStatus(state) {
    backendStatus.dataset.status = state;
    const label = backendStatus.querySelector('.label');
    if (!label) return;
    label.textContent =
      state === 'ok' ? 'Online'
      : state === 'down' ? 'Offline'
      : '…';
  }

  async function pollBackendHealth() {
    const r = await window.synapseApi.health.check();
    setBackendStatus(r.ok ? 'ok' : 'down');
  }

  // ----------------------------------------------------------------
  // Enter chat (after auth)
  // ----------------------------------------------------------------
  async function enterChat(session) {
    // Best-effort: hydrate email/role from the backend if we only
    // have a token (e.g. cookie-mirrored). Silent on failure — we
    // already have a valid token, that's enough for chat.
    if (!session.email || !session.role) {
      try {
        const profile = await window.synapseApi.users.getProfile();
        if (profile.ok && profile.data) {
          const d = profile.data;
          await window.synapseSession.patchSession({
            email: d.email || session.email || '',
            role: session.role || 'user',
          });
          session.email = d.email || session.email || '';
        }
      } catch (_) { /* non-fatal */ }
    }

    settingsEmail.textContent = session.email || '(signed in)';

    // Resolve the backend URL into the settings input.
    const backend = await window.synapseApiSettings.getBackendBase();
    settingsBackendInput.value = backend;

    showView('chat');

    // Load Ollama models + threads in parallel. Failures are
    // non-fatal — the chat input still works with the default
    // model.
    Promise.all([
      loadModelList().catch(() => {}),
      loadRecentThreads({ reset: true }).catch(() => {}),
    ]);
  }

  // ----------------------------------------------------------------
  // Auth handlers
  // ----------------------------------------------------------------
  async function handleLoginSubmit(e) {
    e.preventDefault();
    loginError.textContent = '';
    const email = loginEmail.value.trim();
    const password = loginPassword.value;
    if (!email || !password) {
      loginError.textContent = 'Please enter your email and password.';
      return;
    }
    setLoginBusy(true);
    try {
      const r = await window.synapseApi.auth.login({ email, password });
      if (!r.ok || !r.data || !r.data.token) {
        loginError.textContent = r.message || 'Login failed.';
        return;
      }
      await window.synapseSession.writeSession({
        token: r.data.token,
        email,
        role: 'user',
      });
      // The backend also sets the access_token cookie — no extra
      // work needed; background.js's listener will pick that up
      // on the next cookie change event too.
      await enterChat({ token: r.data.token, email, role: 'user' });
    } catch (err) {
      loginError.textContent = err && err.message ? err.message : 'Login failed.';
    } finally {
      setLoginBusy(false);
    }
  }

  function setLoginBusy(busy) {
    loginSubmitBtn.disabled = busy;
    loginSubmitBtn.textContent = busy ? 'Signing in…' : 'Sign in';
  }

  async function handlePasteTokenSubmit(e) {
    e.preventDefault();
    pasteTokenError.textContent = '';
    const raw = pasteTokenInput.value.trim();
    if (!raw) {
      pasteTokenError.textContent = 'Paste a JWT first.';
      return;
    }
    if (!window.synapseSession.isTokenValid(raw)) {
      pasteTokenError.textContent = 'That doesn\'t look like a valid or non-expired JWT.';
      return;
    }
    // Decode email from JWT payload if available.
    const payload = window.synapseSession.decodeJwt(raw) || {};
    await window.synapseSession.writeSession({
      token: raw,
      email: payload.email || '',
      role: payload.role || 'user',
    });
    await enterChat({ token: raw, email: payload.email || '', role: payload.role || 'user' });
  }

  async function handleLogout() {
    if (isStreaming) {
      cancelStream();
    }
    try {
      await window.synapseApi.auth.logout();
    } catch (_) { /* swallow — local clear is what matters */ }
    await window.synapseSession.clearSession();
    // Reset chat surface for next login.
    messagesEl.innerHTML = '';
    messagesEl.hidden = true;
    if (emptyStateEl) emptyStateEl.hidden = false;
    threadId = null;
    closeSettingsModal();
    showView('login');
  }

  // ----------------------------------------------------------------
  // Settings modal
  // ----------------------------------------------------------------
  function openSettingsModal() {
    settingsModal.hidden = false;
  }
  function closeSettingsModal() {
    settingsModal.hidden = true;
  }
  async function handleSettingsSave() {
    const value = settingsBackendInput.value.trim();
    if (!value) {
      settingsBackendInput.focus();
      return;
    }
    const ok = await window.synapseApiSettings.setBackendBase(value);
    if (!ok) {
      settingsBackendInput.focus();
      return;
    }
    // Re-probe health with the new URL. If it succeeds, jump
    // straight to login; if it fails, the no-backend view makes
    // the failure visible.
    closeSettingsModal();
    await pollBackendHealth();
    const r = await window.synapseApi.health.check();
    if (!r.ok) {
      showView('no-backend');
    } else {
      const session = await window.synapseSession.getStoredSession();
      if (session) await enterChat(session);
      else showView('login');
    }
  }

  // ----------------------------------------------------------------
  // Model selector
  // ----------------------------------------------------------------
  async function loadModelList() {
    const r = await window.synapseApi.ollama.listModels();
    if (!r.ok || !r.data) return;
    // Ollama /get_models returns either a bare list or a { models: [...] }
    // envelope — handle both.
    let models = r.data;
    if (!Array.isArray(models) && models && Array.isArray(models.models)) {
      models = models.models;
    }
    if (!Array.isArray(models)) return;
    const names = models
      .map((m) => (typeof m === 'string' ? m : (m && (m.name || m.model)) || null))
      .filter(Boolean);
    if (!names.length) return;
    const current = modelSelect.value;
    modelSelect.innerHTML = '';
    for (const name of names) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      modelSelect.appendChild(opt);
    }
    if (names.includes(current)) modelSelect.value = current;
  }

  // ----------------------------------------------------------------
  // Threads sidebar
  // ----------------------------------------------------------------
  async function loadRecentThreads({ reset = true } = {}) {
    if (threadsLoading) return;
    threadsLoading = true;
    threadsLoadMoreBtn.disabled = true;
    try {
      if (reset) {
        threadsOffset = 0;
        threadsHasMore = false;
      }
      const r = await window.synapseApi.rag.threads.list({
        limit: THREADS_PAGE_SIZE,
        offset: threadsOffset,
      });
      if (!r.ok) return;
      const threads = (r.data && Array.isArray(r.data.threads)) ? r.data.threads : [];
      threadsHasMore = !!(r.data && r.data.has_more);
      threadsOffset += threads.length;
      renderThreads(threads, { reset });
      renderThreadsEmpty();
      renderLoadMore();
      if (threadId) {
        const item = threadsList.querySelector(
          `.thread-item[data-thread-id="${cssEscape(threadId)}"]`
        );
        if (item) item.classList.add('is-active');
      }
    } finally {
      threadsLoading = false;
      threadsLoadMoreBtn.disabled = false;
    }
  }

  function loadMoreThreads() {
    return loadRecentThreads({ reset: false });
  }

  function renderThreads(threads, { reset }) {
    if (reset) threadsList.innerHTML = '';
    for (const t of threads) {
      // De-dupe by thread id — pagination appends may overlap with
      // already-rendered rows if the user fires refresh mid load-more.
      const sel = `.thread-item[data-thread-id="${cssEscape(t.thread_id)}"]`;
      if (threadsList.querySelector(sel)) continue;
      const li = document.createElement('li');
      li.className = 'thread-item';
      if (t.thread_id === threadId) li.classList.add('is-active');
      li.dataset.threadId = t.thread_id;

      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = t.title || t.preview || 'Untitled chat';

      const meta = document.createElement('div');
      meta.className = 'meta';
      const when = formatRelativeTime(t.updated_at || t.created_at);
      meta.textContent = when;

      li.appendChild(title);
      li.appendChild(meta);
      li.addEventListener('click', () => openThread(t.thread_id));
      threadsList.appendChild(li);
    }
  }

  function renderThreadsEmpty() {
    threadsEmpty.hidden = threadsList.children.length > 0;
  }

  function renderLoadMore() {
    threadsLoadMoreBtn.hidden = !(threadsHasMore && threadsList.children.length > 0);
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return '';
    const diff = (Date.now() - then) / 1000;
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  async function openThread(tid) {
    if (isStreaming) cancelStream();
    threadId = tid;
    messagesEl.innerHTML = '';
    if (emptyStateEl) emptyStateEl.hidden = true;
    messagesEl.hidden = false;
    thinkingPanel.hidden = true;
    thinkingList.innerHTML = '';

    // Reflect active state in the sidebar.
    $$('#threadsList .thread-item').forEach((el) => {
      el.classList.toggle('is-active', el.dataset.threadId === tid);
    });

    // Show a transient "loading" bubble until the history lands.
    // ``appendMessage`` returns the inner `.bubble` (so send-time
    // callers can write into it), but the *direct* child of
    // ``messagesEl`` is the surrounding `.msg` wrapper — we keep
    // a handle to that wrapper so the cleanup below removes the
    // right node (otherwise ``messagesEl.removeChild(bubble)``
    // throws "bubble is not a child of messagesEl" and we leak
    // the loading row on screen).
    const loadingBubble = appendMessage('assistant', '_Loading conversation…_');
    const loadingWrap = loadingBubble.closest('.msg') || loadingBubble;

    try {
      const r = await window.synapseApi.rag.loadPastConversation(tid);
      if (loadingWrap.parentNode === messagesEl) {
        messagesEl.removeChild(loadingWrap);
      }
      if (!r.ok || !r.data) {
        appendMessage('assistant', `_Failed to load: ${r.message || 'unknown error'}_`);
        return;
      }
      // /load_past_conversation returns either an array of {role, content}
      // or an object with a messages field. Handle both.
      let msgs = r.data;
      if (!Array.isArray(msgs) && msgs && Array.isArray(msgs.messages)) {
        msgs = r.data.messages;
      }
      if (!Array.isArray(msgs) || !msgs.length) {
        appendMessage('assistant', '_No messages in this thread yet._');
        return;
      }
      for (const m of msgs) {
        const role = (m.role === 'user' || m.type === 'human') ? 'user' : 'assistant';
        appendMessage(role, m.content || m.text || '');
      }
      // Restore the active-state highlight that the clearing of
      // ``messagesEl.innerHTML`` wiped out (none, in practice, since
      // only the chat column clears — but cheap insurance).
      $$('#threadsList .thread-item').forEach((el) => {
        el.classList.toggle('is-active', el.dataset.threadId === tid);
      });
      scrollMessagesToEnd();
    } catch (err) {
      if (loadingWrap.parentNode === messagesEl) {
        messagesEl.removeChild(loadingWrap);
      }
      appendMessage('assistant', `_Failed to load: ${err && err.message ? err.message : 'unknown'}_`);
    }
  }

  async function startNewChat() {
    if (isStreaming) cancelStream();
    threadId = null;
    messagesEl.innerHTML = '';
    messagesEl.hidden = true;
    if (emptyStateEl) emptyStateEl.hidden = false;
    thinkingPanel.hidden = true;
    thinkingList.innerHTML = '';
    // A new chat starts fresh — drop any URLs the user attached but
    // hadn't sent yet.
    clearAttachedUrls();
    // Clear active thread on the backend so the next /chat mints a
    // fresh one. /new_thread_id is a stateless mint — we want the
    // active pointer cleared so /chat resolves to a fresh uuid7.
    try { await window.synapseApi.rag.activeThread.delete(); } catch (_) {}
    $$('#threadsList .thread-item').forEach((el) => el.classList.remove('is-active'));
    composerInput.focus();
  }

  function closeThreadsDrawer() {
    if (threadsDrawer.hidden) return;
    threadsDrawer.hidden = true;
  }

  function toggleThreadsDrawer() {
    threadsDrawer.hidden = !threadsDrawer.hidden;
  }

  function onDocumentClickForDrawer(e) {
    // Click-outside-to-close for the threads overlay. Only fires when
    // the drawer is actually open (cheap microcheck first).
    if (threadsDrawer.hidden) return;
    const target = e.target;
    // Clicks inside the drawer or on the controls that own the
    // drawer state don't close it.
    if (target && threadsDrawer.contains(target)) return;
    if (target && sidebarToggleBtn.contains(target)) return;
    if (target && threadsCloseBtn.contains(target)) return;
    closeThreadsDrawer();
  }

  // ----------------------------------------------------------------
  // Messages + rendering
  // ----------------------------------------------------------------
  const md = (text) =>
    (window.synapseMarkdown
      ? window.synapseMarkdown.render(text || '')
      : document.createTextNode(text || ''));

  function appendMessage(role, text) {
    const wrap = document.createElement('div');
    wrap.className = `msg msg-${role}`;

    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    if (text && /[\\\n]/.test(text)) {
      bubble.appendChild(md(text));
    } else {
      bubble.textContent = text || '';
    }

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = role === 'user' ? 'You' : 'S';

    if (role === 'user') {
      wrap.appendChild(bubble);
      wrap.appendChild(avatar);
    } else {
      wrap.appendChild(avatar);
      wrap.appendChild(bubble);
    }
    messagesEl.appendChild(wrap);
    scrollMessagesToEnd();
    return bubble;
  }

  function scrollMessagesToEnd() {
    // Defer to next frame so newly-appended nodes have their height.
    requestAnimationFrame(() => {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    });
  }

  // ----------------------------------------------------------------
  // Send + streaming
  // ----------------------------------------------------------------
  function autoResizeComposer() {
    composerInput.style.height = 'auto';
    composerInput.style.height = Math.min(composerInput.scrollHeight, 140) + 'px';
  }

  function updateSendEnabled() {
    // Enable send when there's text in the composer OR at least one
    // attached URL — a user might want to send "just the URL" to
    // load it into PFC without typing any extra context.
    const hasText = composerInput.value.trim().length > 0;
    const hasAttachment = attachedUrls.length > 0;
    sendBtn.disabled = (!hasText && !hasAttachment) || isStreaming;
    sendBtn.hidden = isStreaming;
    stopBtn.hidden = !isStreaming;
  }

  async function sendMessage(text) {
    if (isStreaming) return;
    const rawText = (text || '').trim();
    if (!rawText && !attachedUrls.length) return;

    // Append the cleaned URLs to the user-visible query text. The
    // path_judger already extracts URLs from the query text, so this
    // makes the attachment "self-announcing" — even a conversational
    // query like "load this pdf" gets routed to the right loader
    // because the path is now visible at the end of the text. We
    // ALSO send the URLs in the explicit ``body.urls`` field (see
    // below) for defense-in-depth: the path_judger merges both
    // sources and prefers the explicit ones.
    let promptText = rawText;
    if (attachedUrls.length) {
      const urlBlock = attachedUrls
        .map((u) => u.cleaned)
        .filter(Boolean)
        .join('\n');
      if (urlBlock) {
        promptText = promptText
          ? `${promptText}\n\n${urlBlock}`
          : urlBlock;
      }
    }

    isStreaming = true;
    updateSendEnabled();

    // Append the user bubble immediately. The bubble shows the
    // *augmented* prompt (rawText + URL lines) so the user can see
    // exactly what was sent to the backend.
    if (emptyStateEl) emptyStateEl.hidden = true;
    messagesEl.hidden = false;
    appendMessage('user', promptText);

    // Set up the assistant bubble that streaming will fill in.
    const assistantBubble = appendMessage('assistant', '');

    // Reset the thinking panel.
    thinkingPanel.hidden = false;
    thinkingList.innerHTML = '';
    pendingNodes.clear();

    // Track accumulated text per node so we can dedupe echoed chunks
    // (same dedupe the backend does in rag.py:766-795, but we
    // repeat it client-side because some LLM providers emit the
    // full accumulated text at the end of every chunk).
    const runningTextByNode = new Map();

    const body = {
      query: promptText,
      model_name: modelSelect.value || 'minimax-m3:cloud',
    };
    if (threadId) body.thread_id = threadId;
    // Attached URLs (from the attach-page button or any manual
    // dedupe). We send the *cleaned* form so the backend loaders
    // get a path/URL they can actually consume (e.g. ``C:/...``
    // not ``file:///C:/...``). Redundant with the query-text
    // append above — but the path_judger merges both and the
    // explicit list is the source of truth.
    if (attachedUrls.length) {
      body.urls = attachedUrls.map((u) => u.cleaned);
    }

    let res;
    try {
      res = await window.synapseApi.rag.chat.stream(body);
    } catch (err) {
      isStreaming = false;
      updateSendEnabled();
      assistantBubble.textContent = `_Error: ${err && err.message ? err.message : 'unknown'}_`;
      return;
    }

    const reader = res.body.getReader();
    currentStreamReader = reader;
    const decoder = new TextDecoder();
    let buffer = '';
    let currentNode = null;
    let gotAnyToken = false;

    const settle = (opts) => {
      isStreaming = false;
      currentStreamReader = null;
      updateSendEnabled();
      // The URLs we attached for this turn are now baked into the
      // thread's PFC (via the loader). They were a one-shot
      // attachment — drop them so the next message starts fresh.
      // If the user wants to attach the same URL again they can
      // re-click the attach button (or pick a follow-up question
      // that re-uses the PFC entry, which ``retrieve_only`` will
      // route to automatically).
      if (attachedUrls.length) clearAttachedUrls();
      if (opts && opts.error) {
        // Don't overwrite an already-streamed assistant reply with
        // an error — the user can see what arrived.
        const cur = assistantBubble.textContent || '';
        if (!cur || !gotAnyToken) {
          assistantBubble.textContent = `_Error: ${opts.error}_`;
        }
      }
      // Refresh thread list (new thread might have been minted).
      loadRecentThreads({ reset: true }).catch(() => {});
      if (threadId) {
        const item = $(`#threadsList .thread-item[data-thread-id="${cssEscape(threadId)}"]`);
        if (item) item.classList.add('is-active');
      }
    };

    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const line = raw.startsWith('data: ') ? raw.slice(6) : raw;
          const trimmed = line.trim();
          if (!trimmed) continue;
          let ev;
          try { ev = JSON.parse(trimmed); }
          catch (_) { continue; }

          if (ev.type === 'node_start' && typeof ev.node === 'string') {
            currentNode = ev.node;
            if (ev.node !== RESPONSE_NODE && ev.node !== HIPPOCAMPUS_NODE) {
              addOrUpdateNodeChip(ev.node, 'pending');
            }
          } else if (ev.type === 'token') {
            const node = ev.node || currentNode;
            const text = ev.text || '';
            if (!text) continue;
            gotAnyToken = true;
            if (node === HIPPOCAMPUS_NODE) {
              // Don't render hippocampus narrative in the assistant
              // bubble — it's the session-memory channel. We still
              // track it for completeness but discard.
              continue;
            }
            if (node === RESPONSE_NODE || !node) {
              // Append to assistant bubble with dedupe.
              const running = runningTextByNode.get(node || RESPONSE_NODE) || '';
              if (text === running) continue;
              if (running && text.startsWith(running)) {
                runningTextByNode.set(node || RESPONSE_NODE, text);
                continue;
              }
              if (running.startsWith(text)) continue;
              const newRunning = running + text;
              runningTextByNode.set(node || RESPONSE_NODE, newRunning);
              assistantBubble.innerHTML = '';
              assistantBubble.appendChild(md(newRunning));
              scrollMessagesToEnd();
            } else {
              // Non-response token — treat as a chip update for
              // council-style nodes.
              addOrUpdateNodeChip(node, 'done', text);
            }
          } else if (ev.type === 'council_progress') {
            handleCouncilProgress(ev);
          } else if (ev.type === 'state_snapshot') {
            // PFC + LTM updates — could render a chip counter; for
            // v1 we just stash the count somewhere if we want it.
            if (ev.prefrontal_cortex && typeof ev.prefrontal_cortex === 'object') {
              const n = Object.keys(ev.prefrontal_cortex).length;
              if (n > 0) {
                addOrUpdateNodeChip('memory_node', 'done', `${n} sources`);
              }
            }
          }
        }
      }
      settle();
    } catch (err) {
      settle({ error: err && err.message ? err.message : 'stream failed' });
    } finally {
      try { reader.releaseLock(); } catch (_) { /* ignore */ }
    }

    // Update header title with the first chunk of the prompt for
    // easy identification in the sidebar.
    if (promptText) {
      const short = promptText.length > 60 ? promptText.slice(0, 57) + '…' : promptText;
      chatHeaderTitle.textContent = short;
      // Rename the thread server-side (best-effort).
      renameActiveThreadSafe(short);
    }
  }

  async function renameActiveThreadSafe(title) {
    // We don't know the thread_id until /chat resolves one. After
    // the stream settles, we can read the active thread from the
    // backend and rename it.
    try {
      const r = await window.synapseApi.rag.activeThread.get();
      const tid = r && r.data && r.data.thread_id;
      if (!tid) return;
      threadId = tid;
      await window.synapseApi.rag.threads.rename(tid, { title });
    } catch (_) { /* non-fatal */ }
  }

  function cancelStream() {
    if (currentStreamReader) {
      try { currentStreamReader.cancel(); } catch (_) { /* ignore */ }
    }
  }

  // ----------------------------------------------------------------
  // Thinking panel
  // ----------------------------------------------------------------
  function addOrUpdateNodeChip(node, status, extraText) {
    let chip = pendingNodes.get(node);
    const label = NODE_LABELS[node] || node;
    if (!chip) {
      chip = document.createElement('span');
      chip.className = 'chip is-pending';
      chip.dataset.node = node;
      chip.textContent = label;
      thinkingList.appendChild(chip);
      pendingNodes.set(node, chip);
    }
    chip.classList.toggle('is-pending', status === 'pending');
    chip.classList.toggle('is-done', status === 'done');
    if (extraText) {
      chip.textContent = `${label} — ${extraText}`;
    } else if (status === 'done') {
      // Replace label only if no extra text was supplied.
      chip.textContent = label;
    }
  }

  function handleCouncilProgress(ev) {
    // ev may carry source="ai_council" and node=<sub-node>; the
    // sub-node label lives in ev.node or ev.stage.
    const node = ev.node || ev.stage || 'council';
    const label = COUNCIL_NODE_LABELS[node] || node;
    const status = ev.status === 'complete' ? 'done' : 'pending';
    const extra = ev.detail || ev.message || '';
    addOrUpdateNodeChip(`council:${node}`, status, extra || undefined);
  }

  function cssEscape(s) {
    // Minimal CSS attr-selector escape. The thread_id is a uuid7
    // or "Branch of ..."-derived string — colons in "Branch of X"
    // would break an unescaped selector.
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
  }

  // ----------------------------------------------------------------
  // Attached URLs — capture, classify, render, strip, remove
  // ----------------------------------------------------------------

  // Normalise a URL captured from a tab into the form the backend
  // loaders actually want. The key transformation is stripping
  // ``file:///`` so PyPDFLoader (which expects a filesystem path)
  // can read the file: ``file:///C:/Users/miyas/Downloads/Resume.pdf``
  // becomes ``C:/Users/miyas/Downloads/Resume.pdf``.
  function normaliseAttachedUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let url = rawUrl.trim();
    if (!url) return null;

    // Strip the file:// scheme — backend loaders want filesystem paths.
    if (/^file:\/\/\//i.test(url)) {
      url = url.replace(/^file:\/\/\//i, '');
    } else if (/^file:\/\//i.test(url)) {
      // file://localhost/C:/... — also strip
      url = url.replace(/^file:\/\//i, '');
    }
    // On Windows the path starts with the drive letter followed by
    // a forward slash (e.g. "C:/Users/..."). decodeURIComponent
    // turns %20 back into a space etc. — same handling as WebBaseLoader.
    try { url = decodeURIComponent(url); } catch (_) { /* leave as-is */ }

    let kind = 'unsupported';
    if (/^https?:\/\//i.test(url)) {
      // YouTube URL? The backend has a dedicated loader.
      if (/(?:youtube\.com|youtu\.be)/i.test(url)) kind = 'youtube';
      else kind = 'web';
    } else if (/^[A-Za-z]:[\\/]/.test(url) || url.startsWith('/')) {
      // Plain filesystem path. Classify by extension.
      if (/\.pdf(\?|$|#)/i.test(url)) kind = 'pdf';
      else kind = 'path';
    }
    return { original: rawUrl, cleaned: url, kind };
  }

  function addAttachedUrl(rawUrl) {
    const norm = normaliseAttachedUrl(rawUrl);
    if (!norm) return;
    // Dedupe against already-attached URLs (case-insensitive on the
    // cleaned form).
    const cleanedKey = norm.cleaned.toLowerCase();
    if (attachedUrls.some((u) => u.cleaned.toLowerCase() === cleanedKey)) {
      flashAttachHint('Already attached');
      return;
    }
    attachedUrls.push(norm);
    renderAttachedUrls();
    updateSendEnabled();
  }

  function removeAttachedUrl(cleaned) {
    const key = cleaned.toLowerCase();
    attachedUrls = attachedUrls.filter((u) => u.cleaned.toLowerCase() !== key);
    renderAttachedUrls();
    updateSendEnabled();
  }

  function clearAttachedUrls() {
    attachedUrls = [];
    renderAttachedUrls();
    updateSendEnabled();
  }

  function renderAttachedUrls() {
    attachedUrlsEl.innerHTML = '';
    if (!attachedUrls.length) {
      attachedUrlsEl.hidden = true;
      return;
    }
    attachedUrlsEl.hidden = false;
    for (const u of attachedUrls) {
      const chip = document.createElement('span');
      chip.className = 'url-chip';
      if (u.kind === 'unsupported') chip.classList.add('is-unsupported');

      const kindLabel = document.createElement('span');
      kindLabel.className = 'url-kind';
      kindLabel.textContent =
        u.kind === 'pdf' ? 'PDF' :
        u.kind === 'web' ? 'WEB' :
        u.kind === 'youtube' ? 'YT' :
        u.kind === 'path' ? 'PATH' : '?';

      const label = document.createElement('span');
      label.className = 'url-label';
      label.textContent = u.cleaned;
      label.title = u.original; // full original on hover

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'url-chip-remove';
      remove.setAttribute('aria-label', 'Remove attachment');
      remove.textContent = '×';
      remove.addEventListener('click', () => removeAttachedUrl(u.cleaned));

      chip.appendChild(kindLabel);
      chip.appendChild(label);
      chip.appendChild(remove);
      attachedUrlsEl.appendChild(chip);
    }
  }

  function flashAttachHint(msg) {
    // Brief inline feedback in the composer hint line. The next
    // user interaction clears it (the message text never lingers
    // more than a few seconds).
    const hint = $('#composerHint');
    if (!hint) return;
    const original = hint.textContent;
    hint.textContent = msg;
    hint.style.color = 'var(--accent)';
    setTimeout(() => {
      hint.textContent = original;
      hint.style.color = '';
    }, 1800);
  }

  async function attachActiveTab() {
    // Manifest declares the ``tabs`` permission; chrome.tabs.query
    // returns one entry per window's active tab when called with
    // { active: true, currentWindow: true }. ``lastFocusedWindow``
    // ensures we get the active tab in the window the user is
    // looking at (which may not be the same as currentWindow when
    // the side panel was opened from a different window).
    try {
      const tabs = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      const tab = tabs && tabs[0];
      if (!tab || !tab.url) {
        flashAttachHint('No active tab');
        return;
      }
      // Refuse chrome://, about:, chrome-extension://, etc. — these
      // aren't useful to the agent and may have permissions issues.
      const scheme = (new URL(tab.url)).protocol.toLowerCase();
      if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'file:') {
        flashAttachHint(`Can't attach ${scheme.replace(':', '')} URL`);
        return;
      }
      addAttachedUrl(tab.url);
      flashAttachHint('Attached ✓');
    } catch (err) {
      console.warn('[synapse] attachActiveTab failed:', err);
      flashAttachHint('Couldn\'t read active tab');
    }
  }

  // ----------------------------------------------------------------
  // Event wiring
  // ----------------------------------------------------------------
  function wireEvents() {
    loginForm.addEventListener('submit', handleLoginSubmit);
    loginPasteTokenBtn.addEventListener('click', () => {
      pasteTokenInput.value = '';
      pasteTokenError.textContent = '';
      showView('paste-token');
    });

    pasteTokenForm.addEventListener('submit', handlePasteTokenSubmit);
    pasteTokenCancelBtn.addEventListener('click', () => showView('login'));

    noBackendRetryBtn.addEventListener('click', async () => {
      noBackendDetail.textContent = 'Retrying…';
      await pollBackendHealth();
      const r = await window.synapseApi.health.check();
      if (r.ok) {
        setBackendStatus('ok');
        const session = await window.synapseSession.getStoredSession();
        if (session) await enterChat(session);
        else showView('login');
      } else {
        setBackendStatus('down');
        noBackendDetail.textContent =
          `Still unreachable${r.message ? ` — ${r.message}` : ''}.`;
      }
    });
    noBackendSettingsBtn.addEventListener('click', openSettingsModal);

    sidebarToggleBtn.addEventListener('click', toggleThreadsDrawer);
    threadsCloseBtn.addEventListener('click', closeThreadsDrawer);
    newChatBtn.addEventListener('click', startNewChat);
    settingsBtn.addEventListener('click', openSettingsModal);
    logoutBtn.addEventListener('click', handleLogout);
    threadsRefreshBtn.addEventListener('click', () => loadRecentThreads({ reset: true }));
    threadsLoadMoreBtn.addEventListener('click', loadMoreThreads);
    attachPageBtn.addEventListener('click', attachActiveTab);

    settingsModal.addEventListener('click', (e) => {
      if (e.target && e.target.matches && e.target.matches('[data-close]')) {
        closeSettingsModal();
      }
    });
    settingsSaveBtn.addEventListener('click', handleSettingsSave);
    settingsSignOutBtn.addEventListener('click', () => {
      closeSettingsModal();
      handleLogout();
    });

    composerInput.addEventListener('input', () => {
      autoResizeComposer();
      updateSendEnabled();
    });
    composerInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const text = composerInput.value;
        if (!isStreaming && (text.trim() || attachedUrls.length)) {
          composerInput.value = '';
          autoResizeComposer();
          updateSendEnabled();
          sendMessage(text);
        }
      }
    });

    sendBtn.addEventListener('click', () => {
      const text = composerInput.value;
      if (isStreaming) return;
      if (!text.trim() && !attachedUrls.length) return;
      composerInput.value = '';
      autoResizeComposer();
      updateSendEnabled();
      sendMessage(text);
    });

    stopBtn.addEventListener('click', cancelStream);

    thinkingToggleBtn.addEventListener('click', () => {
      const list = thinkingList;
      const hidden = list.style.display === 'none';
      list.style.display = hidden ? '' : 'none';
      thinkingToggleBtn.textContent = hidden ? '−' : '+';
    });

    // Suggestion chips on the empty state.
    $$('.suggestion').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prompt = btn.getAttribute('data-prompt') || '';
        if (!prompt) return;
        composerInput.value = prompt;
        autoResizeComposer();
        updateSendEnabled();
        sendMessage(prompt);
      });
    });

    // Refresh active state when storage changes elsewhere (the
    // cookie listener in background.js could mirror a desktop login
    // in while this side panel is open).
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (!changes.synapse && !changes.synapseBackend) return;
      // Re-check the session — if a token appeared that we didn't
      // have before, hop to chat. If it disappeared, hop to login.
      window.synapseSession.getStoredSession().then((session) => {
        if (session && viewChat.hidden) enterChat(session);
        else if (!session && !viewLogin.hidden) { /* stay */ }
        else if (!session && !viewPasteToken.hidden) { /* stay */ }
        else if (!session && !viewChat.hidden) handleLogout();
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!settingsModal.hidden) closeSettingsModal();
        else if (!threadsDrawer.hidden) closeThreadsDrawer();
      }
    });
    // Click-outside-to-close for the threads drawer overlay. Listed
    // on capture so it runs before any per-element click handler the
    // page might attach later (e.g. the thread-item openThread call
    // we wire in renderThreads fires on bubble, so capture-first
    // means we just hide the drawer; openThread still runs).
    document.addEventListener('click', onDocumentClickForDrawer, true);
    // Dismiss the side panel without touching auth state. Chrome MV3
    // side-panel windows honour ``window.close()``; if it fails for
    // any reason (rare — only on locked-down builds), fall back to
    // asking the service worker to close the panel by tab id.
    closePanelBtn.addEventListener('click', () => {
      try {
        window.close();
      } catch (err) {
        console.warn('[synapse] window.close failed, asking SW:', err);
        try {
          chrome.runtime.sendMessage({ type: 'close_side_panel' });
        } catch (_) { /* nothing else we can do */ }
      }
    });
  }

  // ----------------------------------------------------------------
  // Go
  // ----------------------------------------------------------------
  bootstrap().catch((err) => {
    console.error('[synapse] bootstrap failed:', err);
    showView('login');
  });
})();