// One Cloudflare Worker that serves the whole site and the relay at /relay.
import relay from './index.js';
import { handleShared, acledBody, SharedSetup } from './shared.js';
export { SharedSetup };
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/api/shared') return handleShared(req, env);
    if (u.pathname === '/relay' || u.pathname === '/relay/') {
      let t = null; try { t = new URL(u.searchParams.get('url') || ''); } catch (e) {}
      if (t) {
        const sub = await acledBody(req, env, t);
        if (sub && sub.error) return new Response('shared ACLED login unavailable', { status: sub.error, headers: { 'Access-Control-Allow-Origin': '*', 'cache-control': 'no-store' } });
        if (sub && sub.body) return relay.fetch(new Request(req.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: sub.body }), env);
      }
      return relay.fetch(req, env);
    }
    if (u.pathname === '/') return env.ASSETS.fetch(new Request(new URL('/Looking%20Glass.html', u), req));
    return env.ASSETS.fetch(req);
  }
};
