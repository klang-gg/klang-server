import { sql, type SQL } from '@klang/db';
import { describe, expect, it } from 'vitest';

import { db } from './db.js';
import { isStaleSearchConfig } from './search.js';

/**
 * The search's text configuration is cached by its OID (search.ts, `searchConfig`). If it's
 * dropped and created again (a restore), the cached OID no longer exists: the search forgets it
 * and looks it up again, once. Here, the errors Postgres really gives, through the driver.
 */
async function errorOf(query: SQL): Promise<unknown> {
  try {
    await db.execute(query);
  } catch (error) {
    return error;
  }
  throw new Error('The query did not fail.');
}

describe('a stale search configuration', () => {
  it('an OID Postgres no longer knows (what a cached one gets) is recognized', async () => {
    // Raw SQL on purpose: the error of a `regconfig` literal that points at nothing.
    const error = await errorOf(sql`select to_tsvector('999999'::regconfig, 'hello')`);
    expect(isStaleSearchConfig(error)).toBe(true);
  });

  it('and a name it no longer knows, too', async () => {
    const error = await errorOf(sql`select to_tsvector('klang_nothing'::regconfig, 'hello')`);
    expect(isStaleSearchConfig(error)).toBe(true);
  });

  it('other errors are not retried', async () => {
    const error = await errorOf(sql`select 1 / 0`);
    expect(isStaleSearchConfig(error)).toBe(false);
    expect(isStaleSearchConfig(new Error('cache lookup failed for relation 1'))).toBe(false);
  });
});
