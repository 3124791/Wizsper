/* Wizsper Chat frontend */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'wizsper_chat_token';
  const ROOM_KEY = 'wizsper_chat_last_room';
  const THEME_KEY = 'wizsper_chat_theme';
  const SAFE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null,
    config: {},
    rooms: [],
    activeRoomId: null,
    messages: new Map(),
    hasMore: new Map(),
    members: new Map(),
    pins: new Map(),
    online: new Set(),
    settings: {},
    announcements: [],
    dismissedAnnouncements: new Set(),
    authMode: 'login',
    ws: null,
    wsConnected: false,
    wsRetry: 0,
    reconnectTimer: null,
    reconnectedOnce: false,
    replyTo: null,
    editing: null,
    pendingAttachment: null,
    pendingPoll: null,
    pendingMessages: new Map(),
    attachmentUrls: new Map(),
    sidePanel: null,
    slowUntil: 0,
    typingByRoom: new Map(),
    lastReadSent: new Map(),
    typingThrottle: { roomId: null, lastSent: 0, stopTimer: null },
    roomsRefreshTimer: null,
    searchTimer: null,
    searchAbort: null,
    emojiOpen: false,
  };

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function fmtTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function dayKey(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  function fmtDay(ts) {
    const d = new Date(Number(ts) || Date.now());
    const today = new Date();
    const yday = new Date();
    yday.setDate(today.getDate() - 1);
    if (dayKey(d.getTime()) === dayKey(today.getTime())) return 'Today';
    if (dayKey(d.getTime()) === dayKey(yday.getTime())) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() !== today.getFullYear() ? 'numeric' : undefined });
  }

  function fmtDateTime(ts) {
    if (!ts) return '—';
    return new Date(Number(ts)).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  function safeFormatMessage(text, myUsername) {
    const stash = [];
    const put = (html) => {
      const token = `\uE000${stash.length}\uE001`;
      stash.push(html);
      return token;
    };
    let h = esc(text);
    h = h.replace(/```([\s\S]*?)```/g, (m, code) => {
      const clean = code.replace(/^[a-zA-Z0-9_+-]+\n/, '').replace(/\s+$/, '');
      return put(`<pre><code>${clean}</code></pre>`);
    });
    h = h.replace(/`([^`\n]+)`/g, (m, code) => put(`<code>${code}</code>`));
    h = h.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
      const label = url.replace(/^https?:\/\//, '');
      return put(`<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`);
    });
    h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    h = h.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    const me = String(myUsername || '').toLowerCase();
    h = h.replace(/(^|[\s(])@([a-zA-Z0-9_.-]{2,24})/g, (m, pre, uname) => {
      const cls = uname.toLowerCase() === me ? 'mention me' : 'mention';
      return `${pre}<span class="${cls}">@${uname}</span>`;
    });
    h = h.replace(/\n/g, '<br>');
    h = h.replace(/\uE000(\d+)\uE001/g, (m, idx) => stash[Number(idx)] || '');
    return h;
  }

  function normalizeMessage(msg) {
    if (!msg) return msg;
    const uid = state.user ? state.user.id : -1;
    msg.reactions = (msg.reactions || []).map((r) => ({
      emoji: r.emoji,
      count: r.userIds ? r.userIds.length : (r.count || 0),
      userIds: r.userIds || [],
      me: r.userIds ? r.userIds.includes(uid) : !!r.me,
    }));
    if (msg.poll) {
      const voters = msg.poll.voters || (msg.poll.options || []).map(() => []);
      msg.poll = {
        ...msg.poll,
        voters,
        votes: voters.map((list) => list.length),
        totalVotes: voters.reduce((sum, list) => sum + list.length, 0),
        myVotes: voters.map((list, i) => (list.includes(uid) ? i : -1)).filter((i) => i >= 0),
      };
    }
    return msg;
  }

  function getRoom(roomId) {
    return state.rooms.find((r) => r.id === Number(roomId)) || null;
  }

  function getRoomMember(roomId, userId) {
    const list = state.members.get(Number(roomId)) || [];
    return list.find((m) => m.id === Number(userId)) || null;
  }

  function isRoomOwner(roomId) {
    const member = getRoomMember(roomId, state.user && state.user.id);
    return !!member && member.roomRole === 'owner';
  }

  function canPin(roomId) {
    return !!state.user && (state.user.role === 'admin' || isRoomOwner(roomId));
  }

  function totalUnread() {
    return state.rooms.reduce((sum, r) => sum + (r.unread || 0), 0);
  }

  function updateTitle() {
    const base = (state.settings && state.settings.siteName) || (state.config && state.config.siteName) || 'Wizsper Chat';
    const unread = totalUnread();
    document.title = unread > 0 ? `(${unread}) ${base}` : base;
  }

  // ---------------------------------------------------------------------------
  // API + toasts + modal
  // ---------------------------------------------------------------------------
  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const token = options.token !== undefined ? options.token : state.token;
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await fetch(path, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const ct = res.headers.get('content-type') || '';
    let data = null;
    if (ct.includes('application/json')) {
      data = await res.json().catch(() => null);
    } else {
      data = await res.text().catch(() => '');
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  }

  function toast(text, level = 'info', duration = 3600, extraClass = '') {
    const root = $('toasts');
    const el = document.createElement('div');
    el.className = `toast ${level} ${extraClass}`.trim();
    const textEl = document.createElement('div');
    textEl.className = 'toast-text';
    textEl.textContent = text;
    const close = document.createElement('button');
    close.className = 'toast-close';
    close.type = 'button';
    close.textContent = '✕';
    close.addEventListener('click', () => el.remove());
    el.append(textEl, close);
    root.appendChild(el);
    if (duration > 0) setTimeout(() => el.remove(), duration);
    return el;
  }

  function closeModal() {
    const root = $('modalRoot');
    root.classList.add('hidden');
    root.innerHTML = '';
  }

  function showModal({ title, html, footer = '', wide = false, onMount = null, closable = true }) {
    const root = $('modalRoot');
    root.classList.remove('hidden');
    root.innerHTML = `
      <div class="modal-card ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h3>${esc(title)}</h3>
          ${closable ? '<button type="button" class="icon-btn" data-modal-close aria-label="Close">✕</button>' : ''}
        </div>
        <div class="modal-body">${html}</div>
        ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
      </div>`;
    const card = root.querySelector('.modal-card');
    if (closable) {
      root.querySelectorAll('[data-modal-close]').forEach((btn) => btn.addEventListener('click', closeModal));
      root.onclick = (e) => { if (e.target === root) closeModal(); };
    } else {
      root.onclick = null;
    }
    if (onMount) onMount(card, root);
    return card;
  }

  function confirmDialog(title, message, confirmLabel = 'Confirm', danger = true) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => { if (!settled) { settled = true; resolve(val); closeModal(); } };
      showModal({
        title,
        html: `<p style="margin:0;color:var(--text-2)">${esc(message)}</p>`,
        footer: `<button type="button" class="btn ghost" data-cancel>Cancel</button>
                 <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-confirm>${esc(confirmLabel)}</button>`,
        onMount: (card) => {
          card.querySelector('[data-cancel]').addEventListener('click', () => done(false));
          card.querySelector('[data-confirm]').addEventListener('click', () => done(true));
        },
      });
    });
  }

  function promptDialog({ title, label, defaultValue = '', placeholder = '', inputType = 'text', confirmLabel = 'OK', textarea = false }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => { if (!settled) { settled = true; resolve(val); closeModal(); } };
      showModal({
        title,
        html: `
          <label class="field">
            <span>${esc(label)}</span>
            ${textarea
              ? `<textarea id="promptValue" placeholder="${esc(placeholder)}">${esc(defaultValue)}</textarea>`
              : `<input id="promptValue" type="${esc(inputType)}" value="${esc(defaultValue)}" placeholder="${esc(placeholder)}">`}
          </label>
          <div id="promptError" class="form-error hidden"></div>`,
        footer: `<button type="button" class="btn ghost" data-cancel>Cancel</button>
                 <button type="button" class="btn primary" data-confirm>${esc(confirmLabel)}</button>`,
        onMount: (card) => {
          const input = card.querySelector('#promptValue');
          const submit = () => {
            const val = input.value;
            if (!textarea && input.type !== 'password' && !val.trim()) {
              const err = card.querySelector('#promptError');
              err.textContent = 'This field is required.';
              err.classList.remove('hidden');
              return;
            }
            done(val);
          };
          card.querySelector('[data-cancel]').addEventListener('click', () => done(null));
          card.querySelector('[data-confirm]').addEventListener('click', submit);
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (!textarea || e.ctrlKey)) { e.preventDefault(); submit(); }
          });
          setTimeout(() => input.focus(), 20);
        },
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Theme, connection status, avatar helpers
  // ---------------------------------------------------------------------------
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
    localStorage.setItem(THEME_KEY, theme === 'light' ? 'light' : 'dark');
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    applyTheme(saved || 'dark');
  }

  function setConn(status) {
    const el = $('connStatus');
    el.classList.remove('online', 'offline');
    if (status === 'online') {
      el.classList.add('online');
      el.innerHTML = '<span class="dot"></span> Connected';
    } else if (status === 'offline') {
      el.classList.add('offline');
      el.innerHTML = '<span class="dot"></span> Reconnecting…';
    } else {
      el.innerHTML = '<span class="dot"></span> Connecting…';
    }
  }

  function avatarEl(user, extraClass = '') {
    const div = document.createElement('div');
    div.className = 'avatar ' + extraClass;
    div.textContent = (user && user.avatar) || '🙂';
    if (user && user.color) div.style.borderColor = user.color;
    if (user && user.color) div.style.background = user.color + '22';
    return div;
  }

  function renderAnnouncementBanner() {
    const banner = $('announcementBanner');
    const active = (state.announcements || []).find((a) => !state.dismissedAnnouncements.has(a.id));
    if (!active) {
      banner.classList.add('hidden');
      banner.innerHTML = '';
      return;
    }
    banner.className = `announcement-banner ${active.level || 'info'}`;
    banner.innerHTML = `<span>📢</span><span class="announcement-text">${esc(active.text)}</span>`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn';
    btn.title = 'Dismiss';
    btn.textContent = '✕';
    btn.addEventListener('click', () => {
      state.dismissedAnnouncements.add(active.id);
      renderAnnouncementBanner();
    });
    banner.appendChild(btn);
  }

  function applySettingsUI() {
    const s = state.settings || {};
    const name = s.siteName || (state.config && state.config.siteName) || 'Wizsper Chat';
    $('brandName').textContent = name;
    $('authTitle').textContent = name;
    document.title = name;
    const input = $('messageInput');
    input.maxLength = s.maxMessageLength || 2000;
    $('attachBtn').classList.toggle('hidden', s.allowAttachments === false);
    $('pollBtn').classList.toggle('hidden', s.allowPolls === false);
    if (state.user) {
      $('newRoomBtn').classList.toggle('hidden', s.allowRoomCreation === false && state.user.role !== 'admin');
    }
    updateTitle();
    syncComposerUI();
  }

  // ---------------------------------------------------------------------------
  // Auth flow
  // ---------------------------------------------------------------------------
  function setAuthMode(mode) {
    state.authMode = mode === 'register' ? 'register' : 'login';
    document.querySelectorAll('[data-auth-tab]').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.authTab === state.authMode);
    });
    $('authDisplayNameWrap').classList.toggle('hidden', state.authMode !== 'register');
    $('authSubmit').textContent = state.authMode === 'register' ? 'Create account' : 'Sign in';
    $('authPassword').autocomplete = state.authMode === 'register' ? 'new-password' : 'current-password';
    $('authError').classList.add('hidden');
  }

  async function loadConfig() {
    try {
      const cfg = await fetch('/api/config').then((r) => r.json());
      state.config = cfg;
      state.settings = { ...state.settings, ...cfg };
      applySettingsUI();
      const notes = [];
      if (cfg.maintenanceMode) notes.push('Maintenance mode is on — only admins can sign in.');
      if (cfg.registrationEnabled === false) {
        notes.push('New registrations are currently closed.');
        const regTab = document.querySelector('[data-auth-tab="register"]');
        if (regTab) regTab.classList.add('hidden');
      }
      if (!cfg.adminConfigured) notes.push('No admin account is configured yet. Run "npm run setup" (or set the ADMIN_PASSWORD secret) and redeploy.');
      $('authFooterNote').textContent = notes.join(' ');
    } catch (err) {
      console.error('config load failed', err);
      $('authFooterNote').textContent = 'Unable to reach the server. Check your connection and try again.';
    }
  }

  function showAuth() {
    $('appView').classList.add('hidden');
    $('authView').classList.remove('hidden');
  }

  function showApp() {
    $('authView').classList.add('hidden');
    $('appView').classList.remove('hidden');
  }

  async function submitAuth(e) {
    e.preventDefault();
    const errEl = $('authError');
    errEl.classList.add('hidden');
    const username = $('authUsername').value.trim();
    const password = $('authPassword').value;
    const displayName = $('authDisplayName').value.trim();
    const btn = $('authSubmit');
    btn.disabled = true;
    try {
      const path = state.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const body = { username, password };
      if (state.authMode === 'register' && displayName) body.displayName = displayName;
      const data = await api(path, { method: 'POST', body, token: '' });
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      $('authPassword').value = '';
      await loadBootstrap();
    } catch (err) {
      errEl.textContent = err.message || 'Something went wrong.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  }

  async function loadBootstrap() {
    const data = await api('/api/bootstrap');
    enterApp(data);
  }

  function enterApp(data) {
    state.user = data.user;
    state.rooms = data.rooms || [];
    state.online = new Set(data.online || []);
    state.settings = data.settings || state.settings;
    state.announcements = data.announcements || [];
    showApp();
    renderUserCard();
    renderRoomList();
    renderAnnouncementBanner();
    applySettingsUI();
    connectWS();
    const saved = Number(localStorage.getItem(ROOM_KEY) || 0);
    const candidates = state.rooms.filter((r) => r.joined);
    const target = state.rooms.find((r) => r.id === saved && r.joined) || candidates[0] || state.rooms[0];
    if (target) openRoom(target.id);
    else renderEmptyRoom();
    startTypingLoop();
    startSlowLoop();
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    try { if (state.ws) state.ws.close(); } catch {}
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ROOM_KEY);
    window.location.reload();
  }

  // ---------------------------------------------------------------------------
  // User card / sidebar lists
  // ---------------------------------------------------------------------------
  function renderUserCard() {
    const u = state.user;
    if (!u) return;
    const av = $('myAvatar');
    av.textContent = u.avatar || '🙂';
    av.style.borderColor = u.color || '';
    av.style.background = (u.color || '#7c5cff') + '22';
    $('myName').textContent = u.displayName;
    $('myUsername').textContent = '@' + u.username;
    $('myStatus').textContent = u.status || (u.role === 'admin' ? 'Administrator' : 'online');
    $('myRoleBadge').classList.toggle('hidden', u.role !== 'admin');
    $('adminLink').classList.toggle('hidden', u.role !== 'admin');
    updateTitle();
  }

  function makeSideItem(room, isDm) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'side-item' + (room.id === state.activeRoomId ? ' active' : '');
    const icon = document.createElement('div');
    icon.className = 'side-item-icon';
    if (room.unread > 0) icon.classList.add('has-unread');
    if (isDm) {
      const partner = room.dmPartner;
      icon.textContent = (partner && partner.avatar) || '💬';
      if (partner && partner.color) {
        icon.style.borderColor = partner.color;
        icon.style.background = partner.color + '22';
      }
      if (partner && state.online.has(partner.id)) {
        const onlineDot = document.createElement('span');
        onlineDot.className = 'dot-online';
        icon.appendChild(onlineDot);
      }
    } else {
      icon.textContent = room.kind === 'private' ? '🔒' : '#';
    }
    const main = document.createElement('div');
    main.className = 'side-item-main';
    const name = document.createElement('div');
    name.className = 'side-item-name';
    name.textContent = isDm ? ((room.dmPartner && room.dmPartner.displayName) || 'Direct Message') : room.name;
    if (!isDm && room.kind === 'private' && !room.joined) {
      const lock = document.createElement('span');
      lock.className = 'badge warn';
      lock.textContent = 'PRIVATE';
      name.appendChild(lock);
    }
    const preview = document.createElement('div');
    preview.className = 'side-item-preview';
    if (!room.joined) preview.textContent = 'Click to join';
    else if (room.lastMessage) {
      const m = room.lastMessage;
      const prefix = isDm || m.userId === (state.user && state.user.id) ? '' : `${m.displayName}: `;
      preview.textContent = prefix + m.content;
    } else preview.textContent = isDm ? 'Start the conversation' : 'No messages yet';
    main.append(name, preview);
    const meta = document.createElement('div');
    meta.className = 'side-item-meta';
    if (room.unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = room.unread > 99 ? '99+' : String(room.unread);
      meta.appendChild(badge);
    }
    btn.append(icon, main, meta);
    btn.addEventListener('click', () => {
      closeMobileSidebar();
      openRoom(room.id);
    });
    return btn;
  }

  function renderRoomList() {
    const roomsEl = $('roomsList');
    const dmsEl = $('dmsList');
    roomsEl.innerHTML = '';
    dmsEl.innerHTML = '';
    const rooms = state.rooms.filter((r) => r.kind !== 'dm' && (r.kind === 'public' || r.joined));
    const dms = state.rooms.filter((r) => r.kind === 'dm');
    for (const room of rooms) roomsEl.appendChild(makeSideItem(room, false));
    for (const room of dms) dmsEl.appendChild(makeSideItem(room, true));
    if (!rooms.length) roomsEl.innerHTML = '<div class="side-empty">No rooms yet.</div>';
    if (!dms.length) dmsEl.innerHTML = '<div class="side-empty">No direct messages yet.</div>';
    updateTitle();
  }

  async function refreshRooms() {
    try {
      const data = await api('/api/rooms');
      state.rooms = data.rooms || [];
      renderRoomList();
      const active = getRoom(state.activeRoomId);
      if (state.activeRoomId && !active) {
        state.activeRoomId = null;
        renderEmptyRoom();
      } else if (active) {
        renderRoomHeader(active);
      }
    } catch (err) {
      if (err.status === 401) handleUnauthorized(err.message);
    }
  }

  function scheduleRoomsRefresh() {
    if (state.roomsRefreshTimer) return;
    state.roomsRefreshTimer = setTimeout(() => {
      state.roomsRefreshTimer = null;
      refreshRooms();
    }, 140);
  }

  // ---------------------------------------------------------------------------
  // WebSocket connection
  // ---------------------------------------------------------------------------
  async function connectWS() {
    if (!state.token) return;
    clearTimeout(state.reconnectTimer);
    setConn('connecting');
    let ticket;
    try {
      const data = await api('/api/auth/ws-ticket', { method: 'POST' });
      ticket = data.ticket;
    } catch (err) {
      if (err.status === 401) return handleUnauthorized(err.message);
      scheduleReconnect();
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try {
      ws = new WebSocket(`${proto}//${location.host}/api/ws?ticket=${encodeURIComponent(ticket)}`);
    } catch (err) {
      scheduleReconnect();
      return;
    }
    state.ws = ws;
    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.wsConnected = true;
      state.wsRetry = 0;
      setConn('online');
      if (state.reconnectedOnce) {
        state.reconnectedOnce = false;
        syncAfterReconnect();
      }
    };
    ws.onmessage = (ev) => {
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }
      if (state.ws === ws) handleWsEvent(data);
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      if (state.ws !== ws) return;
      state.ws = null;
      state.wsConnected = false;
      setConn('offline');
      if (ev.code === 4001 || ev.code === 4002) {
        if (state.token) handleUnauthorized('Your session ended. Please sign in again.');
        return;
      }
      if (state.token) {
        state.reconnectedOnce = true;
        scheduleReconnect();
      }
    };
  }

  function scheduleReconnect() {
    if (!state.token || state.reconnectTimer) return;
    const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(4, state.wsRetry)));
    state.wsRetry += 1;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connectWS();
    }, delay);
  }

  function handleUnauthorized(message) {
    try { if (state.ws) state.ws.close(); } catch {}
    state.ws = null;
    state.wsConnected = false;
    state.token = '';
    state.user = null;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ROOM_KEY);
    $('authError').textContent = message || 'Your session expired. Please sign in again.';
    $('authError').classList.remove('hidden');
    showAuth();
  }

  async function syncAfterReconnect() {
    try {
      const data = await api('/api/bootstrap');
      if (state.user && data.user && state.user.id === data.user.id) {
        state.user = { ...state.user, ...data.user };
      }
      state.rooms = data.rooms || [];
      state.online = new Set(data.online || []);
      state.settings = data.settings || state.settings;
      state.announcements = data.announcements || [];
      renderUserCard();
      renderRoomList();
      applySettingsUI();
      renderAnnouncementBanner();
      const active = getRoom(state.activeRoomId);
      if (active) {
        renderRoomHeader(active);
        await loadMembers(active.id);
        await loadMessages(active.id, { force: true });
        if (state.sidePanel) renderSidePanel(state.sidePanel);
      }
    } catch (err) {
      if (err.status === 401) handleUnauthorized(err.message);
    }
  }

  function wsSend(payload, silent = false) {
    if (!state.ws || state.ws.readyState !== 1) {
      if (!silent) toast('Not connected to the server. Reconnecting…', 'warn', 2500);
      return false;
    }
    try {
      state.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      if (!silent) toast('Could not send. Reconnecting…', 'warn', 2500);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // WebSocket events
  // ---------------------------------------------------------------------------
  function handleWsEvent(data) {
    if (!data || typeof data.type !== 'string') return;
    switch (data.type) {
      case 'hello': {
        if (data.user && state.user && data.user.id === state.user.id) {
          state.user = { ...state.user, ...data.user };
        }
        state.online = new Set(data.online || []);
        if (data.settings && Object.keys(data.settings).length) state.settings = data.settings;
        state.announcements = data.announcements || [];
        renderUserCard();
        renderRoomList();
        renderAnnouncementBanner();
        applySettingsUI();
        break;
      }
      case 'presence':
        state.online = new Set(data.online || []);
        for (const list of state.members.values()) {
          for (const m of list) m.online = state.online.has(m.id);
        }
        renderRoomList();
        renderRoomHeader(getRoom(state.activeRoomId));
        if (state.sidePanel === 'members') renderSidePanel('members');
        break;
      case 'message:new':
        onMessageNew(data);
        break;
      case 'message:update':
        onMessageUpdate(data);
        break;
      case 'typing':
        onTypingEvent(data);
        break;
      case 'rooms:changed':
        scheduleRoomsRefresh();
        break;
      case 'room:deleted':
        onRoomDeleted(data.roomId);
        break;
      case 'user:update':
        onUserUpdate(data.user);
        break;
      case 'announcements':
        state.announcements = data.announcements || [];
        renderAnnouncementBanner();
        break;
      case 'settings':
        state.settings = data.settings || state.settings;
        applySettingsUI();
        renderRoomHeader(getRoom(state.activeRoomId));
        break;
      case 'broadcast':
        toast(`📣 ${data.from || 'Admin'}: ${data.text}`, data.level || 'info', 9000, 'broadcast');
        break;
      case 'moderation':
        if (state.user) state.user.mutedUntil = data.mutedUntil || 0;
        if (data.message) toast(data.message, 'warn', 5000);
        syncComposerUI();
        break;
      case 'force-logout':
        handleUnauthorized(data.message || 'You were signed out.');
        break;
      case 'toast':
        toast(data.text || '', data.level || 'info', 4000);
        break;
      case 'error':
        handleWsError(data);
        break;
      case 'pong':
      case 'admin:event':
        break;
      default:
        break;
    }
  }

  function handleWsError(data) {
    if (data.tempId && state.pendingMessages.has(data.tempId)) {
      const pending = state.pendingMessages.get(data.tempId);
      state.pendingMessages.delete(data.tempId);
      const list = state.messages.get(pending.roomId) || [];
      const idx = list.findIndex((m) => m.id === 'temp-' + data.tempId);
      if (idx >= 0) list.splice(idx, 1);
      if (pending.roomId === state.activeRoomId) {
        renderMessages({ scrollToBottom: false });
        if (!$('messageInput').value && pending.content) {
          $('messageInput').value = pending.content;
          autoResizeInput();
        }
        if (pending.attachment && !state.pendingAttachment) state.pendingAttachment = pending.attachment;
        if (pending.poll && !state.pendingPoll) state.pendingPoll = pending.poll;
        if (pending.replyTo && !state.replyTo) state.replyTo = pending.replyTo;
        syncComposerUI();
      }
    }
    if (data.code === 'slow_mode') {
      const match = /wait (\d+)s/.exec(data.message || '');
      if (match) setSlowUntil(Number(match[1]));
    }
    if (data.code === 'banned' || data.code === 'unauthorized') {
      handleUnauthorized(data.message);
      return;
    }
    toast(data.message || 'Something went wrong.', 'error', 4500);
  }

  function roomPreviewContent(msg) {
    if (msg.deleted) return 'Message deleted';
    if (msg.kind === 'poll') return 'Poll: ' + (msg.content || (msg.poll && msg.poll.question) || '');
    if (msg.kind === 'file' && !msg.content) return '📎 Attachment';
    return String(msg.content || '');
  }

  function updateRoomPreview(room, msg) {
    if (!room || !msg) return;
    room.lastMessage = {
      id: msg.id,
      userId: msg.userId,
      username: msg.username,
      displayName: msg.displayName,
      content: roomPreviewContent(msg).slice(0, 90),
      createdAt: msg.createdAt,
      deleted: !!msg.deleted,
    };
  }

  function onMessageNew(data) {
    const msg = normalizeMessage(data.message);
    if (!msg) return;
    const roomId = msg.roomId;
    if (!getRoom(roomId)) scheduleRoomsRefresh();
    let list = state.messages.get(roomId);
    if (!list) {
      list = [];
      state.messages.set(roomId, list);
    }
    if (data.tempId) {
      const idx = list.findIndex((m) => m.id === 'temp-' + data.tempId);
      state.pendingMessages.delete(data.tempId);
      if (idx >= 0) list[idx] = msg;
      else if (!list.some((m) => m.id === msg.id)) list.push(msg);
    } else if (!list.some((m) => m.id === msg.id)) {
      list.push(msg);
    }
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
    const room = getRoom(roomId);
    const isActive = roomId === state.activeRoomId;
    if (isActive) {
      const nearBottom = isNearBottom();
      renderMessages({ scrollToBottom: nearBottom || msg.userId === state.user.id });
      if (msg.userId !== state.user.id && !nearBottom) {
        $('jumpBottomBtn').classList.remove('hidden');
      }
      if (nearBottom || msg.userId === state.user.id) markRead();
    } else if (room && msg.userId !== state.user.id) {
      room.unread = (room.unread || 0) + 1;
    }
    updateRoomPreview(room, msg);
    if (msg.userId !== state.user.id) {
      const unameEsc = state.user.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const mentionRe = new RegExp('(^|[\\s(])@' + unameEsc + '\\b', 'i');
      if (mentionRe.test(msg.content || '')) {
        toast(`${msg.displayName} mentioned you`, 'info', 5000);
      }
    }
    renderRoomList();
    updateTitle();
  }

  function onMessageUpdate(data) {
    const msg = normalizeMessage(data.message);
    if (!msg) return;
    const list = state.messages.get(msg.roomId);
    if (!list) return;
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx >= 0) list[idx] = msg;
    else list.push(msg);
    const room = getRoom(msg.roomId);
    if (room) {
      const maxId = list.reduce((max, m) => (typeof m.id === 'number' && m.id > max ? m.id : max), 0);
      if (msg.id === maxId) updateRoomPreview(room, msg);
    }
    if (msg.roomId === state.activeRoomId) {
      const nearBottom = isNearBottom();
      renderMessages({ scrollToBottom: nearBottom });
      if (state.sidePanel === 'pins') renderSidePanel('pins');
    }
    renderRoomList();
  }

  function onTypingEvent(data) {
    const roomId = Number(data.roomId);
    if (!roomId || !state.user || Number(data.userId) === state.user.id) return;
    let map = state.typingByRoom.get(roomId);
    if (!map) {
      map = new Map();
      state.typingByRoom.set(roomId, map);
    }
    if (data.active) map.set(Number(data.userId), { username: data.username || 'Someone', expires: Date.now() + 3500 });
    else map.delete(Number(data.userId));
    if (roomId === state.activeRoomId) renderTypingIndicator();
  }

  function startTypingLoop() {
    setInterval(renderTypingIndicator, 1000);
  }

  function renderTypingIndicator() {
    const el = $('typingIndicator');
    if (!state.activeRoomId || !state.user) {
      el.textContent = '';
      return;
    }
    const map = state.typingByRoom.get(state.activeRoomId);
    if (!map || !map.size) {
      el.textContent = '';
      return;
    }
    const now = Date.now();
    const names = [];
    for (const [uid, entry] of map) {
      if (entry.expires <= now || uid === state.user.id) {
        map.delete(uid);
      } else {
        names.push(entry.username);
      }
    }
    el.textContent = names.length ? `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} typing…` : '';
  }

  function onRoomDeleted(roomId) {
    const id = Number(roomId);
    state.messages.delete(id);
    state.members.delete(id);
    state.pins.delete(id);
    state.typingByRoom.delete(id);
    if (state.activeRoomId === id) {
      state.activeRoomId = null;
      localStorage.removeItem(ROOM_KEY);
      renderEmptyRoom();
      toast('This room was deleted by an administrator.', 'warn', 5000);
    }
    scheduleRoomsRefresh();
  }

  function onUserUpdate(user) {
    if (!user) return;
    if (state.user && user.id === state.user.id) {
      state.user = { ...state.user, ...user };
      renderUserCard();
    }
    for (const list of state.members.values()) {
      for (const m of list) {
        if (m.id === user.id) Object.assign(m, { ...user, online: m.online });
      }
    }
    for (const room of state.rooms) {
      if (room.dmPartner && room.dmPartner.id === user.id) Object.assign(room.dmPartner, user);
    }
    for (const list of state.messages.values()) {
      for (const m of list) {
        if (m.userId === user.id) {
          m.displayName = user.displayName;
          m.avatar = user.avatar;
          m.color = user.color;
          m.userRole = user.role;
        }
      }
    }
    renderRoomList();
    if (state.activeRoomId) renderMessages({ scrollToBottom: false });
    if (state.sidePanel) renderSidePanel(state.sidePanel);
  }

  // ---------------------------------------------------------------------------
  // Rooms + messages loading
  // ---------------------------------------------------------------------------
  function createEl(tag, className = '', text = null) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== null) el.textContent = text;
    return el;
  }

  function closeMobileSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.remove('show');
  }

  function openMobileSidebar() {
    $('sidebar').classList.add('open');
    $('sidebarBackdrop').classList.add('show');
  }

  function renderEmptyRoom() {
    $('roomAvatar').textContent = '#';
    $('roomAvatar').style.borderColor = '';
    $('roomAvatar').style.background = '';
    $('roomTitle').textContent = 'Select a room';
    $('roomTopic').textContent = 'Pick a room or start a direct message.';
    $('roomLockedBadge').classList.add('hidden');
    $('roomSlowBadge').classList.add('hidden');
    $('roomIntro').classList.add('hidden');
    $('messagesList').innerHTML = '';
    $('typingIndicator').textContent = '';
    $('pinnedBar').classList.add('hidden');
    $('jumpBottomBtn').classList.add('hidden');
    state.activeRoomId = null;
    closeSidePanel();
    syncComposerUI();
    renderRoomList();
  }

  function renderRoomHeader(room) {
    if (!room) {
      $('roomAvatar').textContent = '#';
      $('roomTitle').textContent = 'Select a room';
      $('roomTopic').textContent = 'Pick a room or start a direct message.';
      $('roomLockedBadge').classList.add('hidden');
      $('roomSlowBadge').classList.add('hidden');
      return;
    }
    const av = $('roomAvatar');
    if (room.kind === 'dm') {
      const p = room.dmPartner;
      av.textContent = (p && p.avatar) || '💬';
      av.style.borderColor = (p && p.color) || '';
      av.style.background = ((p && p.color) || '#7c5cff') + '22';
      $('roomTitle').textContent = (p && p.displayName) || 'Direct Message';
      const statusText = p ? `${state.online.has(p.id) ? 'online' : 'offline'}${p.status ? ' · ' + p.status : ''}` : '';
      $('roomTopic').textContent = p ? `@${p.username}${statusText ? ' · ' + statusText : ''}` : 'Direct message';
    } else {
      av.textContent = room.kind === 'private' ? '🔒' : '#';
      av.style.borderColor = '';
      av.style.background = '';
      $('roomTitle').textContent = room.name;
      $('roomTopic').textContent = room.topic || room.description || `${room.memberCount} member${room.memberCount === 1 ? '' : 's'}`;
    }
    $('roomLockedBadge').classList.toggle('hidden', !room.locked);
    const slow = $('roomSlowBadge');
    slow.classList.toggle('hidden', !(room.slowMode > 0));
    if (room.slowMode > 0) slow.textContent = `SLOW ${room.slowMode}s`;
  }

  function renderRoomIntro(room) {
    const intro = $('roomIntro');
    if (!room) {
      intro.classList.add('hidden');
      return;
    }
    intro.classList.remove('hidden');
    let html = '';
    if (room.kind === 'dm') {
      const p = room.dmPartner;
      html += `<h2>Direct messages with ${esc((p && p.displayName) || 'user')}</h2>`;
      if (p && p.bio) html += `<p>${esc(p.bio)}</p>`;
      html += `<p class="muted">Messages here are private between you and @${esc((p && p.username) || 'user')}.</p>`;
    } else {
      html += `<h2>${room.kind === 'private' ? '🔒' : '#'} ${esc(room.name)}</h2>`;
      if (room.topic) html += `<p>${esc(room.topic)}</p>`;
      if (room.description) html += `<p>${esc(room.description)}</p>`;
      html += `<p class="muted">${room.memberCount} member${room.memberCount === 1 ? '' : 's'}${room.slowMode ? ` · slow mode ${room.slowMode}s` : ''}${room.locked ? ' · locked' : ''}${room.passwordRequired ? ' · password protected' : ''}</p>`;
      if (room.slug === 'general' && state.settings && state.settings.welcomeMessage) {
        html += `<p class="muted">${esc(state.settings.welcomeMessage)}</p>`;
      }
    }
    intro.innerHTML = html;
  }

  async function joinRoomFlow(room) {
    try {
      await api(`/api/rooms/${room.id}/join`, { method: 'POST', body: {} });
      return true;
    } catch (err) {
      if (err.code === 'password_required' || err.code === 'invalid_password') {
        const pwd = await promptDialog({
          title: `Join ${room.name}`,
          label: 'This room requires a password',
          inputType: 'password',
          confirmLabel: 'Join room',
        });
        if (pwd === null) return false;
        try {
          await api(`/api/rooms/${room.id}/join`, { method: 'POST', body: { password: pwd } });
          return true;
        } catch (err2) {
          toast(err2.message || 'Could not join room.', 'error');
          return false;
        }
      }
      toast(err.message || 'Could not join room.', 'error');
      return false;
    }
  }

  async function openRoom(roomId) {
    const id = Number(roomId);
    if (state.activeRoomId && state.activeRoomId !== id) sendTyping(false);
    let room = getRoom(id);
    if (!room) {
      await refreshRooms();
      room = getRoom(id);
    }
    if (!room) {
      toast('Room not found.', 'error');
      return;
    }
    if (!room.joined) {
      const ok = await joinRoomFlow(room);
      if (!ok) return;
      await refreshRooms();
      room = getRoom(id);
      if (!room) return;
    }
    state.activeRoomId = id;
    localStorage.setItem(ROOM_KEY, String(id));
    state.replyTo = null;
    state.editing = null;
    state.pendingAttachment = null;
    state.pendingPoll = null;
    state.slowUntil = 0;
    $('messageInput').value = '';
    autoResizeInput();
    $('emojiPicker').classList.add('hidden');
    state.emojiOpen = false;
    closeMobileSidebar();
    closeSidePanel();
    renderRoomList();
    renderRoomHeader(room);
    renderRoomIntro(room);
    renderTypingIndicator();
    syncComposerUI();
    loadMembers(id);
    await loadMessages(id, { force: true });
    if (state.activeRoomId === id) {
      renderRoomHeader(getRoom(id));
      renderRoomIntro(getRoom(id));
      markRead();
    }
  }

  async function loadMembers(roomId) {
    const id = Number(roomId);
    try {
      const data = await api(`/api/rooms/${id}/members`);
      state.members.set(id, data.members || []);
      const room = getRoom(id);
      if (room && Array.isArray(data.members)) room.memberCount = data.members.length;
      if (state.activeRoomId === id && state.sidePanel === 'members') renderSidePanel('members');
    } catch (err) {
      if (err.status === 401) handleUnauthorized(err.message);
    }
  }

  function isNearBottom() {
    const sc = $('messagesScroller');
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
  }

  function scrollToBottom() {
    const sc = $('messagesScroller');
    sc.scrollTop = sc.scrollHeight;
    $('jumpBottomBtn').classList.add('hidden');
  }

  async function loadMessages(roomId, { before = null, force = false } = {}) {
    const id = Number(roomId);
    try {
      const qs = new URLSearchParams({ limit: '50' });
      if (before) qs.set('before', String(before));
      const data = await api(`/api/rooms/${id}/messages?${qs.toString()}`);
      const incoming = (data.messages || []).map(normalizeMessage);
      let list = before ? [...incoming, ...(state.messages.get(id) || [])] : incoming;
      if (state.activeRoomId === id && !before) {
        const pendingMsgs = (state.messages.get(id) || []).filter((m) => typeof m.id === 'string' && m.id.startsWith('temp-'));
        for (const pm of pendingMsgs) {
          if (!list.some((x) => x.id === pm.id)) list.push(pm);
        }
        list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
      }
      const seen = new Set();
      list = list.filter((m) => {
        if (seen.has(m.id)) return false;
        seen.add(m.id);
        return true;
      });
      state.messages.set(id, list);
      state.hasMore.set(id, !!data.hasMore);
      if (data.room) {
        const room = getRoom(id);
        if (room) {
          const unread = room.unread;
          Object.assign(room, data.room);
          room.unread = data.room.unread !== undefined ? data.room.unread : unread;
        }
      }
      if (state.activeRoomId === id) {
        const sc = $('messagesScroller');
        if (before) {
          const oldHeight = sc.scrollHeight;
          const oldTop = sc.scrollTop;
          renderMessages({ scrollToBottom: false });
          sc.scrollTop = sc.scrollHeight - oldHeight + oldTop;
        } else {
          renderMessages({ scrollToBottom: true });
          markRead();
        }
      }
    } catch (err) {
      if (err.status === 401) handleUnauthorized(err.message);
      else if (err.code === 'not_member' || err.status === 403 || err.status === 404) scheduleRoomsRefresh();
      else toast(err.message || 'Could not load messages.', 'error');
    }
  }

  async function loadOlderMessages() {
    const id = state.activeRoomId;
    if (!id || !state.hasMore.get(id)) return;
    const list = state.messages.get(id) || [];
    const firstNumeric = list.find((m) => typeof m.id === 'number');
    if (!firstNumeric) return;
    await loadMessages(id, { before: firstNumeric.id });
  }

  function markRead() {
    const id = state.activeRoomId;
    if (!id || !state.user) return;
    const room = getRoom(id);
    const list = state.messages.get(id) || [];
    const last = [...list].reverse().find((m) => typeof m.id === 'number');
    if (room && room.unread) {
      room.unread = 0;
      renderRoomList();
    }
    if (last) {
      const prev = state.lastReadSent.get(id) || 0;
      if (last.id > prev) {
        state.lastReadSent.set(id, last.id);
        wsSend({ type: 'read', roomId: id, messageId: last.id }, true);
      }
    }
  }

  function setSlowUntil(seconds) {
    state.slowUntil = Date.now() + Math.max(0, Number(seconds) || 0) * 1000;
    syncComposerUI();
  }

  function startSlowLoop() {
    setInterval(() => {
      if (state.slowUntil > 0) {
        if (Date.now() >= state.slowUntil) {
          state.slowUntil = 0;
          syncComposerUI();
        } else {
          updateComposerHint();
        }
      }
    }, 500);
  }

  function renderMessages({ scrollToBottom: shouldScroll = false } = {}) {
    const listEl = $('messagesList');
    const roomId = state.activeRoomId;
    const room = getRoom(roomId);
    listEl.innerHTML = '';
    if (!roomId || !room) return;
    const list = state.messages.get(roomId) || [];
    if (state.hasMore.get(roomId)) {
      const wrap = createEl('div', 'load-more-wrap');
      const btn = createEl('button', 'btn ghost small', 'Load older messages');
      btn.type = 'button';
      btn.addEventListener('click', loadOlderMessages);
      wrap.appendChild(btn);
      listEl.appendChild(wrap);
    }
    if (!list.length) {
      const empty = createEl('div', 'msg system');
      empty.appendChild(createEl('div', 'system-text', 'No messages yet. Say hi! 👋'));
      listEl.appendChild(empty);
    }
    let lastDay = '';
    for (const msg of list) {
      const day = dayKey(msg.createdAt || Date.now());
      if (day !== lastDay) {
        listEl.appendChild(createEl('div', 'msg-date-divider', fmtDay(msg.createdAt || Date.now())));
        lastDay = day;
      }
      listEl.appendChild(buildMessageEl(msg, roomId));
    }
    updatePinnedBar();
    if (shouldScroll) {
      requestAnimationFrame(() => {
        const sc = $('messagesScroller');
        sc.scrollTop = sc.scrollHeight;
        $('jumpBottomBtn').classList.add('hidden');
      });
    }
  }

  function updatePinnedBar() {
    const bar = $('pinnedBar');
    const room = getRoom(state.activeRoomId);
    if (!room || !room.pinnedCount) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    const list = state.messages.get(state.activeRoomId) || [];
    const pinned = [...list].reverse().find((m) => m.pinned && !m.deleted);
    bar.classList.remove('hidden');
    if (pinned) {
      bar.innerHTML = `<span>📌</span><span class="pinned-preview"><strong>${esc(pinned.displayName)}:</strong> ${esc(roomPreviewContent(pinned))}</span><span class="muted">Click to view pins</span>`;
      bar.onclick = () => toggleSidePanel('pins');
    } else {
      bar.innerHTML = `<span>📌</span><span class="pinned-preview">${room.pinnedCount} pinned message${room.pinnedCount === 1 ? '' : 's'}</span><span class="muted">Click to view pins</span>`;
      bar.onclick = () => toggleSidePanel('pins');
    }
  }

  // ---------------------------------------------------------------------------
  // Message rendering
  // ---------------------------------------------------------------------------
  async function fetchAttachmentUrl(id) {
    const key = Number(id);
    if (state.attachmentUrls.has(key)) return state.attachmentUrls.get(key);
    const res = await fetch(`/api/attachments/${key}`, {
      headers: { authorization: 'Bearer ' + state.token },
    });
    if (!res.ok) throw new Error('Attachment request failed');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    state.attachmentUrls.set(key, url);
    return url;
  }

  function openLightbox(url, name) {
    showModal({
      title: name || 'Image',
      wide: true,
      html: `<img class="lightbox-image" src="${esc(url)}" alt="${esc(name || 'image')}">`,
    });
  }

  async function downloadAttachment(id, name) {
    try {
      const url = await fetchAttachmentUrl(id);
      const a = document.createElement('a');
      a.href = url;
      a.download = name || 'attachment';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      toast('Could not download attachment.', 'error');
    }
  }

  function buildAttachmentEl(msg) {
    const att = msg.attachment;
    if (!att) return null;
    const wrap = createEl('div', 'msg-attachment');
    const mime = String(att.mime || '').toLowerCase();
    const localUrl = msg._localAttachmentUrl || null;
    if (SAFE_IMAGE_MIMES.has(mime)) {
      const img = document.createElement('img');
      img.className = 'attachment-image';
      img.alt = att.name || 'image';
      img.dataset.attId = String(att.id);
      img.dataset.name = att.name || 'image';
      if (localUrl) {
        img.src = localUrl;
        img.addEventListener('click', () => openLightbox(localUrl, att.name));
      } else {
        fetchAttachmentUrl(att.id).then((url) => {
          if (!img.isConnected) return;
          img.src = url;
          img.addEventListener('click', () => openLightbox(url, att.name));
        }).catch(() => {
          if (img.isConnected) {
            const err = createEl('div', 'attachment-loading', 'Could not load image.');
            img.replaceWith(err);
          }
        });
      }
      wrap.appendChild(img);
      return wrap;
    }
    if (localUrl) {
      const file = createEl('a', 'attachment-file');
      file.href = localUrl;
      file.download = att.name || 'attachment';
      file.innerHTML = `<span>📄</span><span class="attachment-file-meta"><div class="attachment-file-name">${esc(att.name)}</div><div class="attachment-file-size">${fmtBytes(att.size)}</div></span>`;
      wrap.appendChild(file);
      return wrap;
    }
    const file = createEl('a', 'attachment-file');
    file.href = '#';
    file.innerHTML = `<span>📄</span><span class="attachment-file-meta"><div class="attachment-file-name">${esc(att.name)}</div><div class="attachment-file-size">${fmtBytes(att.size)} · click to download</div></span>`;
    file.addEventListener('click', (e) => {
      e.preventDefault();
      downloadAttachment(att.id, att.name);
    });
    wrap.appendChild(file);
    return wrap;
  }

  function buildPollEl(msg) {
    const poll = msg.poll;
    const wrap = createEl('div', 'poll');
    const q = createEl('div', 'poll-question', poll.question);
    wrap.appendChild(q);
    const voters = poll.voters || [];
    const total = voters.reduce((sum, list) => sum + list.length, 0);
    const myVotes = poll.myVotes || [];
    poll.options.forEach((option, idx) => {
      const btn = createEl('button', 'poll-option');
      btn.type = 'button';
      if (myVotes.includes(idx)) btn.classList.add('voted');
      const count = voters[idx] ? voters[idx].length : 0;
      const pct = total > 0 ? Math.round((count / total) * 100) : 0;
      const bar = createEl('span', 'poll-bar');
      bar.style.width = pct + '%';
      const label = createEl('span', 'poll-option-label', option);
      const countEl = createEl('span', 'poll-option-count', `${count} · ${pct}%`);
      btn.append(bar, label, countEl);
      btn.addEventListener('click', () => {
        if (typeof msg.id === 'string') return;
        if (poll.closed) {
          toast('This poll is closed.', 'info', 2000);
          return;
        }
        wsSend({ type: 'vote', pollId: poll.id, optionIndex: idx });
      });
      wrap.appendChild(btn);
    });
    const meta = createEl('div', 'poll-meta', `${total} vote${total === 1 ? '' : 's'} · ${poll.multiple ? 'Multiple choice' : 'Single choice'}${poll.closed ? ' · Closed' : ''}`);
    wrap.appendChild(meta);
    return wrap;
  }

  function addMsgAction(actions, icon, title, handler) {
    const btn = createEl('button', 'msg-action-btn', icon);
    btn.type = 'button';
    btn.title = title;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handler();
    });
    actions.appendChild(btn);
  }

  function buildMessageEl(msg, roomId) {
    const isOwn = msg.userId === state.user.id;
    const pending = typeof msg.id === 'string';
    const wrap = createEl('div', 'msg');
    if (isOwn) wrap.classList.add('own');
    if (pending) wrap.classList.add('pending');
    if (msg.deleted) wrap.classList.add('deleted');
    wrap.dataset.id = String(msg.id);
    wrap.dataset.userId = String(msg.userId);

    const avatar = avatarEl({ avatar: msg.avatar, color: msg.color }, 'avatar-sm msg-avatar');
    avatar.addEventListener('click', () => openUserProfileFromMessage(msg));
    wrap.appendChild(avatar);

    const main = createEl('div', 'msg-main');
    const head = createEl('div', 'msg-head');
    const author = createEl('span', 'msg-author', msg.displayName || msg.username || 'User');
    if (msg.color) author.style.color = msg.color;
    head.appendChild(author);
    if (msg.userRole === 'admin') {
      const badge = createEl('span', 'badge admin', 'ADMIN');
      head.appendChild(badge);
    }
    head.appendChild(createEl('span', 'msg-time', fmtTime(msg.createdAt || Date.now())));
    if (msg.editedAt && !msg.deleted) head.appendChild(createEl('span', 'msg-edited', '(edited)'));
    if (msg.pinned && !msg.deleted) head.appendChild(createEl('span', 'msg-edited', '📌 pinned'));
    main.appendChild(head);

    if (msg.replyPreview) {
      const rp = createEl('div', 'msg-reply');
      const who = createEl('strong', '', msg.replyPreview.displayName || msg.replyPreview.username || 'Unknown');
      const preview = createEl('span', '', msg.replyPreview.deleted ? 'Message deleted' : (msg.replyPreview.content || ''));
      rp.append(who, preview);
      rp.addEventListener('click', (e) => {
        e.stopPropagation();
        scrollToMessage(msg.replyPreview.id);
      });
      main.appendChild(rp);
    }

    if (msg.deleted) {
      const body = createEl('div', 'msg-body');
      body.innerHTML = '<em>Message deleted</em>';
      main.appendChild(body);
    } else {
      if (msg.content && msg.kind !== 'poll') {
        const body = createEl('div', 'msg-body');
        body.innerHTML = safeFormatMessage(msg.content, state.user.username);
        main.appendChild(body);
      }
      const attEl = buildAttachmentEl(msg);
      if (attEl) main.appendChild(attEl);
      if (msg.poll) main.appendChild(buildPollEl(msg));
      if ((msg.reactions || []).length) {
        const reacts = createEl('div', 'msg-reactions');
        for (const r of msg.reactions) {
          const btn = createEl('button', 'reaction-btn' + (r.me ? ' me' : ''));
          btn.type = 'button';
          btn.textContent = `${r.emoji} ${r.count}`;
          btn.title = 'Toggle reaction';
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            reactTo(msg, r.emoji);
          });
          reacts.appendChild(btn);
        }
        main.appendChild(reacts);
      }
    }
    wrap.appendChild(main);

    if (!pending) {
      const actions = createEl('div', 'msg-actions');
      if (!msg.deleted) addMsgAction(actions, '↩', 'Reply', () => startReply(msg));
      if (!msg.deleted) {
        for (const emoji of ['👍', '❤️', '😂']) {
          addMsgAction(actions, emoji, `React with ${emoji}`, () => reactTo(msg, emoji));
        }
      }
      if (!msg.deleted && isOwn && msg.kind !== 'poll') addMsgAction(actions, '✏️', 'Edit', () => startEdit(msg));
      if (!msg.deleted && (isOwn || state.user.role === 'admin' || isRoomOwner(roomId))) {
        addMsgAction(actions, '🗑', 'Delete', () => deleteMessage(msg));
      }
      if (!msg.deleted && canPin(roomId)) addMsgAction(actions, '📌', msg.pinned ? 'Unpin' : 'Pin', () => pinMessage(msg));
      if (!msg.deleted && !isOwn) addMsgAction(actions, '🚩', 'Report', () => openReportModal(msg));
      const copyText = msg.kind === 'poll' ? ((msg.poll && msg.poll.question) || msg.content || '') : (msg.content || '');
      if (copyText) addMsgAction(actions, '📋', 'Copy text', () => copyMessage(msg));
      wrap.appendChild(actions);
    }
    return wrap;
  }

  function scrollToMessage(messageId) {
    const id = Number(messageId);
    const el = $('messagesList').querySelector(`[data-id="${id}"]`);
    if (!el) {
      toast('That message is not loaded in this room.', 'info', 2500);
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.style.outline = '2px solid var(--accent)';
    setTimeout(() => { el.style.outline = ''; }, 1400);
  }

  function startReply(msg) {
    if (typeof msg.id === 'string') return;
    state.editing = null;
    state.replyTo = msg;
    syncComposerUI();
    $('messageInput').focus();
  }

  function startEdit(msg) {
    if (typeof msg.id === 'string') return;
    if (msg.kind === 'poll') {
      toast('Poll messages cannot be edited.', 'info', 2500);
      return;
    }
    state.editing = msg.id;
    state.replyTo = null;
    const input = $('messageInput');
    input.value = msg.content || '';
    autoResizeInput();
    syncComposerUI();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    sendTyping(false);
  }

  function reactTo(msg, emoji) {
    if (typeof msg.id === 'string') return;
    wsSend({ type: 'react', messageId: msg.id, emoji });
  }

  async function deleteMessage(msg) {
    if (typeof msg.id === 'string') return;
    const ok = await confirmDialog('Delete message', 'This will remove the message for everyone in the room.', 'Delete', true);
    if (!ok) return;
    if (state.editing === msg.id) {
      state.editing = null;
      $('messageInput').value = '';
      autoResizeInput();
      syncComposerUI();
    }
    wsSend({ type: 'delete', messageId: msg.id });
  }

  function pinMessage(msg) {
    if (typeof msg.id === 'string') return;
    wsSend({ type: 'pin', messageId: msg.id });
  }

  function copyMessage(msg) {
    const text = msg.kind === 'poll' ? ((msg.poll && msg.poll.question) || msg.content || '') : (msg.content || '');
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('Copied to clipboard.', 'success', 1800)).catch(() => toast('Could not copy.', 'error'));
    }
  }

  function openReportModal(msg) {
    showModal({
      title: 'Report message',
      html: `
        <p class="modal-note">Report this message to the moderators. Include what rule it breaks.</p>
        <label class="field">
          <span>Reason</span>
          <textarea id="reportReason" maxlength="500" placeholder="Spam, harassment, inappropriate content…"></textarea>
        </label>
        <div id="reportError" class="form-error hidden"></div>`,
      footer: `<button type="button" class="btn ghost" data-modal-close>Cancel</button>
               <button type="button" class="btn danger" id="reportSubmit">Submit report</button>`,
      onMount: (card) => {
        card.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
        card.querySelector('#reportSubmit').addEventListener('click', () => {
          const reason = card.querySelector('#reportReason').value.trim();
          if (!reason) {
            const err = card.querySelector('#reportError');
            err.textContent = 'Please provide a reason.';
            err.classList.remove('hidden');
            return;
          }
          if (wsSend({ type: 'report', messageId: msg.id, reason })) {
            closeModal();
          }
        });
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Composer: state, sending, typing, attachments, polls
  // ---------------------------------------------------------------------------
  function autoResizeInput() {
    const input = $('messageInput');
    input.style.height = 'auto';
    input.style.height = Math.min(180, Math.max(24, input.scrollHeight)) + 'px';
  }

  function isMuted() {
    return !!(state.user && state.user.mutedUntil && state.user.mutedUntil > Date.now());
  }

  function isRoomLockedForMe(room) {
    if (!room || !room.locked || !state.user) return false;
    return state.user.role !== 'admin' && !isRoomOwner(room.id);
  }

  function updateComposerHint() {
    const hint = $('composerHint');
    if (!state.user || !state.activeRoomId) {
      hint.textContent = '';
      return;
    }
    const room = getRoom(state.activeRoomId);
    if (state.editing) {
      hint.textContent = 'Editing message · Enter to save · Esc to cancel';
    } else if (isMuted()) {
      hint.textContent = `You are muted until ${fmtDateTime(state.user.mutedUntil)}.`;
    } else if (isRoomLockedForMe(room)) {
      hint.textContent = 'This room is locked. Only admins and the room owner can send messages.';
    } else if (state.slowUntil > Date.now()) {
      const secs = Math.max(1, Math.ceil((state.slowUntil - Date.now()) / 1000));
      hint.textContent = `Slow mode: you can send again in ${secs}s.`;
    } else if (!state.wsConnected) {
      hint.textContent = 'Connecting to chat…';
    } else {
      hint.textContent = 'Enter to send · Shift+Enter for a new line · Markdown supported';
    }
  }

  function syncComposerUI() {
    const input = $('messageInput');
    const sendBtn = $('sendBtn');
    const room = getRoom(state.activeRoomId);
    const disabled = !state.user || !state.activeRoomId || !room || !room.joined;
    input.disabled = disabled;
    if (disabled) {
      input.placeholder = 'Pick a room to start chatting';
      sendBtn.disabled = true;
      $('composerContext').classList.add('hidden');
      $('composerChips').innerHTML = '';
      updateComposerHint();
      return;
    }
    if (state.editing) input.placeholder = 'Edit your message…';
    else if (room.kind === 'dm') input.placeholder = `Message @${(room.dmPartner && room.dmPartner.username) || 'user'}`;
    else input.placeholder = `Message #${room.name}`;

    const ctx = $('composerContext');
    if (state.editing) {
      const editingMsg = (state.messages.get(state.activeRoomId) || []).find((m) => m.id === state.editing);
      ctx.classList.remove('hidden');
      ctx.innerHTML = `<span>✏️</span><span class="context-text">Editing message${editingMsg ? ': ' + esc(roomPreviewContent(editingMsg).slice(0, 80)) : ''}</span><button type="button" class="mini-btn" id="cancelComposeBtn">Cancel</button>`;
      ctx.querySelector('#cancelComposeBtn').addEventListener('click', cancelCompose);
    } else if (state.replyTo) {
      ctx.classList.remove('hidden');
      ctx.innerHTML = `<span>↩</span><span class="context-text">Replying to <strong>${esc(state.replyTo.displayName || state.replyTo.username)}</strong>: ${esc(roomPreviewContent(state.replyTo).slice(0, 80))}</span><button type="button" class="mini-btn" id="cancelComposeBtn">Cancel</button>`;
      ctx.querySelector('#cancelComposeBtn').addEventListener('click', cancelCompose);
    } else {
      ctx.classList.add('hidden');
      ctx.innerHTML = '';
    }

    const chips = $('composerChips');
    chips.innerHTML = '';
    if (state.pendingAttachment) {
      const chip = createEl('span', 'chip');
      chip.innerHTML = `<span>📎 ${esc(state.pendingAttachment.name)} (${fmtBytes(state.pendingAttachment.size)})</span><button type="button" title="Remove attachment">✕</button>`;
      chip.querySelector('button').addEventListener('click', () => {
        state.pendingAttachment = null;
        $('fileInput').value = '';
        syncComposerUI();
      });
      chips.appendChild(chip);
    }
    if (state.pendingPoll) {
      const chip = createEl('span', 'chip');
      chip.innerHTML = `<span>📊 Poll: ${esc(state.pendingPoll.question)}</span><button type="button" title="Remove poll">✕</button>`;
      chip.querySelector('button').addEventListener('click', () => {
        state.pendingPoll = null;
        syncComposerUI();
      });
      chips.appendChild(chip);
    }

    const blocked = isMuted() || isRoomLockedForMe(room) || state.slowUntil > Date.now();
    sendBtn.disabled = blocked;
    sendBtn.textContent = state.editing ? 'Save' : 'Send';
    updateComposerHint();
  }

  function cancelCompose() {
    state.editing = null;
    state.replyTo = null;
    $('messageInput').value = '';
    autoResizeInput();
    syncComposerUI();
  }

  function sendTyping(active, force = false) {
    const roomId = state.activeRoomId;
    if (!roomId || !state.user || !state.wsConnected) return;
    const throttle = state.typingThrottle;
    const now = Date.now();
    if (active) {
      if (!force && throttle.roomId === roomId && now - throttle.lastSent < 1500) return;
      throttle.roomId = roomId;
      throttle.lastSent = now;
      wsSend({ type: 'typing', roomId, active: true }, true);
    } else {
      clearTimeout(throttle.stopTimer);
      throttle.stopTimer = null;
      if (throttle.roomId === roomId && throttle.lastSent > 0) {
        throttle.lastSent = 0;
        wsSend({ type: 'typing', roomId, active: false }, true);
      }
    }
  }

  function scheduleTypingStop() {
    clearTimeout(state.typingThrottle.stopTimer);
    state.typingThrottle.stopTimer = setTimeout(() => {
      state.typingThrottle.stopTimer = null;
      sendTyping(false);
    }, 2600);
  }

  function makeTempId() {
    return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function sendComposerMessage(e) {
    if (e) e.preventDefault();
    if (!state.user || !state.activeRoomId) return;
    const room = getRoom(state.activeRoomId);
    if (!room || !room.joined) return;
    const input = $('messageInput');
    const content = input.value.trim();
    if (isMuted()) {
      toast('You are muted and cannot send messages right now.', 'warn', 3000);
      return;
    }
    if (isRoomLockedForMe(room)) {
      toast('This room is locked.', 'warn', 3000);
      return;
    }
    if (state.slowUntil > Date.now()) {
      const secs = Math.max(1, Math.ceil((state.slowUntil - Date.now()) / 1000));
      toast(`Slow mode: wait ${secs}s before sending again.`, 'warn', 2500);
      return;
    }

    if (state.editing) {
      if (!content) {
        toast('Message cannot be empty.', 'warn', 2500);
        return;
      }
      if (!wsSend({ type: 'edit', messageId: state.editing, content })) return;
      state.editing = null;
      input.value = '';
      autoResizeInput();
      syncComposerUI();
      return;
    }

    if (!content && !state.pendingAttachment && !state.pendingPoll) return;

    const tempId = makeTempId();
    const replyTarget = state.replyTo;
    const attachment = state.pendingAttachment;
    const poll = state.pendingPoll;
    const payload = { type: 'send', roomId: state.activeRoomId, content, tempId };
    if (replyTarget && typeof replyTarget.id === 'number') payload.replyTo = replyTarget.id;
    if (attachment) {
      payload.attachment = { name: attachment.name, mime: attachment.mime, dataUrl: attachment.dataUrl };
    }
    if (poll) {
      payload.poll = { question: poll.question, options: poll.options, multiple: !!poll.multiple };
    }

    const optimistic = {
      id: 'temp-' + tempId,
      roomId: state.activeRoomId,
      userId: state.user.id,
      username: state.user.username,
      displayName: state.user.displayName,
      avatar: state.user.avatar,
      color: state.user.color,
      userRole: state.user.role,
      content,
      kind: poll ? 'poll' : (attachment ? 'file' : 'text'),
      replyTo: replyTarget ? replyTarget.id : null,
      replyPreview: replyTarget ? {
        id: replyTarget.id,
        username: replyTarget.username,
        displayName: replyTarget.displayName,
        content: roomPreviewContent(replyTarget).slice(0, 160),
        deleted: !!replyTarget.deleted,
      } : null,
      createdAt: Date.now(),
      editedAt: 0,
      deleted: false,
      pinned: false,
      reactions: [],
      attachment: attachment ? { id: 'local', name: attachment.name, mime: attachment.mime, size: attachment.size } : null,
      poll: poll ? {
        id: 'local',
        question: poll.question,
        options: poll.options,
        multiple: !!poll.multiple,
        closed: false,
        voters: poll.options.map(() => []),
        votes: poll.options.map(() => 0),
        totalVotes: 0,
        myVotes: [],
      } : null,
      _localAttachmentUrl: attachment && SAFE_IMAGE_MIMES.has(String(attachment.mime).toLowerCase()) ? attachment.dataUrl : null,
    };
    optimistic._localAttachmentUrl = optimistic._localAttachmentUrl || null;

    if (!wsSend(payload)) {
      optimistic.id = 'temp-' + tempId;
      return;
    }

    const list = state.messages.get(state.activeRoomId) || [];
    list.push(normalizeMessage(optimistic));
    state.messages.set(state.activeRoomId, list);
    state.pendingMessages.set(tempId, {
      roomId: state.activeRoomId,
      content,
      attachment,
      poll,
      replyTo: replyTarget,
    });

    input.value = '';
    autoResizeInput();
    state.replyTo = null;
    state.pendingAttachment = null;
    state.pendingPoll = null;
    $('fileInput').value = '';
    syncComposerUI();
    renderMessages({ scrollToBottom: true });
    sendTyping(false);
    markRead();
  }

  function onComposerInput() {
    autoResizeInput();
    syncComposerUI();
    if ($('messageInput').value.trim()) {
      sendTyping(true);
      scheduleTypingStop();
    } else {
      sendTyping(false);
    }
  }

  function onComposerKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendComposerMessage();
    } else if (e.key === 'Escape') {
      if (state.editing || state.replyTo) {
        cancelCompose();
      } else if (state.emojiOpen) {
        closeEmojiPicker();
      }
    }
  }

  const EMOJIS = [
    '😀', '😄', '😂', '🤣', '😊', '😍', '🥰', '😎', '🤔', '🙃', '😅', '😭',
    '😡', '🤯', '🥳', '😴', '🤗', '😇', '😬', '🙄', '😱', '🤩', '😋', '🤤',
    '👍', '👎', '👏', '🙌', '🙏', '💪', '👋', '🤝', '✌️', '🤞', '👌', '🫡',
    '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '💔', '💯', '🔥', '✨', '🎉',
    '🎊', '🎁', '🏆', '🥇', '⚡', '💡', '👀', '💬', '📢', '📌', '✅', '❌',
    '⚠️', '🚀', '🎮', '🎵', '🎬', '📺', '🍕', '🍔', '☕', '🍺', '🌈', '🌙',
    '☀️', '⭐', '💎', '🐱', '🐶', '🦊', '🐸', '🐼', '🤖', '👾', '💻', '📱',
  ];

  function buildEmojiPicker() {
    const picker = $('emojiPicker');
    picker.innerHTML = '<div class="emoji-grid"></div>';
    const grid = picker.querySelector('.emoji-grid');
    for (const emoji of EMOJIS) {
      const btn = createEl('button', 'emoji-btn', emoji);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const input = $('messageInput');
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
        input.focus();
        const pos = start + emoji.length;
        try { input.setSelectionRange(pos, pos); } catch {}
        autoResizeInput();
        onComposerInput();
      });
      grid.appendChild(btn);
    }
  }

  function closeEmojiPicker() {
    state.emojiOpen = false;
    $('emojiPicker').classList.add('hidden');
  }

  function toggleEmojiPicker() {
    state.emojiOpen = !state.emojiOpen;
    $('emojiPicker').classList.toggle('hidden', !state.emojiOpen);
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read file.'));
      reader.readAsDataURL(file);
    });
  }

  async function onFileSelected(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const maxKB = Number((state.settings && state.settings.maxAttachmentKB) || 256);
    if (file.size > maxKB * 1024) {
      toast(`File is too large. Max ${maxKB} KB.`, 'error', 4000);
      $('fileInput').value = '';
      return;
    }
    if (file.size <= 0) {
      toast('File is empty.', 'error');
      $('fileInput').value = '';
      return;
    }
    try {
      const dataUrl = await fileToDataUrl(file);
      const mime = file.type || 'application/octet-stream';
      state.pendingAttachment = {
        name: file.name || 'attachment',
        mime,
        size: file.size,
        dataUrl,
      };
      state.pendingPoll = null;
      syncComposerUI();
      $('messageInput').focus();
    } catch (err) {
      toast(err.message || 'Could not read file.', 'error');
    }
    e.target.value = '';
  }

  function openPollModal() {
    showModal({
      title: 'Create a poll',
      html: `
        <label class="field">
          <span>Question</span>
          <input id="pollQuestion" type="text" maxlength="200" placeholder="What should we play next?">
        </label>
        <div class="field">
          <span>Options (2–10)</span>
          <div id="pollOptions" class="stack" style="gap:6px"></div>
          <div><button type="button" class="mini-btn" id="pollAddOption">+ Add option</button></div>
        </div>
        <label class="checkbox-field">
          <input type="checkbox" id="pollMultiple">
          <span>Allow multiple choices</span>
        </label>
        <div id="pollError" class="form-error hidden"></div>`,
      footer: `<button type="button" class="btn ghost" data-modal-close>Cancel</button>
               <button type="button" class="btn primary" id="pollCreate">Attach poll</button>`,
      onMount: (card) => {
        card.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
        const optionsEl = card.querySelector('#pollOptions');
        const addOption = (value = '') => {
          if (optionsEl.children.length >= 10) return;
          const row = createEl('div', 'option-row');
          const input = createEl('input');
          input.type = 'text';
          input.maxLength = 120;
          input.placeholder = 'Option ' + (optionsEl.children.length + 1);
          input.value = value;
          row.appendChild(input);
          if (optionsEl.children.length >= 2) {
            const rm = createEl('button', 'icon-btn', '✕');
            rm.type = 'button';
            rm.title = 'Remove option';
            rm.addEventListener('click', () => {
              if (optionsEl.children.length > 2) row.remove();
            });
            row.appendChild(rm);
          }
          optionsEl.appendChild(row);
        };
        addOption();
        addOption();
        card.querySelector('#pollAddOption').addEventListener('click', () => {
          if (optionsEl.children.length >= 10) {
            toast('A poll can have at most 10 options.', 'info', 2200);
            return;
          }
          addOption();
        });
        card.querySelector('#pollCreate').addEventListener('click', () => {
          const errEl = card.querySelector('#pollError');
          errEl.classList.add('hidden');
          const question = card.querySelector('#pollQuestion').value.trim();
          const options = [...optionsEl.querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
          if (question.length < 2) {
            errEl.textContent = 'Question must be at least 2 characters.';
            errEl.classList.remove('hidden');
            return;
          }
          if (options.length < 2) {
            errEl.textContent = 'Add at least 2 options.';
            errEl.classList.remove('hidden');
            return;
          }
          if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) {
            errEl.textContent = 'Options must be unique.';
            errEl.classList.remove('hidden');
            return;
          }
          state.pendingPoll = {
            question,
            options,
            multiple: card.querySelector('#pollMultiple').checked,
          };
          state.pendingAttachment = null;
          $('fileInput').value = '';
          closeModal();
          syncComposerUI();
          $('messageInput').focus();
        });
        setTimeout(() => card.querySelector('#pollQuestion').focus(), 20);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Side panel: members, pins, global search
  // ---------------------------------------------------------------------------
  function closeSidePanel() {
    state.sidePanel = null;
    $('sidePanel').classList.add('hidden');
    $('sidePanelBody').innerHTML = '';
    $('membersToggleBtn').classList.remove('active');
    $('pinsToggleBtn').classList.remove('active');
    $('searchToggleBtn').classList.remove('active');
  }

  function toggleSidePanel(type) {
    if (state.sidePanel === type) {
      closeSidePanel();
      return;
    }
    if (!state.activeRoomId) {
      toast('Pick a room first.', 'info', 2000);
      return;
    }
    state.sidePanel = type;
    $('membersToggleBtn').classList.toggle('active', type === 'members');
    $('pinsToggleBtn').classList.toggle('active', type === 'pins');
    $('searchToggleBtn').classList.toggle('active', type === 'search');
    $('sidePanel').classList.remove('hidden');
    renderSidePanel(type);
  }

  async function renderSidePanel(type) {
    const title = $('sidePanelTitle');
    const body = $('sidePanelBody');
    const roomId = state.activeRoomId;
    if (!roomId) {
      closeSidePanel();
      return;
    }
    if (type === 'search') {
      title.textContent = 'Search messages';
      body.innerHTML = `
        <div class="panel-search">
          <input id="globalSearchInput" type="search" placeholder="Search all your rooms…" maxlength="100" autocomplete="off">
        </div>
        <div id="searchResults" class="stack" style="gap:7px"></div>`;
      const input = body.querySelector('#globalSearchInput');
      const results = body.querySelector('#searchResults');
      const run = debounce(async (q) => {
        if (!q) {
          results.innerHTML = '<div class="side-empty">Type at least 2 characters to search.</div>';
          return;
        }
        if (q.length < 2) return;
        results.innerHTML = '<div class="side-empty">Searching…</div>';
        try {
          const data = await api('/api/search?q=' + encodeURIComponent(q));
          if (state.sidePanel !== 'search' || body.querySelector('#globalSearchInput')?.value.trim() !== q) return;
          const list = data.results || [];
          if (!list.length) {
            results.innerHTML = '<div class="side-empty">No messages found.</div>';
            return;
          }
          results.innerHTML = '';
          for (const r of list) {
            const item = createEl('div', 'search-result');
            const roomName = r.roomKind === 'dm' ? 'Direct Message' : ('#' + (r.roomName || 'room'));
            item.innerHTML = `
              <div class="search-result-meta"><span>${esc(r.displayName)} · ${esc(roomName)}</span><span>${esc(fmtDateTime(r.createdAt))}</span></div>
              <div class="search-result-body">${esc(r.content)}</div>`;
            item.addEventListener('click', async () => {
              await openRoom(r.roomId);
              setTimeout(() => scrollToMessage(r.id), 120);
            });
            results.appendChild(item);
          }
        } catch (err) {
          if (err.status === 401) handleUnauthorized(err.message);
          else results.innerHTML = `<div class="side-empty">${esc(err.message || 'Search failed.')}</div>`;
        }
      }, 280);
      input.addEventListener('input', () => run(input.value.trim()));
      results.innerHTML = '<div class="side-empty">Type at least 2 characters to search.</div>';
      setTimeout(() => input.focus(), 20);
      return;
    }

    if (type === 'members') {
      title.textContent = 'Members';
      body.innerHTML = '<div class="side-empty">Loading members…</div>';
      try {
        const data = await api(`/api/rooms/${roomId}/members`);
        if (state.sidePanel !== 'members' || state.activeRoomId !== roomId) return;
        const members = data.members || [];
        state.members.set(Number(roomId), members);
        body.innerHTML = '';
        if (!members.length) {
          body.innerHTML = '<div class="side-empty">No members yet.</div>';
          return;
        }
        for (const m of members) {
          const item = createEl('div', 'member-item');
          const av = avatarEl(m, 'avatar-sm');
          if (m.online) {
            const dot = createEl('span', 'dot-online');
            av.appendChild(dot);
          }
          const info = createEl('div', 'member-info');
          const name = createEl('div', 'member-name');
          name.textContent = m.displayName + (m.id === state.user.id ? ' (you)' : '');
          if (m.role === 'admin') {
            const b = createEl('span', 'badge admin', 'ADMIN');
            name.appendChild(b);
          }
          if (m.roomRole === 'owner') {
            const b = createEl('span', 'badge', 'OWNER');
            name.appendChild(b);
          }
          const sub = createEl('div', 'member-sub', `@${m.username}${m.status ? ' · ' + m.status : ''}`);
          info.append(name, sub);
          item.append(av, info);
          if (m.id !== state.user.id) {
            const dmBtn = createEl('button', 'mini-btn', 'Message');
            dmBtn.type = 'button';
            dmBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              openDmWithUser(m.id);
            });
            item.appendChild(dmBtn);
          }
          item.addEventListener('click', () => openProfileModal(m));
          body.appendChild(item);
        }
      } catch (err) {
        if (err.status === 401) handleUnauthorized(err.message);
        else body.innerHTML = '<div class="side-empty">Could not load members.</div>';
      }
      return;
    }

    if (type === 'pins') {
      title.textContent = 'Pinned messages';
      body.innerHTML = '<div class="side-empty">Loading pinned messages…</div>';
      try {
        const data = await api(`/api/rooms/${roomId}/pins`);
        if (state.sidePanel !== 'pins' || state.activeRoomId !== roomId) return;
        const pins = (data.pins || []).map(normalizeMessage);
        state.pins.set(Number(roomId), pins);
        body.innerHTML = '';
        if (!pins.length) {
          body.innerHTML = '<div class="side-empty">No pinned messages in this room.</div>';
          return;
        }
        for (const pin of pins) {
          const item = createEl('div', 'pin-item');
          item.innerHTML = `
            <div class="pin-item-meta">${esc(pin.displayName)} · ${esc(fmtDateTime(pin.createdAt))}</div>
            <div class="pin-item-body">${esc(pin.kind === 'poll' ? ((pin.poll && pin.poll.question) || pin.content) : (pin.content || '📎 Attachment'))}</div>`;
          item.addEventListener('click', () => scrollToMessage(pin.id));
          if (canPin(roomId)) {
            const unpin = createEl('button', 'mini-btn', 'Unpin');
            unpin.type = 'button';
            unpin.style.marginTop = '7px';
            unpin.addEventListener('click', (e) => {
              e.stopPropagation();
              wsSend({ type: 'pin', messageId: pin.id });
            });
            item.appendChild(unpin);
          }
          body.appendChild(item);
        }
      } catch (err) {
        if (err.status === 401) handleUnauthorized(err.message);
        else body.innerHTML = '<div class="side-empty">Could not load pinned messages.</div>';
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Profiles, direct messages, rooms, export
  // ---------------------------------------------------------------------------
  function openProfileModal(user) {
    if (!user) return;
    const online = state.online.has(user.id);
    showModal({
      title: 'Profile',
      html: `
        <div class="avatar-preview-row">
          <div class="avatar avatar-lg" style="border-color:${esc(user.color || '#7c5cff')};background:${esc((user.color || '#7c5cff') + '22')}">${esc(user.avatar || '🙂')}</div>
          <div>
            <div style="font-weight:800;font-size:16px">${esc(user.displayName)} ${user.role === 'admin' ? '<span class="badge admin">ADMIN</span>' : ''}</div>
            <div class="muted">@${esc(user.username)} · ${online ? 'online' : 'offline'}</div>
            ${user.status ? `<div class="muted" style="margin-top:2px">${esc(user.status)}</div>` : ''}
          </div>
        </div>
        ${user.bio ? `<p style="margin:0;color:var(--text-2);white-space:pre-wrap">${esc(user.bio)}</p>` : '<p class="modal-note" style="margin:0">No bio yet.</p>'}
        ${user.id !== state.user.id ? `<div><button type="button" class="btn primary" id="profileDmBtn">💬 Send direct message</button></div>` : ''}`,
      onMount: (card) => {
        const dmBtn = card.querySelector('#profileDmBtn');
        if (dmBtn) {
          dmBtn.addEventListener('click', () => {
            closeModal();
            openDmWithUser(user.id);
          });
        }
      },
    });
  }

  function openUserProfileFromMessage(msg) {
    openProfileModal({
      id: msg.userId,
      username: msg.username,
      displayName: msg.displayName,
      avatar: msg.avatar,
      color: msg.color,
      role: msg.userRole,
      bio: '',
      status: '',
    });
  }

  async function openDmWithUser(userId) {
    try {
      const data = await api('/api/dm', { method: 'POST', body: { userId: Number(userId) } });
      await refreshRooms();
      closeModal();
      if (data.room) await openRoom(data.room.id);
    } catch (err) {
      if (err.status === 401) handleUnauthorized(err.message);
      else toast(err.message || 'Could not start a direct message.', 'error');
    }
  }

  function openNewDmModal() {
    showModal({
      title: 'New direct message',
      html: `
        <label class="field">
          <span>Find a user</span>
          <input id="dmSearch" type="search" placeholder="Search by name or username…" autocomplete="off">
        </label>
        <div id="dmUserList" class="stack" style="gap:5px"><div class="side-empty">Loading users…</div></div>`,
      onMount: async (card) => {
        const listEl = card.querySelector('#dmUserList');
        const search = card.querySelector('#dmSearch');
        let users = [];
        try {
          const data = await api('/api/users');
          users = (data.users || []).filter((u) => !u.isSelf && u.id !== state.user.id);
        } catch (err) {
          listEl.innerHTML = `<div class="side-empty">${esc(err.message || 'Could not load users.')}</div>`;
          return;
        }
        const render = () => {
          const q = search.value.trim().toLowerCase();
          const filtered = users.filter((u) => !q || u.username.toLowerCase().includes(q) || u.displayName.toLowerCase().includes(q));
          listEl.innerHTML = '';
          if (!filtered.length) {
            listEl.innerHTML = '<div class="side-empty">No users found.</div>';
            return;
          }
          for (const u of filtered) {
            const item = createEl('div', 'member-item');
            item.style.cursor = 'pointer';
            const av = avatarEl(u, 'avatar-sm');
            if (state.online.has(u.id)) av.appendChild(createEl('span', 'dot-online'));
            const info = createEl('div', 'member-info');
            info.innerHTML = `<div class="member-name">${esc(u.displayName)}${u.role === 'admin' ? ' <span class="badge admin">ADMIN</span>' : ''}</div><div class="member-sub">@${esc(u.username)}${u.status ? ' · ' + esc(u.status) : ''}</div>`;
            item.append(av, info);
            item.addEventListener('click', () => openDmWithUser(u.id));
            listEl.appendChild(item);
          }
        };
        render();
        search.addEventListener('input', render);
        setTimeout(() => search.focus(), 20);
      },
    });
  }

  function openNewRoomModal() {
    showModal({
      title: 'Create a room',
      html: `
        <label class="field">
          <span>Room name</span>
          <input id="newRoomName" type="text" maxlength="40" placeholder="e.g. Speedrunning">
        </label>
        <label class="field">
          <span>Topic <span class="muted" style="font-weight:400">(optional)</span></span>
          <input id="newRoomTopic" type="text" maxlength="120" placeholder="Short summary shown in the header">
        </label>
        <label class="field">
          <span>Description <span class="muted" style="font-weight:400">(optional)</span></span>
          <textarea id="newRoomDescription" maxlength="500" placeholder="What is this room about?"></textarea>
        </label>
        <div class="field">
          <span>Visibility</span>
          <select id="newRoomKind">
            <option value="public">Public — anyone can find and join</option>
            <option value="private">Private — password protected</option>
          </select>
        </div>
        <label class="field hidden" id="newRoomPasswordWrap">
          <span>Room password</span>
          <input id="newRoomPassword" type="password" maxlength="64" placeholder="At least 4 characters">
        </label>
        <label class="field">
          <span>Slow mode (seconds between messages, 0 = off)</span>
          <input id="newRoomSlow" type="number" min="0" max="3600" value="${Number((state.settings && state.settings.defaultSlowMode) || 0)}">
        </label>
        <div id="newRoomError" class="form-error hidden"></div>`,
      footer: `<button type="button" class="btn ghost" data-modal-close>Cancel</button>
               <button type="button" class="btn primary" id="newRoomSubmit">Create room</button>`,
      onMount: (card) => {
        card.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
        const kind = card.querySelector('#newRoomKind');
        const pwdWrap = card.querySelector('#newRoomPasswordWrap');
        kind.addEventListener('change', () => pwdWrap.classList.toggle('hidden', kind.value !== 'private'));
        const submit = async () => {
          const errEl = card.querySelector('#newRoomError');
          errEl.classList.add('hidden');
          const body = {
            name: card.querySelector('#newRoomName').value.trim(),
            topic: card.querySelector('#newRoomTopic').value.trim(),
            description: card.querySelector('#newRoomDescription').value.trim(),
            kind: kind.value,
            slowMode: Number(card.querySelector('#newRoomSlow').value || 0),
          };
          if (body.kind === 'private') body.password = card.querySelector('#newRoomPassword').value;
          const btn = card.querySelector('#newRoomSubmit');
          btn.disabled = true;
          try {
            const data = await api('/api/rooms', { method: 'POST', body });
            closeModal();
            await refreshRooms();
            if (data.room) await openRoom(data.room.id);
            toast('Room created.', 'success', 2500);
          } catch (err) {
            errEl.textContent = err.message || 'Could not create room.';
            errEl.classList.remove('hidden');
          } finally {
            btn.disabled = false;
          }
        };
        card.querySelector('#newRoomSubmit').addEventListener('click', submit);
        card.querySelector('#newRoomName').addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); submit(); }
        });
        setTimeout(() => card.querySelector('#newRoomName').focus(), 20);
      },
    });
  }

  async function exportRoom(room) {
    try {
      const res = await fetch(`/api/rooms/${room.id}/export`, {
        headers: { authorization: 'Bearer ' + state.token },
      });
      if (!res.ok) throw new Error('Export failed (' + res.status + ')');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `wizsper-room-${room.slug || room.id}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('Room exported.', 'success', 2500);
    } catch (err) {
      toast(err.message || 'Could not export room.', 'error');
    }
  }

  async function leaveCurrentRoom() {
    const room = getRoom(state.activeRoomId);
    if (!room) return;
    if (room.kind === 'dm') {
      toast('You cannot leave a direct message.', 'info', 2500);
      return;
    }
    const ok = await confirmDialog('Leave room', `Leave "${room.name}"? You can rejoin later if it is public or you know the password.`, 'Leave', true);
    if (!ok) return;
    try {
      await api(`/api/rooms/${room.id}/leave`, { method: 'POST', body: {} });
      closeModal();
      const oldId = room.id;
      state.messages.delete(oldId);
      state.members.delete(oldId);
      state.pins.delete(oldId);
      state.activeRoomId = null;
      localStorage.removeItem(ROOM_KEY);
      await refreshRooms();
      const next = state.rooms.find((r) => r.joined && r.id !== oldId) || state.rooms.find((r) => r.joined);
      if (next) openRoom(next.id);
      else renderEmptyRoom();
      toast('You left the room.', 'success', 2500);
    } catch (err) {
      toast(err.message || 'Could not leave room.', 'error');
    }
  }

  function openRoomSettingsModal() {
    const room = getRoom(state.activeRoomId);
    if (!room) return;
    const owner = isRoomOwner(room.id);
    const isDm = room.kind === 'dm';
    showModal({
      title: isDm ? 'Conversation details' : 'Room options',
      html: `
        <div class="stack" style="gap:8px">
          <div><strong>${esc(isDm ? 'Direct message' : room.name)}</strong> ${room.kind === 'private' ? '<span class="badge warn">PRIVATE</span>' : ''} ${room.locked ? '<span class="badge warn">LOCKED</span>' : ''}</div>
          ${room.topic ? `<div class="muted">${esc(room.topic)}</div>` : ''}
          ${room.description ? `<div style="color:var(--text-2)">${esc(room.description)}</div>` : ''}
          <div class="muted" style="font-size:12px">
            ${isDm ? 'Private conversation' : `${room.memberCount} member${room.memberCount === 1 ? '' : 's'} · ${room.kind === 'private' ? 'Password protected' : 'Public room'}`}
            ${room.slowMode ? ` · slow mode ${room.slowMode}s` : ''}
            ${owner ? ' · you own this room' : ''}
          </div>
        </div>
        <div class="stack" style="gap:7px">
          ${isDm && room.dmPartner ? '<button type="button" class="btn" id="roomProfileBtn">View profile</button>' : ''}
          ${!isDm ? '<button type="button" class="btn" id="roomExportBtn">⬇ Export room as JSON</button>' : ''}
          ${!isDm ? '<button type="button" class="btn danger" id="roomLeaveBtn">Leave room</button>' : ''}
          ${state.user.role === 'admin' ? '<a class="btn" href="./admin" target="_blank" rel="noopener">🛡 Open Admin Console</a>' : ''}
        </div>`,
      onMount: (card) => {
        const profileBtn = card.querySelector('#roomProfileBtn');
        if (profileBtn) profileBtn.addEventListener('click', () => { closeModal(); openProfileModal(room.dmPartner); });
        const exportBtn = card.querySelector('#roomExportBtn');
        if (exportBtn) exportBtn.addEventListener('click', () => exportRoom(room));
        const leaveBtn = card.querySelector('#roomLeaveBtn');
        if (leaveBtn) leaveBtn.addEventListener('click', leaveCurrentRoom);
      },
    });
  }

  function openEditProfileModal() {
    const u = state.user;
    if (!u) return;
    showModal({
      title: 'Edit profile',
      html: `
        <div class="avatar-preview-row">
          <div class="avatar avatar-lg" id="profileAvatarPreview" style="border-color:${esc(u.color)};background:${esc(u.color + '22')}">${esc(u.avatar)}</div>
          <div class="stack" style="flex:1;gap:8px">
            <label class="field">
              <span>Display name</span>
              <input id="profileDisplayName" type="text" maxlength="32" value="${esc(u.displayName)}">
            </label>
            <label class="field">
              <span>Avatar (emoji or 1–8 characters)</span>
              <input id="profileAvatar" type="text" maxlength="8" value="${esc(u.avatar)}">
            </label>
          </div>
        </div>
        <div class="color-row">
          <label class="field" style="flex:1">
            <span>Name color</span>
            <input id="profileColor" type="color" value="${esc(/^#[0-9a-fA-F]{6}$/.test(u.color) ? u.color : '#7c5cff')}">
          </label>
        </div>
        <label class="field">
          <span>Status <span class="muted" style="font-weight:400">(optional, shown next to your name)</span></span>
          <input id="profileStatus" type="text" maxlength="60" value="${esc(u.status || '')}" placeholder="e.g. Playing Wizsper">
        </label>
        <label class="field">
          <span>Bio <span class="muted" style="font-weight:400">(optional)</span></span>
          <textarea id="profileBio" maxlength="160" placeholder="A little about you">${esc(u.bio || '')}</textarea>
        </label>
        <div class="stack" style="gap:7px">
          <button type="button" class="btn" id="changePasswordBtn">Change password</button>
          ${u.role === 'admin' ? '<div class="modal-note">Admin password is managed by the ADMIN_PASSWORD secret, not here.</div>' : ''}
        </div>
        <div id="profileError" class="form-error hidden"></div>`,
      footer: `<button type="button" class="btn ghost" data-modal-close>Cancel</button>
               <button type="button" class="btn primary" id="profileSaveBtn">Save profile</button>`,
      onMount: (card) => {
        card.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
        const avatarInput = card.querySelector('#profileAvatar');
        const colorInput = card.querySelector('#profileColor');
        const preview = card.querySelector('#profileAvatarPreview');
        const updatePreview = () => {
          preview.textContent = avatarInput.value.trim() || '🙂';
          preview.style.borderColor = colorInput.value;
          preview.style.background = colorInput.value + '22';
        };
        avatarInput.addEventListener('input', updatePreview);
        colorInput.addEventListener('input', updatePreview);
        card.querySelector('#changePasswordBtn').addEventListener('click', () => { closeModal(); openChangePasswordModal(); });
        card.querySelector('#profileSaveBtn').addEventListener('click', async () => {
          const errEl = card.querySelector('#profileError');
          errEl.classList.add('hidden');
          const body = {
            displayName: card.querySelector('#profileDisplayName').value.trim(),
            avatar: avatarInput.value.trim() || '🙂',
            color: colorInput.value,
            status: card.querySelector('#profileStatus').value.trim(),
            bio: card.querySelector('#profileBio').value.trim(),
          };
          const btn = card.querySelector('#profileSaveBtn');
          btn.disabled = true;
          try {
            const data = await api('/api/me', { method: 'PATCH', body });
            state.user = { ...state.user, ...data.user };
            renderUserCard();
            closeModal();
            toast('Profile updated.', 'success', 2500);
          } catch (err) {
            errEl.textContent = err.message || 'Could not save profile.';
            errEl.classList.remove('hidden');
          } finally {
            btn.disabled = false;
          }
        });
      },
    });
  }

  function openChangePasswordModal() {
    showModal({
      title: 'Change password',
      html: `
        <label class="field">
          <span>Current password</span>
          <input id="cpCurrent" type="password" autocomplete="current-password">
        </label>
        <label class="field">
          <span>New password</span>
          <input id="cpNew" type="password" autocomplete="new-password" placeholder="At least 6 characters">
        </label>
        <label class="field">
          <span>Confirm new password</span>
          <input id="cpConfirm" type="password" autocomplete="new-password">
        </label>
        <div id="cpError" class="form-error hidden"></div>`,
      footer: `<button type="button" class="btn ghost" data-modal-close>Cancel</button>
               <button type="button" class="btn primary" id="cpSave">Update password</button>`,
      onMount: (card) => {
        card.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
        card.querySelector('#cpSave').addEventListener('click', async () => {
          const errEl = card.querySelector('#cpError');
          errEl.classList.add('hidden');
          const currentPassword = card.querySelector('#cpCurrent').value;
          const newPassword = card.querySelector('#cpNew').value;
          const confirm = card.querySelector('#cpConfirm').value;
          if (newPassword !== confirm) {
            errEl.textContent = 'New passwords do not match.';
            errEl.classList.remove('hidden');
            return;
          }
          try {
            await api('/api/me/password', { method: 'POST', body: { currentPassword, newPassword } });
            closeModal();
            toast('Password updated. Other sessions were signed out.', 'success', 3500);
          } catch (err) {
            errEl.textContent = err.message || 'Could not update password.';
            errEl.classList.remove('hidden');
          }
        });
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Static event wiring + init
  // ---------------------------------------------------------------------------
  function bindEvents() {
    document.querySelectorAll('[data-auth-tab]').forEach((tab) => {
      tab.addEventListener('click', () => setAuthMode(tab.dataset.authTab));
    });
    $('authForm').addEventListener('submit', submitAuth);
    $('logoutBtn').addEventListener('click', logout);
    $('themeToggle').addEventListener('click', () => {
      applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
    });
    $('menuBtn').addEventListener('click', openMobileSidebar);
    $('sidebarCloseBtn').addEventListener('click', closeMobileSidebar);
    $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
    $('newRoomBtn').addEventListener('click', openNewRoomModal);
    $('newDmBtn').addEventListener('click', openNewDmModal);
    $('editProfileBtn').addEventListener('click', openEditProfileModal);
    $('searchToggleBtn').addEventListener('click', () => toggleSidePanel('search'));
    $('pinsToggleBtn').addEventListener('click', () => toggleSidePanel('pins'));
    $('membersToggleBtn').addEventListener('click', () => toggleSidePanel('members'));
    $('roomSettingsBtn').addEventListener('click', openRoomSettingsModal);
    $('sidePanelClose').addEventListener('click', closeSidePanel);
    $('composerForm').addEventListener('submit', sendComposerMessage);
    $('messageInput').addEventListener('input', onComposerInput);
    $('messageInput').addEventListener('keydown', onComposerKeyDown);
    $('emojiBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleEmojiPicker();
    });
    $('attachBtn').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', onFileSelected);
    $('pollBtn').addEventListener('click', openPollModal);
    document.addEventListener('click', (e) => {
      if (!state.emojiOpen) return;
      if (e.target.closest('#emojiPicker') || e.target.closest('#emojiBtn')) return;
      closeEmojiPicker();
    });
    $('messagesScroller').addEventListener('scroll', () => {
      if (!state.activeRoomId) return;
      const near = isNearBottom();
      $('jumpBottomBtn').classList.toggle('hidden', near);
      if (near) markRead();
    });
    $('jumpBottomBtn').addEventListener('click', () => {
      scrollToBottom();
      markRead();
    });
    $('modalRoot').addEventListener('click', (e) => {
      if (e.target === $('modalRoot') && $('modalRoot').querySelector('[data-modal-close]')) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('modalRoot').classList.contains('hidden') && $('modalRoot').querySelector('[data-modal-close]')) {
        closeModal();
      }
    });
    window.addEventListener('focus', () => {
      if (state.activeRoomId && isNearBottom()) markRead();
    });
    setInterval(() => {
      if (state.wsConnected) wsSend({ type: 'ping' }, true);
    }, 25000);
  }

  async function init() {
    initTheme();
    buildEmojiPicker();
    bindEvents();
    setAuthMode('login');
    await loadConfig();
    if (!state.token) {
      showAuth();
      return;
    }
    try {
      await loadBootstrap();
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        state.token = '';
        localStorage.removeItem(TOKEN_KEY);
        $('authError').textContent = err.status === 403 ? (err.message || 'Your account is unavailable.') : 'Your session expired. Please sign in again.';
        $('authError').classList.remove('hidden');
      } else {
        $('authError').textContent = err.message || 'Could not load chat. Please try again.';
        $('authError').classList.remove('hidden');
      }
      showAuth();
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
