import { Valkey } from 'iovalkey';

import { env } from './env.js';

/**
 * Valkey is cache and transport, never the source of truth: if it gets wiped, the app
 * keeps working (docs/01-arquitectura.md).
 */
export const valkey = new Valkey(env.VALKEY_URL, { lazyConnect: false });
