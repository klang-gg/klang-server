import { gatewayEnvSchema, instanceInfoOf, loadEnv } from '@klang/shared/env';

export const env = loadEnv(gatewayEnvSchema);

/**
 * What the web is told about this instance in every `READY` (Klang 0.0.30, docs/03 and docs/14):
 * computed once, from the variables, so the `READY` gains a constant and no query.
 */
export const instance = instanceInfoOf(env);
