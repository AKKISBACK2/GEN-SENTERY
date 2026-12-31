const crypto = require('crypto');
const KEY = 'gendrop:state';
const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const TZ_HOURS = Number(process.env.TZ_OFFSET_HOURS || 3);
const EXPIRED = 'Admin session expired. Sign in again.';

async function redis(cmd) {
  const r = await fetch(RURL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + RTOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd)
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

function seed() {
  const mk = (id, name, cat, icon, prefix, desc, stock, cooldown, daily) => ({
    id, name, cat, icon, prefix, desc, stock, cooldown, daily, active: true, pooled: false, pool: []
  });
  return {
    items: [
      mk('promo-codes', 'Promo codes', 'Codes', 'ticket', 'PROMO', 'Fictional promo codes for demo use.', 50, 60, 5),
      mk('license-keys', 'License keys', 'Keys', 'key', 'KEY', 'Demo license keys, one per run.', 30, 90, 3),
      mk('beta-invites', 'Beta invites', 'Codes', 'layers', 'BETA', 'Invite codes for a pretend beta.', 20, 120, 2),
      mk('discount-tags', 'Discount tags', 'Codes', 'tag', 'SAVE', 'Sample discount tags.', 40, 45, 5),
      mk('event-passes', 'Event passes', 'Keys', 'calendar', 'EVT', 'Placeholder event pass keys.', 15, 180, 2),
      mk('dev-tokens', 'Dev tokens', 'Keys', 'terminal', 'DEV', 'Fake developer tokens for testing.', 25, 60, 4)
    ],
    usage: {},
    log: []
  };
}

async function load() {
  const raw = await redis(['GET', KEY]);
  if (raw) return typeof raw === 'string' ? JSON.parse(raw) : raw;
  const s = seed();
  await save(s);
  return s;
}
async function save(s) { await redis(['SET', KEY, JSON.stringify(s)]); }

function today() { return new Date(Date.now() + TZ_HOURS * 3600e3).toISOString().slice(0, 10); }
function pubItem(i) {
  const { pool, ...rest } = i;
  return { ...rest, poolCount: i.pooled ? pool.length : 0, stock: i.pooled ? pool.length : i.stock };
}
function view(s) { return { items: s.items.map(pubItem), usage: s.usage, log: s.log.slice(0, 30) }; }
function addLog(s, kind, item) { s.log.unshift({ kind, item, ts: Date.now() }); s.log = s.log.slice(0, 50); }
function int(v, d, min) { const n = parseInt(v, 10); return isNaN(n) || n < min ? d : n; }
function randPart(n) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let o = '';
  const b = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) o += chars[b[i] % chars.length];
  return o;
}
function cleanCodes(arr) {
  const seen = new Set();
  const out = [];
  (Array.isArray(arr) ? arr : []).forEach(c => {
    const v = String(c).trim().slice(0, 200);
    if (v && !seen.has(v)) { seen.add(v); out.push(v); }
  });
  return out.slice(0, 2000);
}

function sign() {
  const exp = String(Date.now() + 8 * 3600e3);
  const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(exp).digest('hex');
  return exp + '.' + sig;
}
function verify(token) {
  const [exp, sig] = String(token || '').split('.');
  if (!exp || !sig || Date.now() > Number(exp)) return false;
  const good = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(exp).digest('hex');
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function safeEq(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

module.exports = async (req, res) => {
  const send = (code, obj) => res.status(code).json(obj);
  try {
    if (!process.env.ADMIN_PASSWORD || !process.env.SESSION_SECRET || !RURL || !RTOKEN)
      return send(500, { error: 'Server is not configured.' });

    const parts = req.url.split('?')[0].replace(/^\/api\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const admin = () => verify(req.headers['x-admin-token']);

    if (parts[0] === 'state' && m === 'GET') return send(200, view(await load()));

    if (parts[0] === 'login' && m === 'POST') {
      if (!safeEq(body.password || '', process.env.ADMIN_PASSWORD)) return send(401, { error: 'Incorrect password.' });
      return send(200, { token: sign() });
    }

    if (parts[0] === 'generate' && m === 'POST') {
      const s = await load();
      const item = s.items.find(i => i.id === body.id);
      if (!item) return send(404, { error: 'Item not found.' });
      const day = today();
      let u = s.usage[item.id];
      if (!u || u.day !== day) u = { day, count: 0, last: u ? u.last : 0 };
      const stock = item.pooled ? item.pool.length : item.stock;
      const now = Date.now();
      if (!item.active) return send(400, { error: 'This item is currently unavailable.' });
      if (stock <= 0) return send(400, { error: 'This item is out of stock.' });
      if (u.count >= item.daily) return send(429, { error: 'You reached the daily limit for this item.' });
      const left = Math.ceil((item.cooldown * 1000 - (now - (u.last || 0))) / 1000);
      if (left > 0) return send(429, { error: 'Wait ' + left + 's before generating again.' });
      let code;
      if (item.pooled) code = item.pool.shift();
      else { item.stock -= 1; code = item.prefix + '-' + randPart(4) + '-' + randPart(4) + '-' + randPart(4); }
      u.count += 1; u.last = now;
      s.usage[item.id] = u;
      addLog(s, 'generate', item.name);
      await save(s);
      return send(200, { code, item: pubItem(item), usage: u, state: view(s) });
    }

    if (!admin()) {
      if (['usage', 'items'].includes(parts[0])) return send(401, { error: EXPIRED });
      return send(404, { error: 'Not found.' });
    }

    const s = await load();

    if (parts[0] === 'usage' && parts[1] === 'reset' && m === 'POST') {
      s.usage = {};
      addLog(s, 'update', 'counters');
      await save(s);
      return send(200, { state: view(s) });
    }

    if (parts[0] === 'items' && parts.length === 1 && m === 'POST') {
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) return send(400, { error: 'Item name is required.' });
      const codes = cleanCodes(body.codes);
      const id = (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item') + '-' + randPart(3).toLowerCase();
      s.items.push({
        id, name,
        cat: String(body.cat || '').trim().slice(0, 24) || 'Codes',
        icon: 'layers',
        prefix: (String(body.prefix || '').trim().slice(0, 12) || 'DROP').toUpperCase(),
        desc: String(body.desc || '').trim().slice(0, 200),
        stock: int(body.stock, 0, 0),
        cooldown: int(body.cooldown, 60, 0),
        daily: int(body.daily, 5, 1),
        active: true,
        pooled: codes.length > 0,
        pool: codes
      });
      addLog(s, 'create', name);
      await save(s);
      return send(200, { state: view(s) });
    }

    if (parts[0] === 'items' && parts.length >= 2) {
      const idx = s.items.findIndex(i => i.id === parts[1]);
      if (idx < 0) return send(404, { error: 'Item not found.' });
      const item = s.items[idx];

      if (parts.length === 3 && parts[2] === 'codes' && m === 'POST') {
        const codes = cleanCodes(body.codes);
        if (!codes.length) return send(400, { error: 'No codes provided.' });
        item.pool = codes; item.pooled = true;
        addLog(s, 'stock', item.name);
        await save(s);
        return send(200, { state: view(s) });
      }
      if (parts.length === 2 && m === 'PATCH') {
        if (body.name !== undefined) item.name = String(body.name).trim().slice(0, 60) || item.name;
        if (body.prefix !== undefined) item.prefix = (String(body.prefix).trim().slice(0, 12) || item.prefix).toUpperCase();
        if (body.stock !== undefined && !item.pooled) item.stock = int(body.stock, item.stock, 0);
        if (body.cooldown !== undefined) item.cooldown = int(body.cooldown, item.cooldown, 0);
        if (body.daily !== undefined) item.daily = int(body.daily, item.daily, 0);
        if (body.active !== undefined) item.active = !!body.active;
        addLog(s, 'update', item.name);
        await save(s);
        return send(200, { state: view(s) });
      }
      if (parts.length === 2 && m === 'DELETE') {
        s.items.splice(idx, 1);
        delete s.usage[item.id];
        addLog(s, 'delete', item.name);
        await save(s);
        return send(200, { state: view(s) });
      }
    }
    return send(404, { error: 'Not found.' });
  } catch (e) {
    return res.status(500).json({ error: 'Server error.' });
  }
};
