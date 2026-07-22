// SynapseLearn Companion — side panel controller.
//
// Boots one of three views:
//   - #view-no-backend : backend unreachable on the configured URL
//   - #view-login      : own login form (no token in storage, no cookie)
//   - #view-chat       : main chat workspace
//
// The chat view is a faithful subset of the desktop's chat experience
// but compacted for the narrow side-panel viewport:
//   - Persistent left sidebar (brand, New chat CTA, Recent threads,
//     user menu) instead of a drawer overlay.
//   - Streaming /rag/chat/stream responses (NDJSON, same protocol).
//   - Thinking panel with node_start / token / council_progress chips.
//   - Markdown rendering (reuses markdown.js verbatim).
//   - Model picker (loaded from /api/ollama/get_models).
//   - Backend health pill in the thread header.
//
// Cross-app auth:
//   - background.js mirrors the access_token cookie into storage
//   - login here writes to storage too (same key shape as desktop)
//   - Both apps validate against the same backend, so either login
//     is enough to use the agent from anywhere.

(function () {
  'use strict';

  // ----------------------------------------------------------------
  // Node label maps (mirrors frontend/chat.js)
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

  // Sidebar
  const pastChats = $('#pastChats');
  const sidebarEmpty = $('#sidebarEmpty');
  const threadsRefreshBtn = $('#threadsRefreshBtn');
  const threadsLoadMoreBtn = $('#threadsLoadMoreBtn');
  const newChatBtn = $('#newChatBtn');
  const sidebarUserMenu = $('#sidebarUserMenu');
  const userMenu = $('#userMenu');
  const sidebarUserName = $('#sidebarUserName');
  const sidebarUserEmail = $('#sidebarUserEmail');
  const sidebarUserAvatarLetter = $('#sidebarUserAvatarLetter');
  const sidebarToggleBtn = $('#sidebarToggleBtn');
  const sidebarOpenBtn = $('#sidebarOpenBtn');
  // #view-chat itself carries the .app-shell class (see sidepanel.html),
  // not a descendant, so reference the view directly.
  const appShell = viewChat;

  // Main column
  const backendStatus = $('#backendStatus');
  const threadTitle = $('#threadTitle');
  const threadSub = $('#threadSub');
  const messagesEl = $('#messages');
  const emptyStateEl = $('#emptyState');
  const jumpToBottomBtn = $('#jumpToBottomBtn');

  // Thinking panel
  const thinkingPanel = $('#thinkingPanel');
  const thinkingList = $('#thinkingList');
  const thinkingCurrentNode = $('#thinkingCurrentNode');
  const thinkingSummaryText = $('#thinkingSummaryText');

  // Composer
  const composerInput = $('#composerInput');
  const sendBtn = $('#sendBtn');
  const stopBtn = $('#stopBtn');
  const modelSelect = $('#modelSelect');
  const attachPageBtn = $('#attachPageBtn');
  const attachedUrlsEl = $('#attachedUrls');
  const handoffDesktopBtn = $('#handoffDesktopBtn');
  const handoffStatus = $('#handoffStatus');
  const handoffStatusText = $('#handoffStatusText');
  const handoffStatusDismiss = $('#handoffStatusDismiss');
  const composerHint = $('#composerHint');

  // Modal
  const settingsBtn = $('#settingsBtn');
  const logoutBtn = $('#logoutBtn');
  const closePanelBtn = $('#closePanelBtn');
  const settingsModal = $('#settingsModal');
  const settingsBackendInput = $('#settingsBackendInput');
  const settingsSaveBtn = $('#settingsSaveBtn');
  const settingsSignOutBtn = $('#settingsSignOutBtn');
  const settingsEmail = $('#settingsEmail');

  // ----------------------------------------------------------------
  // Pagination + app state
  // ----------------------------------------------------------------
  const THREADS_PAGE_SIZE = 20;
  let threadsOffset = 0;
  let threadsHasMore = false;
  let threadsLoading = false;

  let threadId = null;            // active thread_id for /chat/stream
  let isStreaming = false;
  let currentStreamReader = null;
  let pendingNodes = new Map();   // node name -> chip element
  let sessionsPollHandle = null;

  // Attached URLs the user has explicitly attached to the next
  // message. Cleared after each successful send.
  //   { original: string, cleaned: string, kind: 'web'|'pdf'|'youtube'|'path'|'unsupported' }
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

    // 1. Health probe — separate from auth.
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

    // 3. Background health polling.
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
    // Best-effort: hydrate email from the backend if we only have
    // a token (e.g. cookie-mirrored).
    if (!session.email) {
      try {
        const profile = await window.synapseApi.users.getProfile();
        if (profile.ok && profile.data) {
          const d = profile.data;
          await window.synapseSession.patchSession({
            email: d.email || session.email || '',
          });
          session.email = d.email || session.email || '';
        }
      } catch (_) { /* non-fatal */ }
    }

    // Reflect session in the sidebar user block.
    if (sidebarUserEmail) sidebarUserEmail.textContent = session.email || '';
    if (sidebarUserName) {
      const name = session.email ? session.email.split('@')[0] : 'You';
      sidebarUserName.textContent = name;
      sidebarUserAvatarLetter.textContent = (name[0] || 'S').toUpperCase();
    }
    settingsEmail.textContent = session.email || '(signed in)';

    // Resolve the backend URL into the settings input.
    const backend = await window.synapseApiSettings.getBackendBase();
    settingsBackendInput.value = backend;

    showView('chat');

    // Load Ollama models + threads in parallel.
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
    const payload = window.synapseSession.decodeJwt(raw) || {};
    await window.synapseSession.writeSession({
      token: raw,
      email: payload.email || '',
      role: payload.role || 'user',
    });
    await enterChat({ token: raw, email: payload.email || '', role: payload.role || 'user' });
  }

  async function handleLogout() {
    if (isStreaming) cancelStream();
    try {
      await window.synapseApi.auth.logout();
    } catch (_) { /* swallow */ }
    await window.synapseSession.clearSession();
    messagesEl.innerHTML = '';
    if (emptyStateEl) emptyStateEl.hidden = false;
    threadId = null;
    closeSettingsModal();
    closeUserMenu();
    showView('login');
  }

  // ----------------------------------------------------------------
  // Settings modal
  // ----------------------------------------------------------------
  function openSettingsModal() {
    settingsModal.hidden = false;
    closeUserMenu();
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
  // User menu (popover)
  // ----------------------------------------------------------------
  function toggleUserMenu() {
    userMenu.hidden = !userMenu.hidden;
    sidebarUserMenu.setAttribute('aria-expanded', String(!userMenu.hidden));
  }
  function closeUserMenu() {
    if (userMenu.hidden) return;
    userMenu.hidden = true;
    sidebarUserMenu.setAttribute('aria-expanded', 'false');
  }

  // ----------------------------------------------------------------
  // Sidebar collapse toggle — mirrors the desktop sidebar's
  // collapse behaviour. State persists in chrome.storage.local
  // so the user's preference survives panel reloads.
  // ----------------------------------------------------------------
  const SIDEBAR_STATE_KEY = 'synapseSidebarCollapsed';

  function setSidebarCollapsed(collapsed, opts) {
    if (!appShell) return;
    appShell.classList.toggle('is-sidebar-collapsed', !!collapsed);
    // Two coordinated controls:
    //   - the in-sidebar X (sidebarToggleBtn) closes the rail; it is
    //     hidden and out of the tab order while the rail is collapsed.
    //   - the header hamburger (sidebarOpenBtn) reopens the rail and
    //     is only visible while the rail is collapsed.
    if (sidebarToggleBtn) {
      sidebarToggleBtn.hidden = !!collapsed;
      sidebarToggleBtn.setAttribute('aria-expanded', String(!collapsed));
      sidebarToggleBtn.title = collapsed ? 'Show sidebar' : 'Hide sidebar';
      sidebarToggleBtn.setAttribute(
        'aria-label',
        collapsed ? 'Show sidebar' : 'Hide sidebar'
      );
    }
    if (sidebarOpenBtn) {
      sidebarOpenBtn.hidden = !collapsed;
      sidebarOpenBtn.setAttribute('aria-expanded', String(!collapsed));
      sidebarOpenBtn.title = collapsed ? 'Show sidebar' : 'Show sidebar';
      sidebarOpenBtn.setAttribute(
        'aria-label',
        collapsed ? 'Show sidebar' : 'Show sidebar'
      );
    }
    if (!opts || !opts.skipPersist) {
      try {
        chrome.storage.local.set({ [SIDEBAR_STATE_KEY]: !!collapsed });
      } catch (_) { /* non-fatal */ }
    }
  }

  function toggleSidebar(opts) {
    if (!appShell) return;
    const willCollapse = !appShell.classList.contains('is-sidebar-collapsed');
    setSidebarCollapsed(willCollapse);
    // Focus management: after a state change return focus to whichever
    // control is now visible so keyboard users stay anchored. The X
    // is the focus target when the rail is open; the header hamburger
    // is the target when the rail is collapsed.
    if (opts && opts.returnFocusToToggle) {
      const target = willCollapse ? sidebarOpenBtn : sidebarToggleBtn;
      // requestAnimationFrame waits for the layout transition to
      // settle so the focused element isn't inside an opacity:0
      // ancestor that's about to lose pointer events.
      requestAnimationFrame(() => target && target.focus());
    }
  }

  // Restore the persisted state on boot.
  try {
    chrome.storage.local.get(SIDEBAR_STATE_KEY, (data) => {
      if (chrome.runtime.lastError) return;
      const collapsed = !!(data && data[SIDEBAR_STATE_KEY]);
      setSidebarCollapsed(collapsed, { skipPersist: true });
    });
  } catch (_) { /* storage may be unavailable in some contexts */ }

  // ----------------------------------------------------------------
  // Model selector
  // ----------------------------------------------------------------
  async function loadModelList() {
    const r = await window.synapseApi.ollama.listModels();
    if (!r.ok || !r.data) return;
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
  // Threads sidebar (now a permanent list inside .app-sidebar)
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
        const item = pastChats.querySelector(
          `.past-chat-item[data-thread-id="${cssEscape(threadId)}"]`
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
    if (reset) pastChats.innerHTML = '';
    for (const t of threads) {
      const sel = `.past-chat-item[data-thread-id="${cssEscape(t.thread_id)}"]`;
      if (pastChats.querySelector(sel)) continue;

      const li = document.createElement('li');
      li.className = 'past-chat-item';
      if (t.thread_id === threadId) li.classList.add('is-active');
      li.dataset.threadId = t.thread_id;

      const title = document.createElement('span');
      title.className = 'past-chat-title';
      title.textContent = t.title || t.preview || 'Untitled chat';

      const meta = document.createElement('span');
      meta.className = 'past-chat-meta';
      meta.textContent = formatRelativeTime(t.updated_at || t.created_at);

      const del = document.createElement('button');
      del.className = 'past-chat-delete';
      del.type = 'button';
      del.title = 'Delete this chat';
      del.setAttribute('aria-label', 'Delete chat');
      del.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" '
        + 'stroke="currentColor" stroke-width="2" stroke-linecap="round" '
        + 'stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/>'
        + '<path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/>'
        + '<path d="M10 11v6"/><path d="M14 11v6"/></svg>';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteThread(t.thread_id);
      });

      li.appendChild(title);
      li.appendChild(meta);
      li.appendChild(del);
      li.addEventListener('click', () => openThread(t.thread_id));
      pastChats.appendChild(li);
    }
  }

  function renderThreadsEmpty() {
    sidebarEmpty.hidden = pastChats.children.length > 0;
  }

  function renderLoadMore() {
    threadsLoadMoreBtn.hidden = !(threadsHasMore && pastChats.children.length > 0);
  }

  async function deleteThread(tid) {
    const li = pastChats.querySelector(`.past-chat-item[data-thread-id="${cssEscape(tid)}"]`);
    if (!li) return;
    const title = li.querySelector('.past-chat-title')?.textContent || 'this chat';
    if (!confirm(`Delete "${title}"? This can't be undone.`)) return;
    try {
      await window.synapseApi.rag.threads.delete(tid);
    } catch (_) { /* swallow — fall through to refresh */ }
    if (threadId === tid) startNewChat();
    await loadRecentThreads({ reset: true });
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
    closeUserMenu();
    messagesEl.innerHTML = '';
    if (emptyStateEl) emptyStateEl.hidden = true;
    thinkingPanel.hidden = true;
    thinkingList.innerHTML = '';

    // Reflect active state in the sidebar.
    $$('#pastChats .past-chat-item').forEach((el) => {
      el.classList.toggle('is-active', el.dataset.threadId === tid);
    });

    // Show a transient "loading" bubble until the history lands.
    const loadingBubble = appendMessage('assistant', '_Loading conversation…_');
    const loadingWrap = loadingBubble.closest('.msg') || loadingBubble;

    try {
      const r = await window.synapseApi.rag.loadPastConversation(tid);
      if (loadingWrap.parentNode === messagesEl) messagesEl.removeChild(loadingWrap);
      if (!r.ok || !r.data) {
        appendMessage('assistant', `_Failed to load: ${r.message || 'unknown error'}_`);
        return;
      }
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
      $$('#pastChats .past-chat-item').forEach((el) => {
        el.classList.toggle('is-active', el.dataset.threadId === tid);
      });
      // Update the thread header title from the first user message.
      const firstUser = msgs.find((m) => m.role === 'user' || m.type === 'human');
      if (firstUser) {
        const short = (firstUser.content || firstUser.text || '').slice(0, 60);
        threadTitle.textContent = short || 'Conversation';
      } else {
        threadTitle.textContent = 'Conversation';
      }
      scrollMessagesToEnd();
    } catch (err) {
      if (loadingWrap.parentNode === messagesEl) messagesEl.removeChild(loadingWrap);
      appendMessage('assistant', `_Failed to load: ${err && err.message ? err.message : 'unknown'}_`);
    }
  }

  async function startNewChat() {
    if (isStreaming) cancelStream();
    threadId = null;
    messagesEl.innerHTML = '';
    if (emptyStateEl) emptyStateEl.hidden = false;
    thinkingPanel.hidden = true;
    thinkingList.innerHTML = '';
    threadTitle.textContent = 'New conversation';
    threadSub.textContent = 'Ask Synapse anything — explanations, summaries, deep dives.';
    clearAttachedUrls();
    closeUserMenu();
    try { await window.synapseApi.rag.activeThread.delete(); } catch (_) {}
    $$('#pastChats .past-chat-item').forEach((el) => el.classList.remove('is-active'));
    composerInput.focus();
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

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = role === 'user' ? 'You' : 'S';

    const bubbleWrap = document.createElement('div');
    bubbleWrap.className = 'msg-bubble-wrap';

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble msg-response-bubble';
    if (text && /[\\\n*_`<>#]/.test(text)) {
      bubble.appendChild(md(text));
    } else {
      bubble.textContent = text || '';
    }

    bubbleWrap.appendChild(bubble);

    if (role === 'user') {
      wrap.appendChild(bubbleWrap);
      wrap.appendChild(avatar);
    } else {
      wrap.appendChild(avatar);
      wrap.appendChild(bubbleWrap);
    }
    messagesEl.appendChild(wrap);
    scrollMessagesToEnd();
    return bubble;
  }

  function scrollMessagesToEnd() {
    requestAnimationFrame(() => {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      hideJumpToBottom();
    });
  }

  function hideJumpToBottom() {
    jumpToBottomBtn.hidden = true;
  }

  function maybeShowJumpToBottom() {
    // Show the button when the user has scrolled up enough that the
    // bottom of the messages container is more than ~80px out of view.
    const distance = messagesEl.scrollHeight
      - messagesEl.scrollTop
      - messagesEl.clientHeight;
    if (distance > 80) jumpToBottomBtn.hidden = false;
  }

  // ----------------------------------------------------------------
  // Send + streaming
  // ----------------------------------------------------------------
  function autoResizeComposer() {
    composerInput.style.height = 'auto';
    composerInput.style.height = Math.min(composerInput.scrollHeight, 140) + 'px';
  }

  function updateSendEnabled() {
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

    // Empty state hidden on first send.
    if (emptyStateEl) emptyStateEl.hidden = true;
    threadSub.textContent = '';

    appendMessage('user', promptText);
    const assistantBubble = appendMessage('assistant', '');

    thinkingPanel.hidden = false;
    thinkingPanel.open = false; // start collapsed
    thinkingList.innerHTML = '';
    thinkingCurrentNode.textContent = 'Thinking…';
    thinkingSummaryText.textContent = '';
    pendingNodes.clear();

    const runningTextByNode = new Map();

    const body = {
      query: promptText,
      model_name: modelSelect.value || 'minimax-m3:cloud',
    };
    if (threadId) body.thread_id = threadId;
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
      if (attachedUrls.length) clearAttachedUrls();
      if (opts && opts.error) {
        const cur = assistantBubble.textContent || '';
        if (!cur || !gotAnyToken) {
          assistantBubble.textContent = `_Error: ${opts.error}_`;
        }
      }
      // Thinking panel collapses after streaming ends.
      thinkingPanel.open = false;
      thinkingCurrentNode.textContent = 'Done';
      thinkingSummaryText.textContent = '';

      loadRecentThreads({ reset: true }).catch(() => {});
      if (threadId) {
        const item = pastChats.querySelector(
          `.past-chat-item[data-thread-id="${cssEscape(threadId)}"]`
        );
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
            const label = COUNCIL_NODE_LABELS[ev.node] || NODE_LABELS[ev.node] || ev.node;
            thinkingCurrentNode.textContent = label;
            if (ev.node !== RESPONSE_NODE && ev.node !== HIPPOCAMPUS_NODE) {
              addOrUpdateNodeChip(ev.node, 'pending');
            }
          } else if (ev.type === 'token') {
            const node = ev.node || currentNode;
            const text = ev.text || '';
            if (!text) continue;
            gotAnyToken = true;
            if (node === HIPPOCAMPUS_NODE) continue;
            if (node === RESPONSE_NODE || !node) {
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
              addOrUpdateNodeChip(node, 'done', text);
            }
          } else if (ev.type === 'council_progress') {
            handleCouncilProgress(ev);
          } else if (ev.type === 'state_snapshot') {
            if (ev.prefrontal_cortex && typeof ev.prefrontal_cortex === 'object') {
              const n = Object.keys(ev.prefrontal_cortex).length;
              if (n > 0) addOrUpdateNodeChip('memory_node', 'done', `${n} sources`);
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

    if (promptText) {
      const short = promptText.length > 60 ? promptText.slice(0, 57) + '…' : promptText;
      threadTitle.textContent = short;
      renameActiveThreadSafe(short);
    }
  }

  async function renameActiveThreadSafe(title) {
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
  // Thinking panel chips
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
      chip.textContent = label;
    }
  }

  function handleCouncilProgress(ev) {
    const node = ev.node || ev.stage || 'council';
    const label = COUNCIL_NODE_LABELS[node] || node;
    const status = ev.status === 'complete' ? 'done' : 'pending';
    const extra = ev.detail || ev.message || '';
    addOrUpdateNodeChip(`council:${node}`, status, extra || undefined);
  }

  function cssEscape(s) {
    if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
  }

  // ----------------------------------------------------------------
  // Attached URLs
  // ----------------------------------------------------------------
  function normaliseAttachedUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let url = rawUrl.trim();
    if (!url) return null;

    if (/^file:\/\/\//i.test(url)) {
      url = url.replace(/^file:\/\/\//i, '');
    } else if (/^file:\/\//i.test(url)) {
      url = url.replace(/^file:\/\//i, '');
    }
    try { url = decodeURIComponent(url); } catch (_) { /* leave as-is */ }

    let kind = 'unsupported';
    if (/^https?:\/\//i.test(url)) {
      if (/(?:youtube\.com|youtu\.be)/i.test(url)) kind = 'youtube';
      else kind = 'web';
    } else if (/^[A-Za-z]:[\\/]/.test(url) || url.startsWith('/')) {
      if (/\.pdf(\?|$|#)/i.test(url)) kind = 'pdf';
      else kind = 'path';
    }
    return { original: rawUrl, cleaned: url, kind };
  }

  function addAttachedUrl(rawUrl) {
    const norm = normaliseAttachedUrl(rawUrl);
    if (!norm) return;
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
      label.title = u.original;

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
    if (!composerHint) return;
    const original = composerHint.textContent;
    composerHint.textContent = msg;
    composerHint.style.color = 'var(--accent)';
    setTimeout(() => {
      composerHint.textContent = original;
      composerHint.style.color = '';
    }, 1800);
  }

  async function attachActiveTab() {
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
  // Resource handoff (extension → desktop)
  // ----------------------------------------------------------------
  //
  // The user opts in every time by clicking the desktop icon next
  // to the attach button. The extension never publishes a tab on
  // its own — it's a deliberate, single-shot, authenticated action.
  //
  // The backend infers the actual kind (pdf | youtube | website)
  // from the URL — we still pass our best-guess so the request
  // matches Pydantic's "kind" enum, but the server is the source
  // of truth and rejects mismatches.

  // Map any browser tab URL to { kind, url, title }. Reuses the
  // same scheme rules as normaliseAttachedUrl but produces the
  // three-valued enum the resource handoff endpoint expects. Local
  // non-PDF paths are intentionally unsupported here (they don't
  // belong in the desktop quick-action flow).
  function classifyHandoffUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let url = rawUrl.trim();
    if (!url) return null;

    const schemaNote = {
      unsupported: null,
    };

    // http(s)://host/path first — most common case.
    if (/^https?:\/\//i.test(url)) {
      try {
        const parsed = new URL(url);
        const host = (parsed.hostname || '').toLowerCase();
        const path = (parsed.pathname || '').toLowerCase();
        if (path.endsWith('.pdf')) return { kind: 'pdf', url, normalised: url };
        if (
          host === 'youtube.com' || host.endsWith('.youtube.com') ||
          host === 'youtu.be' || host.endsWith('.youtu.be') ||
          host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')
        ) {
          return { kind: 'youtube', url, normalised: url };
        }
        return { kind: 'website', url, normalised: url };
      } catch (_) {
        return null;
      }
    }

    // file:///C:/... — the backend normalises these into Windows
    // paths. Classify by extension.
    if (/^file:\/\/\//i.test(url) || /^file:\/\//i.test(url)) {
      const stripped = url.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
      let decoded;
      try { decoded = decodeURIComponent(stripped); } catch (_) { decoded = stripped; }
      if (/\.pdf(\?|$|#)/i.test(decoded)) {
        return { kind: 'pdf', url, normalised: decoded };
      }
      return { kind: 'unsupported', url, normalised: decoded };
    }

    return null;
  }

  let handoffBusy = false;

  function setHandoffBusy(busy) {
    handoffBusy = busy;
    if (handoffDesktopBtn) {
      handoffDesktopBtn.disabled = busy;
      handoffDesktopBtn.removeAttribute('data-feedback');
    }
  }

  function showHandoffFeedback({ tone, message }) {
    if (!handoffStatus || !handoffStatusText) {
      // Fall back to the composer hint if the banner is missing.
      flashAttachHint(message);
      return;
    }
    handoffStatus.dataset.tone = tone; // "info" | "success" | "error"
    handoffStatusText.textContent = message;
    handoffStatus.hidden = false;
    if (handoffDesktopBtn) handoffDesktopBtn.dataset.feedback = tone;
    // Auto-dismiss success/info after a few seconds; let the user
    // dismiss errors manually so they can copy or read them.
    if (tone !== 'error') {
      setTimeout(() => {
        if (!handoffStatus || handoffStatus.dataset.tone === 'error') return;
        handoffStatus.hidden = true;
        handoffStatus.dataset.tone = 'info';
        handoffStatusText.textContent = '';
      }, 4500);
    }
  }

  function hideHandoffFeedback() {
    if (!handoffStatus) return;
    handoffStatus.hidden = true;
    handoffStatus.dataset.tone = 'info';
    handoffStatusText.textContent = '';
    if (handoffDesktopBtn) handoffDesktopBtn.removeAttribute('data-feedback');
  }

  // Trim display titles — the backend caps at 300 chars and the
  // status banner needs a single line.
  function shortHandoffTitle(value, max) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const cap = max || 70;
    return text.length > cap ? text.slice(0, cap - 1) + '…' : text;
  }

  async function handoffActiveTab() {
    if (handoffBusy) return;
    if (!window.synapseApi || !window.synapseApi.resources) {
      showHandoffFeedback({ tone: 'error', message: 'Handoff is unavailable in this build.' });
      return;
    }
    setHandoffBusy(true);
    try {
      const tabs = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      const tab = tabs && tabs[0];
      if (!tab || !tab.url) {
        showHandoffFeedback({ tone: 'error', message: 'No active tab in this window.' });
        return;
      }
      const scheme = (() => {
        try { return (new URL(tab.url)).protocol.toLowerCase(); }
        catch (_) { return ''; }
      })();
      if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'file:') {
        const label = (scheme || '').replace(':', '') || 'unsupported';
        showHandoffFeedback({
          tone: 'error',
          message: `Can't hand off ${label} pages. Open a web/PDF page and try again.`,
        });
        return;
      }

      const classified = classifyHandoffUrl(tab.url);
      if (!classified || classified.kind === 'unsupported') {
        showHandoffFeedback({
          tone: 'error',
          message: 'Only HTTP(S), YouTube, and PDF pages can be handed off.',
        });
        return;
      }

      const title = shortHandoffTitle(tab.title || '', 70) || classified.normalised;
      const payload = {
        kind: classified.kind,
        // Publish the original URL (or ``file:///`` form) — the
        // backend owns normalisation. Passing the cleaned local path
        // would also be wrong for the publication envelope, since
        // the backend is going to rediscover the same URL from the
        // raw string anyway.
        url: tab.url,
        title,
      };

      const r = await window.synapseApi.resources.handoff.publish(payload);
      if (!r.ok) {
        const detail = (r.data && (r.data.detail || r.data.message))
          || r.message
          || 'Publish failed.';
        showHandoffFeedback({ tone: 'error', message: detail });
        return;
      }

      const urlPreview = shortHandoffTitle(classified.normalised, 80) || '(no URL)';
      showHandoffFeedback({
        tone: 'success',
        message: `Sent to desktop ✓ — open the matching tile in Synapse to start learning from ${urlPreview}.`,
      });
    } catch (err) {
      console.warn('[synapse] handoffActiveTab failed:', err);
      showHandoffFeedback({
        tone: 'error',
        message: (err && err.message) || 'Couldn\'t hand off the current page.',
      });
    } finally {
      setHandoffBusy(false);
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

    newChatBtn.addEventListener('click', startNewChat);
    threadsRefreshBtn.addEventListener('click', () => loadRecentThreads({ reset: true }));
    threadsLoadMoreBtn.addEventListener('click', loadMoreThreads);
    attachPageBtn.addEventListener('click', attachActiveTab);

    if (sidebarToggleBtn) {
      sidebarToggleBtn.addEventListener('click', toggleSidebar);
    }
    if (sidebarOpenBtn) {
      sidebarOpenBtn.addEventListener('click', toggleSidebar);
    }

    if (handoffDesktopBtn) {
      handoffDesktopBtn.addEventListener('click', handoffActiveTab);
    }
    if (handoffStatusDismiss) {
      handoffStatusDismiss.addEventListener('click', hideHandoffFeedback);
    }

    // User menu
    sidebarUserMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleUserMenu();
    });
    settingsBtn.addEventListener('click', openSettingsModal);
    logoutBtn.addEventListener('click', () => {
      closeUserMenu();
      handleLogout();
    });
    closePanelBtn.addEventListener('click', () => {
      closeUserMenu();
      try {
        window.close();
      } catch (err) {
        console.warn('[synapse] window.close failed, asking SW:', err);
        try { chrome.runtime.sendMessage({ type: 'close_side_panel' }); }
        catch (_) { /* nothing else we can do */ }
      }
    });

    // Settings modal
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

    jumpToBottomBtn.addEventListener('click', () => {
      scrollMessagesToEnd();
      hideJumpToBottom();
    });

    messagesEl.addEventListener('scroll', () => {
      maybeShowJumpToBottom();
    });

    // Suggestion chips on the empty state.
    $$('.suggestion-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prompt = btn.getAttribute('data-prompt') || '';
        if (!prompt) return;
        composerInput.value = prompt;
        autoResizeComposer();
        updateSendEnabled();
        sendMessage(prompt);
      });
    });

    // Refresh active state when storage changes elsewhere.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (!changes.synapse && !changes.synapseBackend) return;
      window.synapseSession.getStoredSession().then((session) => {
        if (session && viewChat.hidden) enterChat(session);
        else if (!session && !viewChat.hidden) handleLogout();
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        // Escape priority: settings modal → user menu → sidebar
        // (open sidebar, close it + return focus to the toggle).
        if (!settingsModal.hidden) { closeSettingsModal(); return; }
        if (!userMenu.hidden) { closeUserMenu(); return; }
        if (appShell && !appShell.classList.contains('is-sidebar-collapsed')) {
          e.preventDefault();
          toggleSidebar({ returnFocusToToggle: true });
          return;
        }
      }
      // Ctrl/Cmd + N — new chat (same shortcut as the desktop sidebar).
      if ((e.ctrlKey || e.metaKey) && (e.key === 'n' || e.key === 'N')) {
        if (viewChat.hidden) return;
        e.preventDefault();
        startNewChat();
      }
      // Ctrl/Cmd + B — toggle sidebar (matches the common browser
      // shortcut for the bookmarks sidebar).
      if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) {
        if (viewChat.hidden) return;
        e.preventDefault();
        toggleSidebar();
      }
      // Ctrl/Cmd + . — same as Ctrl+B but easier to reach on some
      // keyboards (the panel's small hit target is sometimes hard
      // to click precisely with a mouse).
      if ((e.ctrlKey || e.metaKey) && e.key === '.') {
        if (viewChat.hidden) return;
        e.preventDefault();
        toggleSidebar();
      }
    });

    // Click-outside-to-close for the user menu.
    document.addEventListener('click', (e) => {
      if (userMenu.hidden) return;
      if (userMenu.contains(e.target)) return;
      if (sidebarUserMenu.contains(e.target)) return;
      closeUserMenu();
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