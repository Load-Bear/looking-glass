// Shared setup for a private Looking Glass behind Cloudflare Access.
// Off unless the site owner sets three Worker secrets: ACCESS_TEAM_DOMAIN, ACCESS_AUD and OWNER_EMAIL.
// When on, the owner can share the connections from their browser once, and every visitor Access lets in
// opens the app with them. The ACLED password never leaves the server: visitors get a placeholder and the
// relay swaps the real password in only for the ACLED sign-in call.

export const ACLED_PLACEHOLDER = '__lg_shared__';
const MAX_BODY = 256 * 1024;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

export const sharingOn = env => !!(env && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD && env.OWNER_EMAIL && env.SHARED);
const teamOrigin = env => 'https://' + String(env.ACCESS_TEAM_DOMAIN).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();

// ── Verify the Cf-Access-Jwt-Assertion token Cloudflare Access adds to every request it lets through ──
let certCache = { origin: '', at: 0, keys: [] };
async function accessKeys(env, force) {
  const origin = teamOrigin(env);
  if (!force && certCache.origin === origin && Date.now() - certCache.at < 3600e3 && certCache.keys.length) return certCache.keys;
  const r = await fetch(origin + '/cdn-cgi/access/certs', { cf: { cacheTtl: 300 } });
  if (!r.ok) throw new Error('certs ' + r.status);
  const j = await r.json();
  certCache = { origin, at: Date.now(), keys: Array.isArray(j.keys) ? j.keys : [] };
  return certCache.keys;
}
const b64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
const b64uJson = s => JSON.parse(new TextDecoder().decode(b64u(s)));

export async function accessUser(req, env) {
  if (!sharingOn(env)) return null;
  const tok = req.headers.get('cf-access-jwt-assertion');
  if (!tok) return null;
  const parts = tok.split('.');
  if (parts.length !== 3) return null;
  let head, body;
  try { head = b64uJson(parts[0]); body = b64uJson(parts[1]); } catch (e) { return null; }
  if (head.alg !== 'RS256' || !head.kid) return null;
  let keys = await accessKeys(env).catch(() => []), jwk = keys.find(k => k.kid === head.kid);
  if (!jwk) { keys = await accessKeys(env, true).catch(() => []); jwk = keys.find(k => k.kid === head.kid); }
  if (!jwk) return null;
  let ok = false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  } catch (e) { return null; }
  if (!ok) return null;
  const now = Math.floor(Date.now() / 1000), aud = Array.isArray(body.aud) ? body.aud : [body.aud];
  if (body.iss !== teamOrigin(env)) return null;
  if (!aud.includes(String(env.ACCESS_AUD).trim())) return null;
  if (typeof body.exp !== 'number' || body.exp < now - 30) return null;
  if (typeof body.nbf === 'number' && body.nbf > now + 30) return null;
  const email = String(body.email || '').trim().toLowerCase();
  if (!email) return null;
  const owners = String(env.OWNER_EMAIL).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return { email, owner: owners.includes(email) };
}

// ── Storage: one Durable Object instance holds the shared setup ──
export class SharedSetup {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const u = new URL(req.url);
    if (req.method === 'GET') return json((await this.state.storage.get('setup')) || null);
    if (req.method === 'PUT') { await this.state.storage.put('setup', await req.json()); return json({ ok: true }); }
    if (req.method === 'DELETE') { await this.state.storage.delete('setup'); return json({ ok: true }); }
    return json({ error: 'method' }, 405);
  }
}
const store = env => env.SHARED.get(env.SHARED.idFromName('looking-glass-shared'));
export async function readSetup(env) { const r = await store(env).fetch('https://shared/setup'); return r.ok ? r.json() : null; }
const writeSetup = (env, v) => store(env).fetch('https://shared/setup', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(v) });
const clearSetup = env => store(env).fetch('https://shared/setup', { method: 'DELETE' });

// What visitors receive: everything except the ACLED password.
const publicKeys = setup => {
  if (!setup || !setup.keys) return null;
  const k = JSON.parse(JSON.stringify(setup.keys));
  if (k.acled && typeof k.acled === 'object') k.acled = { user: k.acled.user || '', pass: setup.acledPass ? ACLED_PLACEHOLDER : '' };
  return k;
};

const sameOrigin = req => { const o = req.headers.get('origin'); return !o || o === new URL(req.url).origin; };

// GET /api/shared → the shared connections for any signed-in visitor.
// POST /api/shared {keys} → owner shares the setup from their browser. DELETE → owner stops sharing.
export async function handleShared(req, env) {
  if (!sharingOn(env)) return json({ error: 'not found' }, 404);
  const me = await accessUser(req, env);
  if (!me) return json({ error: 'sign in required' }, 401);
  if (req.method === 'GET') {
    const s = await readSetup(env);
    return json({ on: true, owner: me.owner, keys: publicKeys(s), at: s ? s.at || 0 : 0 });
  }
  if (req.method !== 'POST' && req.method !== 'DELETE') return json({ error: 'method' }, 405);
  if (!sameOrigin(req)) return json({ error: 'origin' }, 403);
  if (!me.owner) return json({ error: 'only the site owner can change the shared setup' }, 403);
  if (req.method === 'DELETE') { await clearSetup(env); return json({ ok: true }); }
  if (!/^application\/json\b/i.test(req.headers.get('content-type') || '')) return json({ error: 'json only' }, 415);
  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: 'too large' }, 413);
  let body; try { body = JSON.parse(raw); } catch (e) { return json({ error: 'bad json' }, 400); }
  const keys = body && body.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) return json({ error: 'keys missing' }, 400);
  const prev = await readSetup(env);
  const clean = JSON.parse(JSON.stringify(keys));
  let acledPass = '';
  if (clean.acled && typeof clean.acled === 'object') {
    const p = String(clean.acled.pass || '');
    acledPass = p === ACLED_PLACEHOLDER ? (prev && prev.acledPass) || '' : p;
    clean.acled = { user: String(clean.acled.user || '') };
  } else delete clean.acled;
  const setup = { keys: clean, acledPass, at: Date.now(), by: me.email };
  await writeSetup(env, setup);
  return json({ ok: true, at: setup.at, keys: publicKeys(setup) });
}

// Relay hook: when a signed-in visitor's ACLED sign-in carries the placeholder, swap in the stored login.
// Only ever applied to the ACLED token endpoint, so the password cannot be sent anywhere else.
export async function acledBody(req, env, target) {
  if (!sharingOn(env) || req.method !== 'POST') return null;
  if (!/^(api\.)?acleddata\.com$/i.test(target.hostname) || target.pathname.replace(/\/+$/, '') !== '/oauth/token') return null;
  const text = await req.clone().text();
  const form = new URLSearchParams(text);
  if (form.get('password') !== ACLED_PLACEHOLDER) return null;
  if (!sameOrigin(req)) return { error: 403 };
  const me = await accessUser(req, env);
  if (!me) return { error: 401 };
  const s = await readSetup(env);
  if (!s || !s.acledPass || !s.keys || !s.keys.acled) return { error: 409 };
  form.set('username', s.keys.acled.user || '');
  form.set('password', s.acledPass);
  return { body: form.toString() };
}
