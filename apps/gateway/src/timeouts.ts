/**
 * This gateway's timer for the end of the timeouts of whoever is connected here (docs/04,
 * timeouts). The logic is in packages/gateway-core (timeouts.ts).
 */
import { createTimeoutWatcher } from '@klang/gateway-core';

export const timeouts = createTimeoutWatcher();
