import { describe, expect, it } from 'vitest';

import { hiddenSections } from './sections.js';

const hidden = (instance: Parameters<typeof hiddenSections>[0]) => [...hiddenSections(instance)];

describe("the panel's sections an instance doesn't have", () => {
  it('in Klang Cloud, or from an API that doesn’t say, none', () => {
    expect(hidden({ billing: true, bots: true })).toEqual([]);
    expect(hidden(undefined)).toEqual([]);
    // An API from before 0.0.31 doesn't send `bots`: they were always on.
    expect(hidden({ billing: true })).toEqual([]);
  });

  it('without billing, the business, subscriptions and Overture Pass ones', () => {
    expect(hidden({ billing: false, bots: true })).toEqual([
      '/business',
      '/subscriptions',
      '/overture',
    ]);
  });

  it('without bots, Developers (beta), also with billing (0.0.32)', () => {
    expect(hidden({ billing: true, bots: false })).toEqual(['/developers']);
    expect(hidden({ billing: false, bots: false })).toEqual([
      '/business',
      '/subscriptions',
      '/overture',
      '/developers',
    ]);
  });
});
