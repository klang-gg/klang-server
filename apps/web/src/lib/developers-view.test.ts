import { CLOUD_INSTANCE, type DeveloperStatus, type InstanceInfo } from '@klang/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { developersView } from './applications.js';
import { botsOnIn, onInstance, useInstance } from './instance.js';

/**
 * Bots off here (Klang 0.0.31: a self install's default, `READY.instance.bots`): Settings ›
 * Developers and the portal say so in one sentence and ask nothing; on, as before.
 */
const SELF: InstanceInfo = {
  edition: 'self',
  billing: false,
  discovery: false,
  email: false,
  termsUrl: null,
  privacyUrl: null,
  limits: {},
};

function statusOf(developer: boolean): DeveloperStatus {
  return {
    developer,
    request: null,
    botsEnabled: true,
    termsVersion: '1',
    acceptedTermsVersion: null,
    termsAcceptedAt: null,
    termsAccepted: true,
    applicationCount: 0,
    applicationLimit: 10,
  };
}

afterEach(() => {
  onInstance(CLOUD_INSTANCE);
});

describe('whether bots exist here (0.0.31)', () => {
  it('Klang Cloud has them; a self install says it, and one that says nothing (before 0.0.31) has them', () => {
    expect(botsOnIn(CLOUD_INSTANCE)).toBe(true);
    expect(botsOnIn({ ...SELF, bots: false })).toBe(false);
    expect(botsOnIn({ ...SELF, bots: true })).toBe(true);
    expect(botsOnIn(SELF)).toBe(true);
    onInstance({ ...SELF, bots: false });
    expect(botsOnIn(useInstance.getState().instance)).toBe(false);
    // A gateway from before 0.0.30 sends no instance: Klang Cloud, with bots.
    onInstance(undefined);
    expect(botsOnIn(useInstance.getState().instance)).toBe(true);
  });

  it('off: one sentence, whatever the account, the beta or the request say', () => {
    for (const status of [
      {},
      { data: statusOf(true) },
      { data: statusOf(false) },
      { error: new Error('x') },
    ]) {
      expect(developersView(false, false, status)).toBe('off');
      expect(developersView(false, true, status)).toBe('off');
    }
  });

  it('on: the portal for a developer, the closed screen for the rest and for guests', () => {
    expect(developersView(true, false, { data: statusOf(true) })).toBe('portal');
    expect(developersView(true, false, { data: statusOf(false) })).toBe('closed');
    expect(developersView(true, true, {})).toBe('closed');
    expect(developersView(true, false, { error: new Error('x') })).toBe('error');
    expect(developersView(true, false, {})).toBe('loading');
  });
});
