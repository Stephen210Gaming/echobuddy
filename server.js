// EchoBuddy - a small self-hosted chat server. MIT license. No npm packages needed.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const INVITE_CODE = process.env.INVITE_CODE || '';
const TURSO_URL = (process.env.TURSO_DATABASE_URL || '').replace(/^libsql:/, 'https:').replace(/\/$/, '');
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || '';

/* ---------- database: Turso if configured, otherwise a local SQLite file ---------- */
let query;
if (TURSO_URL) {
  const enc = v => v == null ? { type: 'null' }
    : typeof v === 'number' ? { type: 'integer', value: String(v) }
    : { type: 'text', value: String(v) };
  const dec = c => c.type === 'null' ? null : c.type === 'integer' ? Number(c.value) : c.value;
  query = async (sql, ...args) => {
    const res = await fetch(TURSO_URL + '/v2/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TURSO_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql, args: args.map(enc) } }, { type: 'close' }] })
    });
    if (!res.ok) throw new Error('Database HTTP ' + res.status);
    const r = (await res.json()).results[0];
    if (r.type === 'error') throw new Error(r.error.message);
    const { cols, rows } = r.response.result;
    return rows.map(row => Object.fromEntries(row.map((c, i) => [cols[i].name, dec(c)])));
  };
} else {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, 'echobuddy.db'));
  query = async (sql, ...args) => db.prepare(sql).all(...args);
}

async function setup() {
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE COLLATE NOCASE, salt TEXT, hash TEXT, admin INTEGER)`,
    `CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, expires INTEGER)`,
    `CREATE TABLE IF NOT EXISTS channels(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, kind TEXT)`,
    `CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT, user_id INTEGER, body TEXT, at INTEGER, edited INTEGER DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS messages_room ON messages(room, id)`
  ]) await query(sql);
  if (!(await query('SELECT id FROM channels LIMIT 1')).length) {
    for (const [n, k] of [['general', 'text'], ['random', 'text'], ['Lounge', 'voice']])
      await query('INSERT OR IGNORE INTO channels(name, kind) VALUES(?, ?)', n, k);
  }
}

/* ---------- live connections (one per open tab) ---------- */
const clients = new Map(); // sid -> { res, user, voice }
const send = (c, type, data) => c.res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
const broadcast = (type, data, filter = () => true) => { for (const c of clients.values()) if (filter(c)) send(c, type, data); };
const presence = () => broadcast('presence', {
  online: [...new Set([...clients.values()].map(c => c.user.id))],
  voice: [...clients].filter(([, c]) => c.voice).map(([sid, c]) => ({ sid, user: c.user.id, channel: c.voice }))
});
setInterval(() => { for (const c of clients.values()) c.res.write(': ping\n\n'); }, 25000).unref();

/* ---------- helpers ---------- */
class Fail extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const hits = new Map();
function limit(key, max, ms) {
  const now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < ms);
  if (list.length >= max) throw new Fail('Slow down a little and try again.', 429);
  list.push(now); hits.set(key, list);
}
setInterval(() => hits.clear(), 3600000).unref();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const cookieToken = req => (/(?:^|;\s*)eb=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1];
const publicUser = u => ({ id: u.id, name: u.name, admin: !!u.admin });

async function currentUser(req) {
  const t = cookieToken(req);
  if (!t) return null;
  const [u] = await query('SELECT u.id, u.name, u.admin FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > ?', sha(t), Date.now());
  return u ? publicUser(u) : null;
}
async function startSession(req, res, userId) {
  const t = crypto.randomBytes(32).toString('hex');
  await query('INSERT INTO sessions(token, user_id, expires) VALUES(?, ?, ?)', sha(t), userId, Date.now() + 30 * 864e5);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `eb=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`);
}
function readBody(req) {
  return new Promise((ok, no) => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return no(new Fail('JSON only', 415));
    let s = '';
    req.on('data', d => { s += d; if (s.length > 100000) { no(new Fail('Too large', 413)); req.destroy(); } });
    req.on('end', () => {
      try { const b = JSON.parse(s || '{}'); if (!b || typeof b !== 'object') throw 0; ok(b); }
      catch { no(new Fail('Bad request')); }
    });
  });
}

/* A room is "c:<channelId>" or "d:<lowUserId>:<highUserId>" (direct message) */
async function checkRoom(room, user) {
  let m;
  if ((m = /^c:(\d+)$/.exec(room))) {
    if ((await query("SELECT id FROM channels WHERE id = ? AND kind = 'text'", +m[1])).length) return () => true;
  } else if ((m = /^d:(\d+):(\d+)$/.exec(room))) {
    const ids = [+m[1], +m[2]];
    if (ids[0] < ids[1] && ids.includes(user.id)) return c => ids.includes(c.user.id);
  }
  throw new Fail('No such room', 404);
}
const MSG = 'SELECT m.id, m.room, m.body, m.at, m.edited, m.user_id AS userId, u.name FROM messages m JOIN users u ON u.id = m.user_id';
const state = async () => ({
  channels: await query('SELECT id, name, kind FROM channels ORDER BY id'),
  users: (await query('SELECT id, name, admin FROM users ORDER BY name')).map(publicUser)
});

/* ---------- API ---------- */
async function api(req, res, url) {
  const route = req.method + ' ' + url.pathname;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();

  if (route === 'GET /api/config') return { inviteRequired: !!INVITE_CODE };

  if (route === 'POST /api/register' || route === 'POST /api/login') {
    limit('auth:' + ip, 20, 600000);
    const b = await readBody(req);
    const name = String(b.name || '').trim(), password = String(b.password || '');
    if (route.endsWith('login')) {
      const [u] = await query('SELECT * FROM users WHERE name = ?', name);
      const hash = await scrypt(password.slice(0, 200), u ? u.salt : 'x', 64);
      if (!u || !crypto.timingSafeEqual(hash, Buffer.from(u.hash, 'hex'))) throw new Fail('Wrong name or password', 401);
      await startSession(req, res, u.id);
      return publicUser(u);
    }
    if (INVITE_CODE && b.invite !== INVITE_CODE) throw new Fail('Wrong invite code', 403);
    if (!/^[\w .-]{2,24}$/.test(name)) throw new Fail('Name: 2-24 letters, numbers, spaces, . _ -');
    if (password.length < 8 || password.length > 200) throw new Fail('Password needs at least 8 characters');
    if ((await query('SELECT id FROM users WHERE name = ?', name)).length) throw new Fail('That name is taken');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await scrypt(password, salt, 64)).toString('hex');
    // The very first account becomes the admin.
    const [u] = await query('INSERT INTO users(name, salt, hash, admin) SELECT ?, ?, ?, NOT EXISTS(SELECT 1 FROM users) RETURNING id, name, admin', name, salt, hash);
    await startSession(req, res, u.id);
    broadcast('state', await state());
    return publicUser(u);
  }

  const user = await currentUser(req);
  if (!user) throw new Fail('Please log in', 401);

  if (route === 'GET /api/me') return { user, ...(await state()) };

  if (route === 'GET /api/events') {
    const sid = crypto.randomBytes(8).toString('hex');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    const c = { res, user, voice: null, token: cookieToken(req) };
    clients.set(sid, c);
    req.on('close', () => { clients.delete(sid); presence(); });
    send(c, 'hello', { sid });
    presence();
    return;
  }

  if (route === 'GET /api/messages') {
    const room = url.searchParams.get('room') || '';
    await checkRoom(room, user);
    const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
    return (await query(MSG + ' WHERE m.room = ? AND m.id < ? ORDER BY m.id DESC LIMIT 50', room, before)).reverse();
  }

  if (req.method !== 'POST') throw new Fail('Not found', 404);
  const b = await readBody(req);
  const mine = () => {
    const c = clients.get(b.sid);
    if (!c || c.user.id !== user.id) throw new Fail('Reconnect and try again', 409);
    return c;
  };

  switch (url.pathname) {
    case '/api/logout': {
      const t = cookieToken(req);
      await query('DELETE FROM sessions WHERE token = ?', sha(t));
      for (const c of clients.values()) if (c.token === t) c.res.end();
      res.setHeader('Set-Cookie', 'eb=; Path=/; Max-Age=0');
      return {};
    }
    case '/api/send': {
      limit('msg:' + user.id, 10, 10000);
      const body = String(b.body || '').trim().slice(0, 2000);
      if (!body) throw new Fail('Empty message');
      const to = await checkRoom(String(b.room), user);
      const [{ id }] = await query('INSERT INTO messages(room, user_id, body, at) VALUES(?, ?, ?, ?) RETURNING id', String(b.room), user.id, body, Date.now());
      const [msg] = await query(MSG + ' WHERE m.id = ?', id);
      broadcast('message', msg, to);
      return {};
    }
    case '/api/edit':
    case '/api/delete': {
      const [msg] = await query(MSG + ' WHERE m.id = ?', Number(b.id) || 0);
      if (!msg) throw new Fail('No such message', 404);
      const to = await checkRoom(msg.room, user);
      const del = url.pathname === '/api/delete';
      if (msg.userId !== user.id && !(del && user.admin)) throw new Fail('Not allowed', 403);
      if (del) {
        await query('DELETE FROM messages WHERE id = ?', msg.id);
        broadcast('deleted', { id: msg.id, room: msg.room }, to);
      } else {
        const body = String(b.body || '').trim().slice(0, 2000);
        if (!body) throw new Fail('Empty message');
        await query('UPDATE messages SET body = ?, edited = 1 WHERE id = ?', body, msg.id);
        broadcast('edited', { ...msg, body, edited: 1 }, to);
      }
      return {};
    }
    case '/api/typing': {
      limit('typing:' + user.id, 10, 10000);
      const to = await checkRoom(String(b.room), user);
      broadcast('typing', { room: b.room, name: user.name }, c => to(c) && c.user.id !== user.id);
      return {};
    }
    case '/api/channel': {
      if (!user.admin) throw new Fail('Admins only', 403);
      const name = String(b.name || '').trim(), kind = b.kind === 'voice' ? 'voice' : 'text';
      if (!/^[\w -]{1,24}$/.test(name)) throw new Fail('Channel name: 1-24 letters, numbers, spaces, - _');
      if ((await query('SELECT id FROM channels WHERE name = ?', name)).length) throw new Fail('That channel exists');
      await query('INSERT INTO channels(name, kind) VALUES(?, ?)', name, kind);
      broadcast('state', await state());
      return {};
    }
    case '/api/channel-delete': {
      if (!user.admin) throw new Fail('Admins only', 403);
      const id = Number(b.id) || 0;
      await query('DELETE FROM messages WHERE room = ?', 'c:' + id);
      await query('DELETE FROM channels WHERE id = ?', id);
      for (const c of clients.values()) if (c.voice === id) c.voice = null;
      broadcast('state', await state());
      presence();
      return {};
    }
    case '/api/voice': { // join (channel id) or leave (null)
      const c = mine();
      let channel = null;
      if (b.channel) {
        const [ch] = await query("SELECT id FROM channels WHERE id = ? AND kind = 'voice'", Number(b.channel) || 0);
        if (!ch) throw new Fail('No such voice channel', 404);
        channel = ch.id;
      }
      c.voice = channel;
      presence();
      return { peers: [...clients].filter(([sid, o]) => channel && sid !== b.sid && o.voice === channel).map(([sid]) => sid) };
    }
    case '/api/signal': { // relay WebRTC setup data between two people in the same call
      const c = mine(), target = clients.get(b.to);
      if (!target || !c.voice || target.voice !== c.voice) throw new Fail('Peer left', 404);
      send(target, 'signal', { from: b.sid, signal: b.signal });
      return {};
    }
  }
  throw new Fail('Not found', 404);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (url.pathname.startsWith('/api/')) {
      const out = await api(req, res, url);
      if (out !== undefined) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); }
    } else if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' });
      res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    } else { res.writeHead(404); res.end('Not found'); }
  } catch (e) {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.end();
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.status ? e.message : 'Server error' }));
  }
});

setup().then(() => server.listen(PORT, () => console.log(`EchoBuddy on http://localhost:${PORT} (${TURSO_URL ? 'Turso' : 'local file'} database)`)))
  .catch(e => { console.error('Could not start:', e.message); process.exit(1); });
