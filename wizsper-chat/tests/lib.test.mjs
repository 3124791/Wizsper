import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HttpError,
  DEFAULT_SETTINGS,
  PUBLIC_SETTING_KEYS,
  PBKDF2_ITERATIONS,
  applyProfanityFilter,
  cleanText,
  errorJson,
  hashPassword,
  json,
  parseSettingValue,
  publicSettings,
  randomHex,
  readJson,
  sha256Hex,
  timingSafeEqualHex,
  validateAttachmentDataUrl,
  validateAvatar,
  validateColor,
  validateDisplayName,
  validateFileMeta,
  validatePassword,
  validatePoll,
  validateUsername,
  verifyPassword,
} from '../src/lib.js';

test('constants have sane values', () => {
  assert.ok(PBKDF2_ITERATIONS >= 100000);
  assert.equal(DEFAULT_SETTINGS.siteName, 'Wizsper Chat');
  assert.ok(!PUBLIC_SETTING_KEYS.includes('profanityWords'));
  assert.ok(PUBLIC_SETTING_KEYS.includes('siteName'));
});

test('hashPassword / verifyPassword round-trip', async () => {
  const { salt, hash } = await hashPassword('correct horse battery staple');
  assert.equal(hash.length, 64);
  assert.equal(salt.length, 32);
  assert.equal(await verifyPassword('correct horse battery staple', salt, hash), true);
  assert.equal(await verifyPassword('wrong password', salt, hash), false);
  assert.equal(await verifyPassword('', salt, hash), false);
});

test('hashPassword uses unique salts and verifies explicitly provided salt', async () => {
  const a = await hashPassword('same-password');
  const b = await hashPassword('same-password');
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.hash, b.hash);
  const again = await hashPassword('same-password', a.salt);
  assert.equal(again.hash, a.hash);
});

test('timingSafeEqualHex compares correctly', () => {
  assert.equal(timingSafeEqualHex('abcd', 'abcd'), true);
  assert.equal(timingSafeEqualHex('abcd', 'abce'), false);
  assert.equal(timingSafeEqualHex('abcd', 'abc'), false);
  assert.equal(timingSafeEqualHex('', ''), true);
});

test('sha256Hex and randomHex', async () => {
  assert.equal(
    await sha256Hex('hello'),
    '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
  );
  const hex = randomHex(16);
  assert.match(hex, /^[0-9a-f]{32}$/);
  assert.notEqual(randomHex(16), hex);
});

test('cleanText strips control chars and normalizes newlines', () => {
  assert.equal(cleanText('a\u0000b\u0007c\r\nd\re'), 'abc\nd\ne');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(null), '');
  assert.equal(cleanText('tab\tkept\nnewline'), 'tab\tkept\nnewline');
});

test('validateUsername', () => {
  assert.equal(validateUsername('  Alice_1 '), 'alice_1');
  assert.equal(validateUsername('a.b-c'), 'a.b-c');
  assert.throws(() => validateUsername('ab'), /3-24/);
  assert.throws(() => validateUsername('has space'), /3-24/);
  assert.throws(() => validateUsername('.leading'), /start or end with a dot/);
  assert.throws(() => validateUsername('trailing.'), /start or end with a dot/);
  assert.throws(() => validateUsername('a'.repeat(25)), /3-24/);
});

test('validatePassword', () => {
  assert.equal(validatePassword('secret'), 'secret');
  assert.throws(() => validatePassword('12345'), /at least 6/);
  assert.throws(() => validatePassword('x'.repeat(201)), /too long/);
});

test('validateDisplayName', () => {
  assert.equal(validateDisplayName('  Wiz  '), 'Wiz');
  assert.equal(validateDisplayName('', 'fallback'), 'fallback');
  assert.throws(() => validateDisplayName('   '), /required/);
  assert.throws(() => validateDisplayName('x'.repeat(33)), /1-32/);
});

test('validateAvatar', () => {
  assert.equal(validateAvatar('😎'), '😎');
  assert.equal(validateAvatar(''), '🙂');
  assert.throws(() => validateAvatar('123456789'), /8 characters/);
});

test('validateColor', () => {
  assert.equal(validateColor('#ABC'), '#aabbcc');
  assert.equal(validateColor('#7C5CFF'), '#7c5cff');
  assert.throws(() => validateColor('red'), /hex color/);
  assert.throws(() => validateColor('#12345'), /hex color/);
});

test('validateAttachmentDataUrl', () => {
  const dataUrl = 'data:text/plain;base64,SGVsbG8='; // "Hello"
  const parsed = validateAttachmentDataUrl(dataUrl, 1024);
  assert.equal(parsed.mime, 'text/plain');
  assert.equal(parsed.base64, 'SGVsbG8=');
  assert.equal(parsed.size, 5);
  assert.throws(() => validateAttachmentDataUrl('not a data url', 1024), /valid base64/);
  assert.throws(() => validateAttachmentDataUrl(dataUrl, 4), /too large/);
  assert.throws(() => validateAttachmentDataUrl('data:text/plain;base64,', 1024), /valid base64/);
  assert.throws(() => validateAttachmentDataUrl('data:text/plain;base64,!!!!', 1024), /valid base64/);
  assert.throws(() => validateAttachmentDataUrl('data:text/plain;base64,abc', 1024), /invalid base64/);
});

test('validateFileMeta sanitizes names', () => {
  assert.equal(validateFileMeta({ name: 'a/b\\c:d?e*f"g<h>i|j.png' }), 'a_b_c_d_e_f_g_h_i_j.png');
  assert.equal(validateFileMeta({}, 'fallback.txt'), 'fallback.txt');
  assert.ok(validateFileMeta({ name: 'x'.repeat(300) }).length <= 120);
});

test('validatePoll', () => {
  const poll = validatePoll({ question: '  Favorite?  ', options: [' A ', 'B', '  '], multiple: 1 });
  assert.deepEqual(poll, { question: 'Favorite?', options: ['A', 'B'], multiple: true });
  assert.throws(() => validatePoll(null), /required/);
  assert.throws(() => validatePoll({ question: 'x', options: ['a', 'b'] }), /at least 2/);
  assert.throws(() => validatePoll({ question: 'Question', options: ['only one'] }), /at least 2/);
  assert.throws(() => validatePoll({ question: 'Question', options: ['a', 'A'] }), /unique/);
  assert.throws(
    () => validatePoll({ question: 'Question', options: Array.from({ length: 11 }, (_, i) => 'opt' + i) }),
    /at most 10/
  );
});

test('applyProfanityFilter', () => {
  assert.equal(applyProfanityFilter('hello world', ''), 'hello world');
  assert.equal(applyProfanityFilter('what a BadWord here', 'badword'), 'what a ******* here');
  assert.equal(applyProfanityFilter('badword badword', 'badword, other'), '******* *******');
  assert.equal(applyProfanityFilter('badword', 'badword\nother'), '*******');
  // regex metacharacters in words are treated literally
  assert.equal(applyProfanityFilter('a.b aXb', 'a.b'), '*** aXb');
});

test('parseSettingValue', () => {
  assert.equal(parseSettingValue('siteName', '  My Chat  '), 'My Chat');
  assert.throws(() => parseSettingValue('siteName', '   '), /required/);
  assert.equal(parseSettingValue('registrationEnabled', false), false);
  assert.equal(parseSettingValue('registrationEnabled', 'true'), true);
  assert.equal(parseSettingValue('maintenanceMode', 1), true);
  assert.equal(parseSettingValue('maxAttachmentKB', '512'), 512);
  assert.throws(() => parseSettingValue('maxAttachmentKB', 4), /16 and 1024/);
  assert.throws(() => parseSettingValue('maxAttachmentKB', 5000), /16 and 1024/);
  assert.equal(parseSettingValue('maxMessageLength', 8000), 8000);
  assert.throws(() => parseSettingValue('maxMessageLength', 50), /100 and 8000/);
  assert.equal(parseSettingValue('defaultSlowMode', '10.6'), 11);
  assert.throws(() => parseSettingValue('defaultSlowMode', -1), /0 and 3600/);
  assert.equal(parseSettingValue('profanityWords', 'a\nb'), 'a\nb');
  assert.throws(() => parseSettingValue('unknownSetting', 'x'), /Unknown setting/);
});

test('publicSettings filters private keys', () => {
  const source = { ...DEFAULT_SETTINGS, profanityWords: 'secret' };
  const pub = publicSettings(source);
  assert.deepEqual(Object.keys(pub).sort(), [...PUBLIC_SETTING_KEYS].sort());
  assert.equal('profanityWords' in pub, false);
  assert.equal(pub.registrationEnabled, true);
});

test('json / errorJson / readJson response helpers', async () => {
  const res = json({ ok: true }, 201, { 'x-test': '1' });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-test'), '1');
  assert.deepEqual(await res.json(), { ok: true });

  const err = errorJson('Nope', 404, 'not_found');
  assert.equal(err.status, 404);
  assert.deepEqual(await err.json(), { error: 'Nope', code: 'not_found' });

  const req = new Request('https://example.test/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.deepEqual(await readJson(req), { hello: 'world' });

  const empty = new Request('https://example.test/api', { method: 'POST' });
  assert.deepEqual(await readJson(empty), {});

  const bad = new Request('https://example.test/api', { method: 'POST', body: '[1,2,3]' });
  await assert.rejects(() => readJson(bad), (e) => e instanceof HttpError && e.status === 400);
});
