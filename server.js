const express = require('express'), Database = require('better-sqlite3'), bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken'), cookie = require('cookie-parser'), crypto = require('crypto');
const fs = require('fs'), path = require('path'), { spawn, execFile } = require('child_process');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'change-me';
const BOT_REPO = process.env.BOT_REPO || '';
const BOT_ENTRY = process.env.BOT_ENTRY || 'index.js';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const DAY = 86400000, FOREVER = Date.now() + 36500 * DAY;
fs.mkdirSync(path.join(DATA, 'bots'), { recursive: true });

// ---------- database ----------
const db = new Database(path.join(DATA, 'panel.db'));
db.exec(`
create table if not exists users(id integer primary key, username text unique, hash text, coins integer default 0, is_admin integer default 0, banned integer default 0);
create table if not exists plans(id integer primary key, name text, ram_mb integer, disk_mb integer, cpu real, price integer);
create table if not exists bots(id integer primary key, user_id integer, name text, session text, plan_id integer, status text default 'stopped', expires_at integer);
create table if not exists tx(id integer primary key, user_id integer, amount integer, note text, at integer);
`);
if (!db.prepare('select count(*) c from plans').get().c) {
  const ins = db.prepare('insert into plans(name,ram_mb,disk_mb,cpu,price) values(?,?,?,?,?)');
  [['Starter', 1024, 512, 0.5, 50], ['Basic', 2048, 2048, 1, 100], ['Pro', 3072, 5120, 1.5, 150], ['Ultra', 4096, 10240, 2, 200]].forEach(p => ins.run(...p));
}
// ===== ADMIN LOGIN: change these two lines before you deploy =====
const ADMIN_USER = process.env.ADMIN_USER || 'busagwa';
const ADMIN_PASS = process.env.ADMIN_PASS || '112233';
// =================================================================
// The admin account is created or re-synced from the values above on every start
{
  const h = bcrypt.hashSync(ADMIN_PASS, 10), a = db.prepare('select * from users where username=?').get(ADMIN_USER);
  if (a) db.prepare('update users set hash=?, is_admin=1, banned=0, coins=999999999 where id=?').run(h, a.id);
  else db.prepare('insert into users(username,hash,is_admin,coins) values(?,?,1,999999999)').run(ADMIN_USER, h);
}

// ---------- session ID encryption ----------
const KEY = crypto.createHash('sha256').update(process.env.ENC_KEY || 'change-me-too').digest();
const enc = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const e = Buffer.concat([c.update(t, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), e]).toString('base64'); };
const dec = s => { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };

// ---------- bot process manager ----------
const procs = new Map(), logs = new Map(), subs = new Map();
function log(id, line) {
  const a = logs.get(id) || []; a.push(line); if (a.length > 300) a.shift(); logs.set(id, a);
  (subs.get(id) || new Set()).forEach(r => r.write(`data: ${JSON.stringify(line)}\n\n`));
}
const run = (cmd, args, opt) => new Promise((res, rej) => execFile(cmd, args, opt, (e, o, er) => e ? rej(new Error(er || e.message)) : res(o)));

async function start(bot) {
  if (procs.has(bot.id)) return;
  const dir = path.join(DATA, 'bots', String(bot.id));
  const plan = db.prepare('select * from plans where id=?').get(bot.plan_id);
  db.prepare("update bots set status='running' where id=?").run(bot.id);
  try {
    if (!fs.existsSync(dir)) {
      if (!BOT_REPO) throw new Error('BOT_REPO is not set on the server');
      log(bot.id, 'Downloading bot...');
      await run('git', ['clone', '--depth', '1', BOT_REPO, dir]);
      log(bot.id, 'Installing dependencies...');
      await run('npm', ['install', '--omit=dev'], { cwd: dir, timeout: 600000 });
    }
  } catch (e) { log(bot.id, 'Setup failed: ' + e.message); fs.rmSync(dir, { recursive: true, force: true }); db.prepare("update bots set status='stopped' where id=?").run(bot.id); return; }
  const p = spawn('node', [`--max-old-space-size=${plan.ram_mb}`, BOT_ENTRY], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production', SESSION_ID: dec(bot.session) }
  });
  procs.set(bot.id, p); log(bot.id, 'Bot started.');
  p.stdout.on('data', d => log(bot.id, d.toString())); p.stderr.on('data', d => log(bot.id, d.toString()));
  p.on('exit', code => {
    procs.delete(bot.id); log(bot.id, `Bot exited (code ${code}).`);
    const b = db.prepare('select * from bots where id=?').get(bot.id);
    if (b && b.status === 'running' && b.expires_at > Date.now()) setTimeout(() => start(b).catch(() => {}), 5000);
  });
}
function stop(id) {
  db.prepare("update bots set status='stopped' where id=?").run(id);
  const p = procs.get(id);
  return new Promise(r => { if (!p) return r(); p.once('exit', r); p.kill('SIGTERM'); setTimeout(() => p.kill('SIGKILL'), 5000); });
}

// ---------- web app ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }), cookie());
app.use(express.static(path.join(__dirname, 'public')));

const auth = (req, res, next) => {
  try { const t = jwt.verify(req.cookies.t, JWT_SECRET); const u = db.prepare('select * from users where id=?').get(t.id); if (!u || u.banned) throw 0; req.user = u; next(); }
  catch { res.status(401).json({ error: 'Log in to continue' }); }
};
const admin = (req, res, next) => req.user.is_admin ? next() : res.status(403).json({ error: 'Admin only' });
const own = (req, res) => {
  const b = db.prepare('select * from bots where id=?').get(req.params.id);
  if (!b || (b.user_id !== req.user.id && !req.user.is_admin)) { res.status(404).json({ error: 'Bot not found' }); return null; }
  return b;
};
const setCookie = (res, u) => res.cookie('t', jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '7d' }), { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * DAY });
const addTx = (uid, amount, note) => db.prepare('insert into tx(user_id,amount,note,at) values(?,?,?,?)').run(uid, amount, note, Date.now());

app.post('/api/signup', (req, res) => {
  const { username, password } = req.body || {};
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username || '')) return res.status(400).json({ error: 'Username: 3-20 letters, numbers or underscores' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (db.prepare('select 1 from users where username=?').get(username)) return res.status(400).json({ error: 'That username is taken' });
  const id = db.prepare('insert into users(username,hash) values(?,?)').run(username, bcrypt.hashSync(password, 10)).lastInsertRowid;
  setCookie(res, { id }); res.json({ ok: true });
});
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = db.prepare('select * from users where username=?').get(username || '');
  if (!u || !bcrypt.compareSync(password || '', u.hash)) return res.status(400).json({ error: 'Wrong username or password' });
  if (u.banned) return res.status(403).json({ error: 'This account is banned' });
  setCookie(res, u); res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.clearCookie('t'); res.json({ ok: true }); });

app.get('/api/me', auth, (req, res) => {
  const u = req.user;
  const bots = db.prepare('select id,name,plan_id,status,expires_at,user_id from bots where ' + (u.is_admin ? '1=1' : 'user_id=?') + ' order by id desc').all(...(u.is_admin ? [] : [u.id]));
  res.json({ user: { username: u.username, coins: u.coins, is_admin: !!u.is_admin }, plans: db.prepare('select * from plans').all(), bots: bots.map(b => ({ ...b, running: procs.has(b.id) })) });
});

app.post('/api/deploy', auth, async (req, res) => {
  const { name, session, plan_id } = req.body || {};
  if (!name || name.length > 30) return res.status(400).json({ error: 'Give the bot a name (max 30 characters)' });
  if (!session || session.length > 5000) return res.status(400).json({ error: 'Paste your session ID' });
  const plan = db.prepare('select * from plans where id=?').get(plan_id);
  if (!plan) return res.status(400).json({ error: 'Choose a plan' });
  const u = req.user;
  if (!u.is_admin && u.coins < plan.price) return res.status(400).json({ error: `You need ${plan.price} coins. Message the admin on WhatsApp to buy more.` });
  if (!u.is_admin) { db.prepare('update users set coins=coins-? where id=?').run(plan.price, u.id); addTx(u.id, -plan.price, 'Deploy ' + name); }
  const id = db.prepare('insert into bots(user_id,name,session,plan_id,expires_at) values(?,?,?,?,?)').run(u.id, name, enc(session), plan.id, u.is_admin ? FOREVER : Date.now() + 30 * DAY).lastInsertRowid;
  start(db.prepare('select * from bots where id=?').get(id)).catch(e => log(id, 'Error: ' + e.message));
  res.json({ ok: true, id });
});

app.post('/api/bots/:id/:act', auth, async (req, res) => {
  const b = own(req, res); if (!b) return;
  const act = req.params.act;
  if (act === 'stop') await stop(b.id);
  else if (act === 'start' || act === 'restart') {
    if (b.expires_at < Date.now()) return res.status(400).json({ error: 'Plan expired. Renew it first.' });
    if (act === 'restart') await stop(b.id);
    start(db.prepare('select * from bots where id=?').get(b.id)).catch(e => log(b.id, 'Error: ' + e.message));
  } else if (act === 'renew') {
    const plan = db.prepare('select * from plans where id=?').get(b.plan_id), u = req.user;
    if (!u.is_admin) {
      if (u.coins < plan.price) return res.status(400).json({ error: `You need ${plan.price} coins to renew` });
      db.prepare('update users set coins=coins-? where id=?').run(plan.price, u.id); addTx(u.id, -plan.price, 'Renew ' + b.name);
    }
    db.prepare('update bots set expires_at=? where id=?').run(Math.max(Date.now(), b.expires_at) + 30 * DAY, b.id);
  } else return res.status(404).json({ error: 'Unknown action' });
  res.json({ ok: true });
});
app.delete('/api/bots/:id', auth, async (req, res) => {
  const b = own(req, res); if (!b) return;
  await stop(b.id); db.prepare('delete from bots where id=?').run(b.id);
  fs.rmSync(path.join(DATA, 'bots', String(b.id)), { recursive: true, force: true }); logs.delete(b.id);
  res.json({ ok: true });
});
app.get('/api/bots/:id/logs', auth, (req, res) => {
  const b = own(req, res); if (!b) return;
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.flushHeaders();
  (logs.get(b.id) || []).forEach(l => res.write(`data: ${JSON.stringify(l)}\n\n`));
  const s = subs.get(b.id) || new Set(); s.add(res); subs.set(b.id, s);
  req.on('close', () => s.delete(res));
});

// ---------- admin ----------
app.get('/api/admin/users', auth, admin, (req, res) => res.json(db.prepare('select id,username,coins,is_admin,banned from users order by id').all()));
app.post('/api/admin/coins', auth, admin, (req, res) => {
  const amount = parseInt(req.body.amount, 10);
  const u = req.body.username ? db.prepare('select * from users where username=?').get(String(req.body.username).trim()) : db.prepare('select * from users where id=?').get(req.body.id);
  if (!u) return res.status(400).json({ error: 'No user with that username' });
  if (!amount) return res.status(400).json({ error: 'Enter a number of coins (use a minus number to remove)' });
  db.prepare('update users set coins=max(0,coins+?) where id=?').run(amount, u.id); addTx(u.id, amount, 'Admin adjustment');
  res.json({ ok: true });
});
app.post('/api/admin/ban', auth, admin, async (req, res) => {
  const u = db.prepare('select * from users where id=?').get(req.body.id);
  if (!u || u.is_admin) return res.status(400).json({ error: 'Cannot change this user' });
  db.prepare('update users set banned=? where id=?').run(req.body.banned ? 1 : 0, u.id);
  if (req.body.banned) for (const b of db.prepare('select id from bots where user_id=?').all(u.id)) await stop(b.id);
  res.json({ ok: true });
});
app.post('/api/admin/plan', auth, admin, (req, res) => {
  const { id, name, ram_mb, disk_mb, cpu, price } = req.body;
  db.prepare('update plans set name=?,ram_mb=?,disk_mb=?,cpu=?,price=? where id=?').run(name, +ram_mb, +disk_mb, +cpu, +price, id);
  res.json({ ok: true });
});

app.get('/api/admin/stats', auth, admin, (req, res) => res.json({
  users: db.prepare('select count(*) c from users where is_admin=0').get().c,
  bots: db.prepare('select count(*) c from bots').get().c, running: procs.size,
  coins: db.prepare('select coalesce(sum(coins),0) c from users where is_admin=0').get().c
}));
app.get('/api/admin/tx', auth, admin, (req, res) => res.json(db.prepare('select tx.amount,tx.note,tx.at,users.username from tx join users on users.id=tx.user_id order by tx.id desc limit 20').all()));
app.get('/api/admin/backup', auth, admin, async (req, res) => {
  const tmp = path.join(DATA, 'backup-' + Date.now() + '.db');
  await db.backup(tmp);
  res.download(tmp, 'panel-backup.db', () => fs.unlink(tmp, () => {}));
});

// ---------- housekeeping ----------
setInterval(async () => {
  for (const b of db.prepare("select id from bots where status='running' and expires_at<?").all(Date.now())) { log(b.id, 'Plan expired. Bot stopped.'); await stop(b.id); }
}, 60000);
app.listen(PORT, () => {
  console.log('Panel running on port ' + PORT);
  db.prepare("select * from bots where status='running'").all().forEach(b => start(b).catch(() => {}));
});
