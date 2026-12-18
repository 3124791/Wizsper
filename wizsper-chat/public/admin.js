/* Wizsper Chat Admin Console frontend */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = 'wizsper_admin_token';
  const USER_KEY = 'wizsper_admin_user';

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: (() => {
      try { return JSON.parse(sessionStorage.getItem(USER_KEY) || 'null'); } catch { return null; }
    })(),
    view: 'overview',
    viewSeq: 0,
    ws: null,
    wsTimer: null,
    openReports: 0,
    usersQuery: '',
    messages: { roomId: '', q: '', offset: 0, total: 0 },
    audit: { q: '', offset: 0, total: 0 },
    reportsStatus: 'open',
    roomsCache: [],
  };

  const VIEW_META = {
    overview: ['Overview', 'Live snapshot of the chat community'],
    users: ['Users', 'Manage accounts, roles, mutes, and bans'],
    rooms: ['Rooms', 'Create, edit, lock, and remove chat rooms'],
    messages: ['Messages', 'Search and moderate messages across rooms'],
    reports: ['Reports', 'Review user-submitted reports'],
    announcements: ['Announcements', 'Banner notices shown to everyone'],
    broadcast: ['Broadcast', 'Send a one-time toast to everyone online'],
    settings: ['Settings', 'Configure registration, limits, and features'],
    audit: ['Audit Log', 'Every administrative action is recorded here'],
  };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function fmtDateTime(ts) {
    if (!ts) return '—';
    return new Date(Number(ts)).toLocaleString([], {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  }

  function fmtRelative(ts) {
    const n = Number(ts || 0);
    if (!n) return 'never';
    const diff = Date.now() - n;
    if (diff < 60000) return 'just now';
    if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
    if (diff < 7 * 86400000) return Math.floor(diff / 86400000) + 'd ago';
    return new Date(n).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  function avatarHtml(user, cls = '') {
    const color = user && /^#[0-9a-fA-F]{6}$/.test(user.color || '') ? user.color : '#7c5cff';
    return `<div class="avatar ${cls}" style="border-color:${color};background:${color}22">${esc((user && user.avatar) || '🙂')}</div>`;
  }

  function userRoleBadge(role) {
    return role === 'admin' ? '<span class="badge admin">ADMIN</span>' : '<span class="badge">USER</span>';
  }

  function statusBadges(u) {
    const out = [];
    if (u.online) out.push('<span class="badge ok">ONLINE</span>');
    if (u.banned) out.push('<span class="badge danger">BANNED</span>');
    if (u.mutedUntil && u.mutedUntil > Date.now()) out.push('<span class="badge warn">MUTED</span>');
    if (u.role === 'admin') out.push('<span class="badge admin">ADMIN</span>');
    return out.join(' ') || '<span class="badge">OFFLINE</span>';
  }

  function loadingHtml(text = 'Loading…') {
    return `<div class="empty-state"><span class="spinner"></span>${esc(text)}</div>`;
  }

  // ---------------------------------------------------------------------------
  // API, toasts, modals, auth
  // ---------------------------------------------------------------------------
  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const useAuth = options.auth !== false;
    if (useAuth && state.token) headers.authorization = 'Bearer ' + state.token;
    let res;
    try {
      res = await fetch(path, {
        method: options.method || 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch {
      throw new Error('Network error — could not reach the server.');
    }
    const ct = res.headers.get('content-type') || '';
    let data = null;
    if (ct.includes('application/json')) data = await res.json().catch(() => null);
    else data = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = data && data.code;
      if (res.status === 401 && useAuth) {
        logout('Your admin session expired. Please sign in again.');
      }
      throw err;
    }
    return data;
  }

  function toast(text, level = 'info', duration = 3600) {
    const root = $('toasts');
    const el = document.createElement('div');
    el.className = `toast ${level}`;
    const textEl = document.createElement('div');
    textEl.className = 'toast-text';
    textEl.textContent = text;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.textContent = '✕';
    close.addEventListener('click', () => el.remove());
    el.append(textEl, close);
    root.appendChild(el);
    if (duration > 0) setTimeout(() => el.remove(), duration);
  }

  function closeModal() {
    const root = $('modalRoot');
    root.classList.add('hidden');
    root.innerHTML = '';
  }

  function showModal({ title, html, footer = '', wide = false, onMount = null }) {
    const root = $('modalRoot');
    root.classList.remove('hidden');
    root.innerHTML = `
      <div class="modal-card ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h3>${esc(title)}</h3>
          <button type="button" class="icon-btn" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">${html}</div>
        ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
      </div>`;
    const card = root.querySelector('.modal-card');
    root.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal));
    root.onclick = (e) => { if (e.target === root) closeModal(); };
    if (onMount) onMount(card, root);
    return card;
  }

  function confirmDialog(title, message, confirmLabel = 'Confirm', danger = true) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
        closeModal();
      };
      showModal({
        title,
        html: `<p style="margin:0;color:var(--text-2);white-space:pre-wrap">${esc(message)}</p>`,
        footer: `<button type="button" class="btn ghost" data-cancel>Cancel</button>
                 <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-confirm>${esc(confirmLabel)}</button>`,
        onMount: (card) => {
          card.querySelector('[data-cancel]').addEventListener('click', () => done(false));
          card.querySelector('[data-confirm]').addEventListener('click', () => done(true));
        },
      });
    });
  }

  function promptDialog({ title, label, defaultValue = '', placeholder = '', inputType = 'text', confirmLabel = 'OK', multiline = false, optional = false }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
        closeModal();
      };
      showModal({
        title,
        html: `
          <label class="field">
            <span>${esc(label)}</span>
            ${multiline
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
            if (!optional && !val.trim()) {
              const err = card.querySelector('#promptError');
              err.textContent = 'This field is required.';
              err.classList.remove('hidden');
              return;
            }
            done(val.trim());
          };
          card.querySelector('[data-cancel]').addEventListener('click', () => done(null));
          card.querySelector('[data-confirm]').addEventListener('click', submit);
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (!multiline || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          });
          setTimeout(() => input.focus(), 20);
        },
      });
    });
  }

  function showLogin() {
    $('adminApp').classList.add('hidden');
    $('adminLoginView').classList.remove('hidden');
  }

  function showAdminApp() {
    $('adminLoginView').classList.add('hidden');
    $('adminApp').classList.remove('hidden');
  }

  function logout(message) {
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }
    clearTimeout(state.wsTimer);
    state.token = '';
    state.user = null;
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
    closeModal();
    showLogin();
    if (message) {
      $('adminLoginError').textContent = message;
      $('adminLoginError').classList.remove('hidden');
    }
  }

  async function loginSubmit(e) {
    e.preventDefault();
    const errEl = $('adminLoginError');
    errEl.classList.add('hidden');
    const btn = $('adminLoginBtn');
    btn.disabled = true;
    try {
      const data = await api('/api/admin/login', {
        method: 'POST',
        auth: false,
        body: {
          username: $('adminUsername').value.trim(),
          password: $('adminPassword').value,
        },
      });
      if (!data.user || data.user.role !== 'admin') throw new Error('This account is not an administrator.');
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem(TOKEN_KEY, data.token);
      sessionStorage.setItem(USER_KEY, JSON.stringify(data.user));
      $('adminPassword').value = '';
      enterAdmin();
    } catch (err) {
      errEl.textContent = err.message || 'Sign in failed.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  }

  function closeSidebar() {
    $('adminSidebar').classList.remove('open');
    $('adminBackdrop').classList.remove('show');
  }

  function enterAdmin() {
    showAdminApp();
    $('adminWho').textContent = state.user ? `${state.user.displayName || state.user.username} (@${state.user.username})` : 'admin';
    $('openReportsBadge').classList.add('hidden');
    closeSidebar();
    connectAdminWs();
    setView('overview');
  }

  function connectAdminWs() {
    if (!state.token) return;
    clearTimeout(state.wsTimer);
    try { if (state.ws) state.ws.close(); } catch {}
    const conn = $('adminConn');
    conn.classList.add('offline');
    api('/api/auth/ws-ticket', { method: 'POST', body: {} }).then((data) => {
      if (!state.token) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${location.host}/api/ws?ticket=${encodeURIComponent(data.ticket)}`);
      state.ws = ws;
      ws.onopen = () => {
        if (state.ws !== ws) return;
        conn.classList.remove('offline');
        conn.innerHTML = '<span class="dot"></span> Live';
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'admin:event') {
          if (msg.event && msg.event.kind === 'report') {
            state.openReports += 1;
            updateReportBadge();
            toast('A new message report was submitted.', 'warn', 4500);
            if (state.view === 'reports' || state.view === 'overview') loadView();
          }
        } else if (msg.type === 'broadcast' || msg.type === 'announcements' || msg.type === 'settings') {
          // Keep console state fresh silently; not required for rendering.
        }
      };
      ws.onclose = () => {
        if (state.ws !== ws) return;
        state.ws = null;
        conn.classList.add('offline');
        conn.innerHTML = '<span class="dot"></span> Reconnecting…';
        if (state.token) {
          state.wsTimer = setTimeout(() => {
            connectAdminWs();
            loadView();
          }, 4000);
        }
      };
      ws.onerror = () => {};
    }).catch(() => {
      conn.classList.add('offline');
      conn.innerHTML = '<span class="dot"></span> Offline';
      if (state.token) {
        state.wsTimer = setTimeout(() => {
          connectAdminWs();
          loadView();
        }, 5000);
      }
    });
  }

  function updateReportBadge() {
    const badge = $('openReportsBadge');
    if (state.openReports > 0) {
      badge.textContent = String(state.openReports).slice(0, 99);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  // ---------------------------------------------------------------------------
  // Router + view loading
  // ---------------------------------------------------------------------------
  function setView(view) {
    state.view = view in VIEW_META ? view : 'overview';
    closeSidebar();
    document.querySelectorAll('#adminNav [data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === state.view);
    });
    const meta = VIEW_META[state.view];
    $('viewTitle').textContent = meta[0];
    $('viewSubtitle').textContent = meta[1];
    loadView();
  }

  async function loadView() {
    if (!state.token) return;
    const seq = ++state.viewSeq;
    const view = state.view;
    try {
      if (view === 'overview') await viewOverview(seq);
      else if (view === 'users') await viewUsers(seq);
      else if (view === 'rooms') await viewRooms(seq);
      else if (view === 'messages') await viewMessages(seq);
      else if (view === 'reports') await viewReports(seq);
      else if (view === 'announcements') await viewAnnouncements(seq);
      else if (view === 'broadcast') renderBroadcast(seq);
      else if (view === 'settings') await viewSettings(seq);
      else if (view === 'audit') await viewAudit(seq);
    } catch (err) {
      if (err.status === 401) return;
      if (state.viewSeq !== seq) return;
      $('viewRoot').innerHTML = `<div class="banner warn">${esc(err.message || 'Failed to load this view.')}</div>`;
    }
  }

  function stale(seq) {
    return state.viewSeq !== seq;
  }

  // ---------------------------------------------------------------------------
  // Overview
  // ---------------------------------------------------------------------------
  async function viewOverview(seq) {
    const root = $('viewRoot');
    root.innerHTML = loadingHtml('Loading overview…');
    const data = await api('/api/admin/overview');
    if (stale(seq)) return;
    state.openReports = data.stats.openReports || 0;
    updateReportBadge();
    const s = data.stats;
    const cards = [
      ['Users', s.users, `${s.online} online now`],
      ['Messages', s.messages, `${s.messagesToday} sent today`],
      ['Rooms', s.rooms, 'public + private'],
      ['Open reports', s.openReports, s.openReports ? 'needs review' : 'all clear'],
      ['Announcements', s.activeAnnouncements, 'active banners'],
      ['Banned users', s.bannedUsers, 'accounts blocked'],
    ];
    const maxActivity = Math.max(1, ...data.activity.map((a) => a.count));
    const activityHtml = data.activity.map((a) => {
      const pct = Math.max(2, Math.round((a.count / maxActivity) * 100));
      const dayLabel = new Date(a.date + 'T00:00:00Z').toLocaleDateString([], { weekday: 'short', timeZone: 'UTC' });
      return `<div class="activity-col" title="${esc(a.date)}: ${a.count} messages">
        <div class="activity-count">${a.count}</div>
        <div class="activity-bar-wrap"><div class="activity-bar" style="height:${pct}%"></div></div>
        <div class="activity-day">${esc(dayLabel)}</div>
      </div>`;
    }).join('');
    const onlineHtml = data.onlineUsers.length
      ? data.onlineUsers.map((u) => `<span class="user-chip">${avatarHtml(u)} ${esc(u.displayName)} <span class="muted">@${esc(u.username)}</span></span>`).join('')
      : '<div class="muted" style="font-size:12.5px">Nobody is online right now.</div>';
    const auditHtml = data.recentAudit.length
      ? data.recentAudit.map((a) => `<div class="mini-audit-row"><span class="time">${esc(fmtRelative(a.createdAt))}</span><span class="what"><strong>${esc(a.adminName)}</strong> · ${esc(a.action)}${a.target ? ' → ' + esc(a.target) : ''}</span></div>`).join('')
      : '<div class="muted" style="font-size:12.5px">No admin actions recorded yet.</div>';

    root.innerHTML = `
      <div class="stat-grid">
        ${cards.map(([label, value, sub]) => `<div class="stat-card"><div class="stat-label">${esc(label)}</div><div class="stat-value">${Number(value) || 0}</div><div class="stat-sub">${esc(sub)}</div></div>`).join('')}
      </div>
      <div class="card">
        <div class="card-head"><h3>Quick actions</h3></div>
        <div class="card-body quick-actions">
          <button type="button" class="btn small primary" data-goto="announcements">📢 New announcement</button>
          <button type="button" class="btn small" data-goto="broadcast">📡 Send broadcast</button>
          <button type="button" class="btn small" data-goto="rooms">🏠 Manage rooms</button>
          <button type="button" class="btn small" data-goto="reports">🚩 Review reports${s.openReports ? ` (${s.openReports})` : ''}</button>
          <button type="button" class="btn small" data-goto="settings">⚙️ Settings</button>
          <button type="button" class="btn small" id="overviewExportBtn">⬇ Export all data</button>
        </div>
      </div>
      <div class="grid-two">
        <div>
          <div class="card">
            <div class="card-head"><h3>Messages · last 7 days</h3><span class="badge">${Number(s.messagesToday) || 0} today</span></div>
            <div class="card-body"><div class="activity-bars">${activityHtml}</div></div>
          </div>
          <div class="card">
            <div class="card-head"><h3>Recent admin activity</h3><button type="button" class="btn tiny ghost" data-goto="audit">View all</button></div>
            <div class="card-body"><div class="mini-audit">${auditHtml}</div></div>
          </div>
        </div>
        <div>
          <div class="card">
            <div class="card-head"><h3>Online now</h3><span class="badge ok">${Number(s.online) || 0}</span></div>
            <div class="card-body"><div class="chips-wrap">${onlineHtml}</div></div>
          </div>
          <div class="card">
            <div class="card-head"><h3>Community pulse</h3></div>
            <div class="card-body">
              <div class="report-meta" style="flex-direction:column;gap:6px">
                <span>👥 ${Number(s.users) || 0} registered users</span>
                <span>💬 ${Number(s.messages) || 0} visible messages</span>
                <span>🏠 ${Number(s.rooms) || 0} rooms</span>
                <span>🚩 ${Number(s.openReports) || 0} open reports</span>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    root.querySelectorAll('[data-goto]').forEach((btn) => btn.addEventListener('click', () => setView(btn.dataset.goto)));
    const exportBtn = root.querySelector('#overviewExportBtn');
    if (exportBtn) exportBtn.addEventListener('click', exportAll);
  }

  // ---------------------------------------------------------------------------
  // Users
  // ---------------------------------------------------------------------------
  async function viewUsers(seq) {
    const root = $('viewRoot');
    root.innerHTML = `
      <div class="toolbar">
        <input id="userSearch" class="search-input" type="search" placeholder="Search username or display name…" value="${esc(state.usersQuery)}">
        <button type="button" class="btn small" id="usersRefreshBtn">Refresh</button>
        <span class="spacer"></span>
        <span id="usersCount" class="muted" style="font-size:12.5px"></span>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th>User</th><th>Role &amp; status</th><th>Activity</th><th>Joined / last seen</th><th>Actions</th></tr></thead>
            <tbody id="usersBody"><tr><td colspan="5">${loadingHtml('Loading users…')}</td></tr></tbody>
          </table>
        </div>
      </div>`;

    const load = async () => {
      if (state.view !== 'users') return;
      const tbody = $('usersBody');
      if (!tbody) return;
      tbody.innerHTML = `<tr><td colspan="5">${loadingHtml('Loading users…')}</td></tr>`;
      let data;
      try {
        data = await api('/api/admin/users?q=' + encodeURIComponent(state.usersQuery));
      } catch (err) {
        if (state.view === 'users' && $('usersBody')) {
          $('usersBody').innerHTML = `<tr><td colspan="5"><div class="banner warn" style="margin:12px">${esc(err.message || 'Could not load users.')}</div></td></tr>`;
        }
        return;
      }
      if (state.view !== 'users') return;
      const body = $('usersBody');
      if (!body) return;
      const users = data.users || [];
      const countEl = $('usersCount');
      if (countEl) countEl.textContent = `${users.length} user${users.length === 1 ? '' : 's'}`;
      if (!users.length) {
        body.innerHTML = '<tr><td colspan="5"><div class="empty-state">No users match that search.</div></td></tr>';
        return;
      }
      const selfId = state.user ? state.user.id : -1;
      body.innerHTML = users.map((u) => {
        const isSelf = u.id === selfId;
        const muted = u.mutedUntil && u.mutedUntil > Date.now();
        const actions = [];
        if (!isSelf) {
          actions.push(u.role === 'admin'
            ? `<button type="button" class="btn tiny" data-uaction="demote" data-uid="${u.id}">Demote</button>`
            : `<button type="button" class="btn tiny" data-uaction="promote" data-uid="${u.id}">Promote</button>`);
          if (muted) actions.push(`<button type="button" class="btn tiny ok" data-uaction="unmute" data-uid="${u.id}">Unmute</button>`);
          else actions.push(`<button type="button" class="btn tiny warn" data-uaction="mute" data-uid="${u.id}">Mute</button>`);
          if (u.banned) actions.push(`<button type="button" class="btn tiny ok" data-uaction="unban" data-uid="${u.id}">Unban</button>`);
          else actions.push(`<button type="button" class="btn tiny danger" data-uaction="ban" data-uid="${u.id}">Ban</button>`);
          actions.push(`<button type="button" class="btn tiny" data-uaction="force_logout" data-uid="${u.id}">Force logout</button>`);
        } else {
          actions.push('<span class="muted" style="font-size:11.5px">This is you</span>');
        }
        return `<tr>
          <td>
            <div class="cell-user">
              ${avatarHtml(u)}
              <div>
                <div class="cell-name">${esc(u.displayName)} ${u.role === 'admin' ? '<span class="badge admin">ADMIN</span>' : ''}</div>
                <div class="cell-sub">@${esc(u.username)} · #${u.id}</div>
                ${u.banned && u.bannedReason ? `<div class="cell-sub" style="color:var(--danger)">Ban reason: ${esc(u.bannedReason)}</div>` : ''}
                ${muted ? `<div class="cell-sub" style="color:var(--warn)">Muted until ${esc(fmtDateTime(u.mutedUntil))}</div>` : ''}
              </div>
            </div>
          </td>
          <td>
            <div class="pill-list">${statusBadges(u)}</div>
            <div class="cell-sub" style="margin-top:3px">${u.role === 'admin' ? 'Administrator' : 'Member'}</div>
          </td>
          <td>
            <div style="font-weight:700">${Number(u.messageCount) || 0}</div>
            <div class="cell-sub">messages sent</div>
          </td>
          <td>
            <div class="cell-sub">Joined ${esc(fmtDateTime(u.createdAt))}</div>
            <div class="cell-sub">Last seen ${esc(fmtRelative(u.lastSeenAt))}</div>
          </td>
          <td><div class="action-group">${actions.join('')}</div></td>
        </tr>`;
      }).join('');
      body.querySelectorAll('[data-uaction]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const user = users.find((x) => x.id === Number(btn.dataset.uid));
          if (user) handleUserAction(user, btn.dataset.uaction, load);
        });
      });
    };

    const input = $('userSearch');
    const debounced = debounce(() => {
      state.usersQuery = input.value.trim();
      load();
    }, 280);
    input.addEventListener('input', debounced);
    $('usersRefreshBtn').addEventListener('click', load);
    await load();
  }

  async function handleUserAction(user, action, reload) {
    const who = `${user.displayName} (@${user.username})`;
    let body = { action };
    if (action === 'demote') {
      const ok = await confirmDialog('Demote admin', `Remove administrator access from ${who}?`, 'Demote', true);
      if (!ok) return;
    } else if (action === 'promote') {
      const ok = await confirmDialog('Promote to admin', `Give ${who} full administrator access? They will be able to manage users, rooms, settings, and the admin console.`, 'Promote', false);
      if (!ok) return;
    } else if (action === 'mute') {
      const minutes = await promptDialog({
        title: `Mute ${who}`,
        label: 'Duration in minutes (1–43200)',
        inputType: 'number',
        defaultValue: '60',
        confirmLabel: 'Mute user',
      });
      if (minutes === null) return;
      const n = Math.round(Number(minutes));
      if (!Number.isFinite(n) || n < 1 || n > 43200) {
        toast('Mute duration must be between 1 and 43200 minutes.', 'error');
        return;
      }
      body.minutes = n;
    } else if (action === 'ban') {
      const reason = await promptDialog({
        title: `Ban ${who}`,
        label: 'Reason shown to the user (optional)',
        placeholder: 'Violates community rules',
        confirmLabel: 'Ban user',
        optional: true,
      });
      if (reason === null) return;
      const ok = await confirmDialog('Confirm ban', `Ban ${who}? Their sessions will be ended and they will be disconnected immediately.`, 'Ban user', true);
      if (!ok) return;
      body.reason = reason;
    } else if (action === 'unban') {
      const ok = await confirmDialog('Unban user', `Allow ${who} to sign in and chat again?`, 'Unban', false);
      if (!ok) return;
    } else if (action === 'force_logout') {
      const ok = await confirmDialog('Force logout', `Sign ${who} out of all devices and disconnect them?`, 'Force logout', true);
      if (!ok) return;
    } else if (action === 'unmute') {
      // immediate
    }
    try {
      const data = await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body });
      toast(data.message || 'User updated.', 'success', 3000);
      await reload();
    } catch (err) {
      if (err.status !== 401) toast(err.message || 'Action failed.', 'error', 4500);
    }
  }

  // ---------------------------------------------------------------------------
  // Rooms
  // ---------------------------------------------------------------------------
  async function viewRooms(seq) {
    const root = $('viewRoot');
    root.innerHTML = loadingHtml('Loading rooms…');
    const data = await api('/api/admin/rooms');
    if (stale(seq)) return;
    const rooms = data.rooms || [];
    state.roomsCache = rooms;
    const kindBadge = (kind) => kind === 'dm' ? '<span class="badge info">DM</span>' : kind === 'private' ? '<span class="badge warn">PRIVATE</span>' : '<span class="badge ok">PUBLIC</span>';
    root.innerHTML = `
      <div class="toolbar">
        <button type="button" class="btn primary small" id="newRoomBtn">+ New room</button>
        <button type="button" class="btn small" id="roomsRefreshBtn">Refresh</button>
        <span class="spacer"></span>
        <span class="muted" style="font-size:12.5px">${rooms.length} room${rooms.length === 1 ? '' : 's'}</span>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th>Room</th><th>Kind</th><th>Members</th><th>Messages</th><th>Settings</th><th>Created</th><th>Actions</th></tr></thead>
            <tbody>
              ${rooms.length ? rooms.map((r) => `<tr>
                <td>
                  <div class="cell-name">${r.kind === 'private' ? '🔒 ' : r.kind === 'dm' ? '💬 ' : '# '}${esc(r.name || r.rawName || 'Room')}</div>
                  <div class="cell-sub">${r.topic ? esc(r.topic) : '<em>No topic</em>'} · ID ${r.id}</div>
                </td>
                <td>${kindBadge(r.kind)}</td>
                <td>${Number(r.memberCount) || 0}</td>
                <td>${Number(r.messageCount) || 0}</td>
                <td>
                  <div class="pill-list">
                    ${r.locked ? '<span class="badge warn">LOCKED</span>' : ''}
                    ${r.hasPassword ? '<span class="badge warn">PASSWORD</span>' : ''}
                    ${r.slowMode ? `<span class="badge info">SLOW ${r.slowMode}s</span>` : ''}
                    ${r.pinnedCount ? `<span class="badge">📌 ${r.pinnedCount}</span>` : ''}
                    ${!r.locked && !r.hasPassword && !r.slowMode ? '<span class="muted" style="font-size:11.5px">Default</span>' : ''}
                  </div>
                </td>
                <td><div class="cell-sub">${esc(fmtDateTime(r.createdAt))}</div><div class="cell-sub">by ${esc(r.createdByName || 'Unknown')}</div></td>
                <td>
                  <div class="action-group">
                    <button type="button" class="btn tiny" data-edit-room="${r.id}">Edit</button>
                    <button type="button" class="btn tiny danger" data-delete-room="${r.id}">Delete</button>
                  </div>
                </td>
              </tr>`).join('') : '<tr><td colspan="7"><div class="empty-state">No rooms yet. Create one to get started.</div></td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;
    $('newRoomBtn').addEventListener('click', () => openRoomModal(null, () => loadView()));
    $('roomsRefreshBtn').addEventListener('click', () => loadView());
    root.querySelectorAll('[data-edit-room]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const room = rooms.find((r) => r.id === Number(btn.dataset.editRoom));
        if (room) openRoomModal(room, () => loadView());
      });
    });
    root.querySelectorAll('[data-delete-room]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const room = rooms.find((r) => r.id === Number(btn.dataset.deleteRoom));
        if (room) deleteRoom(room);
      });
    });
  }

  function openRoomModal(room, onDone) {
    const editing = !!room;
    const isDm = editing && room.kind === 'dm';
    const title = editing ? `Edit room: ${room.name || room.rawName || '#' + room.id}` : 'Create a room';
    showModal({
      title,
      wide: true,
      html: `
        ${isDm ? '<div class="banner">This is a direct-message conversation. Only its name, slow mode, and lock state can be changed here; its visibility stays private.</div>' : ''}
        <div class="form-grid">
          <label class="field full">
            <span>Room name</span>
            <input id="arName" type="text" maxlength="40" value="${esc(editing ? (room.rawName || room.name) : '')}" placeholder="e.g. Announcements">
          </label>
          <label class="field full">
            <span>Topic</span>
            <input id="arTopic" type="text" maxlength="120" value="${esc(editing ? room.topic : '')}" placeholder="Short summary shown in the header">
          </label>
          <label class="field full">
            <span>Description</span>
            <textarea id="arDescription" maxlength="500" placeholder="What is this room about?">${esc(editing ? room.description : '')}</textarea>
          </label>
          ${!isDm ? `<label class="field">
            <span>Visibility</span>
            <select id="arKind">
              <option value="public"${!editing || room.kind === 'public' ? ' selected' : ''}>Public — listed to everyone</option>
              <option value="private"${editing && room.kind === 'private' ? ' selected' : ''}>Private — password protected</option>
            </select>
          </label>` : ''}
          <label class="field">
            <span>Slow mode (seconds, 0 = off)</span>
            <input id="arSlow" type="number" min="0" max="3600" value="${editing ? Number(room.slowMode) || 0 : 0}">
          </label>
          ${!isDm ? `<label class="field" id="arPasswordWrap">
            <span>${editing ? 'New password (optional)' : 'Room password'}</span>
            <input id="arPassword" type="password" maxlength="64" placeholder="${editing ? 'Leave blank to keep current' : 'At least 4 characters for private rooms'}">
          </label>` : ''}
          <label class="checkbox-field full">
            <input type="checkbox" id="arLocked"${editing && room.locked ? ' checked' : ''}>
            <span>Lock room (only admins and room owner can send messages)</span>
          </label>
          ${editing && !isDm && room.hasPassword ? `<label class="checkbox-field full">
            <input type="checkbox" id="arClearPassword">
            <span>Remove the room password (make it passwordless)</span>
          </label>` : ''}
        </div>
        <div id="arError" class="form-error hidden"></div>`,
      footer: `<button type="button" class="btn ghost" data-modal-close>Cancel</button>
               <button type="button" class="btn primary" id="arSave">${editing ? 'Save changes' : 'Create room'}</button>`,
      onMount: (card) => {
        const kindSel = card.querySelector('#arKind');
        const pwdWrap = card.querySelector('#arPasswordWrap');
        const syncKind = () => {
          if (!pwdWrap || !kindSel) return;
          pwdWrap.classList.toggle('hidden', kindSel.value !== 'private' && !editing);
        };
        if (kindSel) {
          kindSel.addEventListener('change', syncKind);
          syncKind();
        }
        card.querySelector('#arSave').addEventListener('click', async () => {
          const errEl = card.querySelector('#arError');
          errEl.classList.add('hidden');
          const body = {
            name: card.querySelector('#arName').value.trim(),
            topic: card.querySelector('#arTopic').value.trim(),
            description: card.querySelector('#arDescription').value.trim(),
            slowMode: Number(card.querySelector('#arSlow').value || 0),
            locked: card.querySelector('#arLocked').checked,
          };
          if (!isDm && kindSel) body.kind = kindSel.value;
          const password = pwdWrap ? card.querySelector('#arPassword').value : '';
          if (password) {
            if (editing) body.newPassword = password;
            else body.password = password;
          }
          if (editing && card.querySelector('#arClearPassword') && card.querySelector('#arClearPassword').checked) {
            body.clearPassword = true;
          }
          if (!editing && body.kind === 'private' && !password) {
            errEl.textContent = 'Private rooms need a password of at least 4 characters (or choose Public).';
            errEl.classList.remove('hidden');
            return;
          }
          const btn = card.querySelector('#arSave');
          btn.disabled = true;
          try {
            if (editing) {
              await api(`/api/admin/rooms/${room.id}`, { method: 'PATCH', body });
              toast('Room updated.', 'success', 3000);
            } else {
              await api('/api/admin/rooms', { method: 'POST', body });
              toast('Room created.', 'success', 3000);
            }
            closeModal();
            if (onDone) onDone();
          } catch (err) {
            errEl.textContent = err.message || 'Could not save room.';
            errEl.classList.remove('hidden');
          } finally {
            btn.disabled = false;
          }
        });
        setTimeout(() => card.querySelector('#arName').focus(), 20);
      },
    });
  }

  async function deleteRoom(room) {
    const isDm = room.kind === 'dm';
    const ok = await confirmDialog(
      'Delete room',
      isDm
        ? `Delete direct message "${room.name}"? It will disappear from both participants' sidebars.`
        : `Delete "${room.name}"? Members will be disconnected from the room and its messages will no longer be accessible.`,
      'Delete room',
      true
    );
    if (!ok) return;
    try {
      await api(`/api/admin/rooms/${room.id}`, { method: 'DELETE' });
      toast('Room deleted.', 'success', 3000);
      await loadView();
    } catch (err) {
      if (err.status !== 401) toast(err.message || 'Could not delete room.', 'error', 4500);
    }
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------
  async function viewMessages(seq) {
    const root = $('viewRoot');
    root.innerHTML = loadingHtml('Loading messages…');
    const roomsData = await api('/api/admin/rooms');
    if (stale(seq)) return;
    const rooms = roomsData.rooms || [];
    state.roomsCache = rooms;
    const roomOptions = ['<option value="">All rooms</option>']
      .concat(rooms.map((r) => `<option value="${r.id}"${String(state.messages.roomId) === String(r.id) ? ' selected' : ''}>${r.kind === 'dm' ? '💬' : r.kind === 'private' ? '🔒' : '#'} ${esc(r.name || 'Room')} (ID ${r.id})</option>`))
      .join('');
    root.innerHTML = `
      <div class="toolbar">
        <select id="msgRoomFilter" class="filter-select">${roomOptions}</select>
        <input id="msgSearch" class="search-input" type="search" placeholder="Search message text…" value="${esc(state.messages.q)}">
        <button type="button" class="btn small" id="msgSearchBtn">Search</button>
        <button type="button" class="btn small ghost" id="msgClearBtn">Clear filters</button>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th>ID / Time</th><th>Author</th><th>Room</th><th>Message</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="msgBody"><tr><td colspan="6">${loadingHtml('Loading messages…')}</td></tr></tbody>
          </table>
        </div>
        <div class="pagination">
          <span id="msgPageInfo">—</span>
          <div class="row">
            <button type="button" class="btn tiny" id="msgPrevBtn">← Newer</button>
            <button type="button" class="btn tiny" id="msgNextBtn">Older →</button>
          </div>
        </div>
      </div>`;

    const reload = () => loadAdminMessages(seq);
    $('msgRoomFilter').addEventListener('change', (e) => {
      state.messages.roomId = e.target.value;
      state.messages.offset = 0;
      reload();
    });
    const doSearch = () => {
      state.messages.q = $('msgSearch').value.trim();
      state.messages.offset = 0;
      reload();
    };
    $('msgSearchBtn').addEventListener('click', doSearch);
    $('msgSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });
    $('msgClearBtn').addEventListener('click', () => {
      state.messages = { roomId: '', q: '', offset: 0, total: 0 };
      $('msgRoomFilter').value = '';
      $('msgSearch').value = '';
      reload();
    });
    $('msgPrevBtn').addEventListener('click', () => {
      state.messages.offset = Math.max(0, state.messages.offset - 50);
      reload();
    });
    $('msgNextBtn').addEventListener('click', () => {
      if (state.messages.offset + 50 < state.messages.total) {
        state.messages.offset += 50;
        reload();
      }
    });
    await loadAdminMessages(seq);
  }

  async function loadAdminMessages(seq) {
    if (stale(seq)) return;
    const body = $('msgBody');
    if (!body) return;
    body.innerHTML = `<tr><td colspan="6">${loadingHtml('Loading messages…')}</td></tr>`;
    const params = new URLSearchParams({ limit: '50', offset: String(state.messages.offset) });
    if (state.messages.roomId) params.set('roomId', state.messages.roomId);
    if (state.messages.q) params.set('q', state.messages.q);
    let data;
    try {
      data = await api('/api/admin/messages?' + params.toString());
    } catch (err) {
      if (!stale(seq) && $('msgBody')) $('msgBody').innerHTML = `<tr><td colspan="6"><div class="banner warn" style="margin:12px">${esc(err.message || 'Could not load messages.')}</div></td></tr>`;
      return;
    }
    if (stale(seq) || !$('msgBody')) return;
    state.messages.total = Number(data.total) || 0;
    const list = data.messages || [];
    const start = list.length ? state.messages.offset + 1 : 0;
    const end = state.messages.offset + list.length;
    $('msgPageInfo').textContent = list.length ? `Showing ${start}–${end} of ${state.messages.total}` : 'No messages found';
    $('msgPrevBtn').disabled = state.messages.offset <= 0;
    $('msgNextBtn').disabled = state.messages.offset + 50 >= state.messages.total;
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="6"><div class="empty-state">No messages match these filters.</div></td></tr>';
      return;
    }
    body.innerHTML = list.map((m) => {
      const roomLabel = m.roomKind === 'dm' ? 'Direct Message' : (m.roomKind === 'private' ? '🔒 ' : '# ') + (m.roomName || 'Room');
      const content = m.content
        ? esc(m.content)
        : (m.attachment ? `📎 ${esc(m.attachment.name)} (${fmtBytes(m.attachment.size)})` : (m.pollId ? '📊 Poll' : '<em>(empty)</em>'));
      const badges = [];
      if (m.deleted) badges.push('<span class="badge danger">DELETED</span>');
      if (m.pinned) badges.push('<span class="badge info">📌 PINNED</span>');
      if (m.kind === 'poll') badges.push('<span class="badge">POLL</span>');
      if (m.attachment) badges.push('<span class="badge">FILE</span>');
      if (m.editedAt) badges.push('<span class="badge">EDITED</span>');
      const actions = [];
      if (m.deleted) actions.push(`<button type="button" class="btn tiny ok" data-maction="restore" data-mid="${m.id}">Restore</button>`);
      else actions.push(`<button type="button" class="btn tiny danger" data-maction="delete" data-mid="${m.id}">Delete</button>`);
      if (!m.deleted) {
        actions.push(m.pinned
          ? `<button type="button" class="btn tiny" data-maction="unpin" data-mid="${m.id}">Unpin</button>`
          : `<button type="button" class="btn tiny" data-maction="pin" data-mid="${m.id}">Pin</button>`);
      }
      return `<tr>
        <td><div style="font-weight:700">#${m.id}</div><div class="cell-sub">${esc(fmtDateTime(m.createdAt))}</div></td>
        <td><div class="cell-user">${avatarHtml(m)}<div><div class="cell-name">${esc(m.displayName)}</div><div class="cell-sub">@${esc(m.username)} · #${m.userId}</div></div></div></td>
        <td><div class="cell-sub" style="color:var(--text-2)">${esc(roomLabel)}</div><div class="cell-sub">ID ${m.roomId}</div></td>
        <td><div class="cell-content ${m.deleted ? 'deleted' : ''}">${content}</div></td>
        <td><div class="pill-list">${badges.join(' ') || '<span class="badge ok">VISIBLE</span>'}</div></td>
        <td><div class="action-group">${actions.join('')}</div></td>
      </tr>`;
    }).join('');
    body.querySelectorAll('[data-maction]').forEach((btn) => {
      btn.addEventListener('click', () => adminMessageAction(Number(btn.dataset.mid), btn.dataset.maction, () => loadAdminMessages(seq)));
    });
  }

  async function adminMessageAction(messageId, action, reload) {
    if (action === 'delete') {
      const ok = await confirmDialog('Delete message', `Delete message #${messageId}? It will be replaced with "Message deleted" for everyone in the room.`, 'Delete', true);
      if (!ok) return;
    }
    try {
      await api(`/api/admin/messages/${messageId}`, { method: 'PATCH', body: { action } });
      const past = { delete: 'Message deleted.', restore: 'Message restored.', pin: 'Message pinned.', unpin: 'Message unpinned.' };
      toast(past[action] || 'Message updated.', 'success', 2600);
      await reload();
    } catch (err) {
      if (err.status !== 401) toast(err.message || 'Action failed.', 'error', 4500);
    }
  }

  // ---------------------------------------------------------------------------
  // Reports
  // ---------------------------------------------------------------------------
  async function viewReports(seq) {
    const root = $('viewRoot');
    root.innerHTML = loadingHtml('Loading reports…');
    const data = await api('/api/admin/reports?status=' + encodeURIComponent(state.reportsStatus));
    if (stale(seq)) return;
    const reports = data.reports || [];
    if (state.reportsStatus === 'open') {
      state.openReports = reports.length;
      updateReportBadge();
    }
    const statusBadge = (status) => status === 'open' ? '<span class="badge danger">OPEN</span>' : status === 'resolved' ? '<span class="badge ok">RESOLVED</span>' : '<span class="badge">DISMISSED</span>';
    root.innerHTML = `
      <div class="toolbar">
        <select id="reportStatusFilter" class="filter-select">
          <option value="open"${state.reportsStatus === 'open' ? ' selected' : ''}>Open reports</option>
          <option value="resolved"${state.reportsStatus === 'resolved' ? ' selected' : ''}>Resolved</option>
          <option value="dismissed"${state.reportsStatus === 'dismissed' ? ' selected' : ''}>Dismissed</option>
          <option value="all"${state.reportsStatus === 'all' ? ' selected' : ''}>All reports</option>
        </select>
        <button type="button" class="btn small" id="reportsRefreshBtn">Refresh</button>
        <span class="spacer"></span>
        <span class="muted" style="font-size:12.5px">${reports.length} report${reports.length === 1 ? '' : 's'}</span>
      </div>
      <div id="reportsList">
        ${reports.length ? reports.map((rp) => {
          const deleteChecked = rp.status === 'open';
          const actions = [];
          if (rp.status !== 'open') {
            actions.push(`<button type="button" class="btn tiny" data-ra="reopen" data-rid="${rp.id}">Reopen</button>`);
            if (!rp.message.deleted) actions.push(`<button type="button" class="btn tiny danger" data-ra="delete-msg" data-rid="${rp.id}" data-mid="${rp.message.id}">Delete message</button>`);
          } else {
            actions.push(`<label class="checkbox-field" style="font-size:12px"><input type="checkbox" id="rpDel-${rp.id}"><span>Also delete message</span></label>`);
            actions.push(`<button type="button" class="btn tiny ok" data-ra="resolve" data-rid="${rp.id}">✓ Resolve</button>`);
            actions.push(`<button type="button" class="btn tiny" data-ra="dismiss" data-rid="${rp.id}">Dismiss</button>`);
          }
          return `<div class="report-card">
            <div class="report-head">
              ${statusBadge(rp.status)}
              <strong>Report #${rp.id}</strong>
              <span class="muted" style="font-size:12px">${esc(fmtDateTime(rp.createdAt))}</span>
              <span class="spacer"></span>
              ${rp.message.deleted ? '<span class="badge danger">MESSAGE DELETED</span>' : ''}
              ${rp.resolvedBy ? `<span class="muted" style="font-size:12px">by ${esc(rp.resolvedBy)}</span>` : ''}
            </div>
            <div class="report-body">
              <div><span class="muted" style="font-size:12px">Reason:</span> <strong>${esc(rp.reason)}</strong></div>
              <div class="report-meta">
                <span>Reporter: ${esc(rp.reporter.displayName)} (@${esc(rp.reporter.username)})</span>
                <span>Author: ${esc(rp.message.authorDisplayName)} (@${esc(rp.message.authorUsername)})</span>
                <span>Room: ${rp.message.roomKind === 'dm' ? 'Direct Message' : (rp.message.roomKind === 'private' ? '🔒 ' : '# ') + esc(rp.message.roomName || 'Room')}</span>
                <span>Message #${rp.message.id} · ${esc(fmtDateTime(rp.message.createdAt))}</span>
              </div>
              <div class="report-quote ${rp.message.deleted ? 'deleted' : ''}">${rp.message.deleted ? '<em>Message deleted</em>' : (rp.message.content ? esc(rp.message.content) : '<em>(no text content)</em>')}</div>
              <div class="report-actions">${actions.join('')}</div>
            </div>
          </div>`;
        }).join('') : '<div class="card"><div class="empty-state">🎉 No reports in this queue.</div></div>'}
      </div>`;
    $('reportStatusFilter').addEventListener('change', (e) => {
      state.reportsStatus = e.target.value;
      loadView();
    });
    $('reportsRefreshBtn').addEventListener('click', () => loadView());
    root.querySelectorAll('[data-ra]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const rid = Number(btn.dataset.rid);
        const action = btn.dataset.ra;
        const rp = reports.find((r) => r.id === rid);
        if (!rp) return;
        try {
          if (action === 'reopen') {
            await api(`/api/admin/reports/${rid}`, { method: 'PATCH', body: { status: 'open' } });
            toast('Report reopened.', 'success', 2500);
          } else if (action === 'delete-msg') {
            await adminMessageAction(Number(btn.dataset.mid), 'delete', async () => {});
            await loadView();
            return;
          } else {
            const status = action === 'resolve' ? 'resolved' : 'dismissed';
            const checkbox = $(`rpDel-${rid}`);
            const deleteMessage = !!(checkbox && checkbox.checked);
            await api(`/api/admin/reports/${rid}`, { method: 'PATCH', body: { status, deleteMessage } });
            toast(`Report ${status}${deleteMessage ? ' and message deleted' : ''}.`, 'success', 3000);
          }
          await loadView();
        } catch (err) {
          if (err.status !== 401) toast(err.message || 'Action failed.', 'error', 4500);
        }
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Announcements
  // ---------------------------------------------------------------------------
  async function viewAnnouncements(seq) {
    const root = $('viewRoot');
    const data = await api('/api/admin/announcements');
    if (stale(seq)) return;
    const list = data.announcements || [];
    root.innerHTML = `
      <div class="card">
        <div class="card-head"><h3>New announcement</h3><span class="badge info">Shown as a banner in chat</span></div>
        <div class="card-body">
          <div class="stack">
            <label class="field">
              <span>Announcement text</span>
              <textarea id="annText" maxlength="300" placeholder="e.g. Game night starts at 8pm UTC!"></textarea>
            </label>
            <div class="form-grid">
              <label class="field">
                <span>Level</span>
                <select id="annLevel">
                  <option value="info">Info (blue)</option>
                  <option value="success">Success (green)</option>
                  <option value="warn">Warning (yellow)</option>
                </select>
              </label>
              <label class="field">
                <span>Expires after minutes (0 = never)</span>
                <input id="annExpires" type="number" min="0" max="525600" value="0">
              </label>
            </div>
            <div id="annError" class="form-error hidden"></div>
            <div><button type="button" class="btn primary" id="annCreateBtn">📢 Publish announcement</button></div>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h3>All announcements</h3><span class="muted" style="font-size:12px">${list.length} total</span></div>
        <div class="card-body">
          ${list.length ? list.map((a) => `<div class="announcement-card">
            <div class="announcement-top">
              <span class="badge ${a.active && !a.expired ? 'ok' : 'warn'}">${a.expired ? 'EXPIRED' : (a.active ? 'ACTIVE' : 'INACTIVE')}</span>
              <span class="badge ${a.level === 'warn' ? 'warn' : a.level === 'success' ? 'ok' : 'info'}">${esc(String(a.level || 'info').toUpperCase())}</span>
              <span class="muted" style="font-size:11.5px">by ${esc(a.createdByName || 'System')} · ${esc(fmtDateTime(a.createdAt))}${a.expiresAt ? ` · ${a.expired ? 'expired' : 'expires'} ${esc(fmtDateTime(a.expiresAt))}` : ' · no expiry'}</span>
              <span class="spacer"></span>
              <button type="button" class="btn tiny" data-ann-toggle="${a.id}" data-active="${a.active ? '1' : '0'}">${a.active ? 'Deactivate' : 'Activate'}</button>
              <button type="button" class="btn tiny danger" data-ann-delete="${a.id}">Delete</button>
            </div>
            <div class="announcement-text">${esc(a.text)}</div>
          </div>`).join('') : '<div class="empty-state">No announcements yet. Publish one above to greet your users.</div>'}
        </div>
      </div>`;
    $('annCreateBtn').addEventListener('click', async () => {
      const errEl = $('annError');
      errEl.classList.add('hidden');
      const body = {
        text: $('annText').value.trim(),
        level: $('annLevel').value,
        expiresInMinutes: Number($('annExpires').value || 0),
      };
      if (!body.text) {
        errEl.textContent = 'Announcement text is required.';
        errEl.classList.remove('hidden');
        return;
      }
      const btn = $('annCreateBtn');
      btn.disabled = true;
      try {
        await api('/api/admin/announcements', { method: 'POST', body });
        toast('Announcement published.', 'success', 3000);
        await loadView();
      } catch (err) {
        errEl.textContent = err.message || 'Could not publish announcement.';
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
    root.querySelectorAll('[data-ann-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.annToggle);
        const active = btn.dataset.active !== '1';
        try {
          await api(`/api/admin/announcements/${id}`, { method: 'PATCH', body: { active } });
          toast(active ? 'Announcement activated.' : 'Announcement deactivated.', 'success', 2500);
          await loadView();
        } catch (err) {
          if (err.status !== 401) toast(err.message || 'Action failed.', 'error', 4500);
        }
      });
    });
    root.querySelectorAll('[data-ann-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.annDelete);
        const ok = await confirmDialog('Delete announcement', 'Remove this announcement permanently?', 'Delete', true);
        if (!ok) return;
        try {
          await api(`/api/admin/announcements/${id}`, { method: 'DELETE' });
          toast('Announcement deleted.', 'success', 2500);
          await loadView();
        } catch (err) {
          if (err.status !== 401) toast(err.message || 'Action failed.', 'error', 4500);
        }
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Broadcast
  // ---------------------------------------------------------------------------
  function renderBroadcast(seq) {
    if (stale(seq)) return;
    const root = $('viewRoot');
    root.innerHTML = `
      <div class="card">
        <div class="card-head"><h3>Send a live broadcast</h3><span class="badge info">One-time toast</span></div>
        <div class="card-body">
          <div class="banner">Broadcasts appear instantly as a highlighted toast to every user who is currently connected. They are not stored in the chat history. Use announcements for persistent banners.</div>
          <div class="stack">
            <label class="field">
              <span>Message</span>
              <textarea id="bcText" maxlength="300" placeholder="e.g. Server maintenance in 10 minutes!"></textarea>
            </label>
            <label class="field" style="max-width:260px">
              <span>Level</span>
              <select id="bcLevel">
                <option value="info">Info (blue)</option>
                <option value="success">Success (green)</option>
                <option value="warn">Warning (yellow)</option>
              </select>
            </label>
            <div id="bcError" class="form-error hidden"></div>
            <div class="row">
              <button type="button" class="btn primary" id="bcSendBtn">📡 Send broadcast</button>
              <span id="bcResult" class="muted" style="font-size:12.5px"></span>
            </div>
          </div>
        </div>
      </div>`;
    $('bcSendBtn').addEventListener('click', async () => {
      const errEl = $('bcError');
      errEl.classList.add('hidden');
      const btn = $('bcSendBtn');
      const text = $('bcText').value.trim();
      if (!text) {
        errEl.textContent = 'Broadcast text is required.';
        errEl.classList.remove('hidden');
        return;
      }
      const ok = await confirmDialog('Send broadcast', `Send this to everyone online?\n\n"${text}"`, 'Send', false);
      if (!ok) return;
      btn.disabled = true;
      try {
        const data = await api('/api/admin/broadcast', { method: 'POST', body: { text, level: $('bcLevel').value } });
        $('bcText').value = '';
        $('bcResult').textContent = `Delivered to ${data.delivered || 0} live connection${data.delivered === 1 ? '' : 's'}.`;
        toast('Broadcast sent.', 'success', 3000);
      } catch (err) {
        errEl.textContent = err.message || 'Could not send broadcast.';
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  async function viewSettings(seq) {
    const root = $('viewRoot');
    root.innerHTML = loadingHtml('Loading settings…');
    const data = await api('/api/admin/settings');
    if (stale(seq)) return;
    const s = data.settings || {};
    const check = (id, label, checked, hint) => `
      <div class="settings-check">
        <label class="checkbox-field"><input type="checkbox" id="${id}"${checked ? ' checked' : ''}><span>${esc(label)}</span></label>
        <div class="hint">${esc(hint)}</div>
      </div>`;
    root.innerHTML = `
      <form id="settingsForm" class="stack" style="gap:0" autocomplete="off">
        <div class="card">
          <div class="card-head"><h3>General</h3></div>
          <div class="card-body">
            <div class="settings-section">
              <div class="form-grid">
                <label class="field">
                  <span>Site name</span>
                  <input id="setSiteName" type="text" maxlength="60" value="${esc(s.siteName || '')}">
                </label>
                <label class="field">
                  <span>Default slow mode for new rooms (seconds)</span>
                  <input id="setDefaultSlowMode" type="number" min="0" max="3600" value="${Number(s.defaultSlowMode) || 0}">
                </label>
                <label class="field full">
                  <span>Welcome message</span>
                  <textarea id="setWelcome" maxlength="300" placeholder="Shown in the general room intro">${esc(s.welcomeMessage || '')}</textarea>
                </label>
              </div>
            </div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h3>Access &amp; features</h3></div>
          <div class="card-body">
            <div class="settings-section">
              <div class="settings-check-grid">
                ${check('setRegistration', 'Registration open', s.registrationEnabled, 'Allow new users to create accounts.')}
                ${check('setMaintenance', 'Maintenance mode', s.maintenanceMode, 'Only administrators can sign in and connect while enabled.')}
                ${check('setRoomCreation', 'Allow room creation', s.allowRoomCreation, 'Let regular users create their own rooms.')}
                ${check('setAttachments', 'Allow attachments', s.allowAttachments, 'Let users upload files and images with messages.')}
                ${check('setPolls', 'Allow polls', s.allowPolls, 'Let users create polls in messages.')}
                ${check('setProfanity', 'Profanity filter', s.profanityFilterEnabled, 'Replace configured words in new and edited messages.')}
              </div>
            </div>
            <div class="settings-section">
              <div class="form-grid">
                <label class="field">
                  <span>Max message length (100–8000 characters)</span>
                  <input id="setMaxMsg" type="number" min="100" max="8000" value="${Number(s.maxMessageLength) || 2000}">
                </label>
                <label class="field">
                  <span>Max attachment size (16–1024 KB)</span>
                  <input id="setMaxAtt" type="number" min="16" max="1024" value="${Number(s.maxAttachmentKB) || 256}">
                </label>
                <label class="field full">
                  <span>Filtered words <span class="muted" style="font-weight:400">(one per line or comma separated)</span></span>
                  <textarea id="setProfanityWords" maxlength="4000" placeholder="badword&#10;anotherword">${esc(s.profanityWords || '')}</textarea>
                </label>
              </div>
            </div>
          </div>
        </div>
        <div id="setError" class="form-error hidden"></div>
        <div class="row" style="margin-bottom:8px">
          <button type="submit" class="btn primary" id="setSaveBtn">Save settings</button>
          <button type="button" class="btn ghost" id="setReloadBtn">Discard changes</button>
          <span class="muted" style="font-size:12px">Changes apply immediately to connected users.</span>
        </div>
      </form>
      <div class="card">
        <div class="card-head"><h3>Security notes</h3></div>
        <div class="card-body stack" style="gap:6px">
          <div class="modal-note">The admin username and password come from the <span class="mono">ADMIN_USERNAME</span> variable and <span class="mono">ADMIN_PASSWORD</span> secret. The admin password cannot be changed from this console — use <span class="mono">wrangler secret put ADMIN_PASSWORD</span> and redeploy/update the secret.</div>
          <div class="modal-note">Other administrators can be promoted from the Users tab. To protect the last administrator, the final admin cannot be demoted.</div>
        </div>
      </div>`;

    $('setReloadBtn').addEventListener('click', () => loadView());
    $('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('setError');
      errEl.classList.add('hidden');
      const body = {
        siteName: $('setSiteName').value.trim(),
        welcomeMessage: $('setWelcome').value.trim(),
        defaultSlowMode: Number($('setDefaultSlowMode').value || 0),
        registrationEnabled: $('setRegistration').checked,
        maintenanceMode: $('setMaintenance').checked,
        allowRoomCreation: $('setRoomCreation').checked,
        allowAttachments: $('setAttachments').checked,
        allowPolls: $('setPolls').checked,
        profanityFilterEnabled: $('setProfanity').checked,
        maxMessageLength: Number($('setMaxMsg').value || 2000),
        maxAttachmentKB: Number($('setMaxAtt').value || 256),
        profanityWords: $('setProfanityWords').value,
      };
      if (body.maintenanceMode && !s.maintenanceMode) {
        const ok = await confirmDialog('Enable maintenance mode?', 'All non-admin users will be blocked from signing in and connecting to chat until you turn this off.', 'Enable maintenance', true);
        if (!ok) return;
      }
      const btn = $('setSaveBtn');
      btn.disabled = true;
      try {
        await api('/api/admin/settings', { method: 'PATCH', body });
        toast('Settings saved.', 'success', 3000);
        await loadView();
      } catch (err) {
        errEl.textContent = err.message || 'Could not save settings.';
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Audit log
  // ---------------------------------------------------------------------------
  async function viewAudit(seq) {
    const root = $('viewRoot');
    root.innerHTML = `
      <div class="toolbar">
        <input id="auditSearch" class="search-input" type="search" placeholder="Filter by admin, action, target, details…" value="${esc(state.audit.q)}">
        <button type="button" class="btn small" id="auditSearchBtn">Search</button>
        <button type="button" class="btn small ghost" id="auditClearBtn">Clear</button>
        <span class="spacer"></span>
        <span id="auditCount" class="muted" style="font-size:12.5px"></span>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table class="data">
            <thead><tr><th>Time</th><th>Admin</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
            <tbody id="auditBody"><tr><td colspan="5">${loadingHtml('Loading audit log…')}</td></tr></tbody>
          </table>
        </div>
        <div class="pagination">
          <span id="auditPageInfo">—</span>
          <div class="row">
            <button type="button" class="btn tiny" id="auditPrevBtn">← Newer</button>
            <button type="button" class="btn tiny" id="auditNextBtn">Older →</button>
          </div>
        </div>
      </div>`;
    const doSearch = () => {
      state.audit.q = $('auditSearch').value.trim();
      state.audit.offset = 0;
      loadAdminAudit(seq);
    };
    $('auditSearchBtn').addEventListener('click', doSearch);
    $('auditSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });
    $('auditClearBtn').addEventListener('click', () => {
      state.audit = { q: '', offset: 0, total: 0 };
      $('auditSearch').value = '';
      loadAdminAudit(seq);
    });
    $('auditPrevBtn').addEventListener('click', () => {
      state.audit.offset = Math.max(0, state.audit.offset - 100);
      loadAdminAudit(seq);
    });
    $('auditNextBtn').addEventListener('click', () => {
      if (state.audit.offset + 100 < state.audit.total) {
        state.audit.offset += 100;
        loadAdminAudit(seq);
      }
    });
    await loadAdminAudit(seq);
  }

  async function loadAdminAudit(seq) {
    if (stale(seq)) return;
    const body = $('auditBody');
    if (!body) return;
    body.innerHTML = `<tr><td colspan="5">${loadingHtml('Loading audit log…')}</td></tr>`;
    const params = new URLSearchParams({ limit: '100', offset: String(state.audit.offset) });
    if (state.audit.q) params.set('q', state.audit.q);
    let data;
    try {
      data = await api('/api/admin/audit?' + params.toString());
    } catch (err) {
      if (!stale(seq) && $('auditBody')) $('auditBody').innerHTML = `<tr><td colspan="5"><div class="banner warn" style="margin:12px">${esc(err.message || 'Could not load audit log.')}</div></td></tr>`;
      return;
    }
    if (stale(seq) || !$('auditBody')) return;
    state.audit.total = Number(data.total) || 0;
    const entries = data.entries || [];
    const start = entries.length ? state.audit.offset + 1 : 0;
    const end = state.audit.offset + entries.length;
    $('auditPageInfo').textContent = entries.length ? `Showing ${start}–${end} of ${state.audit.total}` : 'No entries found';
    $('auditCount').textContent = `${state.audit.total} entr${state.audit.total === 1 ? 'y' : 'ies'}`;
    $('auditPrevBtn').disabled = state.audit.offset <= 0;
    $('auditNextBtn').disabled = state.audit.offset + 100 >= state.audit.total;
    if (!entries.length) {
      body.innerHTML = '<tr><td colspan="5"><div class="empty-state">No audit entries match this filter.</div></td></tr>';
      return;
    }
    const actionBadge = (action) => {
      let cls = '';
      if (/(delete|ban|mute|demote|force_logout)/.test(action)) cls = 'danger';
      else if (/(create|promote|restore|unban|unmute|activate)/.test(action)) cls = 'ok';
      else if (/update|broadcast|announcement/.test(action)) cls = 'info';
      return `<span class="badge ${cls}">${esc(action)}</span>`;
    };
    body.innerHTML = entries.map((e) => `<tr>
      <td><div style="font-weight:700">${esc(fmtDateTime(e.createdAt))}</div><div class="cell-sub">${esc(fmtRelative(e.createdAt))}</div></td>
      <td><div class="cell-name">${esc(e.adminName)}</div><div class="cell-sub">${e.adminId ? '#' + e.adminId : 'system'}</div></td>
      <td>${actionBadge(e.action)}</td>
      <td class="mono">${esc(e.target || '—')}</td>
      <td><div class="log-details">${esc(e.details || '')}</div></td>
    </tr>`).join('');
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------
  async function exportAll() {
    try {
      const res = await fetch('/api/admin/export', {
        headers: { authorization: 'Bearer ' + state.token },
      });
      if (res.status === 401) {
        logout('Your admin session expired. Please sign in again.');
        return;
      }
      if (!res.ok) {
        let msg = 'Export failed (' + res.status + ')';
        try { const d = await res.json(); if (d && d.error) msg = d.error; } catch {}
        throw new Error(msg);
      }
      const blob = await res.blob();
      let filename = `wizsper-chat-export-${new Date().toISOString().slice(0, 10)}.json`;
      const cd = res.headers.get('content-disposition') || '';
      const match = /filename="([^"]+)"/.exec(cd);
      if (match) filename = match[1];
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Export downloaded.', 'success', 3000);
    } catch (err) {
      toast(err.message || 'Export failed.', 'error', 4500);
    }
  }

  // ---------------------------------------------------------------------------
  // Wire up + init
  // ---------------------------------------------------------------------------
  function bindEvents() {
    $('adminLoginForm').addEventListener('submit', loginSubmit);
    document.querySelectorAll('#adminNav [data-view]').forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });
    $('adminLogoutBtn').addEventListener('click', async () => {
      try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch {}
      logout();
    });
    $('exportBtn').addEventListener('click', exportAll);
    $('adminMenuBtn').addEventListener('click', () => {
      $('adminSidebar').classList.add('open');
      $('adminBackdrop').classList.add('show');
    });
    $('adminBackdrop').addEventListener('click', closeSidebar);
    $('modalRoot').addEventListener('click', (e) => {
      if (e.target === $('modalRoot')) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('modalRoot').classList.contains('hidden')) closeModal();
    });
  }

  async function init() {
    bindEvents();
    if (!state.token) {
      showLogin();
      return;
    }
    showLogin();
    try {
      const me = await api('/api/me');
      if (!me.user || me.user.role !== 'admin') {
        logout('That account is not an administrator.');
        return;
      }
      state.user = me.user;
      sessionStorage.setItem(USER_KEY, JSON.stringify(me.user));
      enterAdmin();
    } catch (err) {
      if (err.status === 401) return;
      logout(err.message || 'Could not restore your admin session.');
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
