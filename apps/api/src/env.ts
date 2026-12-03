import { applySelfEntitlements } from '@klang/shared';
import { apiEnvSchema, loadEnv, selfLimitsFromEnv } from '@klang/shared/env';

export const env = loadEnv(apiEnvSchema);

// The plans of this edition (docs/14), before anything checks one: in a self install everyone
// has Pro's and the best tier's, with what the operator lowered; in Klang Cloud, the plans sold.
// Here, where every module that reads the environment comes through, so no path misses it.
applySelfEntitlements(env.KLANG_EDITION === 'self' ? selfLimitsFromEnv(env) : null);
