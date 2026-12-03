import { describe, expect, it } from 'vitest';

import {
  CUSTOM_INVITE_MAX_LENGTH,
  invalidCustomInviteReason,
  normalizeCustomInvite,
  setCustomInviteSchema,
  canBeCustomInvite,
} from './custom-invite.js';
import { isInviteCode, desktopInviteLink, desktopLinkRoute } from './desktop-links.js';
import { findInviteCodes } from './invites.js';
import { INVITE_ALPHABET, INVITE_LENGTH } from './server.js';

describe('invalidCustomInviteReason', () => {
  it('accepts lower case, digits and single hyphens from 3 to 32', () => {
    for (const code of ['dbd-es', 'abc', 'los-de-siempre-2026', 'a1b', 'x'.repeat(32)]) {
      expect(invalidCustomInviteReason(code)).toBeNull();
    }
  });

  it('says length below 3 and above 32', () => {
    expect(invalidCustomInviteReason('ab')).toBe('length');
    expect(invalidCustomInviteReason('')).toBe('length');
    expect(invalidCustomInviteReason('x'.repeat(CUSTOM_INVITE_MAX_LENGTH + 1))).toBe('length');
  });

  it('says characters with upper case, spaces, accents or symbols', () => {
    for (const code of ['DBD-es', 'dbd es', 'españa', 'dbd_es', 'dbd.es', 'dbd/es']) {
      expect(invalidCustomInviteReason(code)).toBe('characters');
    }
  });

  it('says hyphens with one at the start, at the end or two in a row', () => {
    for (const code of ['-dbd', 'dbd-', 'dbd--es', '---']) {
      expect(invalidCustomInviteReason(code)).toBe('hyphens');
    }
  });

  it('does not allow taking reserved words or anything with "klang"', () => {
    for (const code of [
      'klang',
      'discord',
      'admin',
      'support',
      'soporte',
      'official',
      'oficial',
      'staff',
      'overture',
      'api',
      'app',
      'www',
      'pt-br',
      'invite',
      'settings',
      'servidores',
      'klang-oficial',
      'soporte-klang',
      'myklangserver',
    ]) {
      expect(invalidCustomInviteReason(code), code).toBe('reserved');
    }
    // What only looks similar is not reserved: the list is of exact words.
    expect(invalidCustomInviteReason('fans-de-discord')).toBeNull();
    expect(invalidCustomInviteReason('adminis')).toBeNull();
  });

  it('does not allow taking something shaped like a generated code', () => {
    // Eight from the `generateInviteCode` alphabet.
    expect(invalidCustomInviteReason('ab3k9xyz')).toBe('looksGenerated');
    expect(invalidCustomInviteReason(INVITE_ALPHABET.slice(0, INVITE_LENGTH))).toBe(
      'looksGenerated',
    );
    // With a letter the alphabet lacks (l, o, i, 0, 1), or another length, no longer.
    expect(invalidCustomInviteReason('klangers')).toBe('reserved');
    expect(invalidCustomInviteReason('gamersol')).toBeNull();
    expect(invalidCustomInviteReason('ab3k9xy')).toBeNull();
    expect(invalidCustomInviteReason('ab3k9xyza')).toBeNull();
    expect(invalidCustomInviteReason('ab3k-xyz')).toBeNull();
  });
});

describe('normalising and the API schema', () => {
  it('is stored in lower case and without surrounding spaces', () => {
    expect(normalizeCustomInvite('  DBD-Es ')).toBe('dbd-es');
    expect(setCustomInviteSchema.parse({ code: ' DBD-Es ' })).toEqual({ code: 'dbd-es' });
  });

  it('rejects the bad shape and what is not the expected body', () => {
    expect(setCustomInviteSchema.safeParse({ code: 'a' }).success).toBe(false);
    expect(setCustomInviteSchema.safeParse({ code: 'dbd--es' }).success).toBe(false);
    expect(setCustomInviteSchema.safeParse({ code: 'dbd es' }).success).toBe(false);
    expect(setCustomInviteSchema.safeParse({ code: 'dbd-es', otro: 1 }).success).toBe(false);
    expect(setCustomInviteSchema.safeParse({}).success).toBe(false);
  });

  it('reserved ones pass the schema: the API says so with its own code', () => {
    expect(setCustomInviteSchema.safeParse({ code: 'klang' }).success).toBe(true);
  });

  it('puedeSerEnlacePersonalizado checks a URL code case-insensitively', () => {
    expect(canBeCustomInvite('DBD-ES')).toBe(true);
    expect(canBeCustomInvite('ab3k9xyz')).toBe(false);
    expect(canBeCustomInvite('a--b')).toBe(false);
  });

  it('a reserved one is looked up: nobody takes it, but the staff can give it to a server', () => {
    expect(invalidCustomInviteReason('klang')).toBe('reserved');
    expect(canBeCustomInvite('klang')).toBe(true);
    expect(canBeCustomInvite('Klang')).toBe(true);
  });
});

describe('the custom invite through the paths of an invite', () => {
  const longest = 'los-de-siempre-del-barrio-2026xx';

  it('fits in the API, desktop and Worker code', () => {
    expect(longest).toHaveLength(32);
    expect(isInviteCode(longest)).toBe(true);
    expect(isInviteCode(`${longest}x`)).toBe(false);
    expect(desktopLinkRoute(desktopInviteLink(longest))).toBe(`/invite/${longest}`);
  });

  it('is recognised in a message as a card', () => {
    expect(findInviteCodes(`entrad: https://klang.app/invite/${longest}.`, 'klang.app')).toEqual([
      longest,
    ]);
    expect(findInviteCodes('https://klang.app/invite/dbd-es', 'klang.app')).toEqual(['dbd-es']);
  });
});
