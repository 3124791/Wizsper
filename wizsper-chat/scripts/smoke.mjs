#!/usr/bin/env node
// End-to-end smoke test for a running Wizsper Chat instance.
//
// Usage:
//   ADMIN_PASSWORD=your-admin-password node scripts/smoke.mjs
//   BASE_URL=https://your-worker.workers.dev ADMIN_PASSWORD=... node scripts/smoke.mjs
//   CHAT_PATH=/chat ADMIN_PASSWORD=... node scripts/smoke.mjs   # integrated root Worker
//   node scripts/smoke.mjs --integrated ADMIN_PASSWORD=...       # integrated root Worker (via flag)
//
// Safe to run repeatedly: every test user/room/announcement has a unique suffix.

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const CHAT_PATH = (process.env.CHAT_PATH || (process.argv.includes('--integrated') ? '/chat' : '')).replace(/\/+$/, '');
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const RUN = Date.now().toString(36).slice(-6);
const PASSWORD = 'smoke-pass-123';

if (!ADMIN_PASSWORD) {
  console.error('Set ADMIN_PASSWORD to the admin password of the instance you are testing.');
  process.exit(2);
}

let passed = 0;
const failures = [];

function assert(condition, message) {
  if (!condition) throw new Error('Assertion failed: ' + message);
  passed++;
}

function section(name) {
  console.log('\n• ' + name);
}

async function request(path, { method = 'GET', token, body, raw = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (raw) return { res, status: res.status };
  const ct = res.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('application/json')) data = await res.json().catch(() => null);
  else data = await res.text().catch(() => '');
  return { res, status: res.status, data };
}

async function wsConnect(token) {
  const ticketRes = await request('/api/auth/ws-ticket', { method: 'POST', token, body: {} });
  assert(ticketRes.status === 200 && ticketRes.data.ticket, 'ws ticket issued');
  const wsUrl = BASE.replace(/^http/, 'ws') + '/api/ws?ticket=' + encodeURIComponent(ticketRes.data.ticket);
  const ws = new WebSocket(wsUrl);
  const events = [];
  const waiters = [];
  const closed = new Promise((resolve) => {
    ws.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }));
  });

  ws.addEventListener('message', (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    const idx = waiters.findIndex((w) => w.pred(data));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(data);
    } else {
      events.push(data);
    }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 6000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WebSocket connection failed')); });
  });

  const client = {
    token,
    ws,
    events,
    closed,
    send(payload) { ws.send(JSON.stringify(payload)); },
    close() { try { ws.close(); } catch {} },
    waitFor(pred, label = 'event', timeout = 6000) {
      const idx = events.findIndex(pred);
      if (idx >= 0) {
        return Promise.resolve(events.splice(idx, 1)[0]);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          pred,
          resolve,
          timer: setTimeout(() => {
            const i = waiters.indexOf(waiter);
            if (i >= 0) waiters.splice(i, 1);
            reject(new Error(`Timed out waiting for ${label}. Pending events: ${events.map((e) => e.type).join(', ') || '(none)'}`));
          }, timeout),
        };
        waiters.push(waiter);
      });
    },
  };
  await client.waitFor((e) => e.type === 'hello', 'hello');
  return client;
}

async function main() {
  section('Static assets + public endpoints');
  const health = await request('/api/health');
  assert(health.status === 200 && health.data.ok === true, 'health endpoint works');
  const config = await request('/api/config');
  assert(config.status === 200 && config.data.adminConfigured === true, 'admin account is configured');
  const home = await request(CHAT_PATH ? `${CHAT_PATH}/` : '/');
  assert(home.status === 200 && String(home.data).includes('Wizsper Chat'), 'index page served');
  const adminPage = await request(CHAT_PATH ? `${CHAT_PATH}/admin` : '/admin');
  assert(adminPage.status === 200 && String(adminPage.data).includes('Admin Console'), 'admin page served');
  for (const asset of ['app.js', 'admin.js', 'styles.css', 'admin.css', 'favicon.svg']) {
    const assetPath = CHAT_PATH ? `${CHAT_PATH}/${asset}` : `/${asset}`;
    const r = await request(assetPath);
    assert(r.status === 200, `${assetPath} served`);
  }
  if (CHAT_PATH) {
    const rootPage = await request('/');
    assert(rootPage.status === 200 && String(rootPage.data).includes('Wizsper'), 'root Wizsper single-file app served');
    const legacyAdmin = await request('/admin');
    assert(legacyAdmin.status === 200 && String(legacyAdmin.data).includes('Admin Console'), '/admin redirects to integrated admin console');
  }
  const anonBootstrap = await request('/api/bootstrap');
  assert(anonBootstrap.status === 401, 'bootstrap requires auth');

  section('Admin login');
  const badLogin = await request('/api/admin/login', { method: 'POST', body: { username: ADMIN_USERNAME, password: 'definitely-wrong' } });
  assert(badLogin.status === 401, 'wrong admin password rejected');
  const adminLogin = await request('/api/admin/login', { method: 'POST', body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
  assert(adminLogin.status === 200 && adminLogin.data.token, 'admin login succeeds');
  assert(adminLogin.data.user.role === 'admin', 'admin role returned');
  const adminToken = adminLogin.data.token;

  section('Registration + bootstrap');
  const u1Name = 'smoke1' + RUN;
  const u2Name = 'smoke2' + RUN;
  const u3Name = 'smoke3' + RUN;
  const r1 = await request('/api/auth/register', { method: 'POST', body: { username: u1Name, password: PASSWORD, displayName: 'Smoke One ' + RUN } });
  assert(r1.status === 201 && r1.data.token, 'user1 registration succeeds');
  const r2 = await request('/api/auth/register', { method: 'POST', body: { username: u2Name, password: PASSWORD, displayName: 'Smoke Two ' + RUN } });
  assert(r2.status === 201 && r2.data.token, 'user2 registration succeeds');
  const r3 = await request('/api/auth/register', { method: 'POST', body: { username: u3Name, password: PASSWORD, displayName: 'Smoke Three ' + RUN } });
  assert(r3.status === 201 && r3.data.token, 'user3 registration succeeds');
  const dup = await request('/api/auth/register', { method: 'POST', body: { username: u1Name, password: PASSWORD } });
  assert(dup.status === 409, 'duplicate username rejected');

  const u1 = { token: r1.data.token, user: r1.data.user, name: u1Name };
  const u2 = { token: r2.data.token, user: r2.data.user, name: u2Name };
  const u3 = { token: r3.data.token, user: r3.data.user, name: u3Name };

  const boot1 = await request('/api/bootstrap', { token: u1.token });
  assert(boot1.status === 200 && boot1.data.rooms.length >= 3, 'bootstrap returns rooms');
  const general = boot1.data.rooms.find((r) => r.slug === 'general');
  assert(general && general.joined === true, 'new users automatically join general');
  const generalId = general.id;

  section('WebSocket real-time chat');
  const adminWs = await wsConnect(adminToken);
  const ws1 = await wsConnect(u1.token);
  const ws2 = await wsConnect(u2.token);

  ws1.send({ type: 'typing', roomId: generalId, active: true });
  const typing = await ws2.waitFor((e) => e.type === 'typing' && e.userId === u1.user.id, 'typing event');
  assert(typing.active === true && typing.username === u1.user.displayName, 'typing indicator broadcast');

  const tempId = 'temp-' + RUN + '-1';
  ws1.send({ type: 'send', roomId: generalId, content: `hello **world** @${u2Name}`, tempId });
  const m1own = await ws1.waitFor((e) => e.type === 'message:new' && e.tempId === tempId, 'own message ack');
  const m1 = await ws2.waitFor((e) => e.type === 'message:new' && e.message.content.includes('hello **world**'), 'message to user2');
  assert(m1own.message.id === m1.message.id, 'sender and receiver see the same message id');
  assert(m1own.tempId === tempId, 'tempId echoed to sender');
  const msgId = m1.message.id;
  assert(m1.message.username === u1Name, 'message author serialized');

  ws2.send({ type: 'send', roomId: generalId, content: 'reply from two', replyTo: msgId, tempId: 'temp-' + RUN + '-reply' });
  await ws1.waitFor((e) => e.type === 'message:new' && e.message.replyTo === msgId, 'reply event');
  await ws2.waitFor((e) => e.type === 'message:new' && e.tempId === 'temp-' + RUN + '-reply', 'reply ack');
  const replyCheck = await request(`/api/rooms/${generalId}/messages?limit=50`, { token: u1.token });
  const replyMsg = replyCheck.data.messages.find((m) => m.replyTo === msgId);
  assert(replyMsg && replyMsg.replyPreview && replyMsg.replyPreview.content.includes('hello'), 'reply preview populated');

  ws2.send({ type: 'react', messageId: msgId, emoji: '👍' });
  const reacted = await ws1.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.reactions.length > 0, 'reaction update');
  assert(reacted.message.reactions[0].count === 1 && reacted.message.reactions[0].userIds.includes(u2.user.id), 'reaction userIds broadcast');

  ws1.send({ type: 'edit', messageId: msgId, content: 'hello **edited** world' });
  const edited = await ws2.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.editedAt > 0, 'edit update');
  assert(edited.message.content === 'hello **edited** world', 'edit content updated');

  ws1.send({ type: 'pin', messageId: msgId });
  const pinErr = await ws1.waitFor((e) => e.type === 'error', 'pin error for non-owner');
  assert(/owner|admin/i.test(pinErr.message), 'regular member cannot pin');
  adminWs.send({ type: 'pin', messageId: msgId });
  const pinned = await ws1.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.pinned === true, 'admin pin');
  assert(pinned.message.pinned === true, 'admin can pin messages');
  const pins = await request(`/api/rooms/${generalId}/pins`, { token: u1.token });
  assert(pins.status === 200 && pins.data.pins.some((p) => p.id === msgId), 'pins endpoint lists pinned message');

  ws1.send({ type: 'send', roomId: generalId, content: '', poll: { question: 'Best color?', options: ['Purple', 'Blue'], multiple: false }, tempId: 'temp-' + RUN + '-poll' });
  const pollMsg = (await ws2.waitFor((e) => e.type === 'message:new' && e.message.poll && e.message.poll.question === 'Best color?', 'poll message')).message;
  assert(pollMsg.kind === 'poll' && pollMsg.poll.options.length === 2, 'poll created');
  const pollId = pollMsg.poll.id;
  ws2.send({ type: 'vote', pollId, optionIndex: 1 });
  const voted1 = await ws1.waitFor((e) => e.type === 'message:update' && e.message.poll && e.message.poll.id === pollId && e.message.poll.totalVotes === 1, 'vote update');
  assert(voted1.message.poll.votes[1] === 1 && voted1.message.poll.votes[0] === 0, 'single-choice vote counted');
  ws2.send({ type: 'vote', pollId, optionIndex: 0 });
  const voted2 = await ws1.waitFor((e) => e.type === 'message:update' && e.message.poll && e.message.poll.id === pollId && e.message.poll.votes[0] === 1, 'vote move update');
  assert(voted2.message.poll.votes[1] === 0 && voted2.message.poll.totalVotes === 1, 'single-choice vote moved');

  const gifDataUrl = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  ws1.send({ type: 'send', roomId: generalId, content: 'tiny image', attachment: { name: 'pixel.gif', mime: 'image/gif', dataUrl: gifDataUrl }, tempId: 'temp-' + RUN + '-att' });
  const attMsg = (await ws2.waitFor((e) => e.type === 'message:new' && e.message.attachment && e.message.attachment.name === 'pixel.gif', 'attachment message')).message;
  assert(attMsg.kind === 'file' && attMsg.attachment.size > 0, 'attachment message created');
  const attRes = await request(`/api/attachments/${attMsg.attachment.id}`, { token: u2.token, raw: true });
  assert(attRes.status === 200 && attRes.res.headers.get('content-type') === 'image/gif', 'member can fetch attachment');
  const attRes3 = await request(`/api/attachments/${attMsg.attachment.id}`, { token: u3.token, raw: true });
  assert(attRes3.status === 200, 'general room members can fetch attachments');

  const search = await request('/api/search?q=edited', { token: u1.token });
  assert(search.status === 200 && search.data.results.some((r) => r.id === msgId), 'global search finds message');
  const read = await request(`/api/rooms/${generalId}/read`, { method: 'POST', token: u2.token, body: { messageId: pollMsg.id } });
  assert(read.status === 200, 'read marker endpoint works');
  const exportRoom = await request(`/api/rooms/${generalId}/export`, { token: u1.token });
  assert(exportRoom.status === 200 && exportRoom.data.messages.some((m) => m.id === msgId), 'room export includes messages');

  section('Profile + direct messages');
  const meUpdate = await request('/api/me', { method: 'PATCH', token: u1.token, body: { displayName: 'Smoke One Updated', status: 'testing', bio: 'hello', color: '#3bb4ff', avatar: '😎' } });
  assert(meUpdate.status === 200 && meUpdate.data.user.displayName === 'Smoke One Updated', 'profile update works');
  const dmRes = await request('/api/dm', { method: 'POST', token: u1.token, body: { userId: u2.user.id } });
  assert(dmRes.status === 200 && dmRes.data.room.kind === 'dm', 'DM room created');
  const dmId = dmRes.data.room.id;
  ws1.send({ type: 'send', roomId: dmId, content: 'secret dm message', tempId: 'temp-' + RUN + '-dm' });
  const dmMsg = await ws2.waitFor((e) => e.type === 'message:new' && e.message.roomId === dmId && e.message.content === 'secret dm message', 'dm message');
  assert(dmMsg.message.id > 0, 'DM message delivered to participant');
  const dmNoAccess = await request(`/api/rooms/${dmId}/messages`, { token: u3.token });
  assert(dmNoAccess.status === 403, 'non-participant cannot read DM');
  ws1.send({ type: 'send', roomId: dmId, content: 'dm attachment', attachment: { name: 'secret.gif', mime: 'image/gif', dataUrl: gifDataUrl }, tempId: 'temp-' + RUN + '-dmatt' });
  const dmAtt = await ws2.waitFor((e) => e.type === 'message:new' && e.message.roomId === dmId && e.message.attachment && e.message.attachment.name === 'secret.gif', 'dm attachment');
  const dmAttDenied = await request(`/api/attachments/${dmAtt.message.attachment.id}`, { token: u3.token, raw: true });
  assert(dmAttDenied.status === 403, 'non-participant cannot fetch DM attachment');

  section('Private rooms + passwords');
  const privateRoom = await request('/api/rooms', { method: 'POST', token: u2.token, body: { name: 'Secret ' + RUN, kind: 'private', password: 'roompass1', topic: 'hidden' } });
  assert(privateRoom.status === 201 && privateRoom.data.room.kind === 'private', 'private room created');
  const privId = privateRoom.data.room.id;
  const u1Rooms = await request('/api/rooms', { token: u1.token });
  assert(!u1Rooms.data.rooms.some((r) => r.id === privId), 'unjoined private room is hidden');
  const joinNoPw = await request(`/api/rooms/${privId}/join`, { method: 'POST', token: u1.token, body: {} });
  assert(joinNoPw.status === 403 && joinNoPw.data.code === 'password_required', 'private room demands password');
  const joinBadPw = await request(`/api/rooms/${privId}/join`, { method: 'POST', token: u1.token, body: { password: 'wrong' } });
  assert(joinBadPw.status === 403 && joinBadPw.data.code === 'invalid_password', 'wrong room password rejected');
  const joinGoodPw = await request(`/api/rooms/${privId}/join`, { method: 'POST', token: u1.token, body: { password: 'roompass1' } });
  assert(joinGoodPw.status === 200 && joinGoodPw.data.room.joined === true, 'correct room password joins');

  section('Admin: users, rooms, messages');
  const overview = await request('/api/admin/overview', { token: adminToken });
  assert(overview.status === 200 && overview.data.stats.users >= 4 && overview.data.activity.length === 7, 'overview stats + 7-day activity');
  const userList = await request('/api/admin/users?q=' + u1Name, { token: adminToken });
  const adminU1 = userList.data.users.find((u) => u.username === u1Name);
  const adminU2 = (await request('/api/admin/users?q=' + u2Name, { token: adminToken })).data.users.find((u) => u.username === u2Name);
  assert(adminU1 && adminU2, 'admin user search works');

  const muteRes = await request(`/api/admin/users/${u1.user.id}`, { method: 'PATCH', token: adminToken, body: { action: 'mute', minutes: 10 } });
  assert(muteRes.status === 200, 'admin can mute user');
  const modMute = await ws1.waitFor((e) => e.type === 'moderation' && e.mutedUntil > Date.now(), 'mute notification');
  assert(modMute.mutedUntil > Date.now(), 'muted user receives moderation event');
  ws1.send({ type: 'send', roomId: generalId, content: 'should fail', tempId: 'muted-' + RUN });
  const muteErr = await ws1.waitFor((e) => e.type === 'error' && e.tempId === 'muted-' + RUN, 'muted send error');
  assert(muteErr.code === 'muted', 'muted user cannot send');
  await request(`/api/admin/users/${u1.user.id}`, { method: 'PATCH', token: adminToken, body: { action: 'unmute' } });
  await ws1.waitFor((e) => e.type === 'moderation' && e.mutedUntil === 0, 'unmute notification');

  const promote = await request(`/api/admin/users/${u2.user.id}`, { method: 'PATCH', token: adminToken, body: { action: 'promote' } });
  assert(promote.status === 200 && promote.data.user.role === 'admin', 'admin can promote user');
  const u2Admin = await request('/api/admin/overview', { token: u2.token });
  assert(u2Admin.status === 200, 'promoted user can access admin API');
  const demote = await request(`/api/admin/users/${u2.user.id}`, { method: 'PATCH', token: adminToken, body: { action: 'demote' } });
  assert(demote.status === 200 && demote.data.user.role === 'user', 'admin can demote user');
  const u2NoAdmin = await request('/api/admin/overview', { token: u2.token });
  assert(u2NoAdmin.status === 403, 'demoted user loses admin access');

  const createdRoom = await request('/api/admin/rooms', { method: 'POST', token: adminToken, body: { name: 'Admin Room ' + RUN, topic: 'created by admin', kind: 'public', slowMode: 5 } });
  assert(createdRoom.status === 201 && createdRoom.data.room.slowMode === 5, 'admin can create room');
  const adminRoomId = createdRoom.data.room.id;
  const patchedRoom = await request(`/api/admin/rooms/${adminRoomId}`, { method: 'PATCH', token: adminToken, body: { topic: 'updated topic', locked: true, slowMode: 0 } });
  assert(patchedRoom.status === 200 && patchedRoom.data.room.topic === 'updated topic' && patchedRoom.data.room.locked === true, 'admin can update room');
  const deletedRoom = await request(`/api/admin/rooms/${adminRoomId}`, { method: 'DELETE', token: adminToken });
  assert(deletedRoom.status === 200, 'admin can delete room');
  await ws1.waitFor((e) => e.type === 'room:deleted' && e.roomId === adminRoomId, 'room deleted event');

  const adminMsgs = await request('/api/admin/messages?q=' + encodeURIComponent('hello **edited**') + '&roomId=' + generalId, { token: adminToken });
  assert(adminMsgs.status === 200 && adminMsgs.data.messages.some((m) => m.id === msgId), 'admin message search finds message');
  const delMsg = await request(`/api/admin/messages/${msgId}`, { method: 'DELETE', token: adminToken });
  assert(delMsg.status === 200 && delMsg.data.message.deleted === true && delMsg.data.message.content === '', 'admin deletes message');
  const delEvent = await ws2.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.deleted === true, 'deleted message broadcast');
  assert(delEvent.message.deleted === true, 'deletion broadcast to room');
  const restoreMsg = await request(`/api/admin/messages/${msgId}`, { method: 'PATCH', token: adminToken, body: { action: 'restore' } });
  assert(restoreMsg.status === 200 && restoreMsg.data.message.deleted === false, 'admin restores message');
  await ws2.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.deleted === false, 'restored message broadcast');

  section('Reports, announcements, broadcast, settings');
  ws2.send({ type: 'report', messageId: msgId, reason: 'Smoke test report' });
  const reportToast = await ws2.waitFor((e) => e.type === 'toast' && /submitted/i.test(e.text), 'report toast');
  assert(/submitted/i.test(reportToast.text), 'reporter receives confirmation');
  const adminEvent = await adminWs.waitFor((e) => e.type === 'admin:event' && e.event.kind === 'report', 'admin report event');
  assert(adminEvent.event.reportId > 0, 'admins receive report event over WS');
  const reports = await request('/api/admin/reports?status=open', { token: adminToken });
  const report = reports.data.reports.find((r) => r.message.id === msgId && r.reason === 'Smoke test report');
  assert(report, 'report listed for admin');
  const resolveReport = await request(`/api/admin/reports/${report.id}`, { method: 'PATCH', token: adminToken, body: { status: 'resolved', deleteMessage: true } });
  assert(resolveReport.status === 200, 'admin resolves report');
  await ws1.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.deleted === true, 'report delete broadcast');
  await request(`/api/admin/messages/${msgId}`, { method: 'PATCH', token: adminToken, body: { action: 'restore' } });
  await ws1.waitFor((e) => e.type === 'message:update' && e.message.id === msgId && e.message.deleted === false, 'report restore broadcast');

  const annText = 'Smoke announcement ' + RUN;
  const annCreate = await request('/api/admin/announcements', { method: 'POST', token: adminToken, body: { text: annText, level: 'warn', expiresInMinutes: 30 } });
  assert(annCreate.status === 201, 'announcement created');
  const annId = annCreate.data.announcement.id;
  const annEvent = await ws1.waitFor((e) => e.type === 'announcements' && e.announcements.some((a) => a.id === annId), 'announcement event');
  assert(annEvent.announcements.some((a) => a.text === annText), 'announcement broadcast to users');
  await request(`/api/admin/announcements/${annId}`, { method: 'PATCH', token: adminToken, body: { active: false } });
  const annOff = await ws1.waitFor((e) => e.type === 'announcements' && !e.announcements.some((a) => a.id === annId), 'announcement deactivate event');
  assert(!annOff.announcements.some((a) => a.id === annId), 'deactivated announcement removed from clients');
  const annDelete = await request(`/api/admin/announcements/${annId}`, { method: 'DELETE', token: adminToken });
  assert(annDelete.status === 200, 'announcement deleted');

  const bcRes = await request('/api/admin/broadcast', { method: 'POST', token: adminToken, body: { text: 'Smoke broadcast ' + RUN, level: 'warn' } });
  assert(bcRes.status === 200 && bcRes.data.delivered >= 2, 'broadcast delivered to sockets');
  const bcEvent = await ws1.waitFor((e) => e.type === 'broadcast' && e.text === 'Smoke broadcast ' + RUN, 'broadcast event');
  assert(bcEvent.level === 'warn', 'broadcast level preserved');

  const originalSettings = (await request('/api/admin/settings', { token: adminToken })).data.settings;
  const setRes = await request('/api/admin/settings', { method: 'PATCH', token: adminToken, body: { siteName: originalSettings.siteName, maxMessageLength: 1500, profanityFilterEnabled: true, profanityWords: 'badword' } });
  assert(setRes.status === 200 && setRes.data.settings.maxMessageLength === 1500, 'settings updated');
  const settingsEvent = await ws1.waitFor((e) => e.type === 'settings' && e.settings.maxMessageLength === 1500, 'settings event');
  assert(settingsEvent.settings.profanityFilterEnabled === true, 'settings broadcast');
  const cfgAfter = await request('/api/config');
  assert(cfgAfter.data.maxMessageLength === 1500, 'public config reflects new settings');
  ws1.send({ type: 'send', roomId: generalId, content: 'badword test message', tempId: 'prof-' + RUN });
  const filtered = await ws2.waitFor((e) => e.type === 'message:new' && e.message.content.includes('test message'), 'filtered message');
  assert(filtered.message.content.startsWith('******* test message'), 'profanity filter applies to new messages');
  await request('/api/admin/settings', { method: 'PATCH', token: adminToken, body: { siteName: originalSettings.siteName, maxMessageLength: originalSettings.maxMessageLength, profanityFilterEnabled: originalSettings.profanityFilterEnabled, profanityWords: originalSettings.profanityWords } });
  await ws1.waitFor((e) => e.type === 'settings' && e.settings.maxMessageLength === originalSettings.maxMessageLength, 'settings restore event');

  const audit = await request('/api/admin/audit?q=user.mute', { token: adminToken });
  assert(audit.status === 200 && audit.data.entries.some((e) => e.action === 'user.mute' && e.target === `${u1Name} (#${u1.user.id})`), 'audit log records actions');
  const exportAll = await request('/api/admin/export', { token: adminToken });
  assert(exportAll.status === 200 && exportAll.data.users.some((u) => u.username === u1Name) && Array.isArray(exportAll.data.messages) && Array.isArray(exportAll.data.audit), 'admin export returns full data');
  assert(exportAll.res.headers.get('content-disposition')?.includes('attachment'), 'admin export has download headers');

  section('Ban / unban / force logout');
  const banRes = await request(`/api/admin/users/${u1.user.id}`, { method: 'PATCH', token: adminToken, body: { action: 'ban', reason: 'Smoke ban reason' } });
  assert(banRes.status === 200 && banRes.data.user.banned === true, 'admin can ban user');
  const forceOut = await ws1.waitFor((e) => e.type === 'force-logout', 'force logout event');
  assert(forceOut.reason === 'banned', 'banned user receives force-logout');
  const closeInfo = await Promise.race([ws1.closed, new Promise((r) => setTimeout(() => r({ code: 0 }), 3000))]);
  assert(closeInfo.code === 4001, 'banned user socket closed with 4001');
  const bannedBoot = await request('/api/bootstrap', { token: u1.token });
  assert([401, 403].includes(bannedBoot.status), 'banned user previous token rejected');
  const bannedLogin = await request('/api/auth/login', { method: 'POST', body: { username: u1Name, password: PASSWORD } });
  assert(bannedLogin.status === 403 && bannedLogin.data.code === 'banned', 'banned user cannot login');
  const unbanRes = await request(`/api/admin/users/${u1.user.id}`, { method: 'PATCH', token: adminToken, body: { action: 'unban' } });
  assert(unbanRes.status === 200 && unbanRes.data.user.banned === false, 'admin can unban user');
  const relogin = await request('/api/auth/login', { method: 'POST', body: { username: u1Name, password: PASSWORD } });
  assert(relogin.status === 200 && relogin.data.token, 'unbanned user can login again');

  ws2.close();
  adminWs.close();

  console.log(`\n✅ Smoke test passed: ${passed} assertions.`);
  console.log(`   Instance: ${BASE}`);
  console.log(`   Test users: ${u1Name}, ${u2Name}, ${u3Name}`);
}

main().catch((err) => {
  console.error('\n❌ Smoke test failed:', err.message);
  if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
  process.exit(1);
});
