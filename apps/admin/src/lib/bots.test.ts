import { describe, expect, it } from 'vitest';

import { accountOf, applicationState, requestLink } from './bots.js';

describe('an application’s state in the panel', () => {
  const at = '2026-11-15T10:00:00.000Z';

  it('is active without a suspension, and deleted before anything else', () => {
    expect(applicationState({ deletedAt: null, suspension: null })).toBe('active');
    expect(
      applicationState({ deletedAt: at, suspension: { at, reason: 'spam', decisionId: '1' } }),
    ).toBe('deleted');
  });

  it('tells the staff’s suspension from leaving the beta', () => {
    expect(
      applicationState({ deletedAt: null, suspension: { at, reason: 'spam', decisionId: '1' } }),
    ).toBe('suspended');
    expect(
      applicationState({
        deletedAt: null,
        suspension: { at, reason: 'beta_removed', decisionId: null },
      }),
    ).toBe('betaRemoved');
    // Its owner's account stopped (U20): neither the staff's nor the beta's.
    expect(
      applicationState({
        deletedAt: null,
        suspension: { at, reason: 'owner_blocked', decisionId: null },
      }),
    ).toBe('ownerBlocked');
    // One suspended before 0.0.25's decisions, without a reason, is still the staff's.
    expect(applicationState({ deletedAt: null, suspension: { at, reason: null } })).toBe(
      'suspended',
    );
  });
});

describe('who the Developers (beta) form adds', () => {
  it('an id as is, a username without its @', () => {
    expect(accountOf('247513050179493888')).toEqual({ userId: '247513050179493888' });
    // The compatible one, what the app's "Copy ID" copies (0.0.32): the API takes both.
    expect(accountOf(' 1323802873036800123 ')).toEqual({ userId: '1323802873036800123' });
    expect(accountOf('  @ana_dev ')).toEqual({ username: 'ana_dev' });
    expect(accountOf('ana')).toEqual({ username: 'ana' });
  });

  it('a short number is a username (they can be digits), and empty is nobody', () => {
    expect(accountOf('1234')).toEqual({ username: '1234' });
    expect(accountOf('')).toBeNull();
    expect(accountOf(' @ ')).toBeNull();
  });
});

describe('a beta request’s link in the queue', () => {
  it('shows the host and the path, and opens the link as it is', () => {
    expect(requestLink('https://github.com/ana/patch-bot/')).toEqual({
      href: 'https://github.com/ana/patch-bot/',
      label: 'github.com/ana/patch-bot',
    });
    expect(requestLink('http://ana.example.com')).toEqual({
      href: 'http://ana.example.com/',
      label: 'ana.example.com',
    });
    expect(requestLink('https://klang.gg/invite/abc?ref=1')?.label).toBe(
      'klang.gg/invite/abc?ref=1',
    );
  });

  it('never renders anything that isn’t http or https, nor what doesn’t parse', () => {
    expect(requestLink(null)).toBeNull();

    expect(requestLink('javascript:alert(1)')).toBeNull();
    expect(requestLink('data:text/html,hi')).toBeNull();
    expect(requestLink('not a link')).toBeNull();
  });
});
