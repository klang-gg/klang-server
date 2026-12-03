import {
  CLOUD_INSTANCE,
  FREE_ENTITLEMENTS,
  getEntitlements,
  type InstanceInfo,
} from '@klang/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { legalLinkOf, onInstance, sellsPlans, useInstance } from './instance.js';
import { searchSettings, visibleSettingsSections } from './settings-index.js';

const SELF: InstanceInfo = {
  edition: 'self',
  billing: false,
  discovery: false,
  email: false,
  termsUrl: 'https://example.org/terms',
  privacyUrl: null,
  limits: { maxUploadBytes: 10 * 1024 * 1024 },
};

afterEach(() => {
  onInstance(CLOUD_INSTANCE);
});

describe('the instance (Klang 0.0.30, docs/14)', () => {
  it('starts as Klang Cloud in a Cloud build, and a missing field (an older gateway) is Cloud', () => {
    expect(useInstance.getState().instance).toEqual(CLOUD_INSTANCE);
    onInstance(SELF);
    onInstance(undefined);
    expect(useInstance.getState().instance).toEqual(CLOUD_INSTANCE);
    expect(sellsPlans()).toBe(true);
  });

  it('a self install paints with its own plans: everyone’s, with what it lowered', () => {
    onInstance(SELF);
    expect(sellsPlans()).toBe(false);
    const mine = getEntitlements(null, 'free');
    expect(mine.maxUploadBytes).toBe(10 * 1024 * 1024);
    expect(mine.animatedProfile).toBe(true);
    expect(mine.profileBadge).toBe(false);
    // Back on Cloud, Cloud's plans.
    onInstance(CLOUD_INSTANCE);
    expect(getEntitlements()).toEqual(FREE_ENTITLEMENTS);
  });

  it('links to Cloud’s legal pages in Cloud, and to the operator’s (or nothing) in a self install', () => {
    expect(legalLinkOf(CLOUD_INSTANCE, 'terms')).toEqual({ kind: 'cloud', to: '/legal/terms' });
    expect(legalLinkOf(CLOUD_INSTANCE, 'privacy')).toEqual({ kind: 'cloud', to: '/legal/privacy' });
    expect(legalLinkOf(SELF, 'terms')).toEqual({
      kind: 'external',
      href: 'https://example.org/terms',
    });
    expect(legalLinkOf(SELF, 'privacy')).toBeNull();
  });
});

describe('Settings without billing', () => {
  const texts = (key: string) => (key === 'sections.subscription' ? 'Subscription' : key);

  it('has no Subscription section, and the search doesn’t find it', () => {
    expect(visibleSettingsSections(false)).toContain('subscription');
    expect(visibleSettingsSections(false, false)).not.toContain('subscription');
    expect(visibleSettingsSections(true, false)).toContain('developers');
    expect(searchSettings('subscription', { desktop: false, texts })[0]?.section).toBe(
      'subscription',
    );
    expect(searchSettings('subscription', { desktop: false, billing: false, texts })).toEqual([]);
  });
});
