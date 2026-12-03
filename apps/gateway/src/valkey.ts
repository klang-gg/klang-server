import { Valkey } from 'iovalkey';

import { env } from './env.js';

/**
 * Two connections, not one.
 *
 * A subscribed connection doesn't accept other commands: while in subscribe mode it can
 * only subscribe and unsubscribe. Since the gateway also needs to write the session
 * buffers and read presence, it needs both.
 */
export const valkey = new Valkey(env.VALKEY_URL);
export const subscriber = new Valkey(env.VALKEY_URL);

export async function closeValkey(): Promise<void> {
  await Promise.all([valkey.quit(), subscriber.quit()]);
}
