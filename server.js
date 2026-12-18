require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { run, get, all, initDb } = require('./db');
const { createDeck, evaluateHand, compareHands } = require('./gameEngine');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret_in_render';

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limit
const buckets = new Map();
app.use('/api', (req, res, next) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'ip';
  const now = Date.now();
  const b = buckets.get(ip) || { count: 0, reset: now + 60000 };
  if (now > b.reset) { b.count = 0; b.reset = now + 60000; }
  b.count += 1;
  buckets.set(ip, b);
  if (b.count > 180) return res.status(429).json({ error: 'Too many requests' });
  next();
});

function signToken(user) {
  return jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
}

async function auth(req, res, next) {
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

async function requireAdmin(req, res, next) {
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

async function audit(adminUsername, action, target = '', details = '') {
  await run('INSERT INTO audit_logs (admin_username, action, target, details) VALUES (?, ?, ?, ?)',
    [adminUsername, action, String(target), details]);
}

// Auth
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const user = await get('SELECT * FROM users WHERE username = ?', [String(username || '').trim()]);
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });
  if (user.status !== 'active') return res.status(403).json({ error: 'Account blocked' });
  const ok = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
  const settings = await get('SELECT maintenance_mode, maintenance_message, whatsapp_number, daily_bonus_coins FROM settings WHERE id = 1');
  if (user.role !== 'admin' && settings?.maintenance_mode === 'on') {
    return res.status(503).json({ error: settings.maintenance_message || 'Maintenance mode ON' });
  }
  res.json({ token: signToken(user), user: { id: user.id, username: user.username, role: user.role, coins: user.coins }, settings });
});

app.get('/api/me', auth, async (req, res) => {
  const user = await get('SELECT id, username, role, coins, status, last_bonus_date FROM users WHERE id = ?', [req.user.id]);
  const settings = await get('SELECT whatsapp_number, platform_charge_percent, maintenance_mode, maintenance_message, daily_bonus_coins FROM settings WHERE id = 1');
  const requests = await all('SELECT * FROM coin_requests WHERE user_id = ? ORDER BY id DESC LIMIT 20', [req.user.id]);
  const txs = await all('SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 30', [req.user.id]);
  res.json({ user, settings, requests, transactions: txs });
});

app.post('/api/bonus/daily', auth, async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  const settings = await get('SELECT daily_bonus_coins FROM settings WHERE id = 1');
  if (user.last_bonus_date === today) return res.status(400).json({ error: 'Aaj ka bonus already claim ho chuka hai' });
  const bonus = Number(settings?.daily_bonus_coins || 250);
  await run('UPDATE users SET coins = coins + ?, last_bonus_date = ? WHERE id = ?', [bonus, today, user.id]);
  await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
    [user.id, 'daily_bonus', bonus, `Daily bonus (${today})`, 'system']);
  res.json({ message: `${bonus} bonus coins add ho gaye!` });
});

app.post('/api/coin-requests', auth, async (req, res) => {
  const amount = Math.floor(Number(req.body?.amount || 0));
  if (!amount || amount <= 0) return res.status(400).json({ error: 'Valid amount daalein' });
  await run('INSERT INTO coin_requests (user_id, amount, note) VALUES (?, ?, ?)',
    [req.user.id, amount, String(req.body?.note || '').slice(0, 140)]);
  res.json({ message: 'Coin request bhej di gayi hai' });
});

app.get('/api/tournaments', auth, async (req, res) => {
  const list = await all(`SELECT t.*,
    (SELECT COUNT(*) FROM tournament_entries e WHERE e.tournament_id = t.id) AS joined_count
    FROM tournaments t ORDER BY t.id DESC`);
  res.json(list);
});

app.post('/api/tournaments/:id/join', auth, async (req, res) => {
  const t = await get('SELECT * FROM tournaments WHERE id = ?', [req.params.id]);
  if (!t || t.status !== 'open') return res.status(400).json({ error: 'Tournament open nahi hai' });
  const exists = await get('SELECT id FROM tournament_entries WHERE tournament_id = ? AND user_id = ?', [t.id, req.user.id]);
  if (exists) return res.status(400).json({ error: 'Already joined' });
  const cnt = await get('SELECT COUNT(*) AS c FROM tournament_entries WHERE tournament_id = ?', [t.id]);
  if (cnt.c >= t.max_players) return res.status(400).json({ error: 'Tournament full' });
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (user.coins < t.joining_fee) return res.status(400).json({ error: 'Insufficient coins' });
  await run('UPDATE users SET coins = coins - ? WHERE id = ?', [t.joining_fee, user.id]);
  await run('INSERT INTO tournament_entries (tournament_id, user_id) VALUES (?, ?)', [t.id, user.id]);
  await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
    [user.id, 'tour_join', -t.joining_fee, t.title, 'system']);
  res.json({ message: 'Tournament joined!' });
});

// Admin APIs
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  const u = await get("SELECT COUNT(*) AS total_users, COALESCE(SUM(coins),0) AS total_user_coins FROM users WHERE role='user'");
  const g = await get('SELECT COUNT(*) AS total_games, COALESCE(SUM(charge_deducted),0) AS total_charges FROM game_history');
  const settings = await get('SELECT * FROM settings WHERE id = 1');
  res.json({ ...u, ...g, settings });
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const { whatsapp_number, platform_charge_percent, maintenance_mode, maintenance_message, daily_bonus_coins } = req.body || {};
  await run(`UPDATE settings SET whatsapp_number=?, platform_charge_percent=?, maintenance_mode=?, maintenance_message=?, daily_bonus_coins=? WHERE id=1`, [
    String(whatsapp_number || '').trim(),
    Number(platform_charge_percent ?? 5),
    maintenance_mode === 'on' ? 'on' : 'off',
    String(maintenance_message || 'Club under maintenance.'),
    Math.max(0, Number(daily_bonus_coins ?? 250))
  ]);
  await audit(req.user.username, 'UPDATE_SETTINGS', 'settings', `maint=${maintenance_mode}`);
  res.json({ message: 'Settings saved' });
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  res.json(await all("SELECT id, username, coins, status, created_at FROM users WHERE role='user' ORDER BY id DESC"));
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const coins = Math.max(0, Math.floor(Number(req.body?.coins ?? 1000)));
  if (!username || password.length < 4) return res.status(400).json({ error: 'Username aur password (min 4) zaroori hai' });
  const hash = await bcrypt.hash(password, 10);
  try {
    const r = await run('INSERT INTO users (username, password_hash, role, coins, status) VALUES (?, ?, ?, ?, ?)',
      [username, hash, 'user', coins, 'active']);
    await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
      [r.lastID, 'initial_coins', coins, 'Created by admin', req.user.username]);
    await audit(req.user.username, 'CREATE_USER', username, `coins=${coins}`);
    res.json({ message: 'User created' });
  } catch {
    res.status(400).json({ error: 'Username already exists' });
  }
});

app.post('/api/admin/users/:id/coins', requireAdmin, async (req, res) => {
  const amount = Math.floor(Number(req.body?.amount || 0));
  const action = req.body?.action === 'set' ? 'set' : 'add';
  const u = await get('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const nextCoins = action === 'set' ? Math.max(0, amount) : Math.max(0, u.coins + amount);
  const delta = nextCoins - u.coins;
  await run('UPDATE users SET coins = ? WHERE id = ?', [nextCoins, u.id]);
  await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
    [u.id, action === 'set' ? 'admin_set' : 'admin_add', delta, `Admin ${action}`, req.user.username]);
  await audit(req.user.username, 'COINS_' + action.toUpperCase(), u.username, `delta=${delta}`);
  res.json({ message: 'Coins updated' });
});

app.post('/api/admin/users/:id/status', requireAdmin, async (req, res) => {
  const status = req.body?.status === 'blocked' ? 'blocked' : 'active';
  await run('UPDATE users SET status = ? WHERE id = ?', [status, req.params.id]);
  await audit(req.user.username, 'USER_STATUS', req.params.id, status);
  res.json({ message: 'Status updated' });
});

app.get('/api/admin/coin-requests', requireAdmin, async (req, res) => {
  res.json(await all(`SELECT r.*, u.username FROM coin_requests r JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 100`));
});

app.post('/api/admin/coin-requests/:id/decide', requireAdmin, async (req, res) => {
  const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
  const r = await get('SELECT * FROM coin_requests WHERE id = ?', [req.params.id]);
  if (!r || r.status !== 'pending') return res.status(400).json({ error: 'Invalid request' });
  await run('UPDATE coin_requests SET status = ?, admin_note = ? WHERE id = ?',
    [decision, String(req.body?.admin_note || ''), r.id]);
  if (decision === 'approved') {
    await run('UPDATE users SET coins = coins + ? WHERE id = ?', [r.amount, r.user_id]);
    await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
      [r.user_id, 'request_approved', r.amount, 'Approved coin request', req.user.username]);
  }
  await audit(req.user.username, 'COIN_REQ_' + decision.toUpperCase(), r.id, `amt=${r.amount}`);
  res.json({ message: `Request ${decision}` });
});

app.get('/api/admin/tournaments', requireAdmin, async (req, res) => {
  res.json(await all(`SELECT t.*, (SELECT COUNT(*) FROM tournament_entries e WHERE e.tournament_id = t.id) AS joined_count FROM tournaments t ORDER BY t.id DESC`));
});

app.post('/api/admin/tournaments', requireAdmin, async (req, res) => {
  const b = req.body || {};
  await run('INSERT INTO tournaments (title, joining_fee, prize_pool, max_players, charge_percent, status) VALUES (?, ?, ?, ?, ?, ?)', [
    String(b.title || 'Club Cup').trim(),
    Math.max(0, Number(b.joining_fee || 0)),
    Math.max(0, Number(b.prize_pool || 0)),
    Math.max(2, Number(b.max_players || 10)),
    Math.max(0, Number(b.charge_percent || 0)),
    'open'
  ]);
  await audit(req.user.username, 'CREATE_TOURNAMENT', b.title || 'Club Cup');
  res.json({ message: 'Tournament created' });
});

app.post('/api/admin/tournaments/:id/status', requireAdmin, async (req, res) => {
  const status = ['open', 'running', 'completed'].includes(req.body?.status) ? req.body.status : 'open';
  await run('UPDATE tournaments SET status = ? WHERE id = ?', [status, req.params.id]);
  res.json({ message: 'Tournament updated' });
});

app.post('/api/admin/tournaments/:id/award', requireAdmin, async (req, res) => {
  const t = await get('SELECT * FROM tournaments WHERE id = ?', [req.params.id]);
  const winner = await get('SELECT * FROM users WHERE username = ?', [String(req.body?.winner_username || '').trim()]);
  if (!t || !winner) return res.status(400).json({ error: 'Tournament ya winner nahi mila' });
  const charge = Math.floor((t.prize_pool * Number(t.charge_percent || 0)) / 100);
  const prize = Math.max(0, t.prize_pool - charge);
  await run('UPDATE users SET coins = coins + ? WHERE id = ?', [prize, winner.id]);
  await run('UPDATE tournaments SET status = ?, winner_username = ? WHERE id = ?', ['completed', winner.username, t.id]);
  await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
    [winner.id, 'tour_prize', prize, t.title, req.user.username]);
  await run('INSERT INTO game_history (table_code, variant, hand_rank, winner_username, pot_amount, charge_deducted, players_list) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [`TOUR-${t.id}`, 'tournament', 'Prize', winner.username, t.prize_pool, charge, winner.username]);
  res.json({ message: `Prize ${prize} awarded` });
});

app.get('/api/admin/history', requireAdmin, async (req, res) => {
  res.json(await all('SELECT * FROM game_history ORDER BY id DESC LIMIT 100'));
});

app.get('/api/admin/transactions', requireAdmin, async (req, res) => {
  res.json(await all(`SELECT t.*, u.username FROM transactions t LEFT JOIN users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 200`));
});

app.get('/api/admin/audit', requireAdmin, async (req, res) => {
  res.json(await all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200'));
});

app.post('/api/admin/password', requireAdmin, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'Password min 6 chars' });
  const admin = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  const ok = await bcrypt.compare(String(currentPassword || ''), admin.password_hash);
  if (!ok) return res.status(401).json({ error: 'Current password galat hai' });
  const hash = await bcrypt.hash(String(newPassword), 10);
  await run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, admin.id]);
  await audit(req.user.username, 'CHANGE_PASSWORD', admin.username);
  res.json({ message: 'Admin password updated' });
});

app.get('/api/admin/backup', requireAdmin, async (req, res) => {
  const backup = {
    exported_at: new Date().toISOString(),
    settings: await all('SELECT * FROM settings'),
    users: await all('SELECT id, username, role, coins, status, last_bonus_date, created_at FROM users'),
    tournaments: await all('SELECT * FROM tournaments'),
    coin_requests: await all('SELECT * FROM coin_requests'),
    transactions: await all('SELECT * FROM transactions ORDER BY id DESC LIMIT 3000'),
    game_history: await all('SELECT * FROM game_history ORDER BY id DESC LIMIT 3000'),
    audit_logs: await all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 2000')
  };
  await audit(req.user.username, 'EXPORT_BACKUP', 'db');
  res.setHeader('Content-Disposition', 'attachment; filename="teenpatti-backup.json"');
  res.json(backup);
});

// Live Tables (Socket.io)
const tables = new Map();
function seedTables() {
  const presets = [
    { code: 'TP-10', variant: 'classic', boot: 10 },
    { code: 'TP-50', variant: 'classic', boot: 50 },
    { code: 'MUF-20', variant: 'muflis', boot: 20 },
    { code: 'AK-50', variant: 'ak47', boot: 50 },
    { code: 'JOK-100', variant: 'joker', boot: 100 }
  ];
  for (const p of presets) {
    tables.set(p.code, {
      code: p.code, variant: p.variant, boot: p.boot,
      seats: Array(6).fill(null), pot: 0, currentBet: p.boot,
      turnSeat: -1, phase: 'waiting', deck: [], jokerRank: null,
      sideshowReq: null, timer: null, deadline: 0
    });
  }
}
seedTables();

function publicTableState(t) {
  return {
    code: t.code, variant: t.variant, boot: t.boot, pot: t.pot,
    currentBet: t.currentBet, turnSeat: t.turnSeat, phase: t.phase,
    jokerRank: t.jokerRank, deadline: t.deadline, sideshowReq: t.sideshowReq,
    seats: t.seats.map((s, idx) => s ? {
      seat: idx, userId: s.userId, username: s.username, coins: s.coins,
      folded: s.folded, seen: s.seen, connected: s.connected,
      cards: s.seen ? s.cards : s.cards.map(() => ({ hidden: true }))
    } : null)
  };
}

function clearTimer(t) { if (t.timer) { clearTimeout(t.timer); t.timer = null; } }

function activePlayers(t) {
  return t.seats.map((s, i) => ({ s, i })).filter(x => x.s && !x.s.folded);
}

function nextTurn(t, fromSeat) {
  for (let offset = 1; offset <= 6; offset++) {
    const idx = (fromSeat + offset) % 6;
    if (t.seats[idx] && !t.seats[idx].folded) return idx;
  }
  return -1;
}

async function finishRound(t, winnerIdx, reason = 'Win') {
  clearTimer(t);
  const winner = t.seats[winnerIdx];
  const settings = await get('SELECT platform_charge_percent FROM settings WHERE id = 1');
  const charge = Math.floor((t.pot * Number(settings?.platform_charge_percent || 5)) / 100);
  const payout = Math.max(0, t.pot - charge);
  if (winner) {
    await run('UPDATE users SET coins = coins + ? WHERE id = ?', [payout, winner.userId]);
    await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
      [winner.userId, 'game_win', payout, `${t.code} (${reason})`, 'system']);
    const playersList = t.seats.filter(Boolean).map(x => x.username).join(', ');
    await run('INSERT INTO game_history (table_code, variant, hand_rank, winner_username, pot_amount, charge_deducted, players_list) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [t.code, t.variant, reason, winner.username, t.pot, charge, playersList]);
  }
  io.to(t.code).emit('round:end', { winner: winner?.username, payout, charge, reason });
  t.pot = 0; t.currentBet = t.boot; t.phase = 'waiting'; t.turnSeat = -1; t.sideshowReq = null;
  for (const s of t.seats) if (s) { s.cards = []; s.folded = false; s.seen = false; }
  io.to(t.code).emit('table:state', publicTableState(t));
}

function armTurnTimer(t) {
  clearTimer(t);
  if (t.phase !== 'playing' || t.turnSeat < 0) return;
  t.deadline = Date.now() + 20000;
  const seatAtArm = t.turnSeat;
  t.timer = setTimeout(async () => {
    const p = t.seats[seatAtArm];
    if (!p || t.phase !== 'playing' || t.turnSeat !== seatAtArm) return;
    p.folded = true;
    const rem = activePlayers(t);
    if (rem.length === 1) return finishRound(t, rem[0].i, 'Auto-Fold Win');
    t.turnSeat = nextTurn(t, seatAtArm);
    armTurnTimer(t);
    io.to(t.code).emit('table:state', publicTableState(t));
  }, 20000);
}

async function startRoundIfReady(t) {
  if (t.phase === 'playing') return;
  const seated = t.seats.map((s, i) => ({ s, i })).filter(x => x.s);
  if (seated.length < 2) return;
  const deck = createDeck();
  t.jokerRank = t.variant === 'joker' ? deck.pop().r : null;
  t.pot = 0; t.currentBet = t.boot; t.phase = 'playing'; t.sideshowReq = null;
  for (const { s } of seated) {
    const u = await get('SELECT coins FROM users WHERE id = ?', [s.userId]);
    const bootAmt = Math.min(t.boot, u?.coins || 0);
    await run('UPDATE users SET coins = coins - ? WHERE id = ?', [bootAmt, s.userId]);
    await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
      [s.userId, 'boot', -bootAmt, t.code, 'system']);
    s.coins = (u?.coins || 0) - bootAmt;
    s.cards = [deck.pop(), deck.pop(), deck.pop()];
    s.folded = false; s.seen = false;
    t.pot += bootAmt;
  }
  t.turnSeat = seated[0].i;
  armTurnTimer(t);
  io.to(t.code).emit('table:state', publicTableState(t));
}

app.get('/api/admin/tables', requireAdmin, (req, res) => {
  res.json(Array.from(tables.values()).map(publicTableState));
});

app.post('/api/admin/tables/:code/reset', requireAdmin, async (req, res) => {
  const t = tables.get(req.params.code);
  if (!t) return res.status(404).json({ error: 'Table not found' });
  clearTimer(t);
  t.pot = 0; t.phase = 'waiting'; t.turnSeat = -1; t.sideshowReq = null;
  for (const s of t.seats) if (s) { s.cards = []; s.folded = false; s.seen = false; }
  await audit(req.user.username, 'RESET_TABLE', t.code);
  io.to(t.code).emit('table:state', publicTableState(t));
  res.json({ message: 'Table reset' });
});

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch { next(new Error('Unauthorized')); }
});

io.on('connection', (socket) => {
  socket.emit('lobby:list', Array.from(tables.values()).map(publicTableState));

  socket.on('table:join', async ({ code, seat }) => {
    const t = tables.get(code);
    if (!t) return;
    const u = await get('SELECT id, username, coins, status FROM users WHERE id = ?', [socket.user.id]);
    if (!u || u.status !== 'active') return;
    const existingIdx = t.seats.findIndex(x => x && x.userId === u.id);
    if (existingIdx >= 0) {
      t.seats[existingIdx].socketId = socket.id;
      t.seats[existingIdx].connected = true;
      t.seats[existingIdx].coins = u.coins;
    } else {
      const idx = (seat >= 0 && seat < 6 && !t.seats[seat]) ? seat : t.seats.findIndex(x => !x);
      if (idx < 0) return socket.emit('err_msg', 'Table full');
      t.seats[idx] = { userId: u.id, username: u.username, coins: u.coins, socketId: socket.id, connected: true, cards: [], folded: false, seen: false };
    }
    socket.join(code);
    await startRoundIfReady(t);
    io.to(code).emit('table:state', publicTableState(t));
  });

  socket.on('table:leave', ({ code }) => {
    const t = tables.get(code);
    if (!t) return;
    const idx = t.seats.findIndex(x => x && x.userId === socket.user.id);
    if (idx >= 0) {
      t.seats[idx].folded = true;
      t.seats[idx] = null;
      socket.leave(code);
      const rem = activePlayers(t);
      if (t.phase === 'playing' && rem.length === 1) finishRound(t, rem[0].i, 'Walkover');
      else io.to(code).emit('table:state', publicTableState(t));
    }
  });

  socket.on('action:see', ({ code }) => {
    const t = tables.get(code);
    const p = t?.seats.find(x => x && x.userId === socket.user.id);
    if (!p || p.folded) return;
    p.seen = true;
    socket.emit('my:cards', p.cards);
    io.to(code).emit('table:state', publicTableState(t));
  });

  socket.on('action:pack', ({ code }) => {
    const t = tables.get(code);
    if (!t || t.phase !== 'playing') return;
    const idx = t.seats.findIndex(x => x && x.userId === socket.user.id);
    if (idx !== t.turnSeat) return;
    t.seats[idx].folded = true;
    const rem = activePlayers(t);
    if (rem.length === 1) return finishRound(t, rem[0].i, 'Opponent Packed');
    t.turnSeat = nextTurn(t, idx);
    armTurnTimer(t);
    io.to(code).emit('table:state', publicTableState(t));
  });

  socket.on('action:chaal', async ({ code, raise = false }) => {
    const t = tables.get(code);
    if (!t || t.phase !== 'playing') return;
    const idx = t.seats.findIndex(x => x && x.userId === socket.user.id);
    if (idx !== t.turnSeat) return;
    const p = t.seats[idx];
    const unit = raise ? t.currentBet * 2 : t.currentBet;
    const amt = p.seen ? unit * 2 : unit;
    const u = await get('SELECT coins FROM users WHERE id = ?', [p.userId]);
    if ((u?.coins || 0) < amt) return socket.emit('err_msg', 'Coins kam hain');
    await run('UPDATE users SET coins = coins - ? WHERE id = ?', [amt, p.userId]);
    await run('INSERT INTO transactions (user_id, type, amount, note, actor) VALUES (?, ?, ?, ?, ?)',
      [p.userId, 'chaal', -amt, code, 'system']);
    p.coins = u.coins - amt;
    t.pot += amt;
    if (raise) t.currentBet = unit;
    t.turnSeat = nextTurn(t, idx);
    armTurnTimer(t);
    io.to(code).emit('table:state', publicTableState(t));
  });

  socket.on('action:show', ({ code }) => {
    const t = tables.get(code);
    if (!t || t.phase !== 'playing') return;
    const rem = activePlayers(t);
    if (rem.length < 2) return;
    let best = rem[0];
    let bestEval = evaluateHand(best.s.cards, t.variant, t.jokerRank);
    for (const cand of rem.slice(1)) {
      const ev = evaluateHand(cand.s.cards, t.variant, t.jokerRank);
      if (compareHands(ev, bestEval) > 0) { best = cand; bestEval = ev; }
    }
    io.to(code).emit('showdown:cards', rem.map(x => ({ username: x.s.username, cards: x.s.cards, eval: evaluateHand(x.s.cards, t.variant, t.jokerRank) })));
    finishRound(t, best.i, bestEval.label);
  });

  socket.on('chat:quick', ({ code, text }) => {
    io.to(code).emit('chat:quick', { username: socket.user.username, text: String(text || '').slice(0, 60) });
  });

  socket.on('disconnect', () => {
    for (const t of tables.values()) {
      const p = t.seats.find(x => x && x.socketId === socket.id);
      if (p) p.connected = false;
    }
  });
});

initDb().then(() => {
  server.listen(PORT, () => console.log(`Teen Patti Club running on :${PORT}`));
});
