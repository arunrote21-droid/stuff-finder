// โน้ตเนตร back office: Cloudflare Worker + D1 database.
// What it stores: an anonymous random device id, its state (trial / paid / locked), the app version, the day it was
// first and last seen, and the ids of unlock codes entered on it. It never receives scores, song names or file names.
// What it does: counts devices, limits one code to N devices, lets the owner revoke a code, and shows the owner the numbers.

const OWNER_PUB = 'BF5oY9GVsSreYWetnnNvmCjx4HvUNbMEKbuyBtC4hrlUcHRBT2Udq0uXGvSUJWqGiaFy0llFuaxbnLVs3y2ZdL0'; // the same public key the app uses to check codes (not a secret)
const DEFAULT_ORIGINS = ['https://arunrote21-droid.github.io'];
const EPOCH = Date.UTC(2020, 0, 1);
const today = () => Math.floor((Date.now() - EPOCH) / 86400000);

const b64uDec = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };

function corsHeaders(request, env) {
  const allow = (env.ALLOW_ORIGINS ? env.ALLOW_ORIGINS.split(',') : DEFAULT_ORIGINS).map(s => s.trim());
  const origin = request.headers.get('Origin') || '';
  const h = { 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Ts, X-Sig', 'Access-Control-Max-Age': '86400' };
  if (allow.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
const json = (obj, status, request, env) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(request, env) } });

async function ownerOk(request, path, text) { // the owner's phone signs "time.path.body" with the private key that made the unlock codes
  const ts = request.headers.get('X-Ts'), sig = request.headers.get('X-Sig');
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  try {
    const key = await crypto.subtle.importKey('raw', b64uDec(OWNER_PUB), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64uDec(sig), new TextEncoder().encode(`${ts}.${path}.${text}`));
  } catch { return false; }
}

const b64uEnc = u => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function codeCid(code) { // a code the app says it has just entered: check the owner's signature, so nobody can push someone else off a code by guessing its short id
  try {
    const bytes = b64uDec(code), kind = bytes[0], plen = (kind === 1 || kind === 3) ? 8 : (kind === 2 || kind === 4) ? 13 : 0;
    if (!plen || bytes.length !== plen + 64) return null;
    const key = await crypto.subtle.importKey('raw', b64uDec(OWNER_PUB), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes.slice(plen), bytes.slice(0, plen))) ? b64uEnc(bytes.slice(5, 8)) : null;
  } catch { return null; }
}
const DEV = /^[A-Z0-9]{8}$/, CID = /^[A-Za-z0-9_-]{4}$/;
const int = (v, lo, hi, d) => { v = Math.floor(Number(v)); return Number.isFinite(v) && v >= lo && v <= hi ? v : d; };
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

async function handle(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  if (request.method !== 'POST') return json({ ok: false }, 405, request, env);
  const text = await request.text();
  if (text.length > 4096) return json({ ok: false }, 413, request, env);
  let b; try { b = JSON.parse(text || '{}'); } catch { return json({ ok: false }, 400, request, env); }
  const DB = env.DB, day = today();

  if (path === '/ping') { // the app says hello once a day and lists the codes entered on this device
    if (!DEV.test(str(b.dev, 8))) return json({ ok: false }, 400, request, env);
    const listed = (Array.isArray(b.cids) ? b.cids : []).map(c => str(c, 4)).filter(c => CID.test(c)).slice(0, 20), claimed = new Set();
    for (const c of (Array.isArray(b.claim) ? b.claim : []).slice(0, 3)) { const id = await codeCid(str(c, 160)); if (id) claimed.add(id); }
    const cids = [...new Set([...listed, ...claimed])];
    await DB.prepare('INSERT INTO devices (id, first_day, last_day, mode, left, ver, sa) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET last_day = ?2, mode = ?3, left = ?4, ver = ?5, sa = ?6')
      .bind(b.dev, day, str(b.mode, 12), int(b.left, 0, 5000, 0), str(b.ver, 24), b.sa ? 1 : 0).run();
    // A code works on its newest N devices (N = max_dev, 1 by default). Entering a code on a device makes that device the newest; the older ones are told "moved" the next time they ask.
    const bad = [], why = {};
    for (const cid of cids) {
      const code = await DB.prepare('SELECT revoked, max_dev FROM codes WHERE id = ?1').bind(cid).first();
      if (claimed.has(cid)) { await DB.prepare('DELETE FROM uses WHERE cid = ?1 AND dev = ?2').bind(cid, b.dev).run(); await DB.prepare('INSERT INTO uses (cid, dev, day) VALUES (?1, ?2, ?3)').bind(cid, b.dev, day).run(); }
      else if (!(await DB.prepare('SELECT 1 x FROM uses WHERE cid = ?1 AND dev = ?2').bind(cid, b.dev).first())) { // a device we have not seen with this code: it joins only if there is still room
        const n = (await DB.prepare('SELECT COUNT(*) n FROM uses WHERE cid = ?1').bind(cid).first()).n || 0;
        if (code && code.max_dev > 0 && n >= code.max_dev) { bad.push(cid); why[cid] = 'moved'; continue; }
        await DB.prepare('INSERT INTO uses (cid, dev, day) VALUES (?1, ?2, ?3)').bind(cid, b.dev, day).run();
      }
      if (!code) continue; // a code the owner never registered (issued before the back office existed): allowed, only counted
      if (code.revoked) { bad.push(cid); why[cid] = 'revoked'; continue; }
      if (code.max_dev > 0) {
        const newest = await DB.prepare('SELECT dev FROM uses WHERE cid = ?1 ORDER BY rowid DESC LIMIT ?2').bind(cid, code.max_dev).all();
        if (!(newest.results || []).some(r => r.dev === b.dev)) { bad.push(cid); why[cid] = 'moved'; }
      }
    }
    return json({ ok: true, bad, why }, 200, request, env);
  }

  if (path === '/code' || path === '/revoke' || path === '/stats') { // owner only
    if (!(await ownerOk(request, path, text))) return json({ ok: false, error: 'not owner' }, 401, request, env);
    if (path === '/code') {
      if (!CID.test(str(b.cid, 4))) return json({ ok: false }, 400, request, env);
      await DB.prepare('INSERT INTO codes (id, note, days, issued, max_dev, revoked) VALUES (?1, ?2, ?3, ?4, ?5, 0) ON CONFLICT(id) DO UPDATE SET note = ?2, days = ?3, issued = ?4, max_dev = ?5')
        .bind(b.cid, str(b.note, 60), int(b.days, 0, 4000, 0), int(b.issued, 0, 100000, day), int(b.max, 0, 20, 2)).run();
      return json({ ok: true }, 200, request, env);
    }
    if (path === '/revoke') {
      if (!CID.test(str(b.cid, 4))) return json({ ok: false }, 400, request, env);
      await DB.prepare('UPDATE codes SET revoked = ?2 WHERE id = ?1').bind(b.cid, b.revoked ? 1 : 0).run();
      return json({ ok: true }, 200, request, env);
    }
    const one = async (sql, ...a) => (await DB.prepare(sql).bind(...a).first()) || {};
    const total = (await one('SELECT COUNT(*) n FROM devices')).n || 0;
    const act = async d => (await one('SELECT COUNT(*) n FROM devices WHERE last_day >= ?1', day - d + 1)).n || 0;
    const modes = {}; for (const r of ((await DB.prepare('SELECT mode, COUNT(*) n FROM devices GROUP BY mode').all()).results || [])) modes[r.mode] = r.n;
    const fresh = ((await DB.prepare('SELECT first_day d, COUNT(*) n FROM devices WHERE first_day >= ?1 GROUP BY first_day').bind(day - 13).all()).results || []);
    const newByDay = []; for (let i = 13; i >= 0; i--) newByDay.push({ day: day - i, n: (fresh.find(r => r.d === day - i) || {}).n || 0 });
    const codes = ((await DB.prepare('SELECT c.id, c.note, c.days, c.issued, c.max_dev max, c.revoked, COUNT(u.dev) devs FROM codes c LEFT JOIN uses u ON u.cid = c.id GROUP BY c.id ORDER BY c.issued DESC LIMIT 100').all()).results || []);
    for (const c of codes) { c.ever = c.devs; if (c.max > 0 && c.devs > c.max) c.devs = c.max; } // ever = devices that have ever used it, devs = the ones that can use it now // devices beyond the limit were refused: show how many tried
    for (const c of codes) c.last = (await one('SELECT MAX(d.last_day) d FROM uses u JOIN devices d ON d.id = u.dev WHERE u.cid = ?1', c.id)).d || null;
    return json({ ok: true, today: day, total, active: { d1: await act(1), d7: await act(7), d30: await act(30) }, modes, newByDay, codes }, 200, request, env);
  }
  return json({ ok: false }, 404, request, env);
}

export default { fetch: (request, env) => handle(request, env) };
