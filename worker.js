import { ChatHub } from './wizsper-chat/src/hub.js';

export { ChatHub };

// Only these files may be served through the integrated /chat/ routes.
const CHAT_ASSETS = new Set([
  'index.html',
  'admin.html',
  'styles.css',
  'admin.css',
  'app.js',
  'admin.js',
  'favicon.svg',
]);

const ASSET_PREFIX = '/wizsper-chat/public/';

const CHAT_CSP =
  "default-src 'self'; connect-src 'self' ws: wss:; script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "media-src 'self' blob:; font-src 'self' data:; object-src 'none'; " +
  "base-uri 'none'; frame-ancestors 'self'; form-action 'self'";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function redirectTo(request, pathname) {
  const target = new URL(request.url);
  target.pathname = pathname;
  return Response.redirect(target.toString(), 308);
}

function withHeader(headers, name, value) {
  headers.set(name, value);
}

function secureAssetResponse(response, { html = false } = {}) {
  const headers = new Headers(response.headers);
  withHeader(headers, 'X-Content-Type-Options', 'nosniff');
  withHeader(headers, 'X-Frame-Options', 'SAMEORIGIN');
  withHeader(headers, 'Referrer-Policy', 'no-referrer');
  withHeader(headers, 'Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  withHeader(headers, 'Content-Security-Policy', CHAT_CSP);
  if (html && !headers.has('Cache-Control')) headers.set('Cache-Control', 'no-cache');
  const body = response.status === 304 || response.status === 204 ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function serveChatAsset(env, request, url, assetName, options = {}) {
  const assetUrl = new URL(ASSET_PREFIX + assetName, url.origin);
  assetUrl.search = url.search;
  const upstream = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
  // A browser's conditional request can make the asset router answer 304.
  // That is a cache hit, not a missing file; only true errors are 404s.
  if (!upstream.ok && upstream.status !== 304) {
    return new Response('Not found', { status: 404 });
  }
  return secureAssetResponse(upstream, options);
}

function isBlockedRepoPath(pathname) {
  if (pathname === '/wizsper-chat' || pathname.startsWith('/wizsper-chat/')) return true;
  if (pathname === '/tests' || pathname.startsWith('/tests/')) return true;
  if (pathname === '/.git' || pathname.startsWith('/.git/')) return true;
  if (pathname === '/.github' || pathname.startsWith('/.github/')) return true;
  if (pathname === '/.wrangler' || pathname.startsWith('/.wrangler/')) return true;
  if (pathname === '/node_modules' || pathname.startsWith('/node_modules/')) return true;
  const blocked = new Set([
    '/worker.js',
    '/wrangler.toml',
    '/.dev.vars',
    '/.assetsignore',
    '/_headers',
    '/package.json',
    '/package-lock.json',
  ]);
  return blocked.has(pathname);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // API + WebSockets live at the root so both /chat/ and any future clients
    // share one origin and one Durable Object.
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const id = env.CHAT_HUB.idFromName('global');
      return env.CHAT_HUB.get(id).fetch(request);
    }

    // Older/standalone-style admin URLs redirect to the integrated admin page.
    if (pathname === '/admin' || pathname === '/admin/') {
      return redirectTo(request, '/chat/admin');
    }

    // Integrated chat shell.
    if (pathname === '/chat') {
      return redirectTo(request, '/chat/');
    }
    if (pathname === '/chat/' || pathname === '/chat/index.html') {
      return serveChatAsset(env, request, url, 'index.html', { html: true });
    }
    if (pathname === '/chat/admin/') {
      return redirectTo(request, '/chat/admin');
    }
    if (pathname === '/chat/admin' || pathname === '/chat/admin.html') {
      return serveChatAsset(env, request, url, 'admin.html', { html: true });
    }
    if (pathname.startsWith('/chat/')) {
      const assetName = pathname.slice('/chat/'.length);
      if (!CHAT_ASSETS.has(assetName)) {
        return new Response('Not found', { status: 404 });
      }
      return serveChatAsset(env, request, url, assetName);
    }

    // Never expose repository internals even if a future .assetsignore changes.
    if (isBlockedRepoPath(pathname)) {
      return new Response('Not found', { status: 404 });
    }

    // The single-file Wizsper app and any other published static files.
    // html_handling = "none" keeps /wizsper-chat/public/*.html exact for
    // internal rewrites, so map the root explicitly to index.html.
    if (pathname === '/') {
      const rootUrl = new URL('/index.html', url.origin);
      rootUrl.search = url.search;
      return env.ASSETS.fetch(new Request(rootUrl.toString(), request));
    }
    return env.ASSETS.fetch(request);
  },
};
