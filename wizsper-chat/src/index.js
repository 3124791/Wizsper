import { ChatHub } from './hub.js';

export { ChatHub };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const id = env.CHAT_HUB.idFromName('global');
      return env.CHAT_HUB.get(id).fetch(request);
    }

    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      const assetUrl = new URL('/admin.html', url);
      return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
    }

    return env.ASSETS.fetch(request);
  },
};
