import { LANGUAGES, type DecisionFacts } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  NOTICE_LANGUAGES,
  composeNotice,
  noticeLocale,
  withLifted,
  type NoticeInput,
} from './decision-notices.js';

/**
 * The composition of a staff decision's notice (docs/18, what the person sees): pure, without
 * the API. What each treatment leaves out, the ten languages, and the lifted section.
 */
const MESSAGES: DecisionFacts = {
  kind: 'messages',
  count: 3,
  first: '2026-10-20T10:00:00.000Z',
  last: '2026-10-21T18:30:00.000Z',
  places: [
    { type: 'server', server: 'Klang Club', channel: 'general' },
    { type: 'server', server: 'Klang Club', channel: 'memes' },
    { type: 'dm' },
  ],
};

function input(overrides: Partial<NoticeInput> = {}): NoticeInput {
  return {
    id: '123456789012345678',
    type: 'warning',
    reasonCode: 'spam',
    treatment: 'standard',
    source: 'report',
    automatedDetection: false,
    facts: null,
    statement: '',
    limits: null,
    expiresAt: null,
    createdAt: new Date('2026-11-02T12:00:00.000Z'),
    locale: 'en',
    webOrigin: 'https://app.klang.gg',
    ...overrides,
  };
}

const keys = (notice: ReturnType<typeof composeNotice>) => notice.sections.map((s) => s.key);
const text = (notice: ReturnType<typeof composeNotice>, key: string) =>
  notice.sections.find((s) => s.key === key)?.text ?? '';

describe('the notice of a decision', () => {
  it('standard: every section, the rule with its anchor and the full facts', () => {
    const notice = composeNotice(
      input({ facts: MESSAGES, statement: 'Please stop posting invite links.' }),
    );
    expect(notice.title).toBe('A warning from the Klang team');
    expect(keys(notice)).toEqual([
      'effects',
      'rule',
      'facts',
      'statement',
      'process',
      'appeal',
      'redress',
      'reference',
    ]);
    const rule = notice.sections.find((s) => s.key === 'rule');
    expect(rule?.text).toBe('Why: Spam, scams, impersonation and malware. It’s one of our rules:');
    expect(rule?.url).toBe('https://app.klang.gg/legal/terms#rules-spam');
    // The channels of a server together, and the DM; the dates of the range.
    const facts = text(notice, 'facts');
    expect(facts).toContain('#general and #memes in Klang Club');
    expect(facts).toContain('a direct message');
    expect(facts).toContain('3 messages');
    expect(text(notice, 'statement')).toBe('Please stop posting invite links.');
    expect(text(notice, 'reference')).toMatch(/^Decision 123456789012345678 · November 2, 2026/);
    expect(text(notice, 'reference')).toContain('UTC');
  });

  it('protected: no channel nor conversation name, only the server and the month', () => {
    const notice = composeNotice(
      input({
        type: 'content_removal',
        reasonCode: 'harassment',
        treatment: 'protected',
        facts: MESSAGES,
        statement: 'Leave them alone.',
      }),
    );
    const facts = text(notice, 'facts');
    expect(facts).not.toContain('#general');
    expect(facts).not.toContain('#memes');
    expect(facts).toContain('Klang Club');
    expect(facts).toContain('October 2026');
    expect(facts).not.toMatch(/\b20\b|\b21\b/);
    expect(notice.title).toBe('We’ve removed 3 of your messages');
    // The team's note still goes (the panel reminds them not to name anyone).
    expect(keys(notice)).toContain('statement');
  });

  it('restricted: a generic rule, no facts and never the note', () => {
    const notice = composeNotice(
      input({
        type: 'ban',
        reasonCode: 'child_sexual_content',
        treatment: 'restricted',
        facts: MESSAGES,
        statement: 'this must never show',
      }),
    );
    expect(keys(notice)).toEqual(['effects', 'rule', 'process', 'appeal', 'redress', 'reference']);
    const rule = notice.sections.find((s) => s.key === 'rule');
    expect(rule?.url).toBe('https://app.klang.gg/legal/terms');
    expect(rule?.text).toBe('Why: breaking Klang’s terms of service:');
    expect(JSON.stringify(notice)).not.toContain('this must never show');
    expect(JSON.stringify(notice)).not.toContain('Klang Club');
  });

  it('a feature limit lists what can’t be done and until when', () => {
    const notice = composeNotice(
      input({
        type: 'feature_limit',
        limits: ['direct_messages', 'friend_requests'],
        expiresAt: new Date('2026-12-12T09:05:00.000Z'),
      }),
    );
    expect(notice.title).toBe('We’ve limited some features of your account');
    const effects = text(notice, 'effects').split('\n');
    expect(effects[0]).toBe('Until December 12, 2026 at 09:05 UTC:');
    expect(effects).toHaveLength(4);
    expect(effects.at(-1)).toBe('Everything else works as usual.');
  });

  it('removing a piece of a profile or a server says it and how it looked', () => {
    const avatar = composeNotice(
      input({
        type: 'content_removal',
        facts: { kind: 'avatar', at: '2026-11-01T08:00:00.000Z' },
      }),
    );
    expect(avatar.title).toBe('We’ve removed your avatar');
    expect(text(avatar, 'facts')).toBe('As it looked on November 1, 2026.');
    const discovery = composeNotice(
      input({
        type: 'content_removal',
        facts: { kind: 'discovery_listing', server: 'Klang Club', at: '2026-11-01T08:00:00Z' },
      }),
    );
    expect(discovery.title).toBe('We’ve removed Klang Club from Discovery');
    expect(text(discovery, 'effects')).toContain('Discovery');
    const name = composeNotice(
      input({
        type: 'content_removal',
        facts: { kind: 'display_name', at: '2026-11-01T08:00:00Z' },
      }),
    );
    expect(text(name, 'effects')).toBe('Your username shows instead. Your account works as usual.');
  });

  it('one message removed says when, with the time', () => {
    const notice = composeNotice(
      input({
        type: 'content_removal',
        facts: { ...MESSAGES, count: 1, places: [MESSAGES.places[0] as never] },
      }),
    );
    expect(notice.title).toBe('We’ve removed one of your messages');
    expect(text(notice, 'facts')).toBe(
      'The message you wrote in #general in Klang Club on October 20, 2026 at 10:00 UTC.',
    );
  });

  it('beyond two places, it says how many more', () => {
    const notice = composeNotice(
      input({
        type: 'content_removal',
        facts: {
          ...MESSAGES,
          count: 9,
          places: [
            { type: 'server', server: 'A', channel: 'a' },
            { type: 'server', server: 'B', channel: 'b' },
            { type: 'server', server: 'C', channel: 'c' },
            { type: 'group' },
          ],
          morePlaces: 2,
        },
      }),
    );
    expect(text(notice, 'facts')).toContain('#a in A, #b in B, and 4 more places');
  });

  it('says how it was decided, and when something automatic spotted it', () => {
    expect(text(composeNotice(input({ source: 'staff_review' })), 'process')).toBe(
      'A person on the Klang team decided this during their own review.',
    );
    expect(
      text(composeNotice(input({ source: 'appeal', automatedDetection: true })), 'process'),
    ).toBe(
      'A person on the Klang team decided this when reviewing your appeal. An automated system spotted it first; a person made the decision.',
    );
  });

  it('a server’s suspension names the server', () => {
    const notice = composeNotice(
      input({ type: 'guild_suspension', reasonCode: 'scam', serverName: 'Klang Club' }),
    );
    expect(notice.title).toBe('We’ve suspended Klang Club');
  });

  it('an application’s suspension (0.0.25) names it, to its owner, in the ten languages', () => {
    const facts: DecisionFacts = {
      kind: 'application',
      application: 'Pingbot',
      at: '2026-11-15T10:00:00.000Z',
    };
    const notice = composeNotice(input({ type: 'application_suspension', facts }));
    expect(notice.title).toBe('We’ve suspended your application Pingbot');
    // No facts section: the title already says which one.
    expect(keys(notice)).toEqual(['effects', 'rule', 'process', 'appeal', 'redress', 'reference']);
    expect(text(notice, 'effects')).toContain('its token no longer works');
    const es = composeNotice(input({ type: 'application_suspension', facts, locale: 'es' }));
    expect(es.title).toBe('Hemos suspendido tu aplicación Pingbot');
    expect(text(es, 'effects')).toContain('su token ya no vale');
    for (const locale of LANGUAGES) {
      const other = composeNotice(input({ type: 'application_suspension', facts, locale }));
      expect(other.title, locale).toContain('Pingbot');
      expect(text(other, 'effects').length, locale).toBeGreaterThan(20);
    }
    // Restricted: the rule is generic, and still no facts.
    const restricted = composeNotice(
      input({
        type: 'application_suspension',
        facts,
        reasonCode: 'child_sexual_content',
        treatment: 'restricted',
      }),
    );
    expect(text(restricted, 'rule')).toBe('Why: breaking Klang’s terms of service:');
  });

  it('in Spanish, as docs/18 writes it', () => {
    const notice = composeNotice(input({ locale: 'es', type: 'content_removal', facts: MESSAGES }));
    expect(notice.locale).toBe('es');
    expect(notice.title).toBe('Hemos quitado 3 mensajes tuyos');
    expect(text(notice, 'rule')).toBe(
      'Por qué: Spam, estafas, suplantaciones y programas maliciosos. Es una de nuestras normas:',
    );
    expect(text(notice, 'facts')).toContain('#general y #memes de Klang Club');
    expect(text(notice, 'effects')).toBe(
      'Ya no lo ve nadie. Tu cuenta sigue funcionando como siempre.',
    );
  });

  it('has the ten languages, none empty, and falls back to English', () => {
    expect(NOTICE_LANGUAGES).toEqual(LANGUAGES);
    for (const locale of LANGUAGES) {
      for (const type of ['warning', 'feature_limit', 'suspension', 'ban'] as const) {
        const notice = composeNotice(
          input({
            locale,
            type,
            facts: MESSAGES,
            limits: type === 'feature_limit' ? ['direct_messages', 'reports', 'purchases'] : null,
            expiresAt:
              type === 'warning' || type === 'ban' ? null : new Date('2026-12-01T00:00:00Z'),
            statement: 'x',
          }),
        );
        expect(notice.locale, `${locale} ${type}`).toBe(locale);
        expect(notice.title.trim(), `${locale} ${type}`).not.toBe('');
        for (const section of notice.sections) {
          expect(section.text.trim(), `${locale} ${type} ${section.key}`).not.toBe('');
          expect(section.text, `${locale} ${type} ${section.key}`).not.toMatch(/undefined|NaN/);
        }
      }
    }
    expect(noticeLocale('xx')).toBe('en');
    expect(noticeLocale(null)).toBe('en');
    expect(noticeLocale('pt-BR')).toBe('pt-BR');
  });

  it('lifting it adds the lifted section on top, in the notice’s language', () => {
    const removal = composeNotice(
      input({ locale: 'es', type: 'content_removal', facts: MESSAGES }),
    );
    const lifted = withLifted(removal, 'content_removal', new Date('2026-11-05T10:00:00Z'));
    expect(lifted.sections[0]?.key).toBe('lifted');
    expect(lifted.sections[0]?.text).toContain(
      'Hemos levantado esta decisión el 5 de noviembre de 2026',
    );
    expect(lifted.sections[0]?.text).toContain('puedes volver a publicarlo');
    // Lifting again replaces it, it doesn't pile up.
    const again = withLifted(lifted, 'content_removal', new Date('2026-11-06T10:00:00Z'));
    expect(again.sections.filter((s) => s.key === 'lifted')).toHaveLength(1);
    const ban = withLifted(composeNotice(input({ type: 'ban' })), 'ban', new Date());
    expect(ban.sections[0]?.text).not.toContain('post it again');
  });
});

describe('removing an incoming webhook’s messages (0.0.23)', () => {
  const facts = (count: number): DecisionFacts => ({
    kind: 'webhook_message',
    webhook: 'Deploy bot',
    count,
    first: '2026-11-08T10:00:00.000Z',
    last: '2026-11-08T12:00:00.000Z',
    places: [{ type: 'server', server: 'Klang Club', channel: 'deploys' }],
  });

  it('names the webhook in the title and the facts, not "your messages"', () => {
    const one = composeNotice(input({ type: 'content_removal', facts: facts(1) }));
    expect(one.title).toBe('We’ve removed a message from the webhook Deploy bot');
    expect(text(one, 'facts')).toContain('the webhook Deploy bot posted in #deploys in Klang Club');
    const many = composeNotice(input({ type: 'content_removal', facts: facts(3) }));
    expect(many.title).toBe('We’ve removed 3 messages from the webhook Deploy bot');
    expect(text(many, 'facts')).toMatch(/^3 messages the webhook Deploy bot posted in/);
  });

  it('in every language, with the webhook’s name in the title and the facts', () => {
    for (const locale of LANGUAGES) {
      for (const count of [1, 2, 5, 22]) {
        const notice = composeNotice(
          input({ type: 'content_removal', facts: facts(count), locale }),
        );
        expect(notice.title, `${locale} ${String(count)}`).toContain('Deploy bot');
        expect(text(notice, 'facts'), `${locale} ${String(count)}`).toContain('Deploy bot');
        if (count > 1) expect(notice.title, locale).toContain(String(count));
      }
    }
  });

  it('a protected case keeps the reduced facts, and a restricted one none', () => {
    const protectedOne = composeNotice(
      input({ type: 'content_removal', facts: facts(2), treatment: 'protected' }),
    );
    expect(text(protectedOne, 'facts')).not.toContain('#deploys');
    const restricted = composeNotice(
      input({ type: 'content_removal', facts: facts(2), treatment: 'restricted' }),
    );
    expect(keys(restricted)).not.toContain('facts');
  });
});

describe('removing a bot’s content (U20): to its application’s owner', () => {
  const messages = (count: number): DecisionFacts => ({
    kind: 'messages',
    count,
    first: '2026-10-20T10:00:00.000Z',
    last: '2026-10-21T18:30:00.000Z',
    places: [{ type: 'server', server: 'Klang Club', channel: 'general' }],
    application: 'Pingbot',
  });

  it('names the application and its bot, not "your messages"', () => {
    const one = composeNotice(input({ type: 'content_removal', facts: messages(1) }));
    expect(one.title).toBe('We’ve removed a message from the bot of your application Pingbot');
    expect(text(one, 'facts')).toMatch(/^The message its bot wrote in/);
    expect(text(one, 'effects')).toBe(
      'No one can see it any more. Your application and its bot work as usual.',
    );
    const many = composeNotice(input({ type: 'content_removal', facts: messages(3) }));
    expect(many.title).toBe('We’ve removed 3 messages from the bot of your application Pingbot');
    const es = composeNotice(input({ type: 'content_removal', facts: messages(3), locale: 'es' }));
    expect(es.title).toBe('Hemos quitado 3 mensajes del bot de tu aplicación Pingbot');
    expect(text(es, 'facts')).toMatch(/^3 mensajes que escribió su bot en/);
  });

  it('its icon and its name', () => {
    const at = '2026-11-16T10:00:00.000Z';
    const icon = composeNotice(
      input({ type: 'content_removal', facts: { kind: 'avatar', at, application: 'Pingbot' } }),
    );
    expect(icon.title).toBe('We’ve removed the icon of your application Pingbot');
    const name = composeNotice(
      input({
        type: 'content_removal',
        facts: { kind: 'display_name', at, application: 'Pingbot' },
        locale: 'es',
      }),
    );
    expect(name.title).toBe('Hemos restablecido el nombre de tu aplicación Pingbot');
    expect(text(name, 'effects')).toContain('nombre de usuario de su bot');
  });

  it('in every language, with the application’s name in the title', () => {
    const at = '2026-11-16T10:00:00.000Z';
    for (const locale of LANGUAGES) {
      for (const count of [1, 2, 5, 22]) {
        const notice = composeNotice(
          input({ type: 'content_removal', facts: messages(count), locale }),
        );
        expect(notice.title, `${locale} ${String(count)}`).toContain('Pingbot');
        if (count > 1) expect(notice.title, locale).toContain(String(count));
        expect(text(notice, 'facts').length, locale).toBeGreaterThan(10);
      }
      for (const kind of ['avatar', 'banner', 'bio', 'display_name'] as const) {
        const notice = composeNotice(
          input({ type: 'content_removal', facts: { kind, at, application: 'Pingbot' }, locale }),
        );
        expect(notice.title, `${locale} ${kind}`).toContain('Pingbot');
      }
    }
  });
});
