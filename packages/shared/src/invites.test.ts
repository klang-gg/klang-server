import { describe, expect, it } from 'vitest';

import { desktopInviteLink, desktopLinkRoute } from './desktop-links.js';
import {
  MAX_INVITE_CARDS,
  inviteLink,
  sendInviteSchema,
  isOnlyAnInvite,
  findInviteCodes,
} from './invites.js';

const HOST = 'klang.app';

describe('findInviteCodes', () => {
  it('finds the codes of our web links', () => {
    expect(findInviteCodes('entra https://klang.app/invite/ab3k9xyz ya', HOST)).toEqual([
      'ab3k9xyz',
    ]);
    expect(findInviteCodes('http://klang.app/invite/ab3k9xyz', HOST)).toEqual(['ab3k9xyz']);
  });

  it('does not repeat a code and respects the card cap', () => {
    const text = [
      'https://klang.app/invite/aaaa2222',
      'https://klang.app/invite/aaaa2222',
      'https://klang.app/invite/bbbb3333',
      'https://klang.app/invite/cccc4444',
      'https://klang.app/invite/dddd5555',
    ].join(' ');
    const codes = findInviteCodes(text, HOST);
    expect(codes).toEqual(['aaaa2222', 'bbbb3333', 'cccc4444']);
    expect(codes).toHaveLength(MAX_INVITE_CARDS);
  });

  it('ignores other domains, other routes and what follows the code', () => {
    expect(findInviteCodes('https://otro.com/invite/ab3k9xyz', HOST)).toEqual([]);
    expect(findInviteCodes('https://klang.app.otro.com/invite/ab3k9xyz', HOST)).toEqual([]);
    expect(findInviteCodes('https://klang.app/invite/ab3k9xyz/mas', HOST)).toEqual([]);
    expect(findInviteCodes('https://klang.app/otra/ab3k9xyz', HOST)).toEqual([]);
    expect(findInviteCodes('klang.app/invite/ab3k9xyz', HOST)).toEqual([]);
  });

  it('also recognises the old form, `/invitacion/`, which is still around', () => {
    expect(findInviteCodes('https://klang.app/invitacion/ab3k9xyz', HOST)).toEqual(['ab3k9xyz']);
    expect(
      findInviteCodes(
        'https://klang.app/invitacion/aaaa2222 https://klang.app/invite/aaaa2222',
        HOST,
      ),
    ).toEqual(['aaaa2222']);
    expect(findInviteCodes('https://otro.com/invitacion/ab3k9xyz', HOST)).toEqual([]);
    expect(findInviteCodes('https://klang.app/invitacion/ab3k9xyz/mas', HOST)).toEqual([]);
  });

  it('accepts closing punctuation after the link', () => {
    expect(findInviteCodes('(https://klang.app/invite/ab3k9xyz).', HOST)).toEqual(['ab3k9xyz']);
  });

  it('works with a port in the host', () => {
    expect(findInviteCodes('http://localhost:5173/invite/ab3k9xyz', 'localhost:5173')).toEqual([
      'ab3k9xyz',
    ]);
  });
});

describe('isOnlyAnInvite', () => {
  it('only the link, with spaces around', () => {
    expect(isOnlyAnInvite('  https://klang.app/invite/ab3k9xyz \n', HOST)).toBe(true);
  });

  it('also with the old form', () => {
    expect(isOnlyAnInvite('https://klang.app/invitacion/ab3k9xyz', HOST)).toBe(true);
  });

  it('with more text, no', () => {
    expect(isOnlyAnInvite('mira https://klang.app/invite/ab3k9xyz', HOST)).toBe(false);
    expect(isOnlyAnInvite('https://klang.app/invite/ab3k9xyz.', HOST)).toBe(false);
    expect(isOnlyAnInvite('https://otro.com/invite/ab3k9xyz', HOST)).toBe(false);
  });
});

describe('inviteLink', () => {
  it('does not duplicate the origin slash', () => {
    expect(inviteLink('https://klang.app/', 'ab3k9xyz')).toBe('https://klang.app/invite/ab3k9xyz');
  });
});

describe('sendInviteSchema', () => {
  it('to a person or to a conversation, never both', () => {
    expect(sendInviteSchema.safeParse({ userId: '123' }).success).toBe(true);
    expect(sendInviteSchema.safeParse({ channelId: '123' }).success).toBe(true);
    expect(sendInviteSchema.safeParse({ userId: '1', channelId: '2' }).success).toBe(false);
    expect(sendInviteSchema.safeParse({}).success).toBe(false);
  });
});

describe('desktopLinkRoute', () => {
  it('takes a klang://invite/<code> to its web route', () => {
    expect(desktopLinkRoute('klang://invite/ab3k9xyz')).toBe('/invite/ab3k9xyz');
    expect(desktopLinkRoute('klang://invite/ab3k9xyz/')).toBe('/invite/ab3k9xyz');
    expect(desktopLinkRoute('KLANG://INVITE/Ab3K9xyz')).toBe('/invite/Ab3K9xyz');
    expect(desktopLinkRoute(desktopInviteLink('ab3k9xyz'))).toBe('/invite/ab3k9xyz');
  });

  it('opens nothing that is not an invite with a valid code', () => {
    for (const link of [
      undefined,
      null,
      42,
      '',
      'klang://',
      'klang://invite/',
      'klang://invite',
      'klang://settings',
      'klang://invite/ab3k9xyz/../../settings',
      'klang://invite/ab3k9xyz?redirect=https://mal.example',
      'klang://invite/ab3k9xyz#x',
      'klang://invite/ab%2F3k',
      'klang://invite/ab3k9xyz/otra',
      'klang://user:pass@invite/ab3k9xyz',
      'klang://invite:80/ab3k9xyz',
      'klang:invite/ab3k9xyz',
      'klang:///invite/ab3k9xyz',
      'https://app.klang.gg/invite/ab3k9xyz',
      'javascript://invite/ab3k9xyz',
      'klang://invite/ab3k9xyz\nklang://invite/otro',
      'klang://invite/ab3k9xyz\n',
      // 33: one more than the longest custom invite.
      `klang://invite/${'a'.repeat(33)}`,
      `klang://invite/${'a'.repeat(80)}`,
      ' klang://invite/ab3k9xyz',
    ]) {
      expect(desktopLinkRoute(link)).toBeNull();
    }
  });
});
