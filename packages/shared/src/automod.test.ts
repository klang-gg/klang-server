import { describe, expect, it } from 'vitest';

import {
  compileAutomod,
  updateAutomodRuleSchema,
  parseAutomodBlock,
  parseAutomodConfig,
  distinctMentionCount,
  normalizeDomain,
  normalizeForAutomod,
  automodPattern,
  automodRuleInputSchema,
  checkWithAutomod,
  type AutomodContext,
  type AutomodRuleToCompile,
} from './automod.js';
import { MAX_TIMEOUT } from './moderation.js';

const WEB = 'https://app.klang.gg';
const HERE: AutomodContext = { channelId: '100', parentId: '50', roleIds: ['7'] };

function makeRule(
  partial: Partial<AutomodRuleToCompile> & Pick<AutomodRuleToCompile, 'type' | 'config'>,
) {
  return {
    id: '1',
    name: 'Regla',
    enabled: true,
    actions: [{ type: 'block' as const }],
    exemptRoleIds: [],
    exemptChannelIds: [],
    ...partial,
  };
}

function keywordsAutomod(keywords: string[], allow: string[] = []) {
  return compileAutomod([makeRule({ type: 'keyword', config: { keywords, allow } })], [WEB]);
}

/** What matches a word list, or null if it doesn't fire. */
function firesOn(list: string[], text: string, allow: string[] = []): string | null {
  return checkWithAutomod(keywordsAutomod(list, allow), text, HERE)[0]?.match ?? null;
}

describe('normalising', () => {
  it('removes accents, upper case and punctuation, and leaves a space between words', () => {
    expect(normalizeForAutomod('¡Hola, QUÉ tal!')).toBe(' hola que tal ');
    expect(normalizeForAutomod('Canción  ñandú')).toBe(' cancion nandu ');
    expect(normalizeForAutomod('')).toBe(' ');
    expect(normalizeForAutomod('...')).toBe(' ');
  });

  it('brings full-width and ligatures back to normal (NFKD)', () => {
    expect(normalizeForAutomod('ｆｅｏ')).toBe(' feo ');
    expect(normalizeForAutomod('ﬁn')).toBe(' fin ');
  });

  it('Turkish İ and ß break nothing', () => {
    expect(normalizeForAutomod('İstanbul')).toBe(' istanbul ');
    expect(normalizeForAutomod('Straße')).toBe(' straße ');
  });

  it('each form of the list is a piece of text', () => {
    expect(automodPattern('Gato')).toBe(' gato ');
    expect(automodPattern('gato*')).toBe(' gato');
    expect(automodPattern('*gato')).toBe('gato ');
    expect(automodPattern('*gato*')).toBe('gato');
    expect(automodPattern('  mala   Palabra ')).toBe(' mala palabra ');
    expect(automodPattern('*')).toBeNull();
    expect(automodPattern('!!!')).toBeNull();
  });
});

describe('forbidden words', () => {
  it('whole word, ignoring case and accents', () => {
    expect(firesOn(['tonto'], 'eres TONTO')).toBe('tonto');
    expect(firesOn(['tonto'], 'Eres tóntö.')).toBe('tonto');
    expect(firesOn(['tóntó'], 'eres tonto')).toBe('tóntó');
    expect(firesOn(['tonto'], 'tonto')).toBe('tonto');
    expect(firesOn(['tonto'], '¿tonto?')).toBe('tonto');
  });

  it('a whole word does not fire inside another', () => {
    expect(firesOn(['tonto'], 'tontorrón')).toBeNull();
    expect(firesOn(['tonto'], 'atonto')).toBeNull();
    expect(firesOn(['gato'], 'gatos y gatitos')).toBeNull();
  });

  it('the wildcard at the end is "starts with", at the start "ends with" and at both "contains"', () => {
    expect(firesOn(['gat*'], 'mis gatitos')).toBe('gat*');
    expect(firesOn(['gat*'], 'el aGATo')).toBeNull();
    expect(firesOn(['*gato'], 'un superGATO')).toBe('*gato');
    expect(firesOn(['*gato'], 'gatos')).toBeNull();
    expect(firesOn(['*gat*'], 'supergatitos')).toBe('*gat*');
  });

  it('a phrase with its words in order, even if commas or several spaces separate them', () => {
    expect(firesOn(['muy mal'], 'eso está MUY,   mal')).toBe('muy mal');
    expect(firesOn(['muy mal'], 'mal muy')).toBeNull();
    expect(firesOn(['muy mal'], 'muy malvado')).toBeNull();
    expect(firesOn(['muy mal*'], 'muy malvado')).toBe('muy mal*');
  });

  it('punctuation separates no less than a space: `t.o.n.t.o` is not `tonto`', () => {
    // It's basic: separated letters are something else (docs/02 says so).
    expect(firesOn(['tonto'], 't.o.n.t.o')).toBeNull();
    expect(firesOn(['t o n t o'], 't.o.n.t.o')).toBe('t o n t o');
  });

  it('exceptions win over what matches inside them', () => {
    expect(firesOn(['*cul*'], 'película'.normalize('NFC'), ['pelicula'])).toBeNull();
    expect(firesOn(['*cul*'], 'la película y el culo', ['pelicula'])).toBe('*cul*');
    expect(firesOn(['gat*'], 'gatos', ['gatos'])).toBeNull();
    expect(firesOn(['gat*'], 'gatos gatitos', ['gatos'])).toBe('gat*');
  });

  it('with a thousand words it finds the right one', () => {
    const list = Array.from({ length: 1000 }, (_, i) => `palabra${String(i)}`);
    expect(firesOn(list, 'hola palabra999 adiós')).toBe('palabra999');
    expect(firesOn(list, 'hola palabra1000 adiós')).toBeNull();
    // Shared prefixes (the automaton chains them correctly).
    expect(firesOn(['ab', 'abc', 'bcd*', '*cde'], 'x bcde x')).toBe('bcd*');
    expect(firesOn(['he', 'she', 'his', 'hers'], 'ushers')).toBeNull();
    expect(firesOn(['*he*', '*she*', '*his*', '*hers*'], 'ushers')).toBe('*she*');
  });

  it('words in other alphabets', () => {
    expect(firesOn(['дурак'], 'ты ДУРАК!')).toBe('дурак');
    expect(firesOn(['*バカ*'], 'このバカやろう')).toBe('*バカ*');
    expect(firesOn(['bağır'], 'BAĞIR!')).toBe('bağır');
  });

  it('server emojis and mentions are text like any other', () => {
    expect(firesOn(['gato'], 'mira <:gato:123456>')).toBe('gato');
  });
});

describe('links', () => {
  const all = compileAutomod([makeRule({ type: 'links', config: { allowedDomains: [] } })], [WEB]);
  const withAllowed = compileAutomod(
    [makeRule({ type: 'links', config: { allowedDomains: ['youtube.com', 'klang.wiki'] } })],
    [WEB],
  );
  const host = (automod: typeof all, text: string) =>
    checkWithAutomod(automod, text, HERE)[0]?.match ?? null;

  it('blocks any link, with the scheme in upper case, with a port or with www. without a scheme', () => {
    expect(host(all, 'mira https://ejemplo.com/x')).toBe('ejemplo.com');
    expect(host(all, 'HTTPS://EJEMPLO.COM')).toBe('ejemplo.com');
    expect(host(all, 'http://ejemplo.com:8080/a')).toBe('ejemplo.com');
    expect(host(all, 'entra en www.ejemplo.com.')).toBe('www.ejemplo.com');
    expect(host(all, '(https://ejemplo.com)')).toBe('ejemplo.com');
    expect(host(all, '<https://ejemplo.com>')).toBe('ejemplo.com');
    expect(host(all, 'https://192.168.1.1/admin')).toBe('192.168.1.1');
  });

  it('what is not a link does not count', () => {
    expect(host(all, 'hola qué tal')).toBeNull();
    expect(host(all, 'fichero.txt y ejemplo.com sin nada')).toBeNull();
    expect(host(all, 'javascript:alert(1)')).toBeNull();
    expect(host(all, 'awww.que mono')).toBeNull();
  });

  it('a KLIPY GIF and the app own links are not links', () => {
    expect(host(all, 'https://static.klipy.com/ii/x/perro.mp4#378x266')).toBeNull();
    expect(host(all, 'https://app.klang.gg/servers/1/2')).toBeNull();
  });

  it('an allowed domain covers itself and its subdomains, and nothing else', () => {
    expect(host(withAllowed, 'https://youtube.com/watch?v=x')).toBeNull();
    expect(host(withAllowed, 'https://www.YouTube.com/watch?v=x')).toBeNull();
    expect(host(withAllowed, 'https://m.youtube.com/x')).toBeNull();
    expect(host(withAllowed, 'https://youtube.com./x')).toBeNull();
    expect(host(withAllowed, 'https://evilyoutube.com')).toBe('evilyoutube.com');
    expect(host(withAllowed, 'https://youtube.com.evil.com')).toBe('youtube.com.evil.com');
    expect(host(withAllowed, 'https://evil.com/youtube.com')).toBe('evil.com');
    expect(host(withAllowed, 'https://evil.com?youtube.com')).toBe('evil.com');
    expect(host(withAllowed, 'https://evil.com#youtube.com')).toBe('evil.com');
  });

  it('odd URLs are read as the browser reads them', () => {
    // With a user: the host is what comes after the @.
    expect(host(withAllowed, 'https://youtube.com@evil.com/')).toBe('evil.com');
    expect(host(withAllowed, 'https://youtube.com:pass@evil.com/')).toBe('evil.com');
    // Full width: the browser brings it to ASCII.
    expect(host(withAllowed, 'https://ｙｏｕｔｕｂｅ.com/x')).toBeNull();
    // A Cyrillic letter isn't the Latin one: it's another domain (in punycode).
    expect(host(withAllowed, 'https://yоutube.com/x')).toMatch(/^xn--/);
    // The backslash is a slash in http(s): the host is youtube.com.
    expect(host(withAllowed, 'https://youtube.com\\@evil.com')).toBeNull();
    // One good and one bad: it fires for the bad one.
    expect(host(withAllowed, 'https://youtube.com y https://malo.es')).toBe('malo.es');
  });

  it('normalises what is typed as an allowed domain', () => {
    expect(normalizeDomain('YouTube.com')).toBe('youtube.com');
    expect(normalizeDomain('https://www.youtube.com/watch?v=1')).toBe('youtube.com');
    expect(normalizeDomain('*.youtube.com')).toBe('youtube.com');
    expect(normalizeDomain('youtube.com.')).toBe('youtube.com');
    expect(normalizeDomain('münchen.de')).toBe('xn--mnchen-3ya.de');
    expect(normalizeDomain('localhost')).toBeNull();
    expect(normalizeDomain('no es un dominio')).toBeNull();
    expect(normalizeDomain('a@b.com')).toBeNull();
    expect(normalizeDomain('')).toBeNull();
  });
});

describe('invites', () => {
  const automod = compileAutomod([makeRule({ type: 'invites', config: {} })], [WEB]);
  const check = (text: string) => checkWithAutomod(automod, text, HERE)[0] ?? null;

  it('Discord ones, with or without https and www', () => {
    expect(check('ven a discord.gg/abc123')?.match).toBe('discord.gg/abc123');
    expect(check('https://discord.gg/abc123')?.match).toBe('https://discord.gg/abc123');
    expect(check('https://www.discord.com/invite/abc')?.match).toBe(
      'https://www.discord.com/invite/abc',
    );
    expect(check('DISCORDAPP.COM/INVITE/Abc')?.match).toBe('DISCORDAPP.COM/INVITE/Abc');
    expect(check('https://canary.discord.com/invite/abc')).not.toBeNull();
  });

  it('what looks like one but is not', () => {
    expect(check('notdiscord.gg/abc')).toBeNull();
    expect(check('discord.com/channels/1/2')).toBeNull();
    expect(check('me gusta discord')).toBeNull();
  });

  it('Klang ones come out with their codes, which the API checks against this server', () => {
    const found = check('únete https://app.klang.gg/invite/AbCd2345 y app.klang.gg/invitacion/zz');
    expect(found?.klangInviteCodes).toEqual(['AbCd2345', 'zz']);
    expect(check('https://otra.web/invite/AbCd2345')).toBeNull();
  });

  it('if there is a Discord one, it fires without looking at the Klang ones', () => {
    const found = check('discord.gg/x1 y https://app.klang.gg/invite/abc');
    expect(found?.klangInviteCodes).toBeUndefined();
  });
});

describe('mention spam', () => {
  const automod = compileAutomod(
    [makeRule({ type: 'mention_spam', config: { maxMentions: 3 } })],
    [WEB],
  );
  const check = (text: string) => checkWithAutomod(automod, text, HERE)[0]?.match ?? null;

  it('counts distinct people and roles, and @everyone once', () => {
    expect(distinctMentionCount('<@1> <@1> <@2> <@&3> @everyone @everyone')).toBe(4);
    expect(distinctMentionCount('yo@everyone.com')).toBe(0);
    expect(distinctMentionCount('`<@1> <@2>` y ```<@3>```')).toBe(0);
  });

  it("doesn't count @here: Klang has no @here, it's plain text", () => {
    expect(distinctMentionCount('@here')).toBe(0);
    expect(distinctMentionCount('<@1> @everyone @here')).toBe(2);
    expect(check('<@1> <@2> <@3> @here')).toBeNull();
  });

  it('fires with more than the maximum, not with the maximum', () => {
    expect(check('<@1> <@2> <@3>')).toBeNull();
    expect(check('<@1> <@2> <@3> <@&4>')).toBe('4');
    expect(check('<@1> <@2> <@3> @everyone')).toBe('4');
    expect(check('<@1> <@1> <@1> <@1> <@1>')).toBeNull();
  });
});

describe('exemptions and disabled rules', () => {
  const base = { type: 'keyword' as const, config: { keywords: ['feo'], allow: [] } };

  it('an exempt role, an exempt channel and its category', () => {
    const byRole = compileAutomod([makeRule({ ...base, exemptRoleIds: ['7'] })], [WEB]);
    const byChannel = compileAutomod([makeRule({ ...base, exemptChannelIds: ['100'] })], [WEB]);
    const byCategory = compileAutomod([makeRule({ ...base, exemptChannelIds: ['50'] })], [WEB]);
    expect(checkWithAutomod(byRole, 'feo', HERE)).toEqual([]);
    expect(checkWithAutomod(byRole, 'feo', { ...HERE, roleIds: ['8'] })).toHaveLength(1);
    expect(checkWithAutomod(byChannel, 'feo', HERE)).toEqual([]);
    expect(checkWithAutomod(byCategory, 'feo', HERE)).toEqual([]);
    expect(checkWithAutomod(byCategory, 'feo', { ...HERE, parentId: null })).toHaveLength(1);
  });

  it('a disabled rule does not exist', () => {
    const disabled = compileAutomod([makeRule({ ...base, enabled: false })], [WEB]);
    expect(disabled.rules).toEqual([]);
  });

  it('fires each matching rule, in order', () => {
    const two = compileAutomod(
      [
        makeRule({ ...base, id: '1' }),
        makeRule({ id: '2', type: 'links', config: { allowedDomains: [] } }),
      ],
      [WEB],
    );
    const found = checkWithAutomod(two, 'feo https://x.com', HERE);
    expect(found.map((c) => c.rule.id)).toEqual(['1', '2']);
  });
});

describe('validating what is stored', () => {
  const valid = {
    name: 'Palabrotas',
    type: 'keyword',
    config: { keywords: ['feo', '*gat*'] },
    actions: [{ type: 'block' }, { type: 'alert', channelId: '123' }],
  };

  it('accepts a well-formed rule and fills in what is missing', () => {
    const parsed = automodRuleInputSchema.parse(valid);
    expect(parsed.enabled).toBe(true);
    expect(parsed.exemptRoleIds).toEqual([]);
    expect(parsed.type === 'keyword' && parsed.config.allow).toEqual([]);
  });

  it('rejects inner asterisks, words without letters and too many', () => {
    const withRule = (keywords: string[]) =>
      automodRuleInputSchema.safeParse({ ...valid, config: { keywords } }).success;
    expect(withRule(['ga*to'])).toBe(false);
    expect(withRule(['***'])).toBe(false);
    expect(withRule(['!!'])).toBe(false);
    expect(withRule([])).toBe(false);
    expect(withRule(['x'.repeat(61)])).toBe(false);
    expect(withRule(Array.from({ length: 1001 }, (_, i) => `p${String(i)}`))).toBe(false);
    expect(withRule(Array.from({ length: 1000 }, (_, i) => `p${String(i)}`))).toBe(true);
  });

  it('actions: one to three, without repeats, and nothing that does not exist', () => {
    const withRule = (actions: unknown[]) =>
      automodRuleInputSchema.safeParse({ ...valid, actions }).success;
    expect(withRule([])).toBe(false);
    expect(withRule([{ type: 'block' }, { type: 'block' }])).toBe(false);
    expect(withRule([{ type: 'alert' }])).toBe(false);
    expect(withRule([{ type: 'alert', channelId: '1' }])).toBe(true);
    expect(withRule([{ type: 'kick' }])).toBe(false);
  });

  it('timeout: from 1 s to 28 days, in whole seconds, and with the other two', () => {
    const withRule = (actions: unknown[]) =>
      automodRuleInputSchema.safeParse({ ...valid, actions }).success;
    expect(withRule([{ type: 'timeout', durationSeconds: 60 }])).toBe(true);
    expect(withRule([{ type: 'timeout', durationSeconds: MAX_TIMEOUT }])).toBe(true);
    expect(withRule([{ type: 'timeout', durationSeconds: MAX_TIMEOUT + 1 }])).toBe(false);
    expect(withRule([{ type: 'timeout', durationSeconds: 0 }])).toBe(false);
    expect(withRule([{ type: 'timeout', durationSeconds: 1.5 }])).toBe(false);
    expect(withRule([{ type: 'timeout' }])).toBe(false);
    expect(withRule([{ type: 'timeout', durationSeconds: 60, extra: 'x' }])).toBe(false);
    expect(
      withRule([
        { type: 'block' },
        { type: 'alert', channelId: '1' },
        { type: 'timeout', durationSeconds: 300 },
      ]),
    ).toBe(true);
    expect(
      withRule([
        { type: 'timeout', durationSeconds: 60 },
        { type: 'timeout', durationSeconds: 300 },
      ]),
    ).toBe(false);
  });

  it('the config has to be its type one, and nothing else', () => {
    expect(
      automodRuleInputSchema.safeParse({ ...valid, type: 'links', config: { keywords: [] } })
        .success,
    ).toBe(false);
    expect(
      automodRuleInputSchema.safeParse({
        ...valid,
        type: 'mention_spam',
        config: { maxMentions: 0 },
      }).success,
    ).toBe(false);
    const links = automodRuleInputSchema.parse({
      ...valid,
      type: 'links',
      config: { allowedDomains: ['https://www.YouTube.com/x'] },
    });
    expect(links.type === 'links' && links.config.allowedDomains).toEqual(['youtube.com']);
    expect(
      automodRuleInputSchema.safeParse({
        ...valid,
        type: 'links',
        config: { allowedDomains: ['no vale'] },
      }).success,
    ).toBe(false);
  });

  it('the PATCH accepts only turning on or off', () => {
    expect(updateAutomodRuleSchema.parse({ enabled: false })).toEqual({ enabled: false });
    expect(updateAutomodRuleSchema.safeParse({ enabled: false, name: 'x' }).success).toBe(false);
  });

  it('reads the database config according to its type', () => {
    expect(parseAutomodConfig('invites', {})).toEqual({});
    expect(parseAutomodConfig('links', {})).toEqual({ allowedDomains: [] });
    expect(parseAutomodConfig('mention_spam', { maxMentions: 'x' })).toBeNull();
  });

  it('reads the block from an API error', () => {
    expect(
      parseAutomodBlock({ automod: { ruleId: '1', ruleName: 'X', ruleType: 'links' } }),
    ).toEqual({ ruleId: '1', ruleName: 'X', ruleType: 'links' });
    expect(parseAutomodBlock({ content: 'x' })).toBeNull();
    expect(parseAutomodBlock(null)).toBeNull();
  });
});

describe('performance', () => {
  it('a thousand words against a 4000-character message, in microseconds', () => {
    const list = Array.from({ length: 1000 }, (_, i) =>
      i % 3 === 0 ? `*raiz${String(i)}*` : `raiz${String(i)}`,
    );
    const automod = compileAutomod(
      [
        makeRule({ type: 'keyword', config: { keywords: list, allow: ['raiz0k'] } }),
        makeRule({ type: 'links', config: { allowedDomains: ['youtube.com'] } }),
        makeRule({ type: 'invites', config: {} }),
        makeRule({ type: 'mention_spam', config: { maxMentions: 5 } }),
      ],
      [WEB],
    );
    const text = 'Hola, ¿qué tal estás? Esto es un mensaje normal y corriente. '.repeat(65);
    for (let i = 0; i < 50; i++) checkWithAutomod(automod, text, HERE);
    const rounds = 500;
    const start = performance.now();
    for (let i = 0; i < rounds; i++) checkWithAutomod(automod, text, HERE);
    const perMessage = (performance.now() - start) / rounds;
    // Generous for CI, whose machines are slower (it gave 2.19 ms with a cap of 2): locally,
    // about 0.1-0.2 ms with 4000 characters and a few µs with 100.
    expect(perMessage).toBeLessThan(5);
  });
});
