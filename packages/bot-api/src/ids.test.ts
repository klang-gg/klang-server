import { COMPAT_ID_OFFSET, toCompatId } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  compatId,
  compatIdOrNull,
  internalId,
  internalIdString,
  parseJsonBody,
  roleIdFromApi,
  roleIdToApi,
  textIdsToCompat,
  textIdsToInternal,
} from './ids.js';
import {
  ANA_ID,
  CHANNEL_ID,
  CONTEXT,
  EMOJI_ID,
  EVERYONE_ID,
  GUILD_ID,
  MOD_ROLE_ID,
} from './testing/fixtures.js';
import { pick, randomBigInt, seeded } from './testing/random.js';

const c = (id: string): string => (BigInt(id) + COMPAT_ID_OFFSET).toString();

describe('ids in payloads', () => {
  it('an internal id goes out compatible, from a string or a bigint', () => {
    expect(compatId(ANA_ID)).toBe(c(ANA_ID));
    expect(compatId(BigInt(ANA_ID))).toBe(c(ANA_ID));
    expect(compatIdOrNull(ANA_ID)).toBe(c(ANA_ID));
    expect(compatIdOrNull(null)).toBeNull();
    expect(compatIdOrNull(undefined)).toBeNull();
  });

  it('what comes in can be compatible or internal, as text, number or bigint', () => {
    expect(internalId(c(ANA_ID))).toBe(BigInt(ANA_ID));
    expect(internalId(ANA_ID)).toBe(BigInt(ANA_ID));
    expect(internalId(BigInt(c(ANA_ID)))).toBe(BigInt(ANA_ID));
    expect(internalId(12345)).toBe(12345n);
    expect(internalIdString(c(ANA_ID))).toBe(ANA_ID);
  });

  it('what isn’t an id is null (the route answers 404 or 400)', () => {
    for (const raw of ['', 'abc', '-1', '1.5', '123456789012345678901', ' 1', '1e5']) {
      expect(internalId(raw)).toBeNull();
    }
    expect(internalId('99999999999999999999')).toBeNull(); // past a bigint
    expect(internalId(-1)).toBeNull();
    expect(internalId(1.5)).toBeNull();
    expect(internalId(2 ** 60)).toBeNull(); // a number that already lost its digits
    expect(internalId(-1n)).toBeNull();
    expect(internalIdString('x')).toBeNull();
  });

  it('@everyone goes out as the guild and comes back as its role', () => {
    expect(roleIdToApi(CONTEXT, EVERYONE_ID)).toBe(c(GUILD_ID));
    expect(roleIdToApi(CONTEXT, MOD_ROLE_ID)).toBe(c(MOD_ROLE_ID));
    expect(roleIdFromApi(CONTEXT, c(GUILD_ID))).toBe(EVERYONE_ID);
    expect(roleIdFromApi(CONTEXT, GUILD_ID)).toBe(EVERYONE_ID);
    expect(roleIdFromApi(CONTEXT, c(MOD_ROLE_ID))).toBe(MOD_ROLE_ID);
    expect(roleIdFromApi(CONTEXT, 'nope')).toBeNull();
  });
});

describe('ids inside text', () => {
  it('translates every kind of mention, both ways', () => {
    const internal = `hi <@${ANA_ID}>, <@&${MOD_ROLE_ID}> in <#${CHANNEL_ID}> <:klangy:${EMOJI_ID}> <a:klangy:${EMOJI_ID}>`;
    const compat = `hi <@${c(ANA_ID)}>, <@&${c(MOD_ROLE_ID)}> in <#${c(CHANNEL_ID)}> <:klangy:${c(EMOJI_ID)}> <a:klangy:${c(EMOJI_ID)}>`;
    expect(textIdsToCompat(internal)).toBe(compat);
    expect(textIdsToInternal(compat)).toBe(internal);
  });

  it('the nickname form comes in as the plain one', () => {
    expect(textIdsToInternal(`<@!${c(ANA_ID)}>`)).toBe(`<@${ANA_ID}>`);
    expect(textIdsToInternal(`<@!${ANA_ID}>`)).toBe(`<@${ANA_ID}>`);
  });

  it('accepts internal ids coming in (an old link) and leaves them internal', () => {
    expect(textIdsToInternal(`<@${ANA_ID}>`)).toBe(`<@${ANA_ID}>`);
  });

  it('leaves what is inside code alone, in both directions', () => {
    const text = `\`<@${ANA_ID}>\` and \`\`\`\n<#${CHANNEL_ID}>\n\`\`\` but <@${ANA_ID}>`;
    expect(textIdsToCompat(text)).toBe(
      `\`<@${ANA_ID}>\` and \`\`\`\n<#${CHANNEL_ID}>\n\`\`\` but <@${c(ANA_ID)}>`,
    );
    expect(textIdsToInternal(textIdsToCompat(text))).toBe(text);
  });

  it('leaves what isn’t a mention or doesn’t fit as written', () => {
    for (const text of [
      'no mentions',
      '<@abc> <#> <:x:1> <@&>',
      '</command:123>',
      `<@${'9'.repeat(20)}>`,
      'a < b',
    ]) {
      expect(textIdsToCompat(text)).toBe(text);
      expect(textIdsToInternal(text)).toBe(text);
    }
  });

  it('going out is idempotent: a compatible id already in the text stays', () => {
    const once = textIdsToCompat(`<@${ANA_ID}>`);
    expect(textIdsToCompat(once)).toBe(once);
  });

  it('property: every id that comes in goes out the same (1000 random texts)', () => {
    const random = seeded(25);
    const forms = ['<@', '<@&', '<#', '<:emoji_x:', '<a:emoji_x:'];
    const fillers = [' ', 'hey ', '`code <@1>` ', '\n', '```\n<#2>\n``` ', 'ñ😀 ', '<<', '>'];
    for (let round = 0; round < 1000; round++) {
      let compatText = '';
      let internalText = '';
      for (let part = 0; part < 6; part++) {
        const filler = pick(random, fillers);
        // Ids anywhere in the 10 internal years, compatible on the bots' side.
        const internal = randomBigInt(random, COMPAT_ID_OFFSET);
        const form = pick(random, forms);
        compatText += `${filler}${form}${toCompatId(internal).toString()}>`;
        internalText += `${filler}${form}${internal.toString()}>`;
      }
      expect(textIdsToInternal(compatText)).toBe(internalText);
      expect(textIdsToCompat(internalText)).toBe(compatText);
      expect(textIdsToCompat(textIdsToInternal(compatText))).toBe(compatText);
      expect(textIdsToInternal(textIdsToCompat(internalText))).toBe(internalText);
    }
  });
});

describe('parseJsonBody', () => {
  it('keeps a 19-digit id sent as a number exactly', () => {
    const id = c(ANA_ID);
    expect(parseJsonBody(`{"message_reference":{"message_id":${id}},"n":5,"f":1.5}`)).toEqual({
      message_reference: { message_id: id },
      n: 5,
      f: 1.5,
    });
  });

  it('leaves a huge float as a number and fails like JSON.parse on bad JSON', () => {
    expect(parseJsonBody('{"x":1e300}')).toEqual({ x: 1e300 });
    expect(parseJsonBody('[-12345678901234567890]')).toEqual(['-12345678901234567890']);
    expect(() => parseJsonBody('{oops')).toThrow(SyntaxError);
  });
});
