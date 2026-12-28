// Turns a finished round into the words shown under the boards.

import { getPlay, getStandings, isMatchOver } from './game.js';

export const ordinal = n => `${n}${['th', 'st', 'nd', 'rd'][n] ?? 'th'}`; // 1–6 only
const count  = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listOf = names => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

export function describeResult(room, me) {
  return room.mode === 'group' ? describeGroup(room, me) : describeDuel(room, me);
}

function describeDuel(room, me) {
  const { reason, winner, quitter } = room.result;
  const rival   = Object.keys(room.result.points).find(id => id !== me);
  const name    = room.players[rival].name;
  const guesses = id => count(Object.keys(getPlay(room, id).guesses ?? {}).length, 'guess', 'guesses');
  const won     = winner === me;

  const headline = !winner ? "It's a draw" : won ? 'You win' : `${name} wins`;
  let detail;
  if (reason === 'solved')     detail = won ? `You got it in ${guesses(me)}.` : `${name} got it in ${guesses(rival)}.`;
  else if (reason === 'quit')  detail = quitter === me ? 'You gave up.'
                                      : room.players[rival].left ? `${name} left the game.` : `${name} gave up.`;
  else if (reason === 'time')  detail = !winner ? 'Time ran out with nothing between you.'
                                      : `Time ran out, and ${won ? 'you' : name} had more letters in place.`;
  else                         detail = 'Neither of you solved it.';

  if (room.rounds > 1) {
    const mine = room.scores[me] ?? 0, theirs = room.scores[rival] ?? 0;
    if (!isMatchOver(room))  detail += ` The series is ${mine}–${theirs}.`;
    else if (mine > theirs)  detail += ` You take the series ${mine}–${theirs}.`;
    else                     detail += ` ${name} takes the series ${theirs}–${mine}.`;
  }
  return { headline, detail };
}

function describeGroup(room, me) {
  const { order = [], points } = room.result; // the database drops empty lists
  const nameOf = id => room.players[id].name;

  if (room.rounds > 1 && isMatchOver(room)) {
    const standings = getStandings(room);
    const winners   = standings.filter(s => s.place === 1).map(s => s.id);
    const mine      = standings.find(s => s.id === me);
    if (!standings[0].total) return { headline: 'Nobody wins', detail: `No points in ${room.rounds} rounds.` };
    if (winners.includes(me)) {
      const others = winners.filter(id => id !== me).map(nameOf);
      return {
        headline: others.length ? 'You share the win' : 'You win the match',
        detail:   `${count(mine.total, 'point')} over ${room.rounds} rounds${others.length ? `, level with ${listOf(others)}` : ''}.`,
      };
    }
    return {
      headline: `${listOf(winners.map(nameOf))} ${winners.length > 1 ? 'win' : 'wins'}`,
      detail:   `That's the match. You finished ${ordinal(mine.place)} with ${count(mine.total, 'point')}.`,
    };
  }

  const play  = getPlay(room, me);
  const place = order.indexOf(me) + 1;
  if (place) {
    const guesses = count(Object.keys(play.guesses).length, 'guess', 'guesses');
    return {
      headline: place === 1 ? (room.rounds > 1 ? 'You win the round' : 'You win') : `You came ${ordinal(place)}`,
      detail:   `Solved in ${guesses}, for ${count(points[me], 'point')}.`,
    };
  }
  if (!order.length) return { headline: 'Nobody got it', detail: 'No points this round.' };
  return {
    headline: `${nameOf(order[0])} got it first`,
    detail:   play.gaveUp ? 'You gave up this round.' : Object.keys(play.guesses ?? {}).length === 6 ? 'You ran out of guesses.' : 'You ran out of time.',
  };
}
