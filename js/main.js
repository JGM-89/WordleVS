import { evaluateGuess, isValidGuess, selectSecretWord } from './game.js';
import {
  createRoom, joinRoom, activateRoom,
  submitGuess as fbSubmitGuess,
  setPlayerDone, subscribeToRoom, unsubscribeRoom,
  expireGame, giveUp, createRematch, getRematch, closeRoom,
} from './firebase.js';
import {
  showScreen, setGamePhase, initBoard, setTileLetter, revealRow, bounceRow, shakeRow, showLetters,
  buildKeyboard, setKeyColor, resetKeyboard,
  showInvite, clearInvite, setTimeHint,
  showLobbyHost, hideLobbyHost, setLobbyStatus,
  setGameStatus, setTimer, setGameInfo, setSeriesPips,
  renderResults, setPlayAgain, showToast, announceGuess,
  setJoinError, clearJoinError, REVEAL_MS,
} from './ui.js';

// ── Player identity (persisted across refreshes) ───────────────────────────────
let playerId = localStorage.getItem('wvs_pid');
if (!playerId) {
  playerId = crypto.randomUUID();
  localStorage.setItem('wvs_pid', playerId);
}

// ── App state ──────────────────────────────────────────────────────────────────
const DEFAULT_TIME_MS = 5 * 60 * 1000;

const state = {
  // 'home' | 'lobby' | 'playing' | 'ending' (round decided, boards still showing) | 'results'
  phase:           'home',
  roomId:          null,
  shortCode:       null,
  role:            null,   // 'host' | 'guest'
  secretWord:      null,
  hardMode:        false,
  timeLimitMs:     DEFAULT_TIME_MS,
  seriesFormat:    1,
  seriesRound:     1,
  seriesScores:    {},
  seriesIsOver:    true,
  guessHistory:    [],     // { word, result }[] — own guesses so far
  currentRow:      0,
  currentTiles:    [],     // letters typed in the current row
  inputLocked:     false,  // true while animation plays or game is over
  done:            false,
  lastOpponentRow: -1,     // last opponent row we've rendered
  timerInterval:   null,
  startedAt:       null,
  lastRoom:        null,   // cached room snapshot for timer expiry
};

// ── Board DOM references ───────────────────────────────────────────────────────
const boardSelf     = document.getElementById('board-self');
const boardOpponent = document.getElementById('board-opponent');

// ── Landing screen ─────────────────────────────────────────────────────────────

const inputTime = document.getElementById('input-time');
const inputCode = document.getElementById('input-code');

function getMinutes() {
  return Math.min(60, Math.max(0, parseInt(inputTime.value, 10) || 0));
}

function setMinutes(minutes) {
  inputTime.value = Math.min(60, Math.max(0, minutes));
  setTimeHint(getMinutes());
}

document.getElementById('btn-create').addEventListener('click', handleCreate);
document.getElementById('time-dec').addEventListener('click', () => setMinutes(getMinutes() - 1));
document.getElementById('time-inc').addEventListener('click', () => setMinutes(getMinutes() + 1));
inputTime.addEventListener('input', () => setTimeHint(getMinutes()));
inputTime.addEventListener('change', () => setMinutes(getMinutes()));

document.getElementById('join-form').addEventListener('submit', e => {
  e.preventDefault();
  handleJoin();
});
inputCode.addEventListener('input', () => {
  inputCode.value = inputCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  clearJoinError();
});

// Arriving from an invite link: fill the code in, but wait for a tap to join —
// joining starts the clock.
const invitedTo = new URLSearchParams(location.search).get('join')?.toUpperCase();
if (invitedTo && /^[A-Z0-9]{6}$/.test(invitedTo)) {
  showInvite(invitedTo);
  history.replaceState(null, '', location.pathname);
}

// ── Lobby screen ───────────────────────────────────────────────────────────────

async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(message);
  } catch {
    showToast(text, 5000); // clipboard blocked — show it so it can be copied by hand
  }
}

document.getElementById('btn-copy').addEventListener('click', () => copy(state.shortCode, 'Code copied'));

document.getElementById('btn-share').addEventListener('click', async () => {
  const url = `${location.origin}${location.pathname}?join=${state.shortCode}`;
  const touch = matchMedia('(pointer: coarse)').matches;
  if (!touch || !navigator.share) return copy(url, 'Invite link copied');
  try {
    await navigator.share({ title: 'WordleVS', text: 'Play me at WordleVS', url });
  } catch (err) {
    if (err.name !== 'AbortError') copy(url, 'Invite link copied');
  }
});

document.getElementById('btn-cancel').addEventListener('click', () => {
  if (state.role === 'host' && state.roomId) closeRoom(state.roomId).catch(console.error);
  goHome();
});

// ── Give up ────────────────────────────────────────────────────────────────────

const giveUpDialog = document.getElementById('dialog-give-up');

document.getElementById('btn-give-up').addEventListener('click', () => {
  if (state.phase !== 'playing') return;
  giveUpDialog.showModal();
});

giveUpDialog.addEventListener('submit', e => {
  if (e.submitter?.value !== 'give-up' || state.phase !== 'playing') return;
  giveUp(state.roomId, playerId, getOpponentIdFromState()).catch(err => {
    console.error(err);
    showToast('Could not reach the game. Try again.');
  });
});

// ── Results ────────────────────────────────────────────────────────────────────

document.getElementById('btn-home').addEventListener('click', goHome);

document.getElementById('btn-play-again').addEventListener('click', async () => {
  setPlayAgain('Starting…', true);

  const oldRoomId = state.roomId;
  const oldRoom   = state.lastRoom;

  // Determine series continuation vs fresh start
  const nextFormat = state.seriesFormat;
  let nextRound, nextScores;
  if (!state.seriesIsOver && nextFormat > 1) {
    // Mid-series: carry scores forward
    nextRound  = state.seriesRound + 1;
    nextScores = state.seriesScores;
  } else {
    // New series (or single game): reset
    nextRound  = 1;
    nextScores = { [oldRoom.hostId]: 0, [oldRoom.guestId]: 0 };
  }

  try {
    // Check if the other player already created a rematch room
    const existingRematchId = await getRematch(oldRoomId);

    if (existingRematchId) {
      // Other player was first — just join their room (it already has the right series data)
      joinRematch(existingRematchId, oldRoom);
    } else {
      // We're first — create the rematch room for both players
      const secret = selectSecretWord();
      const { roomId } = await createRematch(
        oldRoomId,
        oldRoom.hostId,
        oldRoom.guestId,
        secret,
        oldRoom.hardMode ?? false,
        oldRoom.timeLimitMs ?? DEFAULT_TIME_MS,
        nextFormat,
        nextRound,
        nextScores,
      );
      joinRematch(roomId, oldRoom);
    }
  } catch (err) {
    console.error(err);
    showToast('Could not start the next game. Try again.');
    setPlayAgain(state.seriesIsOver ? 'Play again' : 'Next game');
  }
});

// ── Keyboard input ─────────────────────────────────────────────────────────────

document.addEventListener('keydown', e => {
  if (state.phase !== 'playing' || giveUpDialog.open) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // Enter on a focused button (Give up) should press that button, not submit
  if (e.key === 'Enter' && e.target.closest?.('button')) return;
  handleKey(e.key);
});

buildKeyboard(handleKey);

// ── Flow: Create Game ──────────────────────────────────────────────────────────

function describeSettings(seriesFormat, minutes, hardMode) {
  return [
    seriesFormat > 1 ? `Best of ${seriesFormat}` : 'Single game',
    minutes > 0 ? `${minutes} min` : 'no time limit',
    hardMode && 'hard mode',
  ].filter(Boolean).join(', ');
}

async function handleCreate() {
  const secret       = selectSecretWord();
  const hardMode     = document.getElementById('toggle-hard').checked;
  const minutes      = getMinutes();
  const seriesFormat = Number(document.querySelector('input[name="format"]:checked').value);
  const settings     = describeSettings(seriesFormat, minutes, hardMode);

  state.phase = 'lobby';
  state.role  = 'host';
  setLobbyStatus('Waiting for your opponent');
  showLobbyHost(null, settings);
  showScreen('lobby');

  try {
    const { roomId, shortCode } = await createRoom(playerId, secret, hardMode, minutes * 60 * 1000, seriesFormat);
    if (state.phase !== 'lobby') { // cancelled while the room was being created
      closeRoom(roomId).catch(console.error);
      return;
    }
    state.roomId       = roomId;
    state.shortCode    = shortCode;
    state.secretWord   = secret;
    state.seriesFormat = seriesFormat;

    showLobbyHost(shortCode, settings);
    subscribeToRoom(roomId, onRoomUpdate);
  } catch (err) {
    console.error(err);
    showToast('Could not create a game. Check your connection and try again.', 3000);
    goHome();
  }
}

// ── Flow: Join Game ────────────────────────────────────────────────────────────

async function handleJoin() {
  const code = inputCode.value.trim().toUpperCase();
  if (code.length < 6) {
    setJoinError('The code is 6 characters long.');
    return;
  }

  const btn = document.getElementById('btn-join');
  btn.disabled = true;

  try {
    const result = await joinRoom(code, playerId);

    if (!result) {
      setJoinError('No game with that code. Check it and try again.');
      btn.disabled = false;
      return;
    }

    if (result.error === 'finished') {
      setJoinError('That game has already ended.');
      btn.disabled = false;
      return;
    }

    if (result.error === 'full') {
      setJoinError('That game is already full.');
      btn.disabled = false;
      return;
    }

    if (result.error === 'self') {
      setJoinError("That's your own code. Send it to a friend.");
      btn.disabled = false;
      return;
    }

    state.roomId    = result.roomId;
    state.shortCode = code;
    state.role      = 'guest';

    state.phase     = 'lobby';

    hideLobbyHost();
    setLobbyStatus("You're in. Starting the game");
    showScreen('lobby');
    subscribeToRoom(result.roomId, onRoomUpdate);
  } catch (err) {
    console.error(err);
    setJoinError('Connection error. Try again.');
    btn.disabled = false;
  }
}

// ── Firebase room update handler ───────────────────────────────────────────────

function onRoomUpdate(snapshot) {
  if (!snapshot.exists()) return;
  const room = snapshot.val();
  state.lastRoom = room;

  // Auto-join the rematch if the other player started one while we're on the results
  if (room.rematch && state.phase === 'results') {
    joinRematch(room.rematch, room);
    return;
  }

  // Host detects guest joined → activate the room (also inits guest's series score)
  if (state.role === 'host' && room.status === 'waiting' && room.guestId) {
    activateRoom(state.roomId, room.guestId).catch(console.error);
    return;
  }

  if (room.status === 'active') {
    state.secretWord = room.secretWord;

    if (state.phase === 'lobby') {
      startGame(room);
    } else if (state.phase === 'playing') {
      syncOpponentBoard(room);
      updateWaitingMessage(room);
    }
  }

  if (room.status === 'finished') {
    if (room.cancelled) {
      showToast('The host cancelled this game.', 3000);
      goHome();
      return;
    }
    if (state.phase === 'lobby') startGame(room); // rejoined just as it ended
    if (state.phase === 'playing') endRound(room);
  }
}

// ── Game start ─────────────────────────────────────────────────────────────────

function startGame(room) {
  resetKeyboard();
  initBoard(boardSelf);
  initBoard(boardOpponent);

  state.phase        = 'playing';
  state.hardMode     = room.hardMode ?? false;
  state.timeLimitMs  = room.timeLimitMs ?? DEFAULT_TIME_MS;
  state.seriesFormat = room.seriesFormat ?? 1;
  state.seriesRound  = room.seriesRound  ?? 1;
  state.seriesScores = room.seriesScores ?? {};
  state.currentRow   = room.players?.[playerId]?.currentRow ?? 0;
  state.currentTiles = [];
  state.inputLocked  = false;
  state.done         = room.players?.[playerId]?.done ?? false;
  state.lastOpponentRow = -1;
  state.guessHistory = [];

  // Restore own guesses if reconnecting
  const myGuesses = room.players?.[playerId]?.guesses ?? {};
  for (let r = 0; r < state.currentRow; r++) {
    const g = myGuesses[r];
    if (g) {
      state.guessHistory.push(g);
      revealRow(boardSelf, r, g.result, g.word);
      g.result.forEach((status, col) => setKeyColor(g.word[col], status));
    }
  }

  setGameInfo(state);
  showScore();
  setGamePhase(state.done ? 'waiting' : 'playing');
  showScreen('game');
  syncOpponentBoard(room);
  updateWaitingMessage(room);
  startTimer(room.startedAt, state.timeLimitMs);
  if (state.seriesRound > 1) showToast(`Game ${state.seriesRound}`);
}

function showScore() {
  setSeriesPips({
    seriesFormat: state.seriesFormat,
    myScore:      state.seriesScores[playerId] ?? 0,
    oppScore:     state.seriesScores[getOpponentIdFromState()] ?? 0,
  });
}

// Shown in place of the keyboard once we're out of guesses
function updateWaitingMessage(room) {
  if (!state.done) return;
  const left = 6 - (room.players?.[getOpponentId(room)]?.currentRow ?? 0);
  setGameStatus(`You're out of guesses. They have ${left} left.`);
}

// ── Timer ──────────────────────────────────────────────────────────────────────

function startTimer(startedAt, timeLimitMs) {
  stopTimer();
  state.startedAt = startedAt;

  if (!timeLimitMs) {
    setTimer(0, 0);
    return;
  }

  function tick() {
    const remaining = Math.min(timeLimitMs, Math.max(0, timeLimitMs - (Date.now() - state.startedAt)));
    setTimer(remaining, timeLimitMs);
    if (remaining === 0) {
      stopTimer();
      onTimerExpired();
    }
  }

  state.timerInterval = setInterval(tick, 500);
  tick();
}

function stopTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
}

function onTimerExpired() {
  if (!state.roomId) return;
  state.inputLocked = true;
  const room = state.lastRoom;
  if (!room || room.status === 'finished') return;

  const opponentId = getOpponentIdFromState();
  const myGreens  = countBestGreens(room.players?.[playerId]);
  const oppGreens = countBestGreens(room.players?.[opponentId]);

  let winnerId = null;
  if (myGreens > oppGreens) winnerId = playerId;
  else if (oppGreens > myGreens) winnerId = opponentId;

  expireGame(state.roomId, winnerId).catch(console.error);
}

function countBestGreens(playerData) {
  const guesses = playerData?.guesses ?? {};
  let best = 0;
  for (const g of Object.values(guesses)) {
    const greens = g.result.filter(s => s === 'correct').length;
    if (greens > best) best = greens;
  }
  return best;
}

function getOpponentIdFromState() {
  if (!state.lastRoom) return null;
  return state.role === 'host' ? state.lastRoom.guestId : state.lastRoom.hostId;
}

// ── Sync opponent board ────────────────────────────────────────────────────────

function syncOpponentBoard(room) {
  const opponentId = getOpponentId(room);
  if (!opponentId) return;

  const oppGuesses = room.players?.[opponentId]?.guesses ?? {};
  const oppRow     = room.players?.[opponentId]?.currentRow ?? 0;

  for (let r = state.lastOpponentRow + 1; r < oppRow; r++) {
    const g = oppGuesses[r];
    if (g) {
      revealRow(boardOpponent, r, g.result, null);
      announceGuess('Opponent', r, g.result);
      state.lastOpponentRow = r;
    }
  }
}

function getOpponentId(room) {
  return state.role === 'host' ? room.guestId : room.hostId;
}

// ── Input handling ─────────────────────────────────────────────────────────────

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

const COLS = 5;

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

async function submitCurrentGuess() {
  const word = state.currentTiles.join('');

  if (word.length < COLS) {
    showToast('Not enough letters');
    shakeRow(boardSelf, state.currentRow);
    return;
  }

  if (!isValidGuess(word)) {
    showToast('Not in word list');
    shakeRow(boardSelf, state.currentRow);
    return;
  }

  if (state.hardMode) {
    const err = hardModeError(word);
    if (err) {
      showToast(err);
      shakeRow(boardSelf, state.currentRow);
      return;
    }
  }

  const result = evaluateGuess(word, state.secretWord);
  const row    = state.currentRow;
  const roomId = state.roomId;

  // Lock input during animation
  state.inputLocked = true;

  revealRow(boardSelf, row, result, word, async () => {
    if (state.roomId !== roomId || state.phase !== 'playing') return; // round ended mid-flip

    result.forEach((status, i) => setKeyColor(word[i], status));
    announceGuess('You', row, result, word);

    const won  = result.every(s => s === 'correct');
    const last = row === 5;

    state.guessHistory.push({ word, result });
    state.currentRow++;
    state.currentTiles = [];
    state.done         = won || last;
    state.inputLocked  = state.done;

    if (won) {
      bounceRow(boardSelf, row);
    } else if (last) {
      setGamePhase('waiting');
      updateWaitingMessage(state.lastRoom);
    }

    try {
      await fbSubmitGuess(roomId, playerId, row, word, result);
      if (state.done && state.roomId === roomId) await setPlayerDone(roomId, playerId, won);
    } catch (err) {
      console.error(err);
      showToast('Connection problem. Your guess may not have been sent.', 3000);
    }
  });
}

// ── End of a round ─────────────────────────────────────────────────────────────

function hasSolved(playerData) {
  return Object.values(playerData?.guesses ?? {}).some(g => g.result.every(s => s === 'correct'));
}

// Leave the boards up long enough to see the winning row before showing the result.
function endRound(room) {
  state.phase = 'ending';
  stopTimer();
  if (giveUpDialog.open) giveUpDialog.close();
  syncOpponentBoard(room);

  const roomId = state.roomId;
  const solved = room.winner && hasSolved(room.players?.[room.winner]);
  setTimeout(() => {
    if (state.phase === 'ending' && state.roomId === roomId) showResults(state.lastRoom);
  }, solved ? REVEAL_MS + 700 : 400);
}

function showResults(room) {
  const opponentId = getOpponentId(room);
  const myData     = room.players?.[playerId];
  const oppData    = room.players?.[opponentId];

  const outcome = !room.winner ? 'draw' : room.winner === playerId ? 'win' : 'lose';

  // Series scores including this round's result
  const seriesFormat = room.seriesFormat ?? 1;
  const seriesRound  = room.seriesRound  ?? 1;
  const newScores    = { ...(room.seriesScores ?? {}) };
  if (room.winner) newScores[room.winner] = (newScores[room.winner] ?? 0) + 1;

  const winsNeeded  = Math.ceil(seriesFormat / 2);
  const seriesIsOver = seriesFormat <= 1 ||
                       Object.values(newScores).some(s => s >= winsNeeded);

  // Persist updated series state for the Play Again handler
  state.seriesFormat  = seriesFormat;
  state.seriesRound   = seriesRound;
  state.seriesScores  = newScores;
  state.seriesIsOver  = seriesIsOver;

  state.phase = 'results';
  showScore();
  showLetters(boardOpponent, oppData?.guesses);
  renderResults({
    outcome,
    secretWord:      room.secretWord,
    selfGuesses:     Object.keys(myData?.guesses ?? {}).length,
    opponentGuesses: Object.keys(oppData?.guesses ?? {}).length,
    timerExpired:    room.timerExpired ?? false,
    gaveUp:          room.gaveUp ?? null,
    selfId:          playerId,
    seriesFormat,
    myScore:         newScores[playerId] ?? 0,
    oppScore:        newScores[opponentId] ?? 0,
    seriesIsOver,
  });
  // Keep the Firebase subscription alive so we can detect a rematch request
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function joinRematch(newRoomId, oldRoom) {
  unsubscribeRoom();
  stopTimer();

  // Preserve role from the old room
  const newRole = oldRoom.hostId === playerId ? 'host' : 'guest';

  // Reset gameplay state; series data will be repopulated from new room via startGame
  Object.assign(state, {
    phase: 'lobby', roomId: newRoomId, shortCode: null, role: newRole,
    secretWord: null, hardMode: oldRoom.hardMode ?? false,
    timeLimitMs: oldRoom.timeLimitMs ?? DEFAULT_TIME_MS,
    seriesFormat: 1, seriesRound: 1, seriesScores: {}, seriesIsOver: true,
    guessHistory: [],
    currentRow: 0, currentTiles: [], inputLocked: false,
    done: false, lastOpponentRow: -1,
    timerInterval: null, startedAt: null, lastRoom: null,
  });

  subscribeToRoom(newRoomId, onRoomUpdate);
  // onRoomUpdate will fire with status:'active' and call startGame automatically
}

function goHome() {
  unsubscribeRoom();
  resetState();
  clearInvite();
  showScreen('landing');
}

function resetState() {
  stopTimer();
  Object.assign(state, {
    phase: 'home',
    roomId: null, shortCode: null, role: null, secretWord: null,
    hardMode: false, timeLimitMs: DEFAULT_TIME_MS,
    seriesFormat: 1, seriesRound: 1, seriesScores: {}, seriesIsOver: true,
    guessHistory: [],
    currentRow: 0, currentTiles: [], inputLocked: false,
    done: false, lastOpponentRow: -1,
    timerInterval: null, startedAt: null, lastRoom: null,
  });
  inputCode.value = '';
  document.getElementById('btn-join').disabled = false;
  clearJoinError();
}
