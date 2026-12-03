/**
 * This gateway's permissions cache, in its memory and invalidated through `perms:invalidate`
 * (docs/04, cache). The logic is in packages/gateway-core (permissions.ts), shared with the
 * bots' gateway.
 */
import { createPermissionCache } from '@klang/gateway-core';

import { db } from './db.js';
import { logger } from './logger.js';

export const permissions = createPermissionCache({ db, logger });
