const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const SUITS = ['S', 'H', 'D', 'C'];

function createDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const r of RANKS) deck.push({ r, s });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function rankValue(r, variant) {
  if (variant === 'ak47' && [14, 13, 4, 7].includes(r)) return 20 + r;
  return r;
}

function evaluateHand(cards, variant = 'classic', jokerRank = null) {
  const norm = cards.map(c => ({
    ...c,
    isJoker: variant === 'joker' && jokerRank && c.r === jokerRank
  }));
  const vals = norm.map(c => rankValue(c.r, variant)).sort((a, b) => b - a);
  const suits = new Set(norm.map(c => c.s));
  const isFlush = suits.size === 1;

  const uniqueAsc = [...new Set(cards.map(c => c.r))].sort((a, b) => a - b);
  let isSeq = false;
  let seqTop = vals[0];
  if (uniqueAsc.length === 3) {
    if (uniqueAsc[2] - uniqueAsc[0] === 2) { isSeq = true; seqTop = uniqueAsc[2]; }
    if (uniqueAsc[0] === 2 && uniqueAsc[1] === 3 && uniqueAsc[2] === 14) { isSeq = true; seqTop = 3; }
  }

  const counts = {};
  for (const v of vals) counts[v] = (counts[v] || 0) + 1;
  const groups = Object.entries(counts)
    .map(([v, cnt]) => ({ v: Number(v), cnt }))
    .sort((a, b) => (b.cnt - a.cnt) || (b.v - a.v));

  let category = 1;
  let label = 'High Card';
  let tie = vals;

  if (groups[0].cnt === 3) { category = 6; label = 'Trail / Set'; tie = [groups[0].v]; }
  else if (isFlush && isSeq) { category = 5; label = 'Pure Sequence'; tie = [seqTop]; }
  else if (isSeq) { category = 4; label = 'Sequence'; tie = [seqTop]; }
  else if (isFlush) { category = 3; label = 'Color'; tie = vals; }
  else if (groups[0].cnt === 2) { category = 2; label = 'Pair'; tie = [groups[0].v, groups[1].v]; }

  return { category, label, tie, isLowball: variant === 'muflis' };
}

function compareHands(a, b) {
  const dir = a.isLowball ? -1 : 1;
  if (a.category !== b.category) return (a.category - b.category) * dir;
  const len = Math.max(a.tie.length, b.tie.length);
  for (let i = 0; i < len; i++) {
    const av = a.tie[i] || 0;
    const bv = b.tie[i] || 0;
    if (av !== bv) return (av - bv) * dir;
  }
  return 0;
}

module.exports = { createDeck, evaluateHand, compareHands };
