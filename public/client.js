let token = localStorage.getItem('tp_token') || '';
let me = null;
let socket = null;
let tablesData = [];
let currentCode = null;
let deadline = 0;
let muted = localStorage.getItem('tp_muted') === '1';

const SFX = {
  beep(freq, dur) {
    if (muted) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    osc.frequency.value = freq;
    osc.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + dur);
  }
};

function toggleMute() {
  muted = !muted;
  localStorage.setItem('tp_muted', muted ? '1' : '0');
  document.getElementById('muteBtn').innerText = muted ? 'Muted' : 'SFX';
}

function switchTab(id, btn) {
  document.querySelectorAll('.tab-panel').forEach(p => p.style.display = 'none');
  document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
  document.getElementById(id).style.display = 'block';
  btn.classList.add('active');
  refreshMe();
}

async function login() {
  const username = document.getElementById('loginUser').value.trim();
  const password = document.getElementById('loginPass').value;
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const data = await res.json();
  if (!res.ok || !data.token) {
    document.getElementById('authMsg').innerText = data.error || 'Login failed';
    if (data.settings?.whatsapp_number) {
      const wa = document.getElementById('waLoginBtn');
      wa.href = `https://wa.me/${data.settings.whatsapp_number.replace(/\D/g, '')}`;
      wa.style.display = 'block';
    }
    return;
  }
  token = data.token;
  localStorage.setItem('tp_token', token);
  bootApp();
}

function logout() {
  localStorage.removeItem('tp_token');
  location.reload();
}

async function refreshMe() {
  if (!token) return;
  const res = await fetch('/api/me', { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) return logout();
  const data = await res.json();
  me = data.user;
  document.getElementById('meName').innerText = me.username;
  document.getElementById('meCoins').innerText = me.coins;
  renderWallet(data.requests || [], data.transactions || []);
  const tRes = await fetch('/api/tournaments', { headers: { Authorization: 'Bearer ' + token } });
  renderTours(await tRes.json());
}

function renderWallet(reqs, txs) {
  document.getElementById('reqList').innerHTML = reqs.map(r =>
    `<div class="list-row"><span>${r.amount} coins • ${r.note || ''}</span><strong>${r.status}</strong></div>`
  ).join('') || '<div class="list-row">No requests</div>';
  document.getElementById('txList').innerHTML = txs.map(t =>
    `<div class="list-row"><span>${t.type} • ${t.note || ''}</span><strong>${t.amount > 0 ? '+' : ''}${t.amount}</strong></div>`
  ).join('') || '<div class="list-row">No transactions</div>';
}

function renderTours(list) {
  document.getElementById('tourList').innerHTML = (list || []).map(t =>
    `<div class="list-row"><div><strong>${t.title}</strong><br><small>Fee ${t.joining_fee} • Prize ${t.prize_pool} • ${t.joined_count}/${t.max_players}</small></div>
     <button class="chip-btn" onclick="joinTour(${t.id})">${t.status === 'open' ? 'Join' : t.status}</button></div>`
  ).join('') || '<div class="list-row">No tournaments</div>';
}

async function joinTour(id) {
  const res = await fetch(`/api/tournaments/${id}/join`, { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  const d = await res.json();
  alert(d.message || d.error);
  refreshMe();
}

async function claimBonus() {
  const res = await fetch('/api/bonus/daily', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  const d = await res.json();
  alert(d.message || d.error);
  refreshMe();
}

function openReqModal() { document.getElementById('reqModal').style.display = 'flex'; }
function closeReqModal() { document.getElementById('reqModal').style.display = 'none'; }
async function submitReq() {
  const amount = document.getElementById('reqAmt').value;
  const note = document.getElementById('reqNote').value;
  const res = await fetch('/api/coin-requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ amount, note })
  });
  const d = await res.json();
  alert(d.message || d.error);
  closeReqModal();
  refreshMe();
}

function renderLobby() {
  const f = document.getElementById('variantFilter').value;
  const items = tablesData.filter(t => f === 'all' || t.variant === f);
  document.getElementById('lobbyList').innerHTML = items.map(t => {
    const cnt = t.seats.filter(Boolean).length;
    return `<div class="t-card">
      <strong>${t.code}</strong>
      <div>${t.variant.toUpperCase()} • Boot ${t.boot}</div>
      <div>Seats: ${cnt}/6 • Pot: ${t.pot}</div>
      <button class="btn-gold" style="margin-top:8px;" onclick="joinTable('${t.code}')">Join Table</button>
    </div>`;
  }).join('');
}

function joinTable(code) {
  currentCode = code;
  document.getElementById('tableModal').style.display = 'flex';
  socket.emit('table:join', { code });
  SFX.beep(520, 0.08);
}

function leaveTable() {
  if (currentCode) socket.emit('table:leave', { code: currentCode });
  currentCode = null;
  document.getElementById('tableModal').style.display = 'none';
  refreshMe();
}

function emitAct(ev, payload = {}) {
  if (!currentCode) return;
  socket.emit(ev, { code: currentCode, ...payload });
  SFX.beep(720, 0.06);
}

function sendQuick(text) {
  if (currentCode) socket.emit('chat:quick', { code: currentCode, text });
}

function renderCards(cards) {
  const el = document.getElementById('myCards');
  if (!cards || !cards.length) { el.innerHTML = ''; return; }
  el.innerHTML = cards.map(c => {
    if (c.hidden) return `<div class="card-chip back">TP</div>`;
    const sym = { S:'♠', H:'♥', D:'♦', C:'♣' }[c.s] || '';
    const rLbl = { 11:'J', 12:'Q', 13:'K', 14:'A' }[c.r] || c.r;
    const red = c.s === 'H' || c.s === 'D';
    return `<div class="card-chip ${red ? 'red' : ''}">${rLbl}${sym}</div>`;
  }).join('');
}

function renderTable(t) {
  document.getElementById('tCode').innerText = t.code;
  document.getElementById('tMeta').innerText = `• ${t.variant.toUpperCase()} • Boot ${t.boot}`;
  document.getElementById('tPot').innerText = t.pot;
  deadline = t.deadline || 0;
  document.getElementById('seatsRing').innerHTML = t.seats.map((s, i) => {
    if (!s) return `<div class="seat">Seat ${i + 1}: Empty</div>`;
    const turn = t.turnSeat === i ? 'turn' : '';
    const fold = s.folded ? 'folded' : '';
    return `<div class="seat ${turn} ${fold}"><strong>${s.username}</strong> (${s.coins})<br>${s.folded ? 'Packed' : (s.seen ? 'Seen' : 'Blind')}</div>`;
  }).join('');
  const meSeat = t.seats.find(s => s && me && s.userId === me.id);
  if (meSeat) renderCards(meSeat.cards);
}

function bootApp() {
  document.getElementById('authScreen').style.display = 'none';
  document.getElementById('appScreen').style.display = 'block';
  document.getElementById('muteBtn').innerText = muted ? 'Muted' : 'SFX';
  refreshMe();
  socket = io({ auth: { token } });
  socket.on('lobby:list', list => { tablesData = list; renderLobby(); });
  socket.on('table:state', t => {
    const idx = tablesData.findIndex(x => x.code === t.code);
    if (idx >= 0) tablesData[idx] = t;
    if (currentCode === t.code) renderTable(t);
  });
  socket.on('my:cards', cards => renderCards(cards));
  socket.on('chat:quick', ({ username, text }) => {
    const el = document.getElementById('chatToast');
    el.innerText = `${username}: ${text}`;
    setTimeout(() => { if (el.innerText.startsWith(username + ':')) el.innerText = ''; }, 2500);
  });
  socket.on('round:end', ({ winner, payout, reason }) => {
    SFX.beep(880, 0.14);
    alert(`Winner: ${winner} (+${payout}) • ${reason}`);
    refreshMe();
  });
  socket.on('err_msg', msg => alert(msg));
}

setInterval(() => {
  if (!deadline) return;
  const sec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  document.getElementById('tTimer').innerText = sec ? `${sec}s` : '--';
}, 500);

if (token) bootApp();
