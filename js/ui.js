// All DOM manipulation lives here — no game logic, no Firebase calls.

const ROWS = 6;
const COLS = 5;

const $ = id => document.getElementById(id);
// Player names come from other people: only ever set them as text, never as HTML.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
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
  $('btn-give-up').textContent = phase === 'waiting' ? 'Leave' : 'Give up';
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

// ── Rivals ─────────────────────────────────────────────────────────────────────

const rivalEls = new Map(); // player id → { board, tag }

// mode 'duel' → one full rival board; 'group' → up to five small ones.
export function setupRivals(mode, rivals) {
  $('screen-game').dataset.mode = mode;
  const box = $('rivals');
  box.replaceChildren();
  rivalEls.clear();

  const boards = document.querySelector('.boards');
  boards.style.setProperty('--count', rivals.length);
  boards.style.setProperty('--rows', rivals.length > 3 ? 2 : 1);
  boards.style.setProperty('--cols', Math.min(3, rivals.length));

  for (const { id, name } of rivals) {
    const section = el('section', 'rival');
    section.setAttribute('aria-label', `${name}'s board`);
    const heading = el('h2');
    const tag     = el('span', mode === 'duel' ? 'pips' : 'tag');
    heading.append(el('span', 'name', name), tag);
    const board = el('div', 'board');
    initBoard(board);
    section.append(heading, board);
    box.append(section);
    rivalEls.set(id, { board, tag });
  }
}

export const rivalBoard = id => rivalEls.get(id).board;

export function setRivalTag(id, text, quiet = false) {
  const { tag } = rivalEls.get(id);
  tag.textContent = text;
  tag.classList.toggle('quiet', quiet);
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

export function setInvite(code) {
  $('screen-landing').classList.toggle('invited', Boolean(code));
  $('landing-tagline').textContent = code
    ? "You've been invited to a game. Add your name and join."
    : 'Race up to five friends to the same word.';
  $('join-heading').textContent  = code ? 'Join the game' : 'Join a game';
  $('start-heading').textContent = code ? 'Or start your own' : 'Start a game';
  $('input-code').value = code ?? '';
}

export function setTimeHint(minutes) {
  $('time-hint').textContent = minutes > 0 ? 'Minutes per round' : 'No limit';
}

export function setNameError(msg) {
  $('name-error').textContent = msg;
}

export function setJoinError(msg) {
  $('join-error').textContent = msg;
}

// ── Lobby ──────────────────────────────────────────────────────────────────────

export function showLobbyLoading(text) {
  $('lobby-heading').textContent = text;
  $('lobby-room').hidden = true;
}

// players: [{ name, note, away }]
export function renderLobby({ heading, players, seats, code, settings, startLabel }) {
  if ($('lobby-heading').textContent !== heading) $('lobby-heading').textContent = heading;
  $('lobby-room').hidden = false;

  $('lobby-players').replaceChildren(...Array.from({ length: seats }, (_, i) => {
    const player = players[i];
    const li = el('li', player ? `in${player.away ? ' away' : ''}` : '');
    if (player) li.append(el('span', '', player.name), el('em', '', player.away ? 'away' : player.note));
    else li.setAttribute('aria-hidden', 'true');
    return li;
  }));

  $('code-display').replaceChildren(...[...code].map(ch => el('span', '', ch)));
  $('code-display').setAttribute('aria-label', `Invite code ${[...code].join(' ')}`);
  $('lobby-settings').textContent = settings;

  $('btn-start').hidden = !startLabel;
  $('btn-start').textContent = startLabel ?? '';
  $('btn-share').classList.toggle('lead', !startLabel); // one orange button at a time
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

export function setGameInfo(title, detail) {
  $('game-info').replaceChildren(el('strong', '', title), ` ${detail}`);
}

// Head to head only: one dot per win needed. rivalId null clears them.
export function setSeriesPips(rounds, mine, rivalId, theirs) {
  const needed = rivalId && rounds > 1 ? Math.ceil(rounds / 2) : 0;
  const draw = (box, score) => {
    box.replaceChildren(...Array.from({ length: needed }, (_, i) => el('i', i < score ? 'won' : '')));
    if (needed) {
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', `${score} of ${needed} wins`);
    } else {
      box.removeAttribute('role');
      box.removeAttribute('aria-label');
    }
  };
  draw($('pips-self'), mine);
  if (rivalId) draw(rivalEls.get(rivalId).tag, theirs);
}

// ── Results ────────────────────────────────────────────────────────────────────

export function renderResults({ headline, detail, secretWord }) {
  $('result-headline').textContent = headline;
  $('result-detail').textContent = detail;
  $('result-word').setAttribute('aria-label', secretWord);
  $('result-word').replaceChildren(...[...secretWord].map(l => el('div', 'tile correct', l)));
  setGamePhase('over');
  $('result-headline').focus({ preventScroll: true });
}

// rows: [{ id, place, name, gained, total }]. Picking a row shows that player's guesses.
export function renderStandings(rows, guessesOf, selectedId) {
  const viewer = $('board-viewer');
  const select = row => {
    initBoard(viewer);
    showLetters(viewer, guessesOf(row.id));
    viewer.setAttribute('aria-label', `${row.name}: ${Object.values(guessesOf(row.id) ?? {}).map(g => g.word).join(', ') || 'no guesses'}`);
    for (const btn of $('standings-list').querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', btn.dataset.id === row.id);
    }
  };
  $('standings-list').replaceChildren(...rows.map(row => {
    const btn = el('button');
    btn.type = 'button';
    btn.dataset.id = row.id;
    btn.append(
      el('span', 'place', row.place),
      el('span', 'name', row.name),
      el('span', 'gained', row.gained === null ? '' : `+${row.gained}`),
      el('span', 'total', row.total),
    );
    btn.setAttribute('aria-label', `${row.name}, place ${row.place}, ${row.total} points. Show guesses`);
    btn.addEventListener('click', () => select(row));
    const li = el('li');
    li.append(btn);
    return li;
  }));
  select(rows.find(r => r.id === selectedId) ?? rows[0]);
}

// Either a button that deals the next round, or a note saying who we're waiting on.
export function setNext({ label, note, busy = false }) {
  const btn = $('btn-play-again');
  btn.hidden = !label;
  btn.textContent = label ?? '';
  btn.disabled = busy;
  $('next-note').hidden = !note;
  $('next-note').textContent = note ?? '';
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
