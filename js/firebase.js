// ─── Firebase Configuration ───────────────────────────────────────────────────
// Replace these placeholder values with your own Firebase project config.
// See README.md for setup instructions (takes ~5 minutes, free).
// The config object is safe to commit to a public repo — it only identifies
// your project. Access is controlled by Firebase security rules.
const FIREBASE_CONFIG = {
  apiKey:            'AIzaSyABy1JFawubYy4q27zTNxicMjeBRX45kZ0',
  authDomain:        'wordlevs-b124a.firebaseapp.com',
  databaseURL:       'https://wordlevs-b124a-default-rtdb.europe-west1.firebasedatabase.app',
  projectId:         'wordlevs-b124a',
  storageBucket:     'wordlevs-b124a.firebasestorage.app',
  messagingSenderId: '240769060851',
  appId:             '1:240769060851:web:7fa0cbb3b122f9a2634c86',
};

// ─── Firebase SDK (loaded via CDN) ─────────────────────────────────────────────
import { initializeApp }                         from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getDatabase, ref, set, get, push, update, remove, onValue,
         onDisconnect, runTransaction, serverTimestamp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { MAX_PLAYERS, playKey, getMembers, finishRound, dealRound } from './game.js';

const app = initializeApp(FIREBASE_CONFIG);
const db  = getDatabase(app);

// ─── Database layout ───────────────────────────────────────────────────────────
// codes/{shortCode}            → roomId
// rooms/{roomId}
//   status                       'waiting' | 'active' | 'finished'
//   hostId, shortCode, hardMode, timeLimitMs, rounds
//   players/{id}                 { name, joinedAt, online, offlineAt, left }
//   game                         counts every round ever dealt; keys `play` below
//   round, mode, scores          this match: round number, 'duel' | 'group', { id: points }
//   secretWord, startedAt
//   play/g{game}/{id}            { guesses: { 0: { word, result } }, done, solvedAt, gaveUp }
//   result                       set once a round is finished (see scoreRound)

// ─── Server clock ──────────────────────────────────────────────────────────────
// Everyone counts down against the server's time, not their own device's.
let clockOffset = 0;
onValue(ref(db, '.info/serverTimeOffset'), snap => { clockOffset = snap.val() ?? 0; });
export const now = () => Date.now() + clockOffset;

// ─── Short invite code ─────────────────────────────────────────────────────────
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I

function generateShortCode() {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return code;
}

// ─── Rooms ─────────────────────────────────────────────────────────────────────

const roomRef   = roomId => ref(db, `rooms/${roomId}`);
const playerRef = (roomId, id) => ref(db, `rooms/${roomId}/players/${id}`);

const newPlayer = name => ({ name, joinedAt: serverTimestamp(), online: true });

export async function createRoom(hostId, name, { hardMode, timeLimitMs, rounds }) {
  const shortCode = generateShortCode();
  const room      = push(ref(db, 'rooms'));

  await set(room, {
    status: 'waiting', hostId, shortCode, hardMode, timeLimitMs, rounds,
    game: 0,
    createdAt: serverTimestamp(),
    players: { [hostId]: newPlayer(name) },
  });
  await set(ref(db, `codes/${shortCode}`), room.key);
  return room.key;
}

// → { roomId } or { error: 'missing' | 'started' | 'full' }
export async function joinRoom(shortCode, id, name) {
  const roomId = (await get(ref(db, `codes/${shortCode}`))).val();
  if (!roomId) return { error: 'missing' };

  let error = null;
  await runTransaction(roomRef(roomId), room => {
    error = null;
    if (!room) { error = 'missing'; return room; } // first pass can run before the data arrives

    const members = getMembers(room);
    const player  = room.players?.[id];
    if (player?.name && room.status !== 'waiting') { // coming back mid-match
      room.players[id] = { ...player, online: true, left: null };
      return room;
    }
    if (room.status !== 'waiting') { error = 'started'; return undefined; }
    if (!members.length)           { error = 'missing'; return undefined; }
    if (members.length >= MAX_PLAYERS && !members.includes(id)) { error = 'full'; return undefined; }

    const taken = members.filter(m => m !== id).map(m => room.players[m].name.toLowerCase());
    let unique = name;
    for (let n = 2; taken.includes(unique.toLowerCase()); n++) unique = `${name} ${n}`;
    room.players[id] = player?.name ? { ...player, name: unique, online: true, left: null } : newPlayer(unique);
    return room;
  });
  return error ? { error } : { roomId };
}

export async function getRoom(roomId) {
  return (await get(roomRef(roomId))).val();
}

// In the lobby a leaver is simply removed. Mid-match their scores and guesses stay.
export async function leaveRoom(roomId, id, status) {
  if (status === 'waiting') await remove(playerRef(roomId, id));
  else await update(playerRef(roomId, id), { left: true });
}

// ─── Rounds ────────────────────────────────────────────────────────────────────

export async function startRound(roomId, afterGame, secretWord) {
  // afterGame guards against two people pressing Next at once and dealing twice
  await runTransaction(roomRef(roomId), room => {
    if (!room) return room;
    if ((room.game ?? 0) !== afterGame) return undefined;
    return dealRound(room, secretWord, now(), serverTimestamp());
  });
}

export async function submitGuess(roomId, game, id, row, word, result, { solved, last }) {
  const changes = { [`guesses/${row}`]: { word, result } };
  if (solved || last) changes.done = true;
  if (solved) changes.solvedAt = serverTimestamp();
  await update(ref(db, `rooms/${roomId}/play/${playKey(game)}/${id}`), changes);
}

export async function giveUp(roomId, game, id) {
  await update(ref(db, `rooms/${roomId}/play/${playKey(game)}/${id}`), { done: true, gaveUp: true });
}

// Any player's browser may close a round; the first one through settles it.
export async function closeRound(roomId, game) {
  await runTransaction(roomRef(roomId), room => {
    if (!room) return room;
    if (room.game !== game) return undefined;
    return finishRound(room, now());
  });
}

// ─── Live connection ───────────────────────────────────────────────────────────

// Follow a room and show this player as online while connected. Returns a stop function.
export function enterRoom(roomId, id, onRoom) {
  const me = playerRef(roomId, id);

  const stopRoom = onValue(roomRef(roomId), snap => onRoom(snap.val()));
  const stopPresence = onValue(ref(db, '.info/connected'), snap => {
    if (!snap.val()) return;
    onDisconnect(me).update({ online: false, offlineAt: serverTimestamp() });
    update(me, { online: true, offlineAt: null }).catch(console.error);
  });

  return () => {
    stopRoom();
    stopPresence();
    onDisconnect(me).cancel();
  };
}
