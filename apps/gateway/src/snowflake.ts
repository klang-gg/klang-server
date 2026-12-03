/**
 * This gateway's snowflake generator, leased in Valkey (docs/02, IDs; the logic is in
 * packages/shared/src/leased-snowflake.ts). The same key space as the API: a gateway
 * and an API never share a generator.
 */
import { configureLeasedSnowflake, type SnowflakeLease } from '@klang/shared/server-only';

import { logger } from './logger.js';
import { valkey } from './valkey.js';

/**
 * If the lease is lost (Valkey down for longer than it lasts, or another process holding
 * it), the gateway exits: generating more ids could repeat them. Clients resume on another
 * instance, as in any crash.
 */
export async function leaseSnowflake(): Promise<SnowflakeLease> {
  const lease = await configureLeasedSnowflake({
    valkey: {
      async setIfNotExists(key, value, ms) {
        return (await valkey.set(key, value, 'PX', ms, 'NX')) === 'OK';
      },
      evalScript(script, key, args) {
        return valkey.eval(script, 1, key, ...args);
      },
    },
    owner: 'gateway',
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
