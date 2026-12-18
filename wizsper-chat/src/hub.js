import {
  HttpError,
  applyProfanityFilter,
  cleanText,
  DEFAULT_SETTINGS,
  SESSION_TTL_MS,
  WS_TICKET_TTL_MS,
  SAFE_IMAGE_MIMES,
  MAX_BIO_LENGTH,
  MAX_STATUS_LENGTH,
  errorJson,
  hashPassword,
  json,
  parseSettingValue,
  publicSettings,
  randomHex,
  readJson,
  safeJsonParse,
  sha256Hex,
  validateAttachmentDataUrl,
  validateAvatar,
  validateColor,
  validateDisplayName,
  validateFileMeta,
  validatePassword,
  validatePoll,
  validateUsername,
  verifyPassword,
} from './lib.js';

const USER_COLORS = [
  '#7c5cff', '#ff5ca8', '#ff8a3d', '#f5c542', '#38d39f',
  '#3bb4ff', '#a78bfa', '#fb7185', '#2dd4bf', '#f97316',
];

const WS_TAG = 'chat';

const MESSAGE_SELECT = `
  SELECT m.id, m.room_id, m.user_id, m.content, m.kind, m.reply_to, m.created_at,
         m.edited_at, m.deleted, m.deleted_by, m.pinned, m.pinned_at,
         u.username, u.display_name, u.avatar, u.color, u.role AS user_role,
         ru.username AS reply_username, ru.display_name AS reply_display_name,
         rm.content AS reply_content, rm.deleted AS reply_deleted
  FROM messages m
  JOIN users u ON u.id = m.user_id
  LEFT JOIN messages rm ON rm.id = m.reply_to
  LEFT JOIN users ru ON ru.id = rm.user_id
`;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    avatar TEXT NOT NULL DEFAULT '🙂',
    color TEXT NOT NULL DEFAULT '#7c5cff',
    bio TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL DEFAULT 0,
    muted_until INTEGER NOT NULL DEFAULT 0,
    banned INTEGER NOT NULL DEFAULT 0,
    banned_reason TEXT NOT NULL DEFAULT '',
    banned_at INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'session',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'public',
    created_by INTEGER,
    created_at INTEGER NOT NULL,
    slow_mode INTEGER NOT NULL DEFAULT 0,
    locked INTEGER NOT NULL DEFAULT 0,
    password_hash TEXT,
    password_salt TEXT,
    dm_key TEXT UNIQUE,
    deleted INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS room_members (
    room_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    joined_at INTEGER NOT NULL,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL DEFAULT 'member',
    PRIMARY KEY (room_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'text',
    reply_to INTEGER,
    created_at INTEGER NOT NULL,
    edited_at INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    deleted_by INTEGER,
    pinned INTEGER NOT NULL DEFAULT 0,
    pinned_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    emoji TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji)
  )`,
  `CREATE TABLE IF NOT EXISTS polls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    room_id INTEGER NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    multiple INTEGER NOT NULL DEFAULT 0,
    closed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS poll_votes (
    poll_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    option_index INTEGER NOT NULL,
    PRIMARY KEY (poll_id, user_id, option_index)
  )`,
  `CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    room_id INTEGER NOT NULL,
    reporter_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    resolved_by INTEGER,
    resolved_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_id INTEGER,
    admin_name TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    created_by INTEGER,
    created_at INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_polls_message ON polls(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status)`,
  `CREATE INDEX IF NOT EXISTS idx_room_members_user ON room_members(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
];

const DEFAULT_ROOMS = [
  { slug: 'general', name: 'General', topic: 'Hang out and talk about anything', description: 'The main lobby for Wizsper Chat.' },
  { slug: 'gaming', name: 'Gaming', topic: 'Games, clips, and LFG', description: 'Talk about what you are playing.' },
  { slug: 'off-topic', name: 'Off Topic', topic: 'Anything goes (within the rules)', description: 'Random chats, memes, and side quests.' },
];

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

export class ChatHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.settingsCache = null;
    this.ctx.blockConcurrencyWhile(async () => {
      for (const stmt of SCHEMA) this.ctx.storage.sql.exec(stmt);
      this.seedDefaults();
      this.settingsCache = this.loadSettings();
      await this.ensureAdmin();
      const now = Date.now();
      this.run('DELETE FROM sessions WHERE expires_at < ?', now);
      this.run('DELETE FROM rate_limits WHERE reset_at < ?', now);
    });
  }

  // ---------------------------------------------------------------------------
  // SQL helpers
  // ---------------------------------------------------------------------------
  all(query, ...params) {
    return this.ctx.storage.sql.exec(query, ...params).toArray();
  }

  first(query, ...params) {
    const rows = this.all(query, ...params);
    return rows[0] || null;
  }

  run(query, ...params) {
    this.ctx.storage.sql.exec(query, ...params);
  }

  insert(query, ...params) {
    this.run(query, ...params);
    const row = this.first('SELECT last_insert_rowid() AS id');
    return Number(row.id);
  }

  // ---------------------------------------------------------------------------
  // Seed / settings
  // ---------------------------------------------------------------------------
  seedDefaults() {
    const now = Date.now();
    const roomCount = Number(this.first('SELECT COUNT(*) AS c FROM rooms').c || 0);
    if (roomCount === 0) {
      for (const room of DEFAULT_ROOMS) {
        this.insert(
          'INSERT INTO rooms (slug, name, topic, description, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          room.slug, room.name, room.topic, room.description, 'public', now
        );
      }
    }
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      this.run(
        'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)',
        key, JSON.stringify(value)
      );
    }
  }

  async ensureAdmin() {
    const password = this.env.ADMIN_PASSWORD;
    if (!password) return;
    let username = 'admin';
    try {
      username = validateUsername(this.env.ADMIN_USERNAME || 'admin');
    } catch {
      username = 'admin';
    }
    const existing = this.first('SELECT * FROM users WHERE username = ?', username);
    const hash = await hashPassword(String(password));
    const now = Date.now();
    if (!existing) {
      const adminId = this.insert(
        `INSERT INTO users (username, display_name, password_hash, password_salt, role, avatar, color, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, 'admin', '🛡️', '#7c5cff', ?, ?)`,
        username, 'Administrator', hash.hash, hash.salt, now, now
      );
      const general = this.first("SELECT id FROM rooms WHERE slug = 'general' AND deleted = 0");
      if (general) {
        this.run('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at, role) VALUES (?, ?, ?, ?)', Number(general.id), adminId, now, 'owner');
      }
      return;
    }
    const matches = await verifyPassword(String(password), existing.password_salt, existing.password_hash);
    if (!matches || existing.role !== 'admin' || Number(existing.banned) === 1) {
      this.run(
        "UPDATE users SET password_hash = ?, password_salt = ?, role = 'admin', banned = 0, banned_reason = '' WHERE id = ?",
        hash.hash, hash.salt, Number(existing.id)
      );
      if (!matches) this.run('DELETE FROM sessions WHERE user_id = ?', Number(existing.id));
    }
  }

  loadSettings() {
    const settings = { ...DEFAULT_SETTINGS };
    for (const row of this.all('SELECT key, value FROM settings')) {
      if (row.key in DEFAULT_SETTINGS) {
        const parsed = safeJsonParse(row.value, DEFAULT_SETTINGS[row.key]);
        if (typeof parsed === typeof DEFAULT_SETTINGS[row.key]) settings[row.key] = parsed;
      }
    }
    return settings;
  }

  getSettings() {
    if (!this.settingsCache) this.settingsCache = this.loadSettings();
    return this.settingsCache;
  }

  writeSetting(key, value) {
    this.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key, JSON.stringify(value)
    );
  }

  adminConfigured() {
    return !!this.first("SELECT id FROM users WHERE role = 'admin' AND banned = 0 LIMIT 1");
  }

  // ---------------------------------------------------------------------------
  // User mapping
  // ---------------------------------------------------------------------------
  mapUserRow(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      username: row.username,
      displayName: row.display_name ?? row.displayName ?? row.username,
      avatar: row.avatar || '🙂',
      color: row.color || '#7c5cff',
      role: row.role || 'user',
      bio: row.bio || '',
      status: row.status || '',
      createdAt: Number(row.created_at ?? row.createdAt ?? 0),
      lastSeenAt: Number(row.last_seen_at ?? row.lastSeenAt ?? 0),
      mutedUntil: Number(row.muted_until ?? row.mutedUntil ?? 0),
      banned: !!(row.banned ?? row.isBanned ?? 0),
      bannedReason: row.banned_reason ?? row.bannedReason ?? '',
      bannedAt: Number(row.banned_at ?? row.bannedAt ?? 0),
      messageCount: Number(row.message_count ?? row.messageCount ?? 0),
    };
  }

  selfUser(user) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatar: user.avatar,
      color: user.color,
      role: user.role,
      bio: user.bio,
      status: user.status,
      createdAt: user.createdAt,
      lastSeenAt: user.lastSeenAt,
      mutedUntil: user.mutedUntil,
      messageCount: user.messageCount,
    };
  }

  publicUser(user, online = false) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatar: user.avatar,
      color: user.color,
      role: user.role,
      bio: user.bio,
      status: user.status,
      online,
    };
  }

  adminUser(user, online = false) {
    return {
      ...this.publicUser(user, online),
      createdAt: user.createdAt,
      lastSeenAt: user.lastSeenAt,
      mutedUntil: user.mutedUntil,
      banned: user.banned,
      bannedReason: user.bannedReason,
      bannedAt: user.bannedAt,
      messageCount: user.messageCount,
    };
  }

  getUserRowById(id) {
    return this.first('SELECT * FROM users WHERE id = ?', Number(id));
  }

  getUserById(id) {
    return this.mapUserRow(this.getUserRowById(id));
  }

  // ---------------------------------------------------------------------------
  // Audit log / rate limits
  // ---------------------------------------------------------------------------
  audit(admin, action, target = '', details = '') {
    this.insert(
      'INSERT INTO audit_log (admin_id, admin_name, action, target, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      admin ? admin.id : null,
      admin ? admin.displayName || admin.username || 'admin' : 'system',
      cleanText(action, 80),
      cleanText(target, 120),
      cleanText(details, 600),
      Date.now()
    );
  }

  rateLimited(key, limit, windowMs) {
    const now = Date.now();
    const row = this.first('SELECT count, reset_at FROM rate_limits WHERE key = ?', key);
    if (!row) return 0;
    if (Number(row.reset_at) <= now) {
      this.run("DELETE FROM rate_limits WHERE key = ?", key);
      return 0;
    }
    if (Number(row.count) >= limit) {
      return Math.max(1, Math.ceil((Number(row.reset_at) - now) / 1000));
    }
    return 0;
  }

  bumpRate(key, windowMs) {
    const now = Date.now();
    const row = this.first('SELECT count, reset_at FROM rate_limits WHERE key = ?', key);
    if (!row || Number(row.reset_at) <= now) {
      this.run(
        'INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = excluded.reset_at',
        key, now + windowMs
      );
    } else {
      this.run('UPDATE rate_limits SET count = count + 1 WHERE key = ?', key);
    }
  }

  checkRate(key, limit, windowMs) {
    const retry = this.rateLimited(key, limit, windowMs);
    if (retry) throw new HttpError(`Too many attempts. Try again in ${retry}s.`, 429, 'rate_limited');
    this.bumpRate(key, windowMs);
  }

  clearRate(key) {
    this.run('DELETE FROM rate_limits WHERE key = ?', key);
  }

  // ---------------------------------------------------------------------------
  // Auth / sessions
  // ---------------------------------------------------------------------------
  bearerToken(request) {
    const header = request.headers.get('authorization') || '';
    return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  }

  async createSessionToken(userId, kind = 'session', ttlMs = SESSION_TTL_MS) {
    const token = randomHex(32);
    const hash = await sha256Hex(token);
    const now = Date.now();
    this.run(
      'INSERT INTO sessions (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      hash, Number(userId), kind, now, now + ttlMs
    );
    return token;
  }

  async authenticate(request, { allowBanned = false } = {}) {
    const token = this.bearerToken(request);
    if (!token) throw new HttpError('Authentication required.', 401, 'unauthorized');
    const hash = await sha256Hex(token);
    const row = this.first(
      `SELECT s.token_hash AS sess_token, s.expires_at AS sess_exp, s.kind AS sess_kind, u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
      hash
    );
    if (!row || row.sess_kind !== 'session') {
      throw new HttpError('Session is invalid or expired. Please sign in again.', 401, 'unauthorized');
    }
    if (Number(row.sess_exp) < Date.now()) {
      this.run('DELETE FROM sessions WHERE token_hash = ?', hash);
      throw new HttpError('Session is invalid or expired. Please sign in again.', 401, 'unauthorized');
    }
    const user = this.mapUserRow(row);
    if (user.banned && !allowBanned) {
      throw new HttpError('Your account has been banned.' + (user.bannedReason ? ` Reason: ${user.bannedReason}` : ''), 403, 'banned');
    }
    return { user, tokenHash: hash };
  }

  async requireAdmin(request) {
    const auth = await this.authenticate(request);
    if (auth.user.role !== 'admin') throw new HttpError('Admin access required.', 403, 'forbidden');
    return auth;
  }

  // ---------------------------------------------------------------------------
  // Room helpers
  // ---------------------------------------------------------------------------
  getRoomRow(roomId) {
    const id = Number(roomId);
    if (!Number.isFinite(id)) return null;
    return this.first('SELECT * FROM rooms WHERE id = ? AND deleted = 0', id);
  }

  getMembership(roomId, userId) {
    return this.first(
      'SELECT room_id, user_id, joined_at, last_read_message_id, role FROM room_members WHERE room_id = ? AND user_id = ?',
      Number(roomId), Number(userId)
    );
  }

  requireRoomMember(roomId, userId) {
    const room = this.getRoomRow(roomId);
    if (!room) throw new HttpError('Room not found.', 404, 'room_not_found');
    const member = this.getMembership(roomId, userId);
    if (!member) throw new HttpError('You must join this room first.', 403, 'not_member');
    return { room, member };
  }

  getRoomMemberIds(roomId) {
    return this.all('SELECT user_id FROM room_members WHERE room_id = ?', Number(roomId))
      .map(r => Number(r.user_id));
  }

  roomSummary(room, viewerId, onlineSet = null) {
    const roomId = Number(room.id);
    const viewer = Number(viewerId);
    const membership = this.getMembership(roomId, viewer);
    const joined = !!membership;
    const memberCount = Number(this.first('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', roomId).c || 0);
    let unread = 0;
    if (membership) {
      const lastRead = Number(membership.last_read_message_id || 0);
      unread = Number(this.first(
        'SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND id > ? AND user_id != ? AND deleted = 0',
        roomId, lastRead, viewer
      ).c || 0);
    }
    const last = this.first(
      `SELECT m.id, m.user_id, m.content, m.kind, m.deleted, m.created_at, u.username, u.display_name
       FROM messages m JOIN users u ON u.id = m.user_id
       WHERE m.room_id = ? ORDER BY m.id DESC LIMIT 1`,
      roomId
    );
    let lastMessage = null;
    if (last) {
      let preview = '';
      if (Number(last.deleted) === 1) preview = 'Message deleted';
      else if (last.kind === 'poll') preview = 'Poll: ' + String(last.content || '');
      else if (last.kind === 'file' && !last.content) preview = '📎 Attachment';
      else preview = String(last.content || '');
      lastMessage = {
        id: Number(last.id),
        userId: Number(last.user_id),
        username: last.username,
        displayName: last.display_name,
        content: preview.slice(0, 90),
        createdAt: Number(last.created_at),
        deleted: Number(last.deleted) === 1,
      };
    }
    let dmPartner = null;
    if (room.kind === 'dm') {
      const other = this.first(
        `SELECT u.* FROM room_members rm JOIN users u ON u.id = rm.user_id
         WHERE rm.room_id = ? AND rm.user_id != ? LIMIT 1`,
        roomId, viewer
      );
      if (other) {
        dmPartner = this.publicUser(this.mapUserRow(other), onlineSet ? onlineSet.has(Number(other.id)) : false);
      }
    }
    const pinnedCount = Number(this.first(
      'SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND pinned = 1 AND deleted = 0', roomId
    ).c || 0);
    return {
      id: roomId,
      slug: room.slug,
      name: room.kind === 'dm' ? (dmPartner ? dmPartner.displayName : 'Direct Message') : room.name,
      rawName: room.name,
      topic: room.topic || '',
      description: room.description || '',
      kind: room.kind,
      createdBy: room.created_by ? Number(room.created_by) : null,
      createdAt: Number(room.created_at),
      slowMode: Number(room.slow_mode || 0),
      locked: Number(room.locked) === 1,
      joined,
      memberCount,
      unread,
      lastMessage,
      dmPartner,
      passwordRequired: room.kind === 'private' && !!room.password_hash,
      pinnedCount,
    };
  }

  getRoomsForUser(user) {
    const onlineSet = new Set(this.getOnlineIds());
    const rows = this.all(
      `SELECT r.* FROM rooms r
       WHERE r.deleted = 0 AND (
         r.kind = 'public' OR EXISTS (
           SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = ?
         )
       )`,
      Number(user.id)
    );
    const rooms = rows.map(r => this.roomSummary(r, user.id, onlineSet));
    const order = { public: 0, private: 1, dm: 2 };
    rooms.sort((a, b) => {
      const ka = order[a.kind] ?? 9;
      const kb = order[b.kind] ?? 9;
      if (ka !== kb) return ka - kb;
      if (a.kind === 'dm') {
        const la = a.lastMessage ? a.lastMessage.createdAt : 0;
        const lb = b.lastMessage ? b.lastMessage.createdAt : 0;
        return lb - la || a.name.localeCompare(b.name);
      }
      return a.name.localeCompare(b.name);
    });
    return rooms;
  }

  joinRoom(roomId, userId, role = 'member') {
    this.run(
      'INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at, role) VALUES (?, ?, ?, ?)',
      Number(roomId), Number(userId), Date.now(), role
    );
  }

  // ---------------------------------------------------------------------------
  // Message serialization
  // ---------------------------------------------------------------------------
  serializeMessageRows(rows, viewerId, { includeDeletedContent = false } = {}) {
    if (!rows.length) return [];
    const viewer = Number(viewerId);
    const ids = rows.map(r => Number(r.id));
    const placeholders = ids.map(() => '?').join(',');

    const reactionsByMsg = new Map();
    const reactionRows = this.all(
      `SELECT message_id, emoji, user_id FROM reactions WHERE message_id IN (${placeholders})
       ORDER BY message_id, emoji, user_id`,
      ...ids
    );
    for (const r of reactionRows) {
      const mid = Number(r.message_id);
      if (!reactionsByMsg.has(mid)) reactionsByMsg.set(mid, new Map());
      const emojiMap = reactionsByMsg.get(mid);
      if (!emojiMap.has(r.emoji)) emojiMap.set(r.emoji, []);
      emojiMap.get(r.emoji).push(Number(r.user_id));
    }
    const reactionsOut = new Map();
    for (const [mid, emojiMap] of reactionsByMsg) {
      const list = [...emojiMap.entries()].map(([emoji, uids]) => ({
        emoji,
        count: uids.length,
        me: uids.includes(viewer),
        userIds: uids,
      }));
      list.sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
      reactionsOut.set(mid, list);
    }

    const attachmentsByMsg = new Map();
    for (const r of this.all(
      `SELECT id, message_id, name, mime, size FROM attachments WHERE message_id IN (${placeholders})`, ...ids
    )) {
      attachmentsByMsg.set(Number(r.message_id), {
        id: Number(r.id),
        name: r.name,
        mime: r.mime,
        size: Number(r.size),
      });
    }

    const pollsByMsg = new Map();
    const pollRows = this.all(
      `SELECT id, message_id, question, options, multiple, closed FROM polls WHERE message_id IN (${placeholders})`, ...ids
    );
    if (pollRows.length) {
      const pollIds = pollRows.map(p => Number(p.id));
      const pollPlaceholders = pollIds.map(() => '?').join(',');
      const votes = this.all(
        `SELECT poll_id, user_id, option_index FROM poll_votes WHERE poll_id IN (${pollPlaceholders})`, ...pollIds
      );
      const voteMap = new Map();
      for (const p of pollRows) {
        const len = safeJsonParse(p.options, []).length;
        voteMap.set(Number(p.id), {
          voters: Array.from({ length: len }, () => []),
          my: [],
        });
      }
      for (const v of votes) {
        const entry = voteMap.get(Number(v.poll_id));
        if (!entry) continue;
        const idx = Number(v.option_index);
        if (idx >= 0 && idx < entry.voters.length) {
          const uid = Number(v.user_id);
          entry.voters[idx].push(uid);
          if (uid === viewer) entry.my.push(idx);
        }
      }
      for (const p of pollRows) {
        const options = safeJsonParse(p.options, []).map(String);
        const entry = voteMap.get(Number(p.id));
        const voters = entry ? entry.voters : Array.from({ length: options.length }, () => []);
        const counts = voters.map(list => list.length);
        pollsByMsg.set(Number(p.message_id), {
          id: Number(p.id),
          question: p.question,
          options,
          multiple: Number(p.multiple) === 1,
          closed: Number(p.closed) === 1,
          votes: counts,
          voters,
          totalVotes: counts.reduce((a, b) => a + b, 0),
          myVotes: entry ? entry.my : [],
        });
      }
    }

    return rows.map(row => {
      const id = Number(row.id);
      const deleted = Number(row.deleted) === 1;
      let content = deleted && !includeDeletedContent ? '' : String(row.content || '');
      return {
        id,
        roomId: Number(row.room_id),
        userId: Number(row.user_id),
        username: row.username,
        displayName: row.display_name ?? row.username,
        avatar: row.avatar || '🙂',
        color: row.color || '#7c5cff',
        userRole: row.user_role || 'user',
        content,
        kind: row.kind || 'text',
        replyTo: row.reply_to ? Number(row.reply_to) : null,
        replyPreview: row.reply_to ? {
          id: Number(row.reply_to),
          username: row.reply_username || 'unknown',
          displayName: row.reply_display_name || row.reply_username || 'Unknown',
          content: Number(row.reply_deleted) === 1 ? '' : String(row.reply_content || '').slice(0, 160),
          deleted: Number(row.reply_deleted) === 1,
        } : null,
        createdAt: Number(row.created_at),
        editedAt: Number(row.edited_at || 0),
        deleted,
        deletedBy: row.deleted_by ? Number(row.deleted_by) : null,
        pinned: Number(row.pinned) === 1,
        pinnedAt: Number(row.pinned_at || 0),
        reactions: reactionsOut.get(id) || [],
        attachment: deleted && !includeDeletedContent ? null : (attachmentsByMsg.get(id) || null),
        poll: deleted && !includeDeletedContent ? null : (pollsByMsg.get(id) || null),
      };
    });
  }

  getMessageById(messageId, viewerId, opts = {}) {
    const row = this.first(MESSAGE_SELECT + ' WHERE m.id = ? LIMIT 1', Number(messageId));
    if (!row) return null;
    return this.serializeMessageRows([row], viewerId, opts)[0] || null;
  }

  getRoomMessages(roomId, viewerId, { before = null, limit = 50 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const rows = before
      ? this.all(
          MESSAGE_SELECT + ' WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?',
          Number(roomId), Number(before), safeLimit + 1
        )
      : this.all(
          MESSAGE_SELECT + ' WHERE m.room_id = ? ORDER BY m.id DESC LIMIT ?',
          Number(roomId), safeLimit + 1
        );
    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    pageRows.reverse();
    return { messages: this.serializeMessageRows(pageRows, viewerId), hasMore };
  }

  getRoomPinned(roomId, viewerId) {
    const rows = this.all(
      MESSAGE_SELECT + ' WHERE m.room_id = ? AND m.pinned = 1 AND m.deleted = 0 ORDER BY m.pinned_at DESC, m.id DESC LIMIT 50',
      Number(roomId)
    );
    return this.serializeMessageRows(rows, viewerId);
  }

  getActiveAnnouncements() {
    const now = Date.now();
    return this.all(
      'SELECT * FROM announcements WHERE active = 1 AND (expires_at = 0 OR expires_at > ?) ORDER BY id DESC LIMIT 10',
      now
    ).map(a => ({
      id: Number(a.id),
      text: a.text,
      level: a.level,
      active: true,
      createdAt: Number(a.created_at),
      expiresAt: Number(a.expires_at),
    }));
  }

  // ---------------------------------------------------------------------------
  // WebSocket sockets & broadcasts
  // ---------------------------------------------------------------------------
  getSockets() {
    try {
      return this.ctx.getWebSockets(WS_TAG);
    } catch {
      return [];
    }
  }

  socketInfo(ws) {
    try {
      return ws.deserializeAttachment() || {};
    } catch {
      return {};
    }
  }

  sendSocket(ws, payload) {
    try {
      ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  sendToUser(userId, payload) {
    const target = Number(userId);
    let sent = 0;
    for (const ws of this.getSockets()) {
      const info = this.socketInfo(ws);
      if (Number(info.userId) === target && this.sendSocket(ws, payload)) sent++;
    }
    return sent;
  }

  broadcastUsers(userIds, payload, { excludeUserId = null } = {}) {
    const allowed = new Set(userIds.map(Number));
    const exclude = excludeUserId == null ? null : Number(excludeUserId);
    let sent = 0;
    for (const ws of this.getSockets()) {
      const info = this.socketInfo(ws);
      const uid = Number(info.userId);
      if (!allowed.has(uid) || (exclude != null && uid === exclude)) continue;
      if (this.sendSocket(ws, payload)) sent++;
    }
    return sent;
  }

  broadcastAll(payload) {
    let sent = 0;
    for (const ws of this.getSockets()) {
      if (this.sendSocket(ws, payload)) sent++;
    }
    return sent;
  }

  broadcastAdmins(payload) {
    let sent = 0;
    for (const ws of this.getSockets()) {
      const info = this.socketInfo(ws);
      if (info.isAdmin && this.sendSocket(ws, payload)) sent++;
    }
    return sent;
  }

  broadcastRoom(roomId, payload) {
    const memberIds = this.getRoomMemberIds(roomId);
    return this.broadcastUsers(memberIds, payload);
  }

  broadcastPresence() {
    const online = this.getOnlineIds();
    this.broadcastAll({ type: 'presence', online, count: online.length });
  }

  broadcastRoomsChanged() {
    this.broadcastAll({ type: 'rooms:changed' });
  }

  broadcastAnnouncements() {
    this.broadcastAll({ type: 'announcements', announcements: this.getActiveAnnouncements() });
  }

  getOnlineIds() {
    const set = new Set();
    for (const ws of this.getSockets()) {
      if (ws.readyState !== undefined && ws.readyState !== 1) continue;
      const info = this.socketInfo(ws);
      if (info.userId) set.add(Number(info.userId));
    }
    return [...set];
  }

  touchLastSeen(userId) {
    this.run('UPDATE users SET last_seen_at = ? WHERE id = ?', Date.now(), Number(userId));
  }

  refreshAdminFlag(userId, isAdmin) {
    const target = Number(userId);
    for (const ws of this.getSockets()) {
      const info = this.socketInfo(ws);
      if (Number(info.userId) !== target) continue;
      try {
        ws.serializeAttachment({ ...info, isAdmin: !!isAdmin });
      } catch {}
    }
  }

  disconnectUser(userId, { code = 4001, reason = '', payload = null } = {}) {
    const target = Number(userId);
    let count = 0;
    for (const ws of this.getSockets()) {
      const info = this.socketInfo(ws);
      if (Number(info.userId) !== target) continue;
      if (payload) this.sendSocket(ws, payload);
      try {
        ws.close(code, reason.slice(0, 120));
      } catch {}
      count++;
    }
    return count;
  }

  broadcastUserUpdate(user) {
    this.broadcastAll({ type: 'user:update', user: this.publicUser(user) });
  }

  // ---------------------------------------------------------------------------
  // WebSocket upgrade + hibernation handlers
  // ---------------------------------------------------------------------------
  async handleWebSocket(request, url) {
    if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
      throw new HttpError('Expected WebSocket upgrade.', 426);
    }
    const ticket = url.searchParams.get('ticket') || '';
    if (!ticket) throw new HttpError('Missing WebSocket ticket.', 401, 'unauthorized');
    const hash = await sha256Hex(ticket);
    const ticketRow = this.first(
      "SELECT token_hash, user_id, expires_at FROM sessions WHERE token_hash = ? AND kind = 'ws'",
      hash
    );
    if (!ticketRow || Number(ticketRow.expires_at) < Date.now()) {
      if (ticketRow) this.run('DELETE FROM sessions WHERE token_hash = ?', hash);
      throw new HttpError('WebSocket ticket is invalid or expired.', 401, 'unauthorized');
    }
    this.run('DELETE FROM sessions WHERE token_hash = ?', hash);
    const userRow = this.getUserRowById(ticketRow.user_id);
    if (!userRow) throw new HttpError('Account not found.', 401, 'unauthorized');
    const user = this.mapUserRow(userRow);
    if (user.banned) {
      throw new HttpError('Your account has been banned.', 403, 'banned');
    }
    const settings = this.getSettings();
    if (settings.maintenanceMode && user.role !== 'admin') {
      throw new HttpError('The site is in maintenance mode.', 503, 'maintenance');
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [WS_TAG]);
    server.serializeAttachment({ userId: user.id, isAdmin: user.role === 'admin' });
    this.touchLastSeen(user.id);
    const online = this.getOnlineIds();
    this.sendSocket(server, {
      type: 'hello',
      user: this.selfUser(user),
      online,
      count: online.length,
      settings: publicSettings(settings),
      announcements: this.getActiveAnnouncements(),
    });
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let data;
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!data || typeof data.type !== 'string') return;
    const info = this.socketInfo(ws);
    const userId = Number(info.userId || 0);
    if (!userId) return;
    const userRow = this.getUserRowById(userId);
    if (!userRow) {
      try { ws.close(4001, 'Account unavailable'); } catch {}
      return;
    }
    const user = this.mapUserRow(userRow);
    if (user.banned) {
      this.sendSocket(ws, { type: 'force-logout', reason: 'banned', message: 'Your account has been banned.' });
      try { ws.close(4001, 'Banned'); } catch {}
      return;
    }
    try {
      this.handleWsEvent(user, data);
    } catch (err) {
      const messageText = err instanceof HttpError ? err.message : 'Something went wrong.';
      if (!(err instanceof HttpError)) console.error('WS handler error', err);
      this.sendSocket(ws, {
        type: 'error',
        message: messageText,
        code: err instanceof HttpError ? err.code : 'error',
        tempId: data.tempId ? String(data.tempId) : null,
      });
    }
  }

  async webSocketClose(ws, code, reason) {
    const info = this.socketInfo(ws);
    if (info.userId) this.touchLastSeen(info.userId);
    this.broadcastPresence();
  }

  async webSocketError(ws) {
    const info = this.socketInfo(ws);
    if (info.userId) this.touchLastSeen(info.userId);
    this.broadcastPresence();
  }

  handleWsEvent(user, data) {
    this.touchLastSeen(user.id);
    switch (data.type) {
      case 'ping':
        this.sendToUser(user.id, { type: 'pong', t: Date.now() });
        break;
      case 'typing':
        this.wsTyping(user, data);
        break;
      case 'read':
        this.wsRead(user, data);
        break;
      case 'send':
        this.wsSend(user, data);
        break;
      case 'react':
        this.wsReact(user, data);
        break;
      case 'edit':
        this.wsEdit(user, data);
        break;
      case 'delete':
        this.wsDelete(user, data);
        break;
      case 'pin':
        this.wsPin(user, data);
        break;
      case 'vote':
        this.wsVote(user, data);
        break;
      case 'report':
        this.wsReport(user, data);
        break;
      default:
        throw new HttpError('Unknown WebSocket event.', 400);
    }
  }

  // ---------------------------------------------------------------------------
  // WebSocket event handlers
  // ---------------------------------------------------------------------------
  wsTyping(user, data) {
    const { room } = this.requireRoomMember(data.roomId, user.id);
    const ids = this.getRoomMemberIds(room.id);
    this.broadcastUsers(ids, {
      type: 'typing',
      roomId: Number(room.id),
      userId: user.id,
      username: user.displayName,
      active: !!data.active,
    }, { excludeUserId: user.id });
  }

  wsRead(user, data) {
    const roomId = Number(data.roomId);
    const messageId = Number(data.messageId);
    if (!Number.isFinite(roomId) || !Number.isFinite(messageId) || messageId <= 0) return;
    this.run(
      `UPDATE room_members
       SET last_read_message_id = CASE WHEN last_read_message_id < ? THEN ? ELSE last_read_message_id END
       WHERE room_id = ? AND user_id = ?`,
      messageId, messageId, roomId, user.id
    );
  }

  wsSend(user, data) {
    const settings = this.getSettings();
    const now = Date.now();
    if (user.mutedUntil > now) {
      const mins = Math.max(1, Math.ceil((user.mutedUntil - now) / 60000));
      throw new HttpError(`You are muted for another ${mins} minute${mins === 1 ? '' : 's'}.`, 403, 'muted');
    }
    const roomId = Number(data.roomId);
    const { room, member } = this.requireRoomMember(roomId, user.id);
    if (room.locked && user.role !== 'admin' && member.role !== 'owner') {
      throw new HttpError('This room is locked. Only admins and the room owner can send messages.', 403, 'locked');
    }
    const slowMode = Number(room.slow_mode || 0);
    if (slowMode > 0 && user.role !== 'admin') {
      const last = this.first(
        'SELECT created_at FROM messages WHERE room_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1',
        roomId, user.id
      );
      if (last) {
        const elapsed = now - Number(last.created_at);
        if (elapsed < slowMode * 1000) {
          const wait = Math.ceil((slowMode * 1000 - elapsed) / 1000);
          throw new HttpError(`Slow mode: wait ${wait}s before sending again.`, 429, 'slow_mode');
        }
      }
    }

    let content = cleanText(data.content, 0).trim();
    if (content.length > settings.maxMessageLength) {
      throw new HttpError(`Message is too long (max ${settings.maxMessageLength} characters).`, 400);
    }
    let kind = 'text';
    let poll = null;
    let attachment = null;

    if (data.poll != null) {
      if (!settings.allowPolls && user.role !== 'admin') {
        throw new HttpError('Polls are currently disabled.', 403);
      }
      poll = validatePoll(data.poll);
      kind = 'poll';
      if (!content) content = poll.question;
    }
    if (data.attachment != null) {
      if (!settings.allowAttachments && user.role !== 'admin') {
        throw new HttpError('Attachments are currently disabled.', 403);
      }
      const parsed = validateAttachmentDataUrl(
        data.attachment.dataUrl,
        settings.maxAttachmentKB * 1024
      );
      attachment = {
        ...parsed,
        name: validateFileMeta(data.attachment, 'attachment'),
      };
      kind = poll ? 'poll' : 'file';
    }
    if (!content && !attachment && !poll) {
      throw new HttpError('Message cannot be empty.', 400);
    }
    if (settings.profanityFilterEnabled) {
      content = applyProfanityFilter(content, settings.profanityWords);
      if (poll) {
        poll.question = applyProfanityFilter(poll.question, settings.profanityWords);
        poll.options = poll.options.map(o => applyProfanityFilter(o, settings.profanityWords));
      }
    }

    let replyTo = null;
    if (data.replyTo != null && Number.isFinite(Number(data.replyTo))) {
      const replyRow = this.first(
        'SELECT id FROM messages WHERE id = ? AND room_id = ?',
        Number(data.replyTo), roomId
      );
      if (replyRow) replyTo = Number(replyRow.id);
    }

    const messageId = this.insert(
      `INSERT INTO messages (room_id, user_id, content, kind, reply_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      roomId, user.id, content, kind, replyTo, now
    );
    if (attachment) {
      this.run(
        `INSERT INTO attachments (message_id, name, mime, size, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        messageId, attachment.name, attachment.mime, attachment.size, attachment.base64, now
      );
    }
    if (poll) {
      this.run(
        `INSERT INTO polls (message_id, room_id, question, options, multiple, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        messageId, roomId, poll.question, JSON.stringify(poll.options), poll.multiple ? 1 : 0, now
      );
    }
    this.run(
      'UPDATE users SET message_count = message_count + 1, last_seen_at = ? WHERE id = ?',
      now, user.id
    );

    const message = this.getMessageById(messageId, user.id);
    const memberIds = this.getRoomMemberIds(roomId);
    const memberSet = new Set(memberIds);
    const tempId = data.tempId ? String(data.tempId).slice(0, 64) : null;
    for (const ws of this.getSockets()) {
      const info = this.socketInfo(ws);
      const uid = Number(info.userId);
      if (!memberSet.has(uid)) continue;
      const payload = { type: 'message:new', message };
      if (tempId && uid === user.id) payload.tempId = tempId;
      this.sendSocket(ws, payload);
    }
  }

  wsReact(user, data) {
    const messageId = Number(data.messageId);
    const emoji = cleanText(data.emoji, 16).trim();
    if (!Number.isFinite(messageId) || !emoji) throw new HttpError('Invalid reaction.', 400);
    const msg = this.first('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg) throw new HttpError('Message not found.', 404);
    const { room } = this.requireRoomMember(msg.room_id, user.id);
    if (Number(msg.deleted) === 1) throw new HttpError('Cannot react to a deleted message.', 400);
    const existing = this.first(
      'SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
      messageId, user.id, emoji
    );
    if (existing) {
      this.run('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', messageId, user.id, emoji);
    } else {
      this.run(
        'INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)',
        messageId, user.id, emoji, Date.now()
      );
    }
    const message = this.getMessageById(messageId, user.id);
    this.broadcastRoom(room.id, { type: 'message:update', message });
  }

  wsEdit(user, data) {
    const messageId = Number(data.messageId);
    const settings = this.getSettings();
    const msg = this.first('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg) throw new HttpError('Message not found.', 404);
    if (Number(msg.user_id) !== user.id) throw new HttpError('You can only edit your own messages.', 403);
    if (Number(msg.deleted) === 1) throw new HttpError('Cannot edit a deleted message.', 400);
    this.requireRoomMember(msg.room_id, user.id);
    let content = cleanText(data.content, 0).trim();
    if (!content) throw new HttpError('Message cannot be empty.', 400);
    if (content.length > settings.maxMessageLength) {
      throw new HttpError(`Message is too long (max ${settings.maxMessageLength} characters).`, 400);
    }
    if (settings.profanityFilterEnabled) content = applyProfanityFilter(content, settings.profanityWords);
    this.run('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?', content, Date.now(), messageId);
    const message = this.getMessageById(messageId, user.id);
    this.broadcastRoom(msg.room_id, { type: 'message:update', message });
  }

  wsDelete(user, data) {
    const messageId = Number(data.messageId);
    const msg = this.first('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg) throw new HttpError('Message not found.', 404);
    if (Number(msg.deleted) === 1) return;
    const { member } = this.requireRoomMember(msg.room_id, user.id);
    const canDelete = Number(msg.user_id) === user.id || user.role === 'admin' || member.role === 'owner';
    if (!canDelete) throw new HttpError('You cannot delete this message.', 403);
    this.run('UPDATE messages SET deleted = 1, deleted_by = ?, pinned = 0 WHERE id = ?', user.id, messageId);
    if (user.role === 'admin') {
      this.audit(user, 'message.delete', `message:${messageId}`, 'Deleted from chat');
    }
    const message = this.getMessageById(messageId, user.id);
    this.broadcastRoom(msg.room_id, { type: 'message:update', message });
  }

  wsPin(user, data) {
    const messageId = Number(data.messageId);
    const msg = this.first('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg) throw new HttpError('Message not found.', 404);
    const { member } = this.requireRoomMember(msg.room_id, user.id);
    if (user.role !== 'admin' && member.role !== 'owner') {
      throw new HttpError('Only admins and the room owner can pin messages.', 403);
    }
    if (Number(msg.deleted) === 1) throw new HttpError('Cannot pin a deleted message.', 400);
    const pinned = Number(msg.pinned) === 1 ? 0 : 1;
    this.run(
      'UPDATE messages SET pinned = ?, pinned_at = ? WHERE id = ?',
      pinned, pinned ? Date.now() : 0, messageId
    );
    const message = this.getMessageById(messageId, user.id);
    this.broadcastRoom(msg.room_id, { type: 'message:update', message });
  }

  wsVote(user, data) {
    const pollId = Number(data.pollId);
    const optionIndex = Number(data.optionIndex);
    const poll = this.first('SELECT * FROM polls WHERE id = ?', pollId);
    if (!poll) throw new HttpError('Poll not found.', 404);
    const msg = this.first('SELECT * FROM messages WHERE id = ?', Number(poll.message_id));
    if (!msg || Number(msg.deleted) === 1) throw new HttpError('This poll is no longer available.', 404);
    this.requireRoomMember(poll.room_id, user.id);
    if (Number(poll.closed) === 1) throw new HttpError('This poll is closed.', 400);
    const options = safeJsonParse(poll.options, []);
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= options.length) {
      throw new HttpError('Invalid poll option.', 400);
    }
    const existing = this.all(
      'SELECT option_index FROM poll_votes WHERE poll_id = ? AND user_id = ?',
      pollId, user.id
    ).map(r => Number(r.option_index));
    if (Number(poll.multiple) === 1) {
      if (existing.includes(optionIndex)) {
        this.run('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ? AND option_index = ?', pollId, user.id, optionIndex);
      } else {
        this.run('INSERT OR IGNORE INTO poll_votes (poll_id, user_id, option_index) VALUES (?, ?, ?)', pollId, user.id, optionIndex);
      }
    } else {
      this.run('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?', pollId, user.id);
      if (!(existing.length === 1 && existing[0] === optionIndex)) {
        this.run('INSERT INTO poll_votes (poll_id, user_id, option_index) VALUES (?, ?, ?)', pollId, user.id, optionIndex);
      }
    }
    const message = this.getMessageById(Number(poll.message_id), user.id);
    this.broadcastRoom(poll.room_id, { type: 'message:update', message });
  }

  wsReport(user, data) {
    const messageId = Number(data.messageId);
    const msg = this.first('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg) throw new HttpError('Message not found.', 404);
    this.requireRoomMember(msg.room_id, user.id);
    const reason = cleanText(data.reason, 500).trim() || 'No reason provided';
    const duplicate = this.first(
      "SELECT id FROM reports WHERE message_id = ? AND reporter_id = ? AND status = 'open'",
      messageId, user.id
    );
    if (duplicate) {
      this.sendToUser(user.id, { type: 'toast', text: 'You already have an open report for this message.', level: 'info' });
      return;
    }
    const reportId = this.insert(
      'INSERT INTO reports (message_id, room_id, reporter_id, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      messageId, msg.room_id, user.id, reason, 'open', Date.now()
    );
    this.sendToUser(user.id, { type: 'toast', text: 'Report submitted. A moderator will review it.', level: 'success' });
    this.broadcastAdmins({ type: 'admin:event', event: { kind: 'report', reportId } });
  }

  // ---------------------------------------------------------------------------
  // Worker -> Durable Object HTTP entry point
  // ---------------------------------------------------------------------------
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/ws') return await this.handleWebSocket(request, url);
      return await this.handleApi(request, url);
    } catch (err) {
      if (err instanceof HttpError) return errorJson(err.message, err.status, err.code);
      console.error('ChatHub request failed:', err);
      return errorJson('Internal server error.', 500);
    }
  }

  async handleApi(request, url) {
    const method = request.method.toUpperCase();
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Public endpoints
    if (method === 'GET' && path === '/api/health') {
      return json({ ok: true, name: 'Wizsper Chat', time: Date.now() });
    }
    if (method === 'GET' && path === '/api/config') return this.handleConfig();
    if (method === 'POST' && path === '/api/auth/register') return await this.handleRegister(request);
    if (method === 'POST' && path === '/api/auth/login') return await this.handleLogin(request, false);
    if (method === 'POST' && path === '/api/admin/login') return await this.handleLogin(request, true);

    // Admin endpoints (require an admin session)
    if (path.startsWith('/api/admin/')) {
      const adminAuth = await this.requireAdmin(request);
      return await this.handleAdmin(request, url, path, method, adminAuth);
    }

    // Everything below requires a signed-in user
    const auth = await this.authenticate(request);
    const user = auth.user;

    if (method === 'POST' && path === '/api/auth/logout') {
      this.run('DELETE FROM sessions WHERE token_hash = ?', auth.tokenHash);
      return json({ ok: true });
    }
    if (method === 'GET' && path === '/api/bootstrap') {
      const online = this.getOnlineIds();
      return json({
        user: this.selfUser(user),
        rooms: this.getRoomsForUser(user),
        online,
        settings: publicSettings(this.getSettings()),
        announcements: this.getActiveAnnouncements(),
        adminConfigured: this.adminConfigured(),
      });
    }
    if (method === 'GET' && path === '/api/me') {
      return json({ user: this.selfUser(user) });
    }
    if (method === 'PATCH' && path === '/api/me') return await this.handleUpdateMe(request, auth);
    if (method === 'POST' && path === '/api/me/password') return await this.handleChangePassword(request, auth);
    if (method === 'POST' && path === '/api/auth/ws-ticket') {
      const ticket = await this.createSessionToken(user.id, 'ws', WS_TICKET_TTL_MS);
      return json({ ticket, expiresIn: Math.floor(WS_TICKET_TTL_MS / 1000) });
    }
    if (method === 'GET' && path === '/api/users') return this.handleUsersList(url, user);
    if (method === 'POST' && path === '/api/dm') return await this.handleCreateDm(request, user);
    if (method === 'GET' && path === '/api/rooms') {
      return json({ rooms: this.getRoomsForUser(user) });
    }
    if (method === 'POST' && path === '/api/rooms') return await this.handleCreateRoom(request, user);
    if (method === 'GET' && path === '/api/search') return this.handleSearch(url, user);

    let match = /^\/api\/rooms\/(\d+)\/join$/.exec(path);
    if (match && method === 'POST') return await this.handleJoinRoom(request, user, Number(match[1]));
    match = /^\/api\/rooms\/(\d+)\/leave$/.exec(path);
    if (match && method === 'POST') return this.handleLeaveRoom(user, Number(match[1]));
    match = /^\/api\/rooms\/(\d+)\/messages$/.exec(path);
    if (match && method === 'GET') return this.handleRoomMessages(url, user, Number(match[1]));
    match = /^\/api\/rooms\/(\d+)\/members$/.exec(path);
    if (match && method === 'GET') return this.handleRoomMembers(user, Number(match[1]));
    match = /^\/api\/rooms\/(\d+)\/pins$/.exec(path);
    if (match && method === 'GET') return this.handleRoomPins(user, Number(match[1]));
    match = /^\/api\/rooms\/(\d+)\/export$/.exec(path);
    if (match && method === 'GET') return this.handleRoomExport(user, Number(match[1]));
    match = /^\/api\/rooms\/(\d+)\/read$/.exec(path);
    if (match && method === 'POST') return await this.handleRoomRead(request, user, Number(match[1]));
    match = /^\/api\/attachments\/(\d+)$/.exec(path);
    if (match && method === 'GET') return this.handleAttachment(user, Number(match[1]));

    throw new HttpError('Not found.', 404, 'not_found');
  }

  handleConfig() {
    const settings = this.getSettings();
    return json({
      siteName: settings.siteName,
      registrationEnabled: settings.registrationEnabled,
      maintenanceMode: settings.maintenanceMode,
      allowRoomCreation: settings.allowRoomCreation,
      allowAttachments: settings.allowAttachments,
      maxAttachmentKB: settings.maxAttachmentKB,
      allowPolls: settings.allowPolls,
      maxMessageLength: settings.maxMessageLength,
      defaultSlowMode: settings.defaultSlowMode,
      profanityFilterEnabled: settings.profanityFilterEnabled,
      adminConfigured: this.adminConfigured(),
      version: '1.0.0',
    });
  }

  async handleRegister(request) {
    const body = await readJson(request);
    const settings = this.getSettings();
    if (!settings.registrationEnabled) throw new HttpError('Registration is currently disabled.', 403, 'registration_disabled');
    if (settings.maintenanceMode) throw new HttpError('The site is in maintenance mode. Please try again later.', 503, 'maintenance');
    const ip = request.headers.get('cf-connecting-ip') || 'local';
    this.checkRate('register:' + ip, 20, 60 * 60 * 1000);

    const username = validateUsername(body.username);
    const password = validatePassword(body.password);
    const displayName = validateDisplayName(body.displayName || username, username);
    const avatar = body.avatar ? validateAvatar(body.avatar) : '🙂';
    const color = body.color ? validateColor(body.color) : USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)];
    if (this.first('SELECT id FROM users WHERE username = ?', username)) {
      throw new HttpError('That username is already taken.', 409, 'username_taken');
    }
    const pw = await hashPassword(password);
    const now = Date.now();
    const userId = this.insert(
      `INSERT INTO users (username, display_name, password_hash, password_salt, role, avatar, color, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?)`,
      username, displayName, pw.hash, pw.salt, avatar, color, now, now
    );
    const general = this.first("SELECT id FROM rooms WHERE slug = 'general' AND deleted = 0");
    if (general) this.joinRoom(Number(general.id), userId, 'member');
    const token = await this.createSessionToken(userId);
    const user = this.getUserById(userId);
    return json({ token, user: this.selfUser(user) }, 201);
  }

  async handleLogin(request, adminOnly) {
    const body = await readJson(request);
    const settings = this.getSettings();
    const ip = request.headers.get('cf-connecting-ip') || 'local';
    this.checkRate('login:' + ip, 40, 5 * 60 * 1000);
    const username = validateUsername(body.username);
    const password = String(body.password ?? '');
    const failKey = 'login_fail:' + username;
    const wait = this.rateLimited(failKey, 8, 10 * 60 * 1000);
    if (wait) throw new HttpError(`Too many failed attempts. Try again in ${wait}s.`, 429, 'rate_limited');
    const row = this.first('SELECT * FROM users WHERE username = ?', username);
    if (settings.maintenanceMode && (!row || row.role !== 'admin')) {
      throw new HttpError('The site is in maintenance mode. Only admins can sign in.', 503, 'maintenance');
    }
    if (!row) {
      this.bumpRate(failKey, 10 * 60 * 1000);
      throw new HttpError('Invalid username or password.', 401, 'invalid_credentials');
    }
    const user = this.mapUserRow(row);
    if (adminOnly && user.role !== 'admin') {
      this.bumpRate(failKey, 10 * 60 * 1000);
      throw new HttpError('Admin access required.', 403, 'forbidden');
    }
    if (user.banned) {
      throw new HttpError('Your account has been banned.' + (user.bannedReason ? ` Reason: ${user.bannedReason}` : ''), 403, 'banned');
    }
    const ok = await verifyPassword(password, row.password_salt, row.password_hash);
    if (!ok) {
      this.bumpRate(failKey, 10 * 60 * 1000);
      throw new HttpError('Invalid username or password.', 401, 'invalid_credentials');
    }
    this.clearRate(failKey);
    this.touchLastSeen(user.id);
    const token = await this.createSessionToken(user.id);
    return json({ token, user: this.selfUser({ ...user, lastSeenAt: Date.now() }) });
  }

  async handleUpdateMe(request, auth) {
    const body = await readJson(request);
    const updates = [];
    const values = [];
    if ('displayName' in body) {
      const value = validateDisplayName(body.displayName);
      updates.push('display_name = ?');
      values.push(value);
    }
    if ('avatar' in body) {
      const value = validateAvatar(body.avatar);
      updates.push('avatar = ?');
      values.push(value);
    }
    if ('color' in body) {
      const value = validateColor(body.color);
      updates.push('color = ?');
      values.push(value);
    }
    if ('bio' in body) {
      const value = cleanText(body.bio, 0).trim();
      if (value.length > MAX_BIO_LENGTH) throw new HttpError(`Bio must be ${MAX_BIO_LENGTH} characters or fewer.`);
      updates.push('bio = ?');
      values.push(value);
    }
    if ('status' in body) {
      const value = cleanText(body.status, 0).trim();
      if (value.length > MAX_STATUS_LENGTH) throw new HttpError(`Status must be ${MAX_STATUS_LENGTH} characters or fewer.`);
      updates.push('status = ?');
      values.push(value);
    }
    if (!updates.length) throw new HttpError('No profile fields to update.', 400);
    values.push(auth.user.id);
    this.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, ...values);
    const updated = this.getUserById(auth.user.id);
    this.broadcastUserUpdate(updated);
    return json({ user: this.selfUser(updated) });
  }

  async handleChangePassword(request, auth) {
    if (auth.user.role === 'admin') {
      throw new HttpError('The admin password is managed by the ADMIN_PASSWORD secret. Update it with wrangler secret put ADMIN_PASSWORD.', 403);
    }
    const body = await readJson(request);
    const currentPassword = String(body.currentPassword ?? '');
    const newPassword = validatePassword(body.newPassword);
    const row = this.getUserRowById(auth.user.id);
    const ok = await verifyPassword(currentPassword, row.password_salt, row.password_hash);
    if (!ok) throw new HttpError('Current password is incorrect.', 401, 'invalid_credentials');
    const hash = await hashPassword(newPassword);
    this.run('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?', hash.hash, hash.salt, auth.user.id);
    this.run("DELETE FROM sessions WHERE user_id = ? AND token_hash != ? AND kind = 'session'", auth.user.id, auth.tokenHash);
    return json({ ok: true });
  }

  handleUsersList(url, user) {
    const q = (url.searchParams.get('q') || '').trim();
    const onlineSet = new Set(this.getOnlineIds());
    let rows;
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      rows = this.all(
        `SELECT * FROM users WHERE banned = 0 AND (username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
         ORDER BY last_seen_at DESC, display_name COLLATE NOCASE LIMIT 200`,
        like, like
      );
    } else {
      rows = this.all('SELECT * FROM users WHERE banned = 0 ORDER BY last_seen_at DESC, display_name COLLATE NOCASE LIMIT 200');
    }
    const users = rows.map(r => {
      const mapped = this.mapUserRow(r);
      return { ...this.publicUser(mapped, onlineSet.has(mapped.id)), isSelf: mapped.id === user.id };
    });
    return json({ users });
  }

  async handleCreateDm(request, user) {
    const body = await readJson(request);
    const targetId = Number(body.userId);
    if (!Number.isFinite(targetId) || targetId === user.id) throw new HttpError('Invalid user.', 400);
    const targetRow = this.getUserRowById(targetId);
    if (!targetRow) throw new HttpError('User not found.', 404);
    const target = this.mapUserRow(targetRow);
    if (target.banned) throw new HttpError('That user is not available.', 403);
    const [a, b] = [user.id, target.id].sort((x, y) => x - y);
    const dmKey = `${a}:${b}`;
    let room = this.first('SELECT * FROM rooms WHERE dm_key = ?', dmKey);
    if (!room) {
      const now = Date.now();
      const id = this.insert(
        `INSERT INTO rooms (slug, name, kind, created_by, created_at, dm_key)
         VALUES (?, '', 'dm', ?, ?, ?)`,
        'dm-' + dmKey.replace(':', '-'), user.id, now, dmKey
      );
      this.joinRoom(id, a, 'member');
      this.joinRoom(id, b, 'member');
      room = this.first('SELECT * FROM rooms WHERE id = ?', id);
    } else {
      if (Number(room.deleted) === 1) this.run('UPDATE rooms SET deleted = 0 WHERE id = ?', Number(room.id));
      this.joinRoom(Number(room.id), a, 'member');
      this.joinRoom(Number(room.id), b, 'member');
    }
    this.broadcastRoomsChanged();
    const onlineSet = new Set(this.getOnlineIds());
    return json({ room: this.roomSummary(this.getRoomRow(Number(room.id)), user.id, onlineSet) });
  }

  async handleCreateRoom(request, user) {
    const settings = this.getSettings();
    if (!settings.allowRoomCreation && user.role !== 'admin') {
      throw new HttpError('Room creation is currently disabled.', 403, 'room_creation_disabled');
    }
    this.checkRate('room_create:' + user.id, 10, 10 * 60 * 1000);
    const body = await readJson(request);
    const name = cleanText(body.name, 0).trim();
    if (name.length < 2 || name.length > 40) throw new HttpError('Room name must be 2-40 characters.');
    const topic = cleanText(body.topic, 0).trim();
    if (topic.length > 120) throw new HttpError('Topic must be 120 characters or fewer.');
    const description = cleanText(body.description, 0).trim();
    if (description.length > 500) throw new HttpError('Description must be 500 characters or fewer.');
    const kind = body.kind === 'private' ? 'private' : 'public';
    let passwordHash = null;
    let passwordSalt = null;
    if (kind === 'private') {
      const password = String(body.password ?? '');
      if (password.length < 4) throw new HttpError('Private rooms need a password of at least 4 characters.');
      if (password.length > 64) throw new HttpError('Room password is too long.');
      const hashed = await hashPassword(password);
      passwordHash = hashed.hash;
      passwordSalt = hashed.salt;
    }
    let slowMode = Number(body.slowMode ?? settings.defaultSlowMode);
    if (!Number.isFinite(slowMode) || slowMode < 0 || slowMode > 3600) {
      throw new HttpError('Slow mode must be between 0 and 3600 seconds.');
    }
    slowMode = Math.round(slowMode);
    let slug;
    do {
      slug = 'room-' + randomHex(4);
    } while (this.first('SELECT id FROM rooms WHERE slug = ?', slug));
    const now = Date.now();
    const roomId = this.insert(
      `INSERT INTO rooms (slug, name, topic, description, kind, created_by, created_at, slow_mode, password_hash, password_salt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      slug, name, topic, description, kind, user.id, now, slowMode, passwordHash, passwordSalt
    );
    this.joinRoom(roomId, user.id, 'owner');
    this.broadcastRoomsChanged();
    const onlineSet = new Set(this.getOnlineIds());
    return json({ room: this.roomSummary(this.getRoomRow(roomId), user.id, onlineSet) }, 201);
  }

  async handleJoinRoom(request, user, roomId) {
    const room = this.getRoomRow(roomId);
    if (!room) throw new HttpError('Room not found.', 404, 'room_not_found');
    if (room.kind === 'dm') throw new HttpError('Direct messages cannot be joined.', 400);
    if (this.getMembership(roomId, user.id)) {
      const onlineSet = new Set(this.getOnlineIds());
      return json({ room: this.roomSummary(room, user.id, onlineSet) });
    }
    const body = await readJson(request);
    if (room.kind === 'private' && room.password_hash) {
      const password = String(body.password ?? '');
      if (!password) throw new HttpError('This room requires a password.', 403, 'password_required');
      const ok = await verifyPassword(password, room.password_salt, room.password_hash);
      if (!ok) throw new HttpError('Incorrect room password.', 403, 'invalid_password');
    }
    this.joinRoom(roomId, user.id, 'member');
    this.broadcastRoomsChanged();
    const onlineSet = new Set(this.getOnlineIds());
    return json({ room: this.roomSummary(room, user.id, onlineSet) });
  }

  handleLeaveRoom(user, roomId) {
    const room = this.getRoomRow(roomId);
    if (!room) throw new HttpError('Room not found.', 404);
    if (room.kind === 'dm') throw new HttpError('You cannot leave a direct message.', 400);
    const membership = this.getMembership(roomId, user.id);
    if (!membership) return json({ ok: true });
    if (membership.role === 'owner') {
      const successor = this.first(
        'SELECT user_id FROM room_members WHERE room_id = ? AND user_id != ? ORDER BY joined_at ASC LIMIT 1',
        roomId, user.id
      );
      if (successor) {
        this.run(
          "UPDATE room_members SET role = 'owner' WHERE room_id = ? AND user_id = ?",
          roomId, Number(successor.user_id)
        );
      }
    }
    this.run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', roomId, user.id);
    this.broadcastRoomsChanged();
    return json({ ok: true });
  }

  handleRoomMessages(url, user, roomId) {
    const { room } = this.requireRoomMember(roomId, user.id);
    const beforeRaw = url.searchParams.get('before');
    const before = beforeRaw && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : null;
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const result = this.getRoomMessages(roomId, user.id, { before, limit });
    return json({
      ...result,
      room: this.roomSummary(room, user.id),
    });
  }

  handleRoomMembers(user, roomId) {
    const { room } = this.requireRoomMember(roomId, user.id);
    const onlineSet = new Set(this.getOnlineIds());
    const rows = this.all(
      `SELECT u.*, rm.role AS room_role, rm.joined_at AS joined_at
       FROM room_members rm JOIN users u ON u.id = rm.user_id
       WHERE rm.room_id = ?`,
      roomId
    );
    const members = rows.map(r => {
      const mapped = this.mapUserRow(r);
      return {
        ...this.publicUser(mapped, onlineSet.has(mapped.id)),
        roomRole: r.room_role || 'member',
        joinedAt: Number(r.joined_at || 0),
      };
    });
    const roleOrder = { owner: 0, mod: 1, member: 2 };
    members.sort((a, b) => {
      const ra = roleOrder[a.roomRole] ?? 9;
      const rb = roleOrder[b.roomRole] ?? 9;
      if (ra !== rb) return ra - rb;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
    return json({ roomId: Number(room.id), members });
  }

  handleRoomPins(user, roomId) {
    this.requireRoomMember(roomId, user.id);
    return json({ pins: this.getRoomPinned(roomId, user.id) });
  }

  handleRoomExport(user, roomId) {
    const { room } = this.requireRoomMember(roomId, user.id);
    const rows = this.all(MESSAGE_SELECT + ' WHERE m.room_id = ? ORDER BY m.id ASC LIMIT 5000', roomId);
    return json({
      exportedAt: Date.now(),
      room: this.roomSummary(room, user.id),
      messages: this.serializeMessageRows(rows, user.id),
    });
  }

  async handleRoomRead(request, user, roomId) {
    this.requireRoomMember(roomId, user.id);
    const body = await readJson(request);
    const messageId = Number(body.messageId);
    if (!Number.isFinite(messageId) || messageId < 0) throw new HttpError('Invalid message id.', 400);
    this.run(
      `UPDATE room_members
       SET last_read_message_id = CASE WHEN last_read_message_id < ? THEN ? ELSE last_read_message_id END
       WHERE room_id = ? AND user_id = ?`,
      messageId, messageId, roomId, user.id
    );
    return json({ ok: true });
  }

  handleAttachment(user, attachmentId) {
    const att = this.first(
      `SELECT a.id, a.message_id, a.name, a.mime, a.size, a.data, m.room_id
       FROM attachments a JOIN messages m ON m.id = a.message_id
       WHERE a.id = ?`,
      attachmentId
    );
    if (!att) throw new HttpError('Attachment not found.', 404);
    const isMember = !!this.getMembership(att.room_id, user.id);
    if (!isMember && user.role !== 'admin') throw new HttpError('You do not have access to this attachment.', 403);
    let binary;
    try {
      binary = atob(att.data);
    } catch {
      throw new HttpError('Attachment data is corrupted.', 500);
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const inlineSafe = SAFE_IMAGE_MIMES.has(String(att.mime || '').toLowerCase());
    const safeName = String(att.name || 'attachment')
      .replace(/[^\x20-\x7E]/g, '_')
      .replace(/["\\]/g, '_');
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': inlineSafe ? att.mime : 'application/octet-stream',
        'content-length': String(bytes.length),
        'content-disposition': `${inlineSafe ? 'inline' : 'attachment'}; filename="${safeName}"`,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  handleSearch(url, user) {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) return json({ results: [] });
    if (q.length > 100) throw new HttpError('Search query is too long.', 400);
    const like = '%' + escapeLike(q) + '%';
    const rows = this.all(
      `SELECT m.id, m.room_id, m.content, m.created_at, m.user_id,
              u.username, u.display_name, r.name AS room_name, r.kind AS room_kind
       FROM messages m
       JOIN users u ON u.id = m.user_id
       JOIN rooms r ON r.id = m.room_id
       WHERE m.deleted = 0 AND r.deleted = 0
         AND m.content LIKE ? ESCAPE '\\'
         AND EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = m.room_id AND rm.user_id = ?)
       ORDER BY m.id DESC LIMIT 50`,
      like, user.id
    );
    return json({
      results: rows.map(r => ({
        id: Number(r.id),
        roomId: Number(r.room_id),
        roomName: r.room_name,
        roomKind: r.room_kind,
        userId: Number(r.user_id),
        username: r.username,
        displayName: r.display_name,
        content: String(r.content || '').slice(0, 400),
        createdAt: Number(r.created_at),
      })),
    });
  }

  // ---------------------------------------------------------------------------
  // Admin API
  // ---------------------------------------------------------------------------
  async handleAdmin(request, url, path, method, adminAuth) {
    const admin = adminAuth.user;
    if (method === 'GET' && path === '/api/admin/overview') return this.adminOverview();
    if (method === 'GET' && path === '/api/admin/users') return this.adminUsersList(url);
    let match = /^\/api\/admin\/users\/(\d+)$/.exec(path);
    if (match && method === 'PATCH') return await this.adminUpdateUser(request, admin, Number(match[1]));

    if (method === 'GET' && path === '/api/admin/rooms') return json({ rooms: this.adminRoomsList() });
    if (method === 'POST' && path === '/api/admin/rooms') return await this.adminCreateRoom(request, admin);
    match = /^\/api\/admin\/rooms\/(\d+)$/.exec(path);
    if (match && method === 'PATCH') return await this.adminUpdateRoom(request, admin, Number(match[1]));
    if (match && method === 'DELETE') return this.adminDeleteRoom(admin, Number(match[1]));

    if (method === 'GET' && path === '/api/admin/messages') return this.adminMessagesList(url);
    match = /^\/api\/admin\/messages\/(\d+)$/.exec(path);
    if (match && method === 'PATCH') return await this.adminUpdateMessage(request, admin, Number(match[1]));
    if (match && method === 'DELETE') return this.adminUpdateMessage(
      new Request(request.url, { method: 'PATCH', body: JSON.stringify({ action: 'delete' }) }),
      admin, Number(match[1])
    );

    if (method === 'GET' && path === '/api/admin/reports') return this.adminReportsList(url);
    match = /^\/api\/admin\/reports\/(\d+)$/.exec(path);
    if (match && method === 'PATCH') return await this.adminUpdateReport(request, admin, Number(match[1]));

    if (method === 'GET' && path === '/api/admin/announcements') return this.adminAnnouncementsList();
    if (method === 'POST' && path === '/api/admin/announcements') return await this.adminCreateAnnouncement(request, admin);
    match = /^\/api\/admin\/announcements\/(\d+)$/.exec(path);
    if (match && method === 'PATCH') return await this.adminUpdateAnnouncement(request, admin, Number(match[1]));
    if (match && method === 'DELETE') return this.adminDeleteAnnouncement(admin, Number(match[1]));

    if (method === 'POST' && path === '/api/admin/broadcast') return await this.adminBroadcast(request, admin);
    if (method === 'GET' && path === '/api/admin/settings') return json({ settings: this.getSettings() });
    if (method === 'PATCH' && path === '/api/admin/settings') return await this.adminUpdateSettings(request, admin);
    if (method === 'GET' && path === '/api/admin/audit') return this.adminAuditList(url);
    if (method === 'GET' && path === '/api/admin/export') return this.adminExport();

    throw new HttpError('Not found.', 404, 'not_found');
  }

  auditRows(limit, offset, q = '') {
    let where = '';
    const params = [];
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      where = "WHERE admin_name LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\'";
      params.push(like, like, like, like);
    }
    const total = Number(this.first(`SELECT COUNT(*) AS c FROM audit_log ${where}`, ...params).c || 0);
    const rows = this.all(
      `SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
      ...params, limit, offset
    );
    return {
      total,
      entries: rows.map(r => ({
        id: Number(r.id),
        adminId: r.admin_id ? Number(r.admin_id) : null,
        adminName: r.admin_name,
        action: r.action,
        target: r.target,
        details: r.details,
        createdAt: Number(r.created_at),
      })),
    };
  }

  adminOverview() {
    const now = Date.now();
    const onlineIds = this.getOnlineIds();
    const onlineSet = new Set(onlineIds);
    const dayStart = new Date(now);
    dayStart.setUTCHours(0, 0, 0, 0);
    const start = dayStart.getTime();
    const count = (query, ...params) => Number(this.first(query, ...params).c || 0);
    const stats = {
      users: count('SELECT COUNT(*) AS c FROM users'),
      online: onlineIds.length,
      bannedUsers: count('SELECT COUNT(*) AS c FROM users WHERE banned = 1'),
      messages: count('SELECT COUNT(*) AS c FROM messages WHERE deleted = 0'),
      messagesToday: count('SELECT COUNT(*) AS c FROM messages WHERE deleted = 0 AND created_at >= ?', start),
      rooms: count("SELECT COUNT(*) AS c FROM rooms WHERE deleted = 0 AND kind != 'dm'"),
      openReports: count("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
      activeAnnouncements: this.getActiveAnnouncements().length,
    };
    const activity = [];
    for (let i = 6; i >= 0; i--) {
      const dayStartMs = start - i * 86400000;
      const dayEndMs = dayStartMs + 86400000;
      activity.push({
        date: new Date(dayStartMs).toISOString().slice(0, 10),
        count: count(
          'SELECT COUNT(*) AS c FROM messages WHERE deleted = 0 AND created_at >= ? AND created_at < ?',
          dayStartMs, dayEndMs
        ),
      });
    }
    let onlineUsers = [];
    if (onlineIds.length) {
      const placeholders = onlineIds.map(() => '?').join(',');
      onlineUsers = this.all(`SELECT * FROM users WHERE id IN (${placeholders})`, ...onlineIds)
        .map(r => this.adminUser(this.mapUserRow(r), true))
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
    }
    const recentAudit = this.auditRows(8, 0).entries;
    return json({ stats, activity, onlineUsers, recentAudit });
  }

  adminUsersList(url) {
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 300));
    const onlineSet = new Set(this.getOnlineIds());
    let rows;
    if (q) {
      const like = '%' + escapeLike(q) + '%';
      rows = this.all(
        `SELECT * FROM users WHERE username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\'
         ORDER BY id ASC LIMIT ?`,
        like, like, limit
      );
    } else {
      rows = this.all('SELECT * FROM users ORDER BY id ASC LIMIT ?', limit);
    }
    const users = rows.map(r => {
      const mapped = this.mapUserRow(r);
      return this.adminUser(mapped, onlineSet.has(mapped.id));
    });
    return json({ users });
  }

  async adminUpdateUser(request, admin, targetId) {
    const targetRow = this.getUserRowById(targetId);
    if (!targetRow) throw new HttpError('User not found.', 404);
    const target = this.mapUserRow(targetRow);
    const body = await readJson(request);
    const action = String(body.action || '');
    const label = `${target.username} (#${target.id})`;
    const isSelf = target.id === admin.id;
    const finish = (message = '') => {
      const fresh = this.getUserById(target.id);
      const online = this.getOnlineIds().includes(target.id);
      return json({ ok: true, message, user: this.adminUser(fresh, online) });
    };
    if (['promote', 'demote'].includes(action)) {
      if (isSelf) throw new HttpError('You cannot change your own role.', 400);
      if (action === 'demote') {
        const adminCount = Number(this.first("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND banned = 0").c || 0);
        if (target.role === 'admin' && adminCount <= 1) throw new HttpError('Cannot demote the last admin.', 400);
      }
      const role = action === 'promote' ? 'admin' : 'user';
      this.run('UPDATE users SET role = ? WHERE id = ?', role, target.id);
      this.refreshAdminFlag(target.id, role === 'admin');
      this.broadcastUserUpdate(this.getUserById(target.id));
      this.audit(admin, 'user.' + action, label);
      return finish('Role updated.');
    }
    if (action === 'mute') {
      if (isSelf) throw new HttpError('You cannot mute your own account.', 400);
      const minutes = Math.round(Number(body.minutes ?? 60));
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) {
        throw new HttpError('Mute duration must be between 1 and 43200 minutes.');
      }
      const until = Date.now() + minutes * 60000;
      this.run('UPDATE users SET muted_until = ? WHERE id = ?', until, target.id);
      this.sendToUser(target.id, {
        type: 'moderation',
        mutedUntil: until,
        message: `You have been muted for ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      });
      this.audit(admin, 'user.mute', label, `${minutes} minute(s)`);
      return finish('User muted.');
    }
    if (action === 'unmute') {
      this.run('UPDATE users SET muted_until = 0 WHERE id = ?', target.id);
      this.sendToUser(target.id, { type: 'moderation', mutedUntil: 0, message: 'You have been unmuted.' });
      this.audit(admin, 'user.unmute', label);
      return finish('User unmuted.');
    }
    if (action === 'ban') {
      if (isSelf) throw new HttpError('You cannot ban your own account.', 400);
      const reason = cleanText(body.reason, 300).trim() || 'Violates community rules';
      this.run('UPDATE users SET banned = 1, banned_at = ?, banned_reason = ? WHERE id = ?', Date.now(), reason, target.id);
      this.run('DELETE FROM sessions WHERE user_id = ?', target.id);
      this.disconnectUser(target.id, {
        code: 4001,
        reason: 'banned',
        payload: { type: 'force-logout', reason: 'banned', message: 'Your account has been banned. ' + reason },
      });
      this.audit(admin, 'user.ban', label, reason);
      this.broadcastPresence();
      return finish('User banned.');
    }
    if (action === 'unban') {
      this.run("UPDATE users SET banned = 0, banned_at = 0, banned_reason = '' WHERE id = ?", target.id);
      this.audit(admin, 'user.unban', label);
      return finish('User unbanned.');
    }
    if (action === 'force_logout') {
      if (isSelf) throw new HttpError('Use the logout button to sign out of your own account.', 400);
      this.run('DELETE FROM sessions WHERE user_id = ?', target.id);
      this.disconnectUser(target.id, {
        code: 4002,
        reason: 'logged out',
        payload: { type: 'force-logout', reason: 'logout', message: 'You were signed out by an administrator.' },
      });
      this.audit(admin, 'user.force_logout', label);
      this.broadcastPresence();
      return finish('User signed out everywhere.');
    }
    throw new HttpError('Unknown user action.', 400);
  }

  mapAdminRoom(room) {
    const roomId = Number(room.id);
    let displayName = room.name || '';
    if (room.kind === 'dm') {
      const names = this.first(
        `SELECT GROUP_CONCAT(u.display_name, ' & ') AS names
         FROM room_members rm JOIN users u ON u.id = rm.user_id WHERE rm.room_id = ?`,
        roomId
      );
      displayName = names && names.names ? names.names : `DM #${roomId}`;
    }
    const creator = room.created_by ? this.getUserById(room.created_by) : null;
    return {
      id: roomId,
      slug: room.slug,
      name: displayName,
      rawName: room.name || '',
      topic: room.topic || '',
      description: room.description || '',
      kind: room.kind,
      createdBy: room.created_by ? Number(room.created_by) : null,
      createdByName: creator ? creator.displayName : '',
      createdAt: Number(room.created_at),
      slowMode: Number(room.slow_mode || 0),
      locked: Number(room.locked) === 1,
      hasPassword: !!room.password_hash,
      dmKey: room.dm_key || null,
      memberCount: Number(this.first('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', roomId).c || 0),
      messageCount: Number(this.first('SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND deleted = 0', roomId).c || 0),
      pinnedCount: Number(this.first('SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND pinned = 1 AND deleted = 0', roomId).c || 0),
    };
  }

  adminRoomsList() {
    const rows = this.all(
      `SELECT * FROM rooms WHERE deleted = 0
       ORDER BY CASE kind WHEN 'public' THEN 0 WHEN 'private' THEN 1 ELSE 2 END, name COLLATE NOCASE, id ASC`
    );
    return rows.map(r => this.mapAdminRoom(r));
  }

  async adminCreateRoom(request, admin) {
    const body = await readJson(request);
    const name = cleanText(body.name, 0).trim();
    if (name.length < 2 || name.length > 40) throw new HttpError('Room name must be 2-40 characters.');
    const topic = cleanText(body.topic, 0).trim();
    if (topic.length > 120) throw new HttpError('Topic must be 120 characters or fewer.');
    const description = cleanText(body.description, 0).trim();
    if (description.length > 500) throw new HttpError('Description must be 500 characters or fewer.');
    const kind = body.kind === 'private' ? 'private' : 'public';
    let passwordHash = null;
    let passwordSalt = null;
    if (body.password) {
      const password = String(body.password);
      if (password.length < 4 || password.length > 64) throw new HttpError('Room password must be 4-64 characters.');
      const hashed = await hashPassword(password);
      passwordHash = hashed.hash;
      passwordSalt = hashed.salt;
    }
    let slowMode = Number(body.slowMode ?? 0);
    if (!Number.isFinite(slowMode) || slowMode < 0 || slowMode > 3600) throw new HttpError('Slow mode must be between 0 and 3600 seconds.');
    slowMode = Math.round(slowMode);
    let slug;
    do {
      slug = 'room-' + randomHex(4);
    } while (this.first('SELECT id FROM rooms WHERE slug = ?', slug));
    const roomId = this.insert(
      `INSERT INTO rooms (slug, name, topic, description, kind, created_by, created_at, slow_mode, locked, password_hash, password_salt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      slug, name, topic, description, kind, admin.id, Date.now(), slowMode, body.locked ? 1 : 0,
      passwordHash, passwordSalt
    );
    this.joinRoom(roomId, admin.id, 'owner');
    this.audit(admin, 'room.create', `room:${roomId}`, name);
    this.broadcastRoomsChanged();
    return json({ room: this.mapAdminRoom(this.getRoomRow(roomId)) }, 201);
  }

  async adminUpdateRoom(request, admin, roomId) {
    const room = this.getRoomRow(roomId);
    if (!room) throw new HttpError('Room not found.', 404);
    const body = await readJson(request);
    const updates = [];
    const values = [];
    if ('name' in body) {
      const name = cleanText(body.name, 0).trim();
      if (name.length < 2 || name.length > 40) throw new HttpError('Room name must be 2-40 characters.');
      updates.push('name = ?');
      values.push(name);
    }
    if ('topic' in body) {
      const topic = cleanText(body.topic, 0).trim();
      if (topic.length > 120) throw new HttpError('Topic must be 120 characters or fewer.');
      updates.push('topic = ?');
      values.push(topic);
    }
    if ('description' in body) {
      const description = cleanText(body.description, 0).trim();
      if (description.length > 500) throw new HttpError('Description must be 500 characters or fewer.');
      updates.push('description = ?');
      values.push(description);
    }
    if (room.kind !== 'dm' && 'kind' in body) {
      if (!['public', 'private'].includes(body.kind)) throw new HttpError('Room kind must be public or private.');
      updates.push('kind = ?');
      values.push(body.kind);
    }
    if ('slowMode' in body) {
      const slow = Math.round(Number(body.slowMode));
      if (!Number.isFinite(slow) || slow < 0 || slow > 3600) throw new HttpError('Slow mode must be between 0 and 3600 seconds.');
      updates.push('slow_mode = ?');
      values.push(slow);
    }
    if ('locked' in body) {
      updates.push('locked = ?');
      values.push(body.locked === true || body.locked === 1 ? 1 : 0);
    }
    if (body.clearPassword === true) {
      updates.push('password_hash = NULL', 'password_salt = NULL');
    } else if (body.newPassword) {
      const password = String(body.newPassword);
      if (password.length < 4 || password.length > 64) throw new HttpError('Room password must be 4-64 characters.');
      const hashed = await hashPassword(password);
      updates.push('password_hash = ?', 'password_salt = ?');
      values.push(hashed.hash, hashed.salt);
    }
    if (!updates.length) throw new HttpError('No room changes provided.', 400);
    values.push(roomId);
    this.run(`UPDATE rooms SET ${updates.join(', ')} WHERE id = ?`, ...values);
    this.audit(admin, 'room.update', `room:${roomId}`, Object.keys(body).join(', '));
    this.broadcastRoomsChanged();
    return json({ room: this.mapAdminRoom(this.getRoomRow(roomId)) });
  }

  adminDeleteRoom(admin, roomId) {
    const room = this.getRoomRow(roomId);
    if (!room) throw new HttpError('Room not found.', 404);
    this.run('UPDATE rooms SET deleted = 1 WHERE id = ?', roomId);
    this.audit(admin, 'room.delete', `room:${roomId}`, room.name || room.dm_key || '');
    this.broadcastAll({ type: 'room:deleted', roomId });
    this.broadcastRoomsChanged();
    return json({ ok: true });
  }

  adminMessagesList(url) {
    const roomIdRaw = url.searchParams.get('roomId') || '';
    const q = (url.searchParams.get('q') || '').trim();
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    let where = 'WHERE 1 = 1';
    const params = [];
    if (/^\d+$/.test(roomIdRaw)) {
      where += ' AND m.room_id = ?';
      params.push(Number(roomIdRaw));
    }
    if (q) {
      where += " AND m.content LIKE ? ESCAPE '\\'";
      params.push('%' + escapeLike(q) + '%');
    }
    const total = Number(this.first(`SELECT COUNT(*) AS c FROM messages m ${where}`, ...params).c || 0);
    const rows = this.all(
      `SELECT m.*, u.username, u.display_name, u.avatar, r.name AS room_name, r.kind AS room_kind,
              a.id AS attachment_id, a.name AS attachment_name, a.mime AS attachment_mime, a.size AS attachment_size,
              p.id AS poll_id
       FROM messages m
       JOIN users u ON u.id = m.user_id
       JOIN rooms r ON r.id = m.room_id
       LEFT JOIN attachments a ON a.message_id = m.id
       LEFT JOIN polls p ON p.message_id = m.id
       ${where}
       ORDER BY m.id DESC LIMIT ? OFFSET ?`,
      ...params, limit, offset
    );
    const messages = rows.map(r => ({
      id: Number(r.id),
      roomId: Number(r.room_id),
      roomName: r.room_name || (r.room_kind === 'dm' ? 'Direct Message' : 'Room #' + r.room_id),
      roomKind: r.room_kind,
      userId: Number(r.user_id),
      username: r.username,
      displayName: r.display_name,
      avatar: r.avatar,
      content: r.content || '',
      kind: r.kind || 'text',
      replyTo: r.reply_to ? Number(r.reply_to) : null,
      createdAt: Number(r.created_at),
      editedAt: Number(r.edited_at || 0),
      deleted: Number(r.deleted) === 1,
      deletedBy: r.deleted_by ? Number(r.deleted_by) : null,
      pinned: Number(r.pinned) === 1,
      attachment: r.attachment_id ? {
        id: Number(r.attachment_id),
        name: r.attachment_name,
        mime: r.attachment_mime,
        size: Number(r.attachment_size),
      } : null,
      pollId: r.poll_id ? Number(r.poll_id) : null,
    }));
    return json({ messages, total, limit, offset });
  }

  async adminUpdateMessage(request, admin, messageId) {
    const msg = this.first('SELECT * FROM messages WHERE id = ?', messageId);
    if (!msg) throw new HttpError('Message not found.', 404);
    const body = await readJson(request);
    const action = String(body.action || 'delete');
    if (action === 'delete') {
      this.run('UPDATE messages SET deleted = 1, deleted_by = ?, pinned = 0 WHERE id = ?', admin.id, messageId);
      this.audit(admin, 'message.delete', `message:${messageId}`, String(msg.content || '').slice(0, 120));
    } else if (action === 'restore') {
      this.run('UPDATE messages SET deleted = 0, deleted_by = NULL WHERE id = ?', messageId);
      this.audit(admin, 'message.restore', `message:${messageId}`, '');
    } else if (action === 'pin' || action === 'unpin') {
      const pinned = action === 'pin' ? 1 : 0;
      this.run('UPDATE messages SET pinned = ?, pinned_at = ? WHERE id = ?', pinned, pinned ? Date.now() : 0, messageId);
      this.audit(admin, 'message.' + action, `message:${messageId}`, '');
    } else {
      throw new HttpError('Unknown message action.', 400);
    }
    const message = this.getMessageById(messageId, admin.id, { includeDeletedContent: false });
    if (message) this.broadcastRoom(msg.room_id, { type: 'message:update', message });
    return json({ ok: true, message });
  }

  adminReportsList(url) {
    const status = url.searchParams.get('status') || 'open';
    let where = '';
    const params = [];
    if (['open', 'resolved', 'dismissed'].includes(status)) {
      where = 'WHERE rp.status = ?';
      params.push(status);
    }
    const rows = this.all(
      `SELECT rp.*, m.content AS msg_content, m.deleted AS msg_deleted, m.kind AS msg_kind,
              m.created_at AS msg_created_at, m.user_id AS msg_author_id,
              u.username AS msg_author_username, u.display_name AS msg_author_display_name,
              r.name AS room_name, r.kind AS room_kind,
              rr.username AS reporter_username, rr.display_name AS reporter_display_name,
              rd.username AS resolved_by_username
       FROM reports rp
       JOIN messages m ON m.id = rp.message_id
       JOIN users u ON u.id = m.user_id
       JOIN rooms r ON r.id = rp.room_id
       JOIN users rr ON rr.id = rp.reporter_id
       LEFT JOIN users rd ON rd.id = rp.resolved_by
       ${where}
       ORDER BY rp.id DESC LIMIT 200`,
      ...params
    );
    const reports = rows.map(r => ({
      id: Number(r.id),
      status: r.status,
      reason: r.reason,
      createdAt: Number(r.created_at),
      resolvedAt: Number(r.resolved_at || 0),
      reporter: {
        id: Number(r.reporter_id),
        username: r.reporter_username,
        displayName: r.reporter_display_name,
      },
      resolvedBy: r.resolved_by_username || null,
      message: {
        id: Number(r.message_id),
        roomId: Number(r.room_id),
        roomName: r.room_name || 'Direct Message',
        roomKind: r.room_kind,
        content: r.msg_content || '',
        kind: r.msg_kind || 'text',
        deleted: Number(r.msg_deleted) === 1,
        authorId: Number(r.msg_author_id),
        authorUsername: r.msg_author_username,
        authorDisplayName: r.msg_author_display_name,
        createdAt: Number(r.msg_created_at),
      },
    }));
    return json({ reports });
  }

  async adminUpdateReport(request, admin, reportId) {
    const report = this.first('SELECT * FROM reports WHERE id = ?', reportId);
    if (!report) throw new HttpError('Report not found.', 404);
    const body = await readJson(request);
    const status = String(body.status || '');
    if (!['open', 'resolved', 'dismissed'].includes(status)) {
      throw new HttpError('Status must be open, resolved, or dismissed.', 400);
    }
    this.run(
      'UPDATE reports SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ?',
      status, status === 'open' ? null : admin.id, status === 'open' ? 0 : Date.now(), reportId
    );
    this.audit(admin, 'report.' + status, `report:${reportId}`, report.reason || '');
    if (body.deleteMessage === true && status !== 'open') {
      this.run('UPDATE messages SET deleted = 1, deleted_by = ?, pinned = 0 WHERE id = ?', admin.id, Number(report.message_id));
      const message = this.getMessageById(Number(report.message_id), admin.id);
      if (message) this.broadcastRoom(report.room_id, { type: 'message:update', message });
      this.audit(admin, 'message.delete', `message:${report.message_id}`, 'Deleted via report');
    }
    return json({ ok: true });
  }

  adminAnnouncementsList() {
    const now = Date.now();
    const rows = this.all(
      `SELECT a.*, u.username AS creator_username, u.display_name AS creator_display_name
       FROM announcements a LEFT JOIN users u ON u.id = a.created_by
       ORDER BY a.id DESC LIMIT 100`
    );
    const announcements = rows.map(a => ({
      id: Number(a.id),
      text: a.text,
      level: a.level,
      active: Number(a.active) === 1,
      createdBy: a.created_by ? Number(a.created_by) : null,
      createdByName: a.creator_display_name || a.creator_username || 'System',
      createdAt: Number(a.created_at),
      expiresAt: Number(a.expires_at || 0),
      expired: Number(a.expires_at || 0) > 0 && Number(a.expires_at) <= now,
    }));
    return json({ announcements });
  }

  async adminCreateAnnouncement(request, admin) {
    const body = await readJson(request);
    const text = cleanText(body.text, 0).trim();
    if (!text || text.length > 300) throw new HttpError('Announcement must be 1-300 characters.');
    const level = ['info', 'warn', 'success'].includes(body.level) ? body.level : 'info';
    const minutes = Number(body.expiresInMinutes ?? 0);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 525600) {
      throw new HttpError('Expiry must be between 0 and 525600 minutes.');
    }
    const now = Date.now();
    const expiresAt = minutes > 0 ? now + Math.round(minutes) * 60000 : 0;
    const id = this.insert(
      'INSERT INTO announcements (text, level, created_by, created_at, active, expires_at) VALUES (?, ?, ?, ?, 1, ?)',
      text, level, admin.id, now, expiresAt
    );
    this.audit(admin, 'announcement.create', `announcement:${id}`, text.slice(0, 120));
    this.broadcastAnnouncements();
    return json({
      announcement: { id, text, level, active: true, createdBy: admin.id, createdAt: now, expiresAt },
    }, 201);
  }

  async adminUpdateAnnouncement(request, admin, announcementId) {
    const row = this.first('SELECT * FROM announcements WHERE id = ?', announcementId);
    if (!row) throw new HttpError('Announcement not found.', 404);
    const body = await readJson(request);
    if ('active' in body) {
      const active = body.active === true || body.active === 1 ? 1 : 0;
      this.run('UPDATE announcements SET active = ? WHERE id = ?', active, announcementId);
      this.audit(admin, active ? 'announcement.activate' : 'announcement.deactivate', `announcement:${announcementId}`);
    }
    this.broadcastAnnouncements();
    return json({ ok: true });
  }

  adminDeleteAnnouncement(admin, announcementId) {
    const row = this.first('SELECT * FROM announcements WHERE id = ?', announcementId);
    if (!row) throw new HttpError('Announcement not found.', 404);
    this.run('DELETE FROM announcements WHERE id = ?', announcementId);
    this.audit(admin, 'announcement.delete', `announcement:${announcementId}`, String(row.text || '').slice(0, 120));
    this.broadcastAnnouncements();
    return json({ ok: true });
  }

  async adminBroadcast(request, admin) {
    const body = await readJson(request);
    const text = cleanText(body.text, 0).trim();
    if (!text || text.length > 300) throw new HttpError('Broadcast must be 1-300 characters.');
    const level = ['info', 'warn', 'success'].includes(body.level) ? body.level : 'info';
    const delivered = this.broadcastAll({
      type: 'broadcast',
      text,
      level,
      from: admin.displayName,
      at: Date.now(),
    });
    this.audit(admin, 'broadcast', `${delivered} online`, text.slice(0, 120));
    return json({ ok: true, delivered });
  }

  async adminUpdateSettings(request, admin) {
    const body = await readJson(request);
    const current = this.getSettings();
    const next = { ...current };
    const changed = [];
    for (const [key, raw] of Object.entries(body)) {
      if (!(key in DEFAULT_SETTINGS)) continue;
      next[key] = parseSettingValue(key, raw);
      changed.push(key);
    }
    if (!changed.length) throw new HttpError('No valid settings provided.', 400);
    for (const key of changed) this.writeSetting(key, next[key]);
    this.settingsCache = next;
    this.audit(admin, 'settings.update', '', changed.join(', '));
    this.broadcastAll({ type: 'settings', settings: publicSettings(next) });
    return json({ settings: next });
  }

  adminAuditList(url) {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const q = (url.searchParams.get('q') || '').trim();
    return json(this.auditRows(limit, offset, q));
  }

  adminExport() {
    const users = this.all('SELECT * FROM users ORDER BY id ASC').map(r => {
      const mapped = this.mapUserRow(r);
      return {
        id: mapped.id,
        username: mapped.username,
        displayName: mapped.displayName,
        role: mapped.role,
        avatar: mapped.avatar,
        color: mapped.color,
        bio: mapped.bio,
        status: mapped.status,
        createdAt: mapped.createdAt,
        lastSeenAt: mapped.lastSeenAt,
        mutedUntil: mapped.mutedUntil,
        banned: mapped.banned,
        bannedReason: mapped.bannedReason,
        bannedAt: mapped.bannedAt,
        messageCount: mapped.messageCount,
      };
    });
    const messages = this.all(
      `SELECT m.id, m.room_id, m.user_id, m.content, m.kind, m.reply_to, m.created_at,
              m.edited_at, m.deleted, m.deleted_by, m.pinned, m.pinned_at,
              u.username, r.name AS room_name, r.kind AS room_kind
       FROM messages m
       JOIN users u ON u.id = m.user_id
       JOIN rooms r ON r.id = m.room_id
       ORDER BY m.id ASC LIMIT 10000`
    ).map(m => ({
      id: Number(m.id),
      roomId: Number(m.room_id),
      roomName: m.room_name || null,
      roomKind: m.room_kind,
      userId: Number(m.user_id),
      username: m.username,
      content: m.content,
      kind: m.kind,
      replyTo: m.reply_to ? Number(m.reply_to) : null,
      createdAt: Number(m.created_at),
      editedAt: Number(m.edited_at || 0),
      deleted: Number(m.deleted) === 1,
      deletedBy: m.deleted_by ? Number(m.deleted_by) : null,
      pinned: Number(m.pinned) === 1,
      pinnedAt: Number(m.pinned_at || 0),
    }));
    const announcements = this.all('SELECT * FROM announcements ORDER BY id ASC').map(a => ({
      id: Number(a.id),
      text: a.text,
      level: a.level,
      active: Number(a.active) === 1,
      createdBy: a.created_by ? Number(a.created_by) : null,
      createdAt: Number(a.created_at),
      expiresAt: Number(a.expires_at || 0),
    }));
    const reports = this.all('SELECT * FROM reports ORDER BY id ASC').map(r => ({
      id: Number(r.id),
      messageId: Number(r.message_id),
      roomId: Number(r.room_id),
      reporterId: Number(r.reporter_id),
      reason: r.reason,
      status: r.status,
      createdAt: Number(r.created_at),
      resolvedBy: r.resolved_by ? Number(r.resolved_by) : null,
      resolvedAt: Number(r.resolved_at || 0),
    }));
    const filename = `wizsper-chat-export-${new Date().toISOString().slice(0, 10)}.json`;
    return json({
      exportedAt: Date.now(),
      settings: this.getSettings(),
      users,
      rooms: this.adminRoomsList(),
      messages,
      announcements,
      reports,
      audit: this.auditRows(1000, 0).entries,
    }, 200, { 'content-disposition': `attachment; filename="${filename}"` });
  }
}
