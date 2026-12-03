import { describe, expect, it } from 'vitest';

import { fromLegacyKeys, type LegacyKeyMap } from './legacy-keys.js';

const MAP: LegacyKeyMap = {
  phase: 'fase',
  dates: 'fechas',
  presale: 'preventa',
  name: 'nombre',
  user: ['persona', 'usuario'],
};

describe('fromLegacyKeys', () => {
  it('takes the Spanish name when the English one is missing (an old writer)', () => {
    expect(fromLegacyKeys({ fase: 'antes', fechas: { preventa: 'x' }, otra: 1 }, MAP)).toEqual({
      phase: 'antes',
      dates: { presale: 'x' },
      otra: 1,
    });
  });

  it('leaves the English names as they are (a new writer)', () => {
    const value = { phase: 'antes', dates: { presale: 'x' } };
    expect(fromLegacyKeys(value, MAP)).toEqual(value);
  });

  it('with both, keeps the English one and drops the Spanish one', () => {
    expect(fromLegacyKeys({ fase: 'antes', phase: 'antes' }, MAP)).toEqual({ phase: 'antes' });
  });

  it('with both and different, the English one wins whatever the order', () => {
    expect(fromLegacyKeys({ fase: 'vieja', phase: 'nueva' }, MAP)).toEqual({ phase: 'nueva' });
    expect(fromLegacyKeys({ phase: 'nueva', fase: 'vieja' }, MAP)).toEqual({ phase: 'nueva' });
  });

  it('with two old names for the same English one, the first that comes', () => {
    expect(fromLegacyKeys({ persona: 'a', usuario: 'b' }, MAP)).toEqual({ user: 'a' });
  });

  it('inside arrays and nested objects', () => {
    expect(fromLegacyKeys([{ nombre: 'a' }, { list: [{ nombre: 'b' }] }], MAP)).toEqual([
      { name: 'a' },
      { list: [{ name: 'b' }] },
    ]);
  });

  it('also an object whose prototype has no prototype (a parsed query string)', () => {
    const query = Object.create(Object.create(null) as object) as Record<string, string>;
    query['filtro'] = 'x';
    expect(fromLegacyKeys(query, { filter: 'filtro' })).toEqual({ filter: 'x' });
  });

  it("keeps a `__proto__` from JSON as data and doesn't change the prototype", () => {
    const parsed = JSON.parse('{"__proto__": {"x": 1}, "nombre": "a"}') as unknown;
    const out = fromLegacyKeys<Record<string, unknown>>(parsed, MAP);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out['name']).toBe('a');
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
  });

  it("leaves what isn't a plain object as it is", () => {
    const date = new Date(0);
    expect(fromLegacyKeys<{ at: Date }>({ at: date }, MAP).at).toBe(date);
    expect(fromLegacyKeys(null, MAP)).toBeNull();
    expect(fromLegacyKeys('fase', MAP)).toBe('fase');
  });
});

describe('a value nested thousands of levels', () => {
  // A body of a few KB that would blow the stack: it has to come out as it is, not as a 500.
  const deep = (levels: number): unknown => {
    let value: unknown = { fase: 'antes' };
    for (let i = 0; i < levels; i++) value = { phase: value };
    return value;
  };

  it("doesn't throw", () => {
    expect(() => fromLegacyKeys(deep(10_000), MAP)).not.toThrow();
  });

  it('still maps the levels near the top', () => {
    expect(fromLegacyKeys({ fase: { fase: 1 } }, MAP)).toEqual({ phase: { phase: 1 } });
  });
});
