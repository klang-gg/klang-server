import type { PollEndSummary } from '@klang/shared';
import i18next from 'i18next';
import { describe, expect, it } from 'vitest';

import en from '../i18n/locales/en/chat.json';
import es from '../i18n/locales/es/chat.json';

import {
  answerText,
  pollResultSentences,
  pollResultText,
  type PollResultFormat,
} from './poll-result.js';

/**
 * What a poll's end notice says (docs/02, polls): the winner with its votes and percentage,
 * every tied answer on a tie, “with no votes” if nobody voted, and only “a poll has ended”
 * without its result (a 0.0.23 API).
 */
const i18n = i18next.createInstance();
await i18n.init({
  lng: 'es',
  fallbackLng: 'en',
  ns: ['chat'],
  defaultNS: 'chat',
  resources: { es: { chat: es }, en: { chat: en } },
  interpolation: { escapeValue: false },
});

const formatIn = (language: string): PollResultFormat => ({
  percent: (fraction) => new Intl.NumberFormat(language, { style: 'percent' }).format(fraction),
  list: (items) => new Intl.ListFormat(language, { type: 'conjunction' }).format(items),
});

// The app's typed `t` checks the keys against its namespaces; this bare instance doesn't know them.
const translate = i18n.t as unknown as (key: string, options: object) => string;

const textIn = (language: string, pollEnd: PollEndSummary | undefined) =>
  pollResultText(pollEnd, formatIn(language), (key, values) =>
    translate(key, { ...values, lng: language }),
  );

const summary = (winners: PollEndSummary['winners'], winnerVotes: number, voters: number) => ({
  pollMessageId: '1',
  question: '¿Qué cenamos?',
  winners,
  winnerVotes,
  voters,
});

const TACOS = { id: 1, text: 'Tacos', emoji: '🌮' };
const PIZZA = { id: 2, text: 'Pizza', emoji: null };

describe('the text of a poll’s end notice', () => {
  it('the winner, with its emoji, its votes and its percentage', () => {
    expect(textIn('es', summary([TACOS], 12, 20))).toBe(
      'La encuesta ¿Qué cenamos? ha terminado. Ganadora: 🌮 Tacos (12 votos, 60 %).',
    );
    expect(textIn('en', summary([TACOS], 1, 1))).toBe(
      'The poll ¿Qué cenamos? has ended. Winner: 🌮 Tacos (1 vote, 100%).',
    );
  });

  it('on a tie, every tied answer and the votes each one got', () => {
    expect(textIn('es', summary([TACOS, PIZZA], 2, 4))).toBe(
      'La encuesta ¿Qué cenamos? ha terminado. Empate entre 🌮 Tacos y Pizza (2 votos cada una, 50 %).',
    );
    expect(textIn('en', summary([TACOS, PIZZA], 1, 2))).toBe(
      'The poll ¿Qué cenamos? has ended. Tie between 🌮 Tacos and Pizza (1 vote each, 50%).',
    );
  });

  it('without votes, it says so in one sentence', () => {
    expect(textIn('es', summary([], 0, 0))).toBe(
      'La encuesta ¿Qué cenamos? ha terminado sin votos.',
    );
  });

  it('without its result (an older API), only that a poll has ended', () => {
    expect(textIn('es', undefined)).toBe('Una encuesta ha terminado.');
  });

  it('the row gets the answers to paint each one with its emoji', () => {
    const [ended, outcome] = pollResultSentences(summary([TACOS, PIZZA], 2, 4), formatIn('es'));
    expect(ended?.key).toBe('pollResult.ended');
    expect(outcome?.key).toBe('pollResult.tie');
    expect(outcome?.answers).toEqual([TACOS, PIZZA]);
  });

  it('a server emoji is an image: in a line, only its answer', () => {
    expect(answerText({ id: 1, text: 'Tacos', emoji: 'taco:123456789012345678' })).toBe('Tacos');
    expect(answerText(TACOS)).toBe('🌮 Tacos');
  });
});
