import { describe, expect, it } from 'vitest';

import {
  DISCOVERY_MAX_TAGS,
  discoveryTagSchema,
  discoveryListQuery,
  updateDiscoverySchema,
} from './discovery.js';

const base = {
  enabled: true,
  description: 'Un sitio para hablar de sintetizadores.',
  category: 'music',
  tags: [],
} as const;

describe('Discovery: what is stored', () => {
  it('turning it on requires a description and a category', () => {
    expect(updateDiscoverySchema.safeParse(base).success).toBe(true);
    expect(updateDiscoverySchema.safeParse({ ...base, description: null }).success).toBe(false);
    expect(updateDiscoverySchema.safeParse({ ...base, category: null }).success).toBe(false);
    // Turned off it can be saved half done.
    expect(
      updateDiscoverySchema.safeParse({ ...base, enabled: false, description: null }).success,
    ).toBe(true);
  });

  it('the category comes from the closed list', () => {
    expect(updateDiscoverySchema.safeParse({ ...base, category: 'casino' }).success).toBe(false);
  });

  it('the description loses invisible characters and has its length', () => {
    const zeroWidth = String.fromCodePoint(0x200b);
    const control = String.fromCodePoint(0x07);
    const cleaned = updateDiscoverySchema.parse({
      ...base,
      description: `  Hola${zeroWidth}${control} mundo de los synths \n\n\n\nfin `,
    });
    expect(cleaned.description).toBe('Hola mundo de los synths \n\nfin');
    expect(updateDiscoverySchema.safeParse({ ...base, description: 'corta' }).success).toBe(false);
    expect(updateDiscoverySchema.safeParse({ ...base, description: 'a'.repeat(301) }).success).toBe(
      false,
    );
  });

  it('tags are normalised, without repeats and few', () => {
    expect(discoveryTagSchema.parse('#Synth Wave')).toBe('synth-wave');
    expect(discoveryTagSchema.parse('アニメ')).toBe('アニメ');
    expect(discoveryTagSchema.safeParse('a').success).toBe(false);
    expect(discoveryTagSchema.safeParse('<script>').success).toBe(false);
    expect(discoveryTagSchema.safeParse('https://x.com').success).toBe(false);

    const deduped = updateDiscoverySchema.parse({ ...base, tags: ['synth', 'Synth', 'cv'] });
    expect(deduped.tags).toEqual(['synth', 'cv']);

    const tooMany = Array.from({ length: DISCOVERY_MAX_TAGS + 1 }, (_, i) => `e${String(i)}`);
    expect(updateDiscoverySchema.safeParse({ ...base, tags: tooMany }).success).toBe(false);
  });

  it('does not accept extra fields', () => {
    expect(updateDiscoverySchema.safeParse({ ...base, featured: true }).success).toBe(false);
  });
});

describe('Discovery: the list query', () => {
  it('by default, most members and no filters', () => {
    expect(discoveryListQuery.parse({})).toEqual({ sort: 'members' });
  });

  it('the search goes in lower case and empty does not count', () => {
    expect(discoveryListQuery.parse({ q: '  Synth ' }).q).toBe('synth');
    expect(discoveryListQuery.parse({ q: '   ' }).q).toBeUndefined();
  });

  it('the cursor has its shape', () => {
    expect(discoveryListQuery.safeParse({ cursor: '12.345' }).success).toBe(true);
    expect(discoveryListQuery.safeParse({ cursor: '12' }).success).toBe(false);
    expect(discoveryListQuery.safeParse({ cursor: "1.2' OR 1=1" }).success).toBe(false);
  });
});
