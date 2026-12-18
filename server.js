const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const db = require('./database');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const SECRET = process.env.JWT_SECRET || 'TEENPATTI_VIRTUAL_SECRET_2026';

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const RANK_MAP = {
    '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
    '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13, 'A': 14
};

function parseCard(cardStr) {
    const suit = cardStr.slice(-1);
    const rankStr = cardStr.slice(0, -1);
    return { rank: RANK_MAP[rankStr], suit, raw: cardStr };
}

function evaluateTeenPattiHand(cards) {
    const parsed = cards.map(parseCard).sort((a, b) => b.rank - a.rank);
    const ranks = parsed.map(c => c.rank);
    const suits = parsed.map(c => c.suit);

    const isFlush = suits[0] === suits[1] && suits[1] === suits[2];
    const isTrail = ranks[0] === ranks[1] && ranks[1] === ranks[2];

    let isSeq = false;
    let seqHigh = ranks[0];
    if (!isTrail && ranks[0] !== ranks[1] && ranks[1] !== ranks[2]) {
        if (ranks[0] - ranks[1] === 1 && ranks[1] - ranks[2] === 1) {
            isSeq = true;
            seqHigh = ranks[0];
        } else if (ranks[0] === 14 && ranks[1] === 3 && ranks[2] === 2) {
            isSeq = true;
            seqHigh = 3;
        }
    }

    let pairRank = 0;
    let kicker = 0;
    let isPair = false;
    if (!isTrail) {
        if (ranks[0] === ranks[1]) {
            isPair = true;
            pairRank = ranks[0];
            kicker = ranks[2];
        } else if (ranks[1] === ranks[2]) {
            isPair = true;
            pairRank = ranks[1];
            kicker = ranks[0];
        }
    }

    if (isTrail) return { category: 6, label: 'Trail (Set)', tiebreaker: [ranks[0], 0, 0] };
    if (isSeq && isFlush) return { category: 5, label: 'Pure Sequence', tiebreaker: [seqHigh, 0, 0] };
    if (isSeq) return { category: 4, label: 'Sequence (Run)', tiebreaker: [seqHigh, 0, 0] };
    if (isFlush) return { category: 3, label: 'Color (Flush)', tiebreaker: [ranks[0], ranks[1], ranks[2]] };
    if (isPair) return { category: 2, label: 'Pair', tiebreaker: [pairRank, kicker, 0] };
    return { category: 1, label: 'High Card', tiebreaker: [ranks[0], ranks[1], ranks[2]] };
}

function compareHands(handA, handB) {
    if (handA.category !== handB.category) return handA.category - handB.category;
    for (let i = 0; i < 3; i++) {
        if (handA.tiebreaker[i] !== handB.tiebreaker[i]) return handA.tiebreaker[i] - handB.tiebreaker[i];
    }
    return 0;
}

function logCoinTx(username, type, amount, note) {
    db.run(`INSERT INTO coin_transactions (username, type, amount, note) VALUES (?, ?, ?, ?)`, [username, type, amount, note]);
}

function auth(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Login zaroori hai' });
    try {
        req.user = jwt.verify(token, SECRET);
        next();
    } catch {
        res.status(401).json({ error: 'Invalid token' });
    }
}

function adminOnly(req, res, next) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Sirf Admin ke liye' });
    next();
}

app.post('/api/login', (req, res) => {
    const { username, password } = req.body;
    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, user) => {
        if (err || !user) return res.status(400).json({ error: 'User nahi mila' });
        if (user.status === 'blocked') return res.status(403).json({ error: 'Aapki ID blocked hai.' });
        if (!bcrypt.compareSync(password, user.password)) return res.status(400).json({ error: 'Galat password' });

        db.get(`SELECT value FROM settings WHERE key = 'maintenance_mode'`, (mErr, mRow) => {
            if (user.role !== 'admin' && mRow && mRow.value === 'on') {
                return res.status(503).json({ error: 'Game abhi maintenance mein hai.' });
            }
            const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, SECRET, { expiresIn: '24h' });
            res.json({ token, user: { id: user.id, username: user.username, coins: user.coins, role: user.role } });
        });
    });
});

app.get('/api/me', auth, (req, res) => {
    db.get(`SELECT id, username, coins, role, status FROM users WHERE id = ?`, [req.user.id], (err, user) => {
        if (!user || user.status === 'blocked') return res.status(403).json({ error: 'Account inactive' });
        db.all(`SELECT key, value FROM settings`, (err2, rows) => {
            const settingsMap = {};
            (rows || []).forEach(r => settingsMap[r.key] = r.value);
            res.json({
                user,
                whatsapp: settingsMap.whatsapp_number || '',
                platform_charge_percent: settingsMap.platform_charge_percent || '5'
            });
        });
    });
});

app.get('/api/tournaments', auth, (req, res) => {
    db.all(
        `SELECT t.*, (SELECT COUNT(*) FROM tournament_players tp WHERE tp.tournament_id = t.id) as joined_count
         FROM tournaments t ORDER BY id DESC`,
        (err, rows) => res.json(rows || [])
    );
});

app.post('/api/tournaments/:id/join', auth, (req, res) => {
    const tId = req.params.id;
    db.get(`SELECT * FROM tournaments WHERE id = ?`, [tId], (err, t) => {
        if (!t || t.status !== 'open') return res.status(400).json({ error: 'Tournament abhi open nahi hai' });
        db.get(`SELECT COUNT(*) as cnt FROM tournament_players WHERE tournament_id = ?`, [tId], (cErr, cRow) => {
            if (cRow && cRow.cnt >= t.max_players) return res.status(400).json({ error: 'Tournament full ho chuka hai' });
            db.get(`SELECT id FROM tournament_players WHERE tournament_id = ? AND user_id = ?`, [tId, req.user.id], (pErr, pRow) => {
                if (pRow) return res.status(400).json({ error: 'Aap pehle hi join kar chuke hain' });
                db.get(`SELECT coins, username FROM users WHERE id = ?`, [req.user.id], (uErr, u) => {
                    if (!u || u.coins < t.joining_fee) return res.status(400).json({ error: 'Kam virtual coins hain' });
                    db.run(`UPDATE users SET coins = coins - ? WHERE id = ?`, [t.joining_fee, req.user.id]);
                    db.run(`INSERT INTO tournament_players (tournament_id, user_id) VALUES (?, ?)`, [tId, req.user.id]);
                    logCoinTx(u.username, 'TOURNAMENT_JOIN', -t.joining_fee, `Joined tournament: ${t.title}`);
                    res.json({ message: 'Tournament join ho gaya!', joining_fee: t.joining_fee });
                });
            });
        });
    });
});

app.post('/api/tables/create', auth, (req, res) => {
    const { name, boot_amount } = req.body;
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    db.get(`SELECT value FROM settings WHERE key = 'platform_charge_percent'`, (err, row) => {
        const chargePct = row ? parseFloat(row.value) : 5;
        db.run(
            `INSERT INTO tables (code, name, boot_amount, charge_percent, created_by) VALUES (?, ?, ?, ?, ?)`,
            [code, name || 'Friends Table', Math.max(10, parseInt(boot_amount) || 100), chargePct, req.user.id],
            function (err2) {
                if (err2) return res.status(500).json({ error: 'Table nahi ban saka' });
                res.json({ code, name: name || 'Friends Table', boot_amount: Math.max(10, parseInt(boot_amount) || 100), charge_percent: chargePct });
            }
        );
    });
});

app.get('/api/my-history', auth, (req, res) => {
    db.all(`SELECT * FROM game_history WHERE players_list LIKE ? ORDER BY id DESC LIMIT 50`, [`%${req.user.username}%`], (err, rows) => res.json(rows || []));
});

app.get('/api/my-coins-log', auth, (req, res) => {
    db.all(`SELECT * FROM coin_transactions WHERE username = ? ORDER BY id DESC LIMIT 50`, [req.user.username], (err, rows) => res.json(rows || []));
});

app.get('/api/admin/overview', auth, adminOnly, (req, res) => {
    db.get(`SELECT COUNT(*) as total_users FROM users WHERE role = 'user'`, (e1, uCount) => {
        db.get(`SELECT COALESCE(SUM(coins), 0) as total_user_coins FROM users WHERE role = 'user'`, (e2, uCoins) => {
            db.get(`SELECT COUNT(*) as total_games, COALESCE(SUM(charge_deducted), 0) as total_charges FROM game_history`, (e3, gStats) => {
                db.all(`SELECT key, value FROM settings`, (e4, sRows) => {
                    const settingsMap = {};
                    (sRows || []).forEach(r => settingsMap[r.key] = r.value);
                    res.json({
                        total_users: uCount?.total_users || 0,
                        total_user_coins: uCoins?.total_user_coins || 0,
                        total_games: gStats?.total_games || 0,
                        total_charges: gStats?.total_charges || 0,
                        settings: settingsMap
                    });
                });
            });
        });
    });
});

app.post('/api/admin/users', auth, adminOnly, (req, res) => {
    const { username, password, coins } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username aur password zaroori hai' });
    const startCoins = Math.max(0, parseInt(coins) || 0);
    const hash = bcrypt.hashSync(password, 10);
    db.run(
        `INSERT INTO users (username, password, coins, role, status) VALUES (?, ?, ?, 'user', 'active')`,
        [username.trim(), hash, startCoins],
        function (err) {
            if (err) return res.status(400).json({ error: 'Username pehle se maujood hai' });
            if (startCoins > 0) logCoinTx(username.trim(), 'ADMIN_CREDIT', startCoins, 'Initial coins by Admin');
            res.json({ message: 'User ID aur Password ban gaya!', id: this.lastID });
        }
    );
});

app.get('/api/admin/users', auth, adminOnly, (req, res) => {
    db.all(`SELECT id, username, coins, status, created_at FROM users WHERE role = 'user' ORDER BY id DESC`, (err, rows) => res.json(rows || []));
});

app.post('/api/admin/users/:id/coins', auth, adminOnly, (req, res) => {
    const { amount, action } = req.body;
    const val = parseInt(amount);
    if (isNaN(val)) return res.status(400).json({ error: 'Sahi coin amount daalein' });
    db.get(`SELECT username, coins FROM users WHERE id = ?`, [req.params.id], (err, u) => {
        if (!u) return res.status(404).json({ error: 'User nahi mila' });
        const nextCoins = action === 'set' ? Math.max(0, val) : Math.max(0, u.coins + val);
        const diff = nextCoins - u.coins;
        db.run(`UPDATE users SET coins = ? WHERE id = ?`, [nextCoins, req.params.id], (err2) => {
            if (err2) return res.status(500).json({ error: 'Update failed' });
            logCoinTx(u.username, action === 'set' ? 'ADMIN_SET' : 'ADMIN_ADJUST', diff, `Admin coin update (${action})`);
            res.json({ message: 'Virtual coins update ho gaye!', coins: nextCoins });
        });
    });
});

app.post('/api/admin/users/:id/status', auth, adminOnly, (req, res) => {
    const { status } = req.body;
    if (!['active', 'blocked'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    db.run(`UPDATE users SET status = ? WHERE id = ?`, [status, req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Status update failed' });
        res.json({ message: `User status ${status} ho gaya` });
    });
});

app.post('/api/admin/tournaments', auth, adminOnly, (req, res) => {
    const { title, joining_fee, prize_pool, max_players, charge_percent } = req.body;
    if (!title) return res.status(400).json({ error: 'Tournament ka naam zaroori hai' });
    db.run(
        `INSERT INTO tournaments (title, joining_fee, prize_pool, max_players, charge_percent, status) VALUES (?, ?, ?, ?, ?, 'open')`,
        [title.trim(), Math.max(0, parseInt(joining_fee) || 0), Math.max(0, parseInt(prize_pool) || 0), Math.max(2, parseInt(max_players) || 10), Math.max(0, Math.min(100, parseFloat(charge_percent) || 0))],
        function (err) {
            if (err) return res.status(500).json({ error: 'Tournament nahi ban saka' });
            res.json({ message: 'Tournament create ho gaya!', id: this.lastID });
        }
    );
});

app.get('/api/admin/tournaments', auth, adminOnly, (req, res) => {
    db.all(
        `SELECT t.*, (SELECT COUNT(*) FROM tournament_players tp WHERE tp.tournament_id = t.id) as joined_count
         FROM tournaments t ORDER BY id DESC`,
        (err, rows) => res.json(rows || [])
    );
});

app.post('/api/admin/tournaments/:id/status', auth, adminOnly, (req, res) => {
    const { status } = req.body;
    db.run(`UPDATE tournaments SET status = ? WHERE id = ?`, [status, req.params.id], (err) => {
        if (err) return res.status(500).json({ error: 'Status update failed' });
        res.json({ message: `Tournament status ab "${status}" hai` });
    });
});

app.post('/api/admin/tournaments/:id/award', auth, adminOnly, (req, res) => {
    const { winner_username } = req.body;
    db.get(`SELECT * FROM tournaments WHERE id = ?`, [req.params.id], (err, t) => {
        if (!t) return res.status(404).json({ error: 'Tournament nahi mila' });
        db.get(`SELECT id, username FROM users WHERE username = ? AND role = 'user'`, [winner_username?.trim()], (uErr, u) => {
            if (!u) return res.status(404).json({ error: 'Winner user nahi mila' });
            const charge = Math.floor((t.prize_pool * (t.charge_percent || 0)) / 100);
            const payout = Math.max(0, t.prize_pool - charge);
            db.run(`UPDATE users SET coins = coins + ? WHERE id = ?`, [payout, u.id]);
            db.run(`UPDATE tournaments SET status = 'completed' WHERE id = ?`, [t.id]);
            logCoinTx(u.username, 'TOURNAMENT_WIN', payout, `Won tournament: ${t.title} (Charge: ${charge})`);
            db.run(
                `INSERT INTO game_history (table_code, hand_rank, winner_username, pot_amount, charge_deducted, players_list) VALUES (?, ?, ?, ?, ?, ?)`,
                [`TOURN-#${t.id}`, 'Tournament Winner', u.username, t.prize_pool, charge, u.username]
            );
            res.json({ message: `${u.username} ko ${payout} coins prize pool se mil gaye (Charge: ${charge})!` });
        });
    });
});

app.post('/api/admin/settings', auth, adminOnly, (req, res) => {
    const { whatsapp_number, platform_charge_percent, maintenance_mode } = req.body;
    if (whatsapp_number !== undefined) {
        const cleanWa = String(whatsapp_number).replace(/[^0-9]/g, '');
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('whatsapp_number', ?)`, [cleanWa]);
    }
    if (platform_charge_percent !== undefined) {
        const pct = Math.max(0, Math.min(100, parseFloat(platform_charge_percent) || 0));
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('platform_charge_percent', ?)`, [String(pct)]);
    }
    if (maintenance_mode !== undefined && ['on', 'off'].includes(maintenance_mode)) {
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('maintenance_mode', ?)`, [maintenance_mode]);
    }
    res.json({ message: 'Admin settings save ho gayi hain!' });
});

app.get('/api/admin/history', auth, adminOnly, (req, res) => {
    db.all(`SELECT * FROM game_history ORDER BY id DESC LIMIT 150`, (err, rows) => res.json(rows || []));
});

app.get('/api/admin/transactions', auth, adminOnly, (req, res) => {
    db.all(`SELECT * FROM coin_transactions ORDER BY id DESC LIMIT 150`, (err, rows) => res.json(rows || []));
});

const activeRooms = {};

function createDeck() {
    const suits = ['♠', '♥', '♦', '♣'];
    const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
    let deck = [];
    for (let s of suits) for (let r of ranks) deck.push(r + s);
    return deck.sort(() => Math.random() - 0.5);
}

function broadcastRoom(tableCode) {
    const room = activeRooms[tableCode];
    if (!room) return;
    io.to(tableCode).emit('table_update', {
        players: room.players.map(p => ({ username: p.username, packed: p.packed })),
        pot: room.pot,
        boot: room.boot,
        status: room.status
    });
}

io.on('connection', (socket) => {
    socket.on('join_table', ({ tableCode, username, bootAmount }) => {
        const code = String(tableCode || '').toUpperCase();
        if (!code || !username) return;
        socket.join(code);
        if (!activeRooms[code]) {
            activeRooms[code] = { players: [], pot: 0, boot: Math.max(10, parseInt(bootAmount) || 100), status: 'waiting' };
        }
        const room = activeRooms[code];
        const existing = room.players.find(p => p.username === username);
        if (existing) existing.id = socket.id;
        else room.players.push({ id: socket.id, username, cards: [], packed: false });
        broadcastRoom(code);
    });

    socket.on('start_game', ({ tableCode }) => {
        const code = String(tableCode || '').toUpperCase();
        const room = activeRooms[code];
        if (!room || room.players.length < 2) return socket.emit('error_msg', 'Kam se kam 2 players chahiye');
        const deck = createDeck();
        room.pot = 0;
        room.status = 'playing';

        room.players.forEach((p, idx) => {
            p.cards = deck.slice(idx * 3, idx * 3 + 3);
            p.packed = false;
            room.pot += room.boot;
            db.run(`UPDATE users SET coins = MAX(0, coins - ?) WHERE username = ?`, [room.boot, p.username]);
            logCoinTx(p.username, 'GAME_BOOT', -room.boot, `Boot at table ${code}`);
            io.to(p.id).emit('your_cards', p.cards);
        });
        broadcastRoom(code);
    });

    socket.on('place_chaal', ({ tableCode, username, amount }) => {
        const code = String(tableCode || '').toUpperCase();
        const room = activeRooms[code];
        if (!room) return;
        const player = room.players.find(p => p.username === username);
        if (!player || player.packed) return;
        const bet = Math.max(10, parseInt(amount) || room.boot);
        room.pot += bet;
        db.run(`UPDATE users SET coins = MAX(0, coins - ?) WHERE username = ?`, [bet, username]);
        logCoinTx(username, 'GAME_CHAAL', -bet, `Chaal at table ${code}`);
        io.to(code).emit('table_update', {
            players: room.players.map(p => ({ username: p.username, packed: p.packed })),
            pot: room.pot,
            boot: room.boot,
            status: room.status,
            lastAction: `${username} ne ${bet} virtual coins ki chaal chali`
        });
    });

    socket.on('pack_hand', ({ tableCode, username }) => {
        const code = String(tableCode || '').toUpperCase();
        const room = activeRooms[code];
        if (!room) return;
        const player = room.players.find(p => p.username === username);
        if (player) player.packed = true;
        io.to(code).emit('table_update', {
            players: room.players.map(p => ({ username: p.username, packed: p.packed })),
            pot: room.pot,
            boot: room.boot,
            status: room.status,
            lastAction: `${username} ne pack (fold) kar diya`
        });
    });

    socket.on('declare_show', ({ tableCode }) => {
        const code = String(tableCode || '').toUpperCase();
        const room = activeRooms[code];
        if (!room || room.players.length === 0) return;

        db.get(`SELECT value FROM settings WHERE key = 'platform_charge_percent'`, (err, row) => {
            const chargePercent = row ? parseFloat(row.value) : 5;
            const contenders = room.players.filter(p => !p.packed);
            const poolPlayers = contenders.length > 0 ? contenders : room.players;

            let bestPlayer = poolPlayers[0];
            let bestEval = evaluateTeenPattiHand(bestPlayer.cards.length === 3 ? bestPlayer.cards : createDeck().slice(0, 3));

            for (let i = 1; i < poolPlayers.length; i++) {
                const candidate = poolPlayers[i];
                const candCards = candidate.cards.length === 3 ? candidate.cards : createDeck().slice(0, 3);
                const candEval = evaluateTeenPattiHand(candCards);
                if (compareHands(candEval, bestEval) > 0) {
                    bestPlayer = candidate;
                    bestEval = candEval;
                }
            }

            const charge = Math.floor((room.pot * chargePercent) / 100);
            const winningAmount = Math.max(0, room.pot - charge);

            db.run(`UPDATE users SET coins = coins + ? WHERE username = ?`, [winningAmount, bestPlayer.username]);
            logCoinTx(bestPlayer.username, 'GAME_WIN', winningAmount, `Won table ${code} (${bestEval.label}, Charge: ${charge})`);

            const playersList = room.players.map(p => p.username).join(', ');
            db.run(
                `INSERT INTO game_history (table_code, hand_rank, winner_username, pot_amount, charge_deducted, players_list) VALUES (?, ?, ?, ?, ?, ?)`,
                [code, bestEval.label, bestPlayer.username, room.pot, charge, playersList]
            );

            io.to(code).emit('game_over', {
                winner: bestPlayer.username,
                handRank: bestEval.label,
                amount: winningAmount,
                charge,
                chargePercent,
                allCards: room.players.map(p => ({ username: p.username, cards: p.cards }))
            });

            room.pot = 0;
            room.status = 'waiting';
            room.players.forEach(p => { p.cards = []; p.packed = false; });
        });
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Teen Patti Virtual Club running on http://localhost:${PORT}`));
