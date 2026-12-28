// All DOM manipulation lives here — no game logic, no Firebase calls.

const ROWS = 6;
const COLS = 5;

const $ = id => document.getElementById(id);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// ── Screen management ──────────────────────────────────────────────────────────

export function showScreen(name) {
  document.querySelectorAll('.screen').forEach(el => el.classList.remove('active'));
  $(`screen-${name}`)?.classList.add('active');
  window.scrollTo(0, 0);
}

// The game screen has three looks: 'playing', 'waiting' (out of guesses), 'over'.
export function setGamePhase(phase) {
  $('screen-game').dataset.phase = phase;
}

// ── Board initialisation ───────────────────────────────────────────────────────

export function initBoard(boardEl) {
  boardEl.innerHTML = '';
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const tile = document.createElement('div');
      tile.className = 'tile';
      tile.dataset.row = r;
      tile.dataset.col = c;
      boardEl.appendChild(tile);
    }
  }
}

function getTile(boardEl, row, col) {
  return boardEl.querySelector(`.tile[data-row="${row}"][data-col="${col}"]`);
}

function getRow(boardEl, row) {
  return Array.from({ length: COLS }, (_, c) => getTile(boardEl, row, c));
}

function restartAnimation(tile, name) {
  tile.classList.remove('pop', 'flip', 'bounce', 'shake');
  void tile.offsetWidth; // reflow so the same animation can run again
  tile.classList.add(name);
}

// ── Tile rendering ─────────────────────────────────────────────────────────────

export function setTileLetter(boardEl, row, col, letter) {
  const tile = getTile(boardEl, row, col);
  if (!tile) return;
  tile.textContent = letter;
  tile.classList.toggle('filled', Boolean(letter));
  if (letter) restartAnimation(tile, 'pop');
}

const FLIP_MS = 280;
const STAGGER_MS = 170;
export const REVEAL_MS = STAGGER_MS * (COLS - 1) + FLIP_MS;

// Reveal tiles one by one; calls onDone after the last. Timed rather than driven
// by animation events, so the game never stalls when animations are switched off.
export function revealRow(boardEl, row, result, letters, onDone) {
  const instant = reducedMotion.matches;

  getRow(boardEl, row).forEach((tile, col) => {
    const paint = () => {
      tile.classList.remove('filled');
      tile.classList.add(result[col]);
      if (letters) tile.textContent = letters[col];
    };
    if (instant) return paint();
    setTimeout(() => {
      restartAnimation(tile, 'flip');
      setTimeout(paint, FLIP_MS / 2);
    }, col * STAGGER_MS);
  });

  if (onDone) setTimeout(onDone, instant ? 0 : REVEAL_MS);
}

// Fill in a board's letters without touching its colours (used once a game is over).
export function showLetters(boardEl, guesses) {
  Object.entries(guesses ?? {}).forEach(([row, { word, result }]) => {
    getRow(boardEl, row).forEach((tile, col) => {
      tile.classList.add(result[col]);
      tile.textContent = word[col];
    });
  });
}

export function bounceRow(boardEl, row) {
  getRow(boardEl, row).forEach((tile, col) => {
    setTimeout(() => restartAnimation(tile, 'bounce'), col * 80);
  });
}

export function shakeRow(boardEl, row) {
  getRow(boardEl, row).forEach(tile => restartAnimation(tile, 'shake'));
}

// ── Keyboard ───────────────────────────────────────────────────────────────────

const KEY_ROWS = [[...'qwertyuiop'], [...'asdfghjkl'], ['Enter', ...'zxcvbnm', 'Backspace']];
const KEY_PRIORITY = { correct: 3, present: 2, absent: 1 };
const HINT_TEXT = { correct: 'correct', present: 'in the word', absent: 'not in the word' };

export function buildKeyboard(onKey) {
  const keyboard = $('keyboard');
  for (const letters of KEY_ROWS) {
    const row = document.createElement('div');
    row.className = 'keyboard-row';
    for (const k of letters) {
      const key = document.createElement('button');
      key.type = 'button';
      key.className = k.length > 1 ? 'key key-wide' : 'key';
      key.dataset.key = k;
      key.textContent = k;
      if (k === 'Backspace') {
        key.setAttribute('aria-label', 'Delete letter');
        key.innerHTML = '<svg viewBox="0 0 26 20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2h15v16H9L2 10zM13 7l6 6M19 7l-6 6"/></svg>';
      }
      row.appendChild(key);
    }
    keyboard.appendChild(row);
  }

  // Act on press, not release: with two thumbs going, phones drop the click for
  // a key pressed before the previous one was lifted.
  keyboard.addEventListener('pointerdown', e => {
    const key = e.target.closest('.key');
    if (!key || e.button !== 0) return;
    e.preventDefault();
    onKey(key.dataset.key);
  });
  // Keep focus off the keys so a physical Enter submits instead of re-pressing one.
  keyboard.addEventListener('mousedown', e => e.preventDefault());
  // Keyboard and assistive-tech activation arrives as a click with no pointer.
  keyboard.addEventListener('click', e => {
    const key = e.target.closest('.key');
    if (key && e.detail === 0) onKey(key.dataset.key);
  });
}

export function setKeyColor(letter, status) {
  const key = document.querySelector(`.key[data-key="${letter.toLowerCase()}"]`);
  if (!key) return;
  const current = key.dataset.status;
  if (current && KEY_PRIORITY[current] >= KEY_PRIORITY[status]) return;
  key.dataset.status = status;
  key.classList.remove('correct', 'present', 'absent');
  key.classList.add(status);
  key.setAttribute('aria-label', `${letter.toUpperCase()}, ${HINT_TEXT[status]}`);
}

export function resetKeyboard() {
  document.querySelectorAll('.key[data-status]').forEach(key => {
    key.classList.remove('correct', 'present', 'absent');
    key.removeAttribute('aria-label');
    delete key.dataset.status;
  });
}

// ── Landing ────────────────────────────────────────────────────────────────────

export function showInvite(code) {
  $('screen-landing').classList.add('invited');
  $('landing-tagline').textContent = "You've been invited to a game. First to solve the word wins.";
  $('join-heading').textContent = 'Join the game';
  $('start-heading').textContent = 'Or start your own';
  $('input-code').value = code;
}

export function clearInvite() {
  $('screen-landing').classList.remove('invited');
  $('landing-tagline').textContent = 'You both get the same word. First to solve it wins.';
  $('join-heading').textContent = 'Join a game';
  $('start-heading').textContent = 'Start a game';
}

export function setTimeHint(minutes) {
  $('time-hint').textContent = minutes > 0 ? 'Minutes per game' : 'No limit';
}

// ── Lobby UI ───────────────────────────────────────────────────────────────────

// shortCode null → room still being created. Omit the call for guests.
export function showLobbyHost(shortCode, settings) {
  $('lobby-host').hidden = false;
  const display = $('code-display');
  display.classList.toggle('pending', !shortCode);
  display.innerHTML = [...(shortCode ?? '      ')].map(ch => `<span>${ch}</span>`).join('');
  display.setAttribute('aria-label', shortCode ? `Invite code ${[...shortCode].join(' ')}` : 'Creating invite code');
  $('btn-share').disabled = $('btn-copy').disabled = !shortCode;
  $('lobby-settings').textContent = settings;
}

export function hideLobbyHost() {
  $('lobby-host').hidden = true;
}

export function setLobbyStatus(text) {
  $('lobby-status-text').textContent = text;
}

// ── Game header ────────────────────────────────────────────────────────────────

export function setGameStatus(text) {
  $('game-status-bar').textContent = text;
}

export function setTimer(remainingMs, limitMs) {
  const el = $('game-timer');
  el.classList.toggle('untimed', !limitMs);
  $('clock-fill').style.transform = `scaleX(${limitMs ? remainingMs / limitMs : 1})`;
  if (!limitMs) {
    el.textContent = 'No time limit';
    el.classList.remove('urgent');
    return;
  }
  const secs = Math.ceil(remainingMs / 1000);
  el.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  el.classList.toggle('urgent', secs <= 30);
}

export function setGameInfo({ seriesFormat, seriesRound, hardMode }) {
  const lines = seriesFormat > 1
    ? [`Game ${seriesRound}`, `Best of ${seriesFormat}${hardMode ? ', hard' : ''}`]
    : ['Single game', hardMode ? 'Hard mode' : ''];
  $('game-info').innerHTML = `<strong>${lines[0]}</strong> ${lines[1]}`;
}

export function setSeriesPips({ seriesFormat, myScore, oppScore }) {
  const needed = seriesFormat > 1 ? Math.ceil(seriesFormat / 2) : 0;
  const draw = (el, score) => {
    el.innerHTML = Array.from({ length: needed }, (_, i) => `<i class="${i < score ? 'won' : ''}"></i>`).join('');
    if (needed) {
      el.setAttribute('role', 'img');
      el.setAttribute('aria-label', `${score} of ${needed} wins`);
    } else {
      el.removeAttribute('role');
      el.removeAttribute('aria-label');
    }
  };
  draw($('pips-self'), myScore);
  draw($('pips-opp'), oppScore);
}

// ── Results ────────────────────────────────────────────────────────────────────

const inGuesses = n => `${n} ${n === 1 ? 'guess' : 'guesses'}`;

export function renderResults({
  outcome, secretWord, selfGuesses, opponentGuesses, timerExpired, gaveUp, selfId,
  seriesFormat, myScore, oppScore, seriesIsOver,
}) {
  const headline = { win: 'You win', lose: 'They win', draw: "It's a draw" }[outcome];

  let detail;
  if (gaveUp)              detail = gaveUp === selfId ? 'You gave up.' : 'They gave up.';
  else if (timerExpired)   detail = {
    win:  'Time ran out, and you had more letters in place.',
    lose: 'Time ran out, and they had more letters in place.',
    draw: 'Time ran out with nothing between you.',
  }[outcome];
  else if (outcome === 'win')  detail = `You got it in ${inGuesses(selfGuesses)}.`;
  else if (outcome === 'lose') detail = `They got it in ${inGuesses(opponentGuesses)}.`;
  else                         detail = 'Neither of you solved it.';

  if (seriesFormat > 1) {
    if (!seriesIsOver)           detail += ` The series is ${myScore}–${oppScore}.`;
    else if (myScore > oppScore) detail += ` You take the series ${myScore}–${oppScore}.`;
    else                         detail += ` They take the series ${oppScore}–${myScore}.`;
  }

  $('result-headline').textContent = headline;
  $('result-detail').textContent = detail;

  const wordEl = $('result-word');
  wordEl.setAttribute('aria-label', secretWord);
  wordEl.innerHTML = [...secretWord].map(l => `<div class="tile correct">${l}</div>`).join('');

  setPlayAgain(seriesFormat > 1 && !seriesIsOver ? 'Next game' : 'Play again');
  setGamePhase('over');
  $('result-headline').focus({ preventScroll: true });
}

export function setPlayAgain(label, busy = false) {
  const btn = $('btn-play-again');
  btn.textContent = label;
  btn.disabled = busy;
}

// ── Messages ───────────────────────────────────────────────────────────────────

export function showToast(message, duration = 1500) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  $('toast-container').replaceChildren(toast); // newest only — never a stack over the board

  setTimeout(() => {
    toast.classList.add('fade-out');
    setTimeout(() => toast.remove(), 250);
  }, duration);
}

// Spoken by screen readers, never shown.
export function announceGuess(who, row, result, word) {
  $('announcer').textContent = word
    ? `${who}, guess ${row + 1}: ${[...word].map((l, i) => `${l.toUpperCase()} ${HINT_TEXT[result[i]]}`).join(', ')}`
    : `${who}, guess ${row + 1}: ${result.filter(s => s === 'correct').length} correct, ${result.filter(s => s === 'present').length} in the word`;
}

export function setJoinError(msg) {
  $('join-error').textContent = msg;
}

export function clearJoinError() {
  setJoinError('');
}
