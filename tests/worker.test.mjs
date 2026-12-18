import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { ChatHub } from '../worker.js';

function makeEnv() {
  const env = {
    assetRequests: [],
    hubRequests: [],
    lastHubName: null,
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        env.assetRequests.push(url.pathname);
        if (url.pathname === '/' || url.pathname === '/index.html') {
          return new Response('<!doctype html><title>Wizsper</title>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url.pathname === '/wizsper-chat/public/index.html') {
          return new Response('<!doctype html><title>Wizsper Chat</title>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url.pathname === '/wizsper-chat/public/admin.html') {
          return new Response('<!doctype html><title>Admin Console</title>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url.pathname.startsWith('/wizsper-chat/public/')) {
          if (request.headers.get('if-none-match') === '"v1"' && url.pathname.endsWith('favicon.svg')) {
            return new Response(null, {
              status: 304,
              headers: { etag: '"v1"' },
            });
          }
          return new Response('asset:' + url.pathname, {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        return new Response('missing', { status: 404 });
      },
    },
    CHAT_HUB: {
      idFromName(name) {
        env.lastHubName = name;
        return 'dob:' + name;
      },
      get(id) {
        return {
          async fetch(request) {
            const url = new URL(request.url);
            env.hubRequests.push({ id, path: url.pathname, query: url.search });
            return new Response(JSON.stringify({ hub: id, path: url.pathname, query: url.search }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        };
      },
    },
  };
  return env;
}

function request(url, init) {
  return new Request('https://wizsper.example' + url, init);
}

async function call(url, init, env = makeEnv()) {
  const res = await worker.fetch(request(url, init), env);
  return { res, env };
}

test('exports ChatHub Durable Object class', () => {
  assert.equal(typeof ChatHub, 'function');
  assert.equal(typeof worker.fetch, 'function');
});

test('serves root Wizsper app through static assets', async () => {
  const env = makeEnv();
  const { res } = await call('/', {}, env);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Wizsper/);
  assert.deepEqual(env.assetRequests, ['/index.html']);
  assert.equal(res.headers.get('content-security-policy'), null);
});

test('redirects /chat to /chat/ and preserves query', async () => {
  const { res } = await call('/chat?room=general');
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), 'https://wizsper.example/chat/?room=general');
});

test('serves integrated chat shell with embedding-safe headers', async () => {
  const env = makeEnv();
  const { res } = await call('/chat/', {}, env);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Wizsper Chat/);
  assert.deepEqual(env.assetRequests, ['/wizsper-chat/public/index.html']);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
});

test('serves integrated chat assets from the chat public directory', async () => {
  for (const asset of ['app.js', 'admin.js', 'styles.css', 'admin.css', 'favicon.svg']) {
    const env = makeEnv();
    const { res } = await call('/chat/' + asset, {}, env);
    assert.equal(res.status, 200, asset + ' status');
    assert.deepEqual(env.assetRequests, ['/wizsper-chat/public/' + asset]);
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  }
});

test('preserves 304 cache revalidation for chat assets instead of turning it into 404', async () => {
  const env = makeEnv();
  const { res } = await call('/chat/favicon.svg', { headers: { 'if-none-match': '"v1"' } }, env);
  assert.equal(res.status, 304);
  assert.equal(res.headers.get('etag'), '"v1"');
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'self'/);
});

test('serves admin console under /chat/admin and redirects legacy /admin', async () => {
  const env = makeEnv();
  const admin = await call('/chat/admin', {}, env);
  assert.equal(admin.res.status, 200);
  assert.match(await admin.res.text(), /Admin Console/);
  assert.deepEqual(env.assetRequests, ['/wizsper-chat/public/admin.html']);

  const adminSlash = await call('/chat/admin/?tab=users', {}, makeEnv());
  assert.equal(adminSlash.res.status, 308);
  assert.equal(adminSlash.res.headers.get('location'), 'https://wizsper.example/chat/admin?tab=users');

  const redirect = await call('/admin?x=1', {}, makeEnv());
  assert.equal(redirect.res.status, 308);
  assert.equal(redirect.res.headers.get('location'), 'https://wizsper.example/chat/admin?x=1');
});

test('forwards /api and /api/* requests to the global ChatHub Durable Object', async () => {
  for (const path of ['/api', '/api/health', '/api/rooms?limit=5']) {
    const env = makeEnv();
    const { res } = await call(path, {}, env);
    assert.equal(res.status, 200);
    assert.equal(env.lastHubName, 'global');
    assert.equal(env.hubRequests.length, 1);
    assert.equal(env.hubRequests[0].id, 'dob:global');
    assert.equal(env.hubRequests[0].path, new URL('https://wizsper.example' + path).pathname);
    assert.equal(env.hubRequests[0].query, new URL('https://wizsper.example' + path).search);
    const data = await res.json();
    assert.equal(data.hub, 'dob:global');
  }
});

test('blocks repository internals and unknown chat asset names', async () => {
  const blocked = [
    '/wizsper-chat',
    '/wizsper-chat/',
    '/wizsper-chat/public/app.js',
    '/wizsper-chat/src/hub.js',
    '/worker.js',
    '/wrangler.toml',
    '/.dev.vars',
    '/.assetsignore',
    '/_headers',
    '/.git/config',
    '/.github/workflows/deploy-wizsper-chat.yml',
    '/.wrangler/state',
    '/tests/worker.test.mjs',
    '/chat/_headers',
    '/chat/not-a-real-file.js',
    '/chat/../wizsper-chat/src/hub.js',
  ];
  for (const path of blocked) {
    const env = makeEnv();
    const { res } = await call(path, {}, env);
    assert.equal(res.status, 404, path + ' should be blocked');
    assert.equal(env.assetRequests.length, 0, path + ' should not reach ASSETS');
    assert.equal(env.hubRequests.length, 0, path + ' should not reach ChatHub');
  }
});

test('passes other static paths through to ASSETS', async () => {
  const env = makeEnv();
  const { res } = await call('/some-static-file.txt', {}, env);
  assert.equal(res.status, 404);
  assert.deepEqual(env.assetRequests, ['/some-static-file.txt']);
});
