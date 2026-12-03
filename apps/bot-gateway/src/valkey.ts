import { Valkey } from 'iovalkey';

import { env } from './env.js';

/**
 * Two connections, as the people's gateway: a subscribed one accepts no other command, and the
 * bot gateway also writes the resume buffers, the presence and the `IDENTIFY` limits.
 */
export const valkey = new Valkey(env.VALKEY_URL);
export const subscriber = new Valkey(env.VALKEY_URL);

export async function closeValkey(): Promise<void> {
  await Promise.all([valkey.quit(), subscriber.quit()]);
}
