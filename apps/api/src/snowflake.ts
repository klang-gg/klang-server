/**
 * This process's snowflake generator, leased in Valkey (docs/02, IDs; the logic is in
 * packages/shared/src/leased-snowflake.ts). The API calls it on startup and so do the
 * CLIs that create rows, before generating anything.
 */
import {
  configureLeasedSnowflake,
  type SnowflakeLease,
  type LeaseValkey,
} from '@klang/shared/server-only';
import type { Valkey } from 'iovalkey';

import { logger } from './logger.js';
import { valkey } from './valkey.js';

/** What the lease needs from iovalkey. The gateway uses it too (and the tests). */
export function leaseValkey(client: Valkey): LeaseValkey {
  return {
    async setIfNotExists(key, value, ms) {
      return (await client.set(key, value, 'PX', ms, 'NX')) === 'OK';
    },
    evalScript(script, key, args) {
      return client.eval(script, 1, key, ...args);
    },
  };
}

/**
 * Leases a generator and configures `generate()`. If the lease is lost (Valkey down for
 * longer than it lasts, or another process holding it), the process exits: generating
 * more ids could repeat them, and the hosting platform starts it again.
 */
export async function leaseSnowflake(owner: string): Promise<SnowflakeLease> {
  const lease = await configureLeasedSnowflake({
    valkey: leaseValkey(valkey),
    owner,
    onLost: (reason) => {
      logger.fatal({ reason }, 'snowflake generator lost: the process exits');
      process.exit(1);
    },
  });
  logger.info(
    {
      generator: lease.generator,
      workerId: lease.workerId,
      processId: lease.processId,
    },
    'snowflake generator leased',
  );
  return lease;
}
