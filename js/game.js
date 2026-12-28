import { ANSWER_WORDS, VALID_GUESSES } from './words.js';

export function selectSecretWord() {
  return ANSWER_WORDS[Math.floor(Math.random() * ANSWER_WORDS.length)];
}

export function isValidGuess(word) {
  return VALID_GUESSES.has(word.toLowerCase());
}

// Two-pass algorithm — handles duplicate letters correctly.
// Pass 1: mark exact matches and consume those secret positions.
// Pass 2: mark present letters against remaining (unconsumed) secret positions.
export function evaluateGuess(guess, secret) {
  guess = guess.toLowerCase();
  secret = secret.toLowerCase();

  const result = Array(5).fill('absent');
  const secretRemaining = secret.split('');

  for (let i = 0; i < 5; i++) {
    if (guess[i] === secret[i]) {
      result[i] = 'correct';
      secretRemaining[i] = null;
    }
  }

  for (let i = 0; i < 5; i++) {
    if (result[i] === 'correct') continue;
    const idx = secretRemaining.indexOf(guess[i]);
    if (idx !== -1) {
      result[i] = 'present';
      secretRemaining[idx] = null;
    }
  }

  return result;
}

// ── Rooms and rounds ───────────────────────────────────────────────────────────
// Pure functions over a room snapshot, so every player's browser reaches the same
// answer. Two players race head to head: the first to solve it wins the game.
// Three or more play for points: the first solve starts a countdown for the rest.

export const MAX_PLAYERS     = 6;
export const SOLVE_WINDOW_MS = 60 * 1000; // time the others get after the first solve
export const AWAY_MS         = 45 * 1000; // disconnected this long → stop waiting for them
const GRACE_MS               = 800;       // lets a guess sent on the buzzer arrive

export const playKey = game => `g${game}`;

export function getPlay(room, id) {
  return room.play?.[playKey(room.game)]?.[id] ?? {};
}

const byJoined = room => (a, b) =>
  (room.players[a].joinedAt - room.players[b].joinedAt) || (a < b ? -1 : 1);

// Everyone who is still in the room, in the order they joined.
export function getMembers(room) {
  return Object.keys(room.players ?? {})
    .filter(id => room.players[id].name && !room.players[id].left)
    .sort(byJoined(room));
}

// Everyone dealt into the current round, including anyone who has since left.
export function getRoundPlayers(room) {
  return Object.keys(room.play?.[playKey(room.game)] ?? {})
    .filter(id => room.players?.[id]?.name)
    .sort(byJoined(room));
}

function isAway(room, id, now) {
  const p = room.players?.[id];
  return !p || p.left || (p.online === false && now - (p.offlineAt ?? now) >= AWAY_MS);
}

// The host, or the longest-standing player if the host has gone.
export function getHost(room, now) {
  if (!isAway(room, room.hostId, now)) return room.hostId;
  const members = getMembers(room);
  return members.find(id => !isAway(room, id, now)) ?? members[0];
}

export function isStillPlaying(room, id, now) {
  return !getPlay(room, id).done && !isAway(room, id, now);
}

// Players who have solved the word, fastest first.
export function getSolveOrder(room) {
  return getRoundPlayers(room)
    .filter(id => getPlay(room, id).solvedAt)
    .sort((a, b) => (getPlay(room, a).solvedAt - getPlay(room, b).solvedAt) || (a < b ? -1 : 1));
}

// When the round stops, and how long that countdown is in total. Null → no limit.
export function getClock(room) {
  const clocks = [];
  if (room.timeLimitMs) clocks.push({ endsAt: room.startedAt + room.timeLimitMs, total: room.timeLimitMs });
  const [first] = room.mode === 'group' ? getSolveOrder(room) : [];
  if (first) clocks.push({ endsAt: getPlay(room, first).solvedAt + SOLVE_WINDOW_MS, total: SOLVE_WINDOW_MS });
  return clocks.sort((a, b) => a.endsAt - b.endsAt)[0] ?? null;
}

const quit = (room, id) => Boolean(getPlay(room, id).gaveUp || room.players[id].left);

export function isRoundOver(room, now) {
  const ids = getRoundPlayers(room);
  if (room.mode === 'duel' && (getSolveOrder(room).length || ids.some(id => quit(room, id)))) return true;
  if (ids.every(id => !isStillPlaying(room, id, now))) return true;
  const clock = getClock(room);
  return Boolean(clock) && now >= clock.endsAt + GRACE_MS;
}

function bestGreens(play) {
  return Math.max(0, ...Object.values(play.guesses ?? {})
    .map(g => g.result.filter(s => s === 'correct').length));
}

// → { reason, winner?, quitter?, order, points: { id: n } }
export function scoreRound(room, now) {
  const ids    = getRoundPlayers(room);
  const order  = getSolveOrder(room);
  const points = Object.fromEntries(ids.map(id => [id, 0]));

  if (room.mode === 'group') {
    order.forEach((id, i) => { points[id] = ids.length - i; });
    return { reason: order.length ? 'solved' : 'unsolved', order, points };
  }

  const win = (id, reason, extra = {}) => ({ reason, winner: id, order, points: { ...points, [id]: 1 }, ...extra });
  const [a, b] = ids;
  if (order.length) return win(order[0], 'solved');
  const quitter = ids.find(id => quit(room, id));
  if (quitter) return win(quitter === a ? b : a, 'quit', { quitter });

  const clock = getClock(room);
  if (clock && now >= clock.endsAt) {
    const diff = bestGreens(getPlay(room, a)) - bestGreens(getPlay(room, b));
    return diff ? win(diff > 0 ? a : b, 'time') : { reason: 'time', order, points };
  }
  return { reason: 'unsolved', order, points };
}

// Closes the round and banks the points. Returns nothing if it isn't over.
export function finishRound(room, now) {
  if (room.status !== 'active' || !isRoundOver(room, now)) return undefined;
  const result = scoreRound(room, now);
  const scores = { ...room.scores };
  for (const [id, n] of Object.entries(result.points)) scores[id] = (scores[id] ?? 0) + n;
  return { ...room, status: 'finished', result, scores };
}

// Is the match decided? Head to head it's best-of; for points it's a set number of rounds.
export function isMatchOver(room) {
  if (room.rounds <= 1) return true;
  if (room.mode === 'group') return room.round >= room.rounds;
  return Object.values(room.scores ?? {}).some(n => n >= Math.ceil(room.rounds / 2));
}

// Deals the next round, or a fresh match if the last one is decided (or none has begun).
export function dealRound(room, secretWord, now, startedAt = now) {
  if (room.status === 'active') return undefined;
  const fresh = room.status === 'waiting' || isMatchOver(room);
  const next  = { ...room, players: { ...room.players } };

  if (fresh) { // anyone who has drifted off isn't dealt into a new match
    for (const id of getMembers(room)) {
      if (isAway(room, id, now)) next.players[id] = { ...room.players[id], left: true };
    }
  }
  const ids = getMembers(next);
  if (ids.length < 2) return undefined;

  next.game       = (room.game ?? 0) + 1;
  next.status     = 'active';
  next.secretWord = secretWord;
  next.startedAt  = startedAt;
  next.round      = fresh ? 1 : room.round + 1;
  next.mode       = fresh ? (ids.length > 2 ? 'group' : 'duel') : room.mode;
  next.scores     = fresh ? Object.fromEntries(ids.map(id => [id, 0])) : room.scores;
  next.play       = { ...room.play, [playKey(next.game)]: Object.fromEntries(ids.map(id => [id, { done: false }])) };
  delete next.result;
  return next;
}

// Places by total score, ties sharing a place: [{ id, place, total, gained }]
export function getStandings(room) {
  const ids   = getRoundPlayers(room);
  const total = id => room.scores?.[id] ?? 0;
  const order = room.result?.order ?? [];
  const solve = id => (order.includes(id) ? order.indexOf(id) : ids.length);
  return ids
    .sort((a, b) => (total(b) - total(a)) || (solve(a) - solve(b)))
    .map(id => ({
      id,
      total:  total(id),
      gained: room.result?.points?.[id] ?? 0,
      place:  1 + ids.filter(other => total(other) > total(id)).length,
    }));
}
