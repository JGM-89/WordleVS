import {
  MAX_PLAYERS, evaluateGuess, isValidGuess, selectSecretWord,
  getPlay, getMembers, getRoundPlayers, getHost, isStillPlaying, getSolveOrder,
  getClock, isRoundOver, isMatchOver, getStandings,
} from './game.js';
import {
  now, createRoom, joinRoom, getRoom, enterRoom, leaveRoom,
  startRound, submitGuess, giveUp, closeRound,
} from './firebase.js';
import { describeResult, ordinal } from './results.js';
import {
  showScreen, setGamePhase, initBoard, setTileLetter, revealRow, bounceRow, shakeRow, showLetters,
  setupRivals, rivalBoard, setRivalTag,
  buildKeyboard, setKeyColor, resetKeyboard,
  setInvite, setTimeHint, setNameError, setJoinError,
  showLobbyLoading, renderLobby,
  setGameStatus, setTimer, setGameInfo, setSeriesPips,
  renderResults, renderStandings, setNext, showToast, announceGuess, REVEAL_MS,
} from './ui.js';

const COLS = 5;
const ROWS = 6;
const $ = id => document.getElementById(id);

// ── Player identity (persisted across refreshes) ───────────────────────────────
let me = localStorage.getItem('wvs_pid');
if (!me) {
  me = crypto.randomUUID();
  localStorage.setItem('wvs_pid', me);
}

// ── App state ──────────────────────────────────────────────────────────────────
// The room snapshot is the source of truth; this is only what this screen needs.

const freshRound = () => ({
  game:         null,   // which deal is on screen
  guessHistory: [],     // { word, result }[]
  currentRow:   0,
  currentTiles: [],
  inputLocked:  false,  // a row is flipping, or time is up
  done:         false,
  rivalRows:    {},     // rival id → rows already shown
  lastRevealAt: 0,
  firstSolve:   false,  // the first solve has been noticed
});

const state = {
  // 'home' | 'lobby' | 'playing' | 'ending' (round decided, boards still showing) | 'results'
  phase:   'home',
  roomId:  null,
  room:    null,
  exit:    null,        // stops following the room
  closing: false,       // a request to close the round is in flight
  ...freshRound(),
};

const boardSelf = $('board-self');
const nameOf    = id => state.room.players[id].name;

// ── Landing screen ─────────────────────────────────────────────────────────────

const inputName = $('input-name');
const inputTime = $('input-time');
const inputCode = $('input-code');

inputName.value = localStorage.getItem('wvs_name') ?? '';
inputName.addEventListener('input', () => setNameError(''));
inputName.addEventListener('keydown', e => { if (e.key === 'Enter') inputName.blur(); });

// Returns the name, or null after pointing out that it's missing.
function readName() {
  const name = inputName.value.replace(/\s+/g, ' ').trim();
  if (!name) {
    setNameError('Add a name so the others know who you are.');
    inputName.focus();
    return null;
  }
  localStorage.setItem('wvs_name', name);
  return name;
}

function getMinutes() {
  return Math.min(60, Math.max(0, parseInt(inputTime.value, 10) || 0));
}

function setMinutes(minutes) {
  inputTime.value = Math.min(60, Math.max(0, minutes));
  setTimeHint(getMinutes());
}

$('btn-create').addEventListener('click', handleCreate);
$('time-dec').addEventListener('click', () => setMinutes(getMinutes() - 1));
$('time-inc').addEventListener('click', () => setMinutes(getMinutes() + 1));
inputTime.addEventListener('input', () => setTimeHint(getMinutes()));
inputTime.addEventListener('change', () => setMinutes(getMinutes()));

$('join-form').addEventListener('submit', e => {
  e.preventDefault();
  handleJoin();
});
inputCode.addEventListener('input', () => {
  inputCode.value = inputCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  setJoinError('');
});

async function handleCreate() {
  const name = readName();
  if (!name) return;

  state.phase = 'lobby';
  showLobbyLoading('Setting up the game');
  showScreen('lobby');

  try {
    const roomId = await createRoom(me, name, {
      hardMode:    $('toggle-hard').checked,
      timeLimitMs: getMinutes() * 60 * 1000,
      rounds:      Number(document.querySelector('input[name="format"]:checked').value),
    });
    if (state.phase !== 'lobby') { // left while the room was being created
      leaveRoom(roomId, me, 'waiting').catch(console.error);
      return;
    }
    enter(roomId);
  } catch (err) {
    console.error(err);
    showToast('Could not create a game. Check your connection and try again.', 3000);
    goHome();
  }
}

async function handleJoin() {
  const name = readName();
  if (!name) return;
  const code = inputCode.value.trim().toUpperCase();
  if (code.length < 6) {
    setJoinError('The code is 6 characters long.');
    return;
  }

  const btn = $('btn-join');
  btn.disabled = true;
  try {
    const { roomId, error } = await joinRoom(code, me, name);
    if (error) {
      setJoinError({
        missing: 'No game with that code. Check it and try again.',
        started: 'That game has already started.',
        full:    `That game is full. ${MAX_PLAYERS} players is the most it can take.`,
      }[error]);
      return;
    }
    state.phase = 'lobby';
    showLobbyLoading('Joining the game');
    showScreen('lobby');
    enter(roomId);
  } catch (err) {
    console.error(err);
    setJoinError('Connection problem. Try again.');
  } finally {
    btn.disabled = false;
  }
}

// ── Entering and leaving a room ────────────────────────────────────────────────

function enter(roomId) {
  state.roomId = roomId;
  sessionStorage.setItem('wvs_room', roomId); // so a refresh comes back here
  state.exit = enterRoom(roomId, me, onRoom);
}

function goHome() {
  state.exit?.();
  sessionStorage.removeItem('wvs_room');
  Object.assign(state, { phase: 'home', roomId: null, room: null, exit: null, closing: false }, freshRound());
  if (giveUpDialog.open) giveUpDialog.close();
  setInvite(null);
  setJoinError('');
  showScreen('landing');
}

function leave() {
  const { roomId, room } = state;
  goHome(); // stop following first, so our own exit doesn't bounce back to us
  if (room) leaveRoom(roomId, me, room.status).catch(console.error);
}

// ── Room updates ───────────────────────────────────────────────────────────────

function onRoom(room) {
  const self = room?.players?.[me];
  if (!self?.name || self.left) {
    goHome();
    showToast('You are no longer in that game.', 3000);
    return;
  }
  state.room = room;

  if (room.status === 'waiting') {
    state.phase = 'lobby';
    drawLobby();
    showScreen('lobby');
    return;
  }

  if (room.game !== state.game) beginRound();
  else if (state.phase === 'playing') syncRivals();

  if (room.status === 'finished') {
    if (state.phase === 'playing') endRound();
    else if (state.phase === 'results') drawNext();
  } else {
    tryClose();
  }
}

// ── Lobby ──────────────────────────────────────────────────────────────────────

function describeSettings({ rounds, timeLimitMs, hardMode }, playerCount) {
  return [
    rounds === 1 ? '1 round' : playerCount === 2 ? `Best of ${rounds}` : `${rounds} rounds`,
    timeLimitMs ? `${timeLimitMs / 60000} min a round` : 'no time limit',
    hardMode && 'hard mode',
  ].filter(Boolean).join(', ');
}

function drawLobby() {
  const { room } = state;
  const members = getMembers(room);
  const host    = getHost(room, now());
  const isHost  = host === me;
  const ready   = members.length >= 2;

  renderLobby({
    heading:  !isHost ? `Waiting for ${nameOf(host)} to start`
            : ready   ? `${members.length} players are in`
            :           'Waiting for players',
    players:  members.map(id => ({
      name: nameOf(id),
      note: id === me ? 'you' : id === host ? 'host' : '',
      away: room.players[id].online === false,
    })),
    seats:      MAX_PLAYERS,
    code:       room.shortCode,
    settings:   describeSettings(room, members.length),
    startLabel: isHost && ready ? `Start with ${members.length} players` : null,
  });
}

async function deal() {
  try {
    await startRound(state.roomId, state.room.game ?? 0, selectSecretWord());
  } catch (err) {
    console.error(err);
    showToast('Could not start the round. Try again.');
  }
}

$('btn-start').addEventListener('click', deal);
$('btn-cancel').addEventListener('click', leave);

async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(message);
  } catch {
    showToast(text, 5000); // clipboard blocked — show it so it can be copied by hand
  }
}

$('btn-copy').addEventListener('click', () => copy(state.room.shortCode, 'Code copied'));

$('btn-share').addEventListener('click', async () => {
  const url = `${location.origin}${location.pathname}?join=${state.room.shortCode}`;
  const touch = matchMedia('(pointer: coarse)').matches;
  if (!touch || !navigator.share) return copy(url, 'Invite link copied');
  try {
    await navigator.share({ title: 'WordleVS', text: 'Play me at WordleVS', url });
  } catch (err) {
    if (err.name !== 'AbortError') copy(url, 'Invite link copied');
  }
});

// ── Starting a round ───────────────────────────────────────────────────────────

const rivals = () => getRoundPlayers(state.room).filter(id => id !== me);

function beginRound() {
  const { room } = state;
  const mine = getPlay(room, me);
  Object.assign(state, freshRound(), { game: room.game, phase: 'playing', done: mine.done ?? false });

  if (giveUpDialog.open) giveUpDialog.close();
  resetKeyboard();
  initBoard(boardSelf);
  setupRivals(room.mode, rivals().map(id => ({ id, name: nameOf(id) })));

  // Put our own guesses back after a refresh
  for (const { word, result } of Object.values(mine.guesses ?? {})) {
    showLetters(boardSelf, { [state.currentRow]: { word, result } });
    result.forEach((status, i) => setKeyColor(word[i], status));
    state.guessHistory.push({ word, result });
    state.currentRow++;
  }

  const hard = room.hardMode ? 'hard mode' : '';
  if (room.rounds === 1)           setGameInfo('One round', hard);
  else if (room.mode === 'group')  setGameInfo(`Round ${room.round}`, `of ${room.rounds}${hard && ', hard'}`);
  else                             setGameInfo(`Game ${room.round}`, `Best of ${room.rounds}${hard && ', hard'}`);

  drawPips();
  setGamePhase(state.done ? 'waiting' : 'playing');
  showScreen('game');
  syncRivals();
  tick();
  if (room.round > 1) showToast(`${room.mode === 'group' ? 'Round' : 'Game'} ${room.round}`);
}

function drawPips() {
  const { room } = state;
  const rival = room.mode === 'duel' ? rivals()[0] : null;
  setSeriesPips(room.rounds, room.scores?.[me] ?? 0, rival, room.scores?.[rival] ?? 0);
}

// ── Following the others ───────────────────────────────────────────────────────

function syncRivals() {
  const { room } = state;
  const order = getSolveOrder(room);

  for (const id of rivals()) {
    const guesses = Object.values(getPlay(room, id).guesses ?? {});
    for (let row = state.rivalRows[id] ?? 0; row < guesses.length; row++) {
      revealRow(rivalBoard(id), row, guesses[row].result, null);
      announceGuess(nameOf(id), row, guesses[row].result);
      state.lastRevealAt = Date.now();
    }
    state.rivalRows[id] = guesses.length;

    if (room.mode === 'group') {
      if (order.includes(id))            setRivalTag(id, ordinal(order.indexOf(id) + 1));
      else if (room.players[id].left)    setRivalTag(id, 'left', true);
      else if (getPlay(room, id).done)   setRivalTag(id, 'out', true);
      else if (room.players[id].online === false) setRivalTag(id, 'away', true);
      else                               setRivalTag(id, '');
    }
  }

  if (room.mode === 'group' && order.length && !state.firstSolve) {
    state.firstSolve = true;
    const secs = Math.ceil((getClock(room).endsAt - now()) / 1000);
    if (!state.done && secs > 0) showToast(`${nameOf(order[0])} got it. ${secs} seconds left.`, 2500);
  }
  drawWaiting();
}

// Shown in place of the keyboard once we're done and others aren't
function drawWaiting() {
  if (!state.done) return;
  const { room } = state;
  const playing = rivals().filter(id => isStillPlaying(room, id, now()));

  if (room.mode === 'duel') {
    const [rival] = rivals();
    const left = ROWS - Object.keys(getPlay(room, rival).guesses ?? {}).length;
    setGameStatus(`You're out of guesses. ${nameOf(rival)} has ${left} left.`);
    return;
  }
  const place = getSolveOrder(room).indexOf(me) + 1;
  const mine  = place ? `You're ${ordinal(place)}.` : getPlay(room, me).gaveUp ? 'You gave up.' : "You're out of guesses.";
  setGameStatus(`${mine} ${playing.length === 1 ? `${nameOf(playing[0])} is` : `${playing.length} players are`} still going.`);
}

// ── Clock ──────────────────────────────────────────────────────────────────────

function tick() {
  if (state.phase !== 'playing') return;
  const clock = getClock(state.room);
  if (clock) {
    const remaining = Math.min(clock.total, Math.max(0, clock.endsAt - now()));
    setTimer(remaining, clock.total);
    if (!remaining) state.inputLocked = true;
  } else {
    setTimer(0, 0);
  }
  tryClose();
}

function tryClose() {
  if (state.phase !== 'playing' || state.closing) return;
  if (state.room.status !== 'active' || !isRoundOver(state.room, now())) return;
  state.closing = true;
  closeRound(state.roomId, state.game)
    .catch(console.error)
    .finally(() => setTimeout(() => { state.closing = false; }, 1000)); // retry if it didn't take
}

setInterval(tick, 250);
setInterval(() => { // who counts as away changes with time, not just with updates
  if (state.phase === 'lobby' && state.room) drawLobby();
  if (state.phase === 'results') drawNext();
  if (state.phase === 'playing') drawWaiting();
}, 3000);

// ── Input ──────────────────────────────────────────────────────────────────────

document.addEventListener('keydown', e => {
  if (state.phase !== 'playing' || giveUpDialog.open) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // Enter on a focused button (Give up) should press that button, not submit
  if (e.key === 'Enter' && e.target.closest?.('button')) return;
  handleKey(e.key);
});

buildKeyboard(handleKey);

function handleKey(key) {
  if (state.phase !== 'playing' || state.inputLocked || state.done) return;

  if (key === 'Backspace' || key === 'Delete') {
    if (state.currentTiles.length > 0) {
      state.currentTiles.pop();
      setTileLetter(boardSelf, state.currentRow, state.currentTiles.length, '');
    }
    return;
  }

  if (key === 'Enter') {
    submitCurrentGuess();
    return;
  }

  if (/^[a-zA-Z]$/.test(key) && state.currentTiles.length < COLS) {
    const letter = key.toLowerCase();
    setTileLetter(boardSelf, state.currentRow, state.currentTiles.length, letter);
    state.currentTiles.push(letter);
  }
}

// Returns an error string if the word violates hard mode constraints, else null.
function hardModeError(word) {
  for (const { word: prev, result } of state.guessHistory) {
    for (let i = 0; i < COLS; i++) {
      if (result[i] === 'correct' && word[i] !== prev[i]) {
        return `Position ${i + 1} must be ${prev[i].toUpperCase()}`;
      }
    }
    for (let i = 0; i < COLS; i++) {
      if (result[i] === 'present' && !word.includes(prev[i])) {
        return `Guess must contain ${prev[i].toUpperCase()}`;
      }
    }
  }
  return null;
}

function submitCurrentGuess() {
  const word = state.currentTiles.join('');
  const problem =
    word.length < COLS   ? 'Not enough letters' :
    !isValidGuess(word)  ? 'Not in word list' :
    state.room.hardMode  ? hardModeError(word) : null;
  if (problem) {
    showToast(problem);
    shakeRow(boardSelf, state.currentRow);
    return;
  }

  const { roomId, game, currentRow: row } = state;
  const result = evaluateGuess(word, state.room.secretWord);
  const solved = result.every(s => s === 'correct');
  const last   = row === ROWS - 1;

  state.guessHistory.push({ word, result });
  state.currentRow++;
  state.currentTiles = [];
  state.done         = solved || last;
  state.inputLocked  = true;
  state.lastRevealAt = Date.now();

  revealRow(boardSelf, row, result, word, () => {
    if (state.game !== game || state.phase === 'results') return;
    result.forEach((status, i) => setKeyColor(word[i], status));
    announceGuess('You', row, result, word);
    state.inputLocked = false;
    if (solved) bounceRow(boardSelf, row);
    if (state.done && state.phase === 'playing') {
      drawWaiting();
      setGamePhase('waiting');
    }
  });

  // Sent at once rather than after the flip, so places go by when Enter was pressed
  submitGuess(roomId, game, me, row, word, result, { solved, last }).catch(err => {
    console.error(err);
    showToast('Connection problem. Your guess may not have been sent.', 3000);
  });
}

// ── Give up ────────────────────────────────────────────────────────────────────

const giveUpDialog = $('dialog-give-up');

$('btn-give-up').addEventListener('click', () => {
  if (state.phase !== 'playing') return;
  if (state.done) return leave(); // nothing left to give up; the button reads "Leave"
  $('give-up-note').textContent = state.room.mode === 'duel'
    ? `${nameOf(rivals()[0])} gets the win.`
    : 'You get no points this round. The others play on.';
  giveUpDialog.showModal();
});

giveUpDialog.addEventListener('submit', e => {
  if (e.submitter?.value !== 'give-up' || state.phase !== 'playing' || state.done) return;
  state.done = true;
  if (state.room.mode === 'group') setGamePhase('waiting');
  giveUp(state.roomId, state.game, me).catch(err => {
    console.error(err);
    state.done = false;
    setGamePhase('playing');
    showToast('Could not reach the game. Try again.');
  });
});

// ── End of a round ─────────────────────────────────────────────────────────────

// Leave the boards up long enough to see the last row land before the result.
function endRound() {
  state.phase = 'ending';
  if (giveUpDialog.open) giveUpDialog.close();

  const { game } = state;
  const settle = REVEAL_MS + (state.room.result.order?.length ? 700 : 300) - (Date.now() - state.lastRevealAt);
  setTimeout(() => {
    if (state.phase === 'ending' && state.game === game) showResults();
  }, Math.max(400, settle));
}

function showResults() {
  const { room } = state;
  state.phase = 'results';

  if (room.mode === 'group') {
    renderStandings(
      getStandings(room).map(s => ({ ...s, name: nameOf(s.id), gained: room.rounds > 1 ? s.gained : null })),
      id => getPlay(room, id).guesses,
      me,
    );
  } else {
    drawPips();
    const [rival] = rivals();
    showLetters(rivalBoard(rival), getPlay(room, rival).guesses);
  }
  drawNext();
  renderResults({ ...describeResult(room, me), secretWord: room.secretWord });
}

// Head to head, either player can carry on. In a group the host does, so that one
// quick tap doesn't pull everyone else away from the table.
function drawNext() {
  const { room } = state;
  const host  = getHost(room, now());
  const label = isMatchOver(room) ? 'Play again' : room.mode === 'group' ? 'Next round' : 'Next game';

  if (getMembers(room).length < 2)                   setNext({ note: 'Everyone else has left.' });
  else if (room.mode === 'duel' || host === me)      setNext({ label });
  else                                               setNext({ note: `Waiting for ${nameOf(host)} to carry on` });
}

$('btn-play-again').addEventListener('click', async () => {
  setNext({ label: 'Starting…', busy: true });
  await deal();
  if (state.phase === 'results') drawNext();
});

$('btn-home').addEventListener('click', leave);

// ── On load: follow an invite link, or pick up where a refresh left off ────────

(async function start() {
  const invitedTo = new URLSearchParams(location.search).get('join')?.toUpperCase();
  if (invitedTo && /^[A-Z0-9]{6}$/.test(invitedTo)) {
    setInvite(invitedTo);
    history.replaceState(null, '', location.pathname);
    return;
  }

  const roomId = sessionStorage.getItem('wvs_room');
  if (!roomId) return;
  try {
    const self = (await getRoom(roomId))?.players?.[me];
    if (state.phase !== 'home') return;
    if (self?.name && !self.left) enter(roomId);
    else sessionStorage.removeItem('wvs_room');
  } catch (err) {
    console.error(err);
  }
})();
