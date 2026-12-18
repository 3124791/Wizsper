// Shared helpers for Wizsper Chat (Cloudflare Worker + Durable Object).
// Kept free of Cloudflare-specific imports so it can be unit-tested with Node.

export const PBKDF2_ITERATIONS = 100000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const WS_TICKET_TTL_MS = 60 * 1000;
export const MAX_AVATAR_LENGTH = 8;
export const MAX_BIO_LENGTH = 160;
export const MAX_STATUS_LENGTH = 60;

export const DEFAULT_SETTINGS = {
  siteName: 'Wizsper Chat',
  welcomeMessage: 'Welcome to Wizsper Chat! Be kind, have fun, and say hi.',
  registrationEnabled: true,
  maintenanceMode: false,
  allowRoomCreation: true,
  allowAttachments: true,
  maxAttachmentKB: 256,
  allowPolls: true,
  maxMessageLength: 2000,
  defaultSlowMode: 0,
  profanityFilterEnabled: false,
  profanityWords: '',
};

export const PUBLIC_SETTING_KEYS = [
  'siteName',
  'welcomeMessage',
  'registrationEnabled',
  'maintenanceMode',
  'allowRoomCreation',
  'allowAttachments',
  'maxAttachmentKB',
  'allowPolls',
  'maxMessageLength',
  'defaultSlowMode',
  'profanityFilterEnabled',
];

export const SAFE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
]);

export class HttpError extends Error {
  constructor(message, status = 400, code = '') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

export function errorJson(message, status = 400, code = '') {
  return json({ error: message, ...(code ? { code } : {}) }, status);
}

export async function readJson(request) {
  const text = await request.text();
  if (!text) return {};
  if (text.length > 2 * 1024 * 1024) {
    throw new HttpError('Request body is too large', 413);
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError('Invalid JSON body', 400);
  }
}

export function randomHex(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  const clean = String(hex || '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return bytesToHex(new Uint8Array(digest));
}

export async function hashPassword(password, saltHex = randomHex(16), iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' },
    key,
    256
  );
  return { salt: saltHex, hash: bytesToHex(new Uint8Array(bits)) };
}

export async function verifyPassword(password, saltHex, expectedHash) {
  const { hash } = await hashPassword(password, saltHex);
  return timingSafeEqualHex(hash, expectedHash);
}

export function timingSafeEqualHex(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function cleanText(value, maxLength) {
  let out = String(value ?? '');
  // Strip ASCII control characters except tab/newline, and all NULs/C1 range.
  // eslint-disable-next-line no-control-regex
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
  out = out.replace(/\r\n?/g, '\n');
  if (maxLength && out.length > maxLength) out = out.slice(0, maxLength);
  return out;
}

export function validateUsername(raw) {
  const username = String(raw ?? '').trim().toLowerCase();
  if (!/^[a-z0-9_.-]{3,24}$/.test(username)) {
    throw new HttpError('Username must be 3-24 characters (letters, numbers, dot, dash, underscore).');
  }
  if (username.startsWith('.') || username.endsWith('.')) {
    throw new HttpError('Username cannot start or end with a dot.');
  }
  return username;
}

export function validatePassword(raw) {
  const password = String(raw ?? '');
  if (password.length < 6) throw new HttpError('Password must be at least 6 characters.');
  if (password.length > 200) throw new HttpError('Password is too long.');
  return password;
}

export function validateDisplayName(raw, fallback = '') {
  const name = cleanText(raw, 64).trim();
  if (!name) {
    if (fallback) return fallback;
    throw new HttpError('Display name is required.');
  }
  if (name.length < 1 || name.length > 32) {
    throw new HttpError('Display name must be 1-32 characters.');
  }
  return name;
}

export function validateColor(raw) {
  const color = String(raw ?? '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return color.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(color)) {
    return ('#' + color.slice(1).split('').map(c => c + c).join('')).toLowerCase();
  }
  throw new HttpError('Color must be a hex color like #7c5cff.');
}

export function validateAvatar(raw) {
  const avatar = cleanText(raw, 0).trim();
  if (!avatar) return '🙂';
  if (avatar.length > MAX_AVATAR_LENGTH) throw new HttpError('Avatar must be 8 characters or fewer.');
  return avatar;
}

export function validateAttachmentDataUrl(dataUrl, maxBytes) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 8 * 1024 * 1024) {
    throw new HttpError('Attachment is too large.');
  }
  const match = /^data:([a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) throw new HttpError('Attachment must be a valid base64 data URL.');
  const mime = match[1].toLowerCase();
  const base64 = match[2].replace(/\s+/g, '');
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new HttpError('Attachment contains invalid base64 data.');
  }
  let padding = 0;
  if (base64.endsWith('==')) padding = 2;
  else if (base64.endsWith('=')) padding = 1;
  const size = (base64.length / 4) * 3 - padding;
  if (size <= 0) throw new HttpError('Attachment is empty.');
  if (size > maxBytes) {
    throw new HttpError(`Attachment is too large (max ${Math.round(maxBytes / 1024)} KB).`);
  }
  return { mime, base64, size };
}

export function validateFileMeta(raw, fallbackName = 'file') {
  const meta = raw && typeof raw === 'object' ? raw : {};
  let name = cleanText(meta.name || fallbackName, 140).trim() || fallbackName;
  name = name.replace(/[\\/:*?"<>|]/g, '_');
  if (name.length > 120) name = name.slice(0, 120);
  return name;
}

export function validatePoll(raw) {
  if (!raw || typeof raw !== 'object') throw new HttpError('Poll data is required.');
  const question = cleanText(raw.question, 200).trim();
  if (question.length < 2) throw new HttpError('Poll question must be at least 2 characters.');
  const rawOptions = Array.isArray(raw.options) ? raw.options : [];
  const options = rawOptions
    .map(o => cleanText(o, 120).trim())
    .filter(Boolean);
  if (options.length < 2) throw new HttpError('A poll needs at least 2 options.');
  if (options.length > 10) throw new HttpError('A poll can have at most 10 options.');
  if (new Set(options.map(o => o.toLowerCase())).size !== options.length) {
    throw new HttpError('Poll options must be unique.');
  }
  return { question, options, multiple: !!raw.multiple };
}

export function applyProfanityFilter(content, wordsRaw) {
  const words = String(wordsRaw || '')
    .split(/[\n,]+/)
    .map(w => w.trim().toLowerCase())
    .filter(w => w.length >= 2);
  if (!words.length || !content) return content;
  let out = String(content);
  for (const word of words) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'gi');
    out = out.replace(re, m => '*'.repeat(m.length));
  }
  return out;
}

export function parseSettingValue(key, value) {
  if (key === 'siteName') {
    const v = cleanText(value, 60).trim();
    if (!v) throw new HttpError('Site name is required.');
    return v;
  }
  if (key === 'welcomeMessage') return cleanText(value, 300).trim();
  if (
    [
      'registrationEnabled',
      'maintenanceMode',
      'allowRoomCreation',
      'allowAttachments',
      'allowPolls',
      'profanityFilterEnabled',
    ].includes(key)
  ) {
    return value === true || value === 'true' || value === 1;
  }
  if (key === 'maxAttachmentKB') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 16 || n > 1024) {
      throw new HttpError('maxAttachmentKB must be between 16 and 1024.');
    }
    return Math.round(n);
  }
  if (key === 'maxMessageLength') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 100 || n > 8000) {
      throw new HttpError('maxMessageLength must be between 100 and 8000.');
    }
    return Math.round(n);
  }
  if (key === 'defaultSlowMode') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 3600) {
      throw new HttpError('defaultSlowMode must be between 0 and 3600 seconds.');
    }
    return Math.round(n);
  }
  if (key === 'profanityWords') return cleanText(value, 4000);
  throw new HttpError(`Unknown setting: ${key}`);
}

export function publicSettings(settings) {
  const out = {};
  for (const key of PUBLIC_SETTING_KEYS) out[key] = settings[key];
  return out;
}

export function safeJsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function isHexColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || ''));
}
