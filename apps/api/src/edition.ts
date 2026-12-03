/**
 * The edition (Klang 0.0.30, docs/14): what's switched off in a self-hosted install. The plans
 * are applied in env.ts (`applySelfEntitlements`); here, the rest, derived once from the
 * variables, so the code asks a name and not the environment.
 */
import { discoveryEnabled, instanceInfoOf } from '@klang/shared/env';

import { env } from './env.js';

export const selfHosted = env.KLANG_EDITION === 'self';

/**
 * Whether plans are sold here: Klang Cloud. Without it, the billing and Overture Pass routes
 * aren't registered (404), and nothing calls Stripe.
 */
export const sellsPlans = !selfHosted;

/** Discovery: always in Cloud; in a self install, with `DISCOVERY_ENABLED=true`. */
export const discoveryOn = discoveryEnabled(env);

/**
 * The bots' beta list (`bot_developers`) decides who creates applications: always in Cloud; in
 * a self install only with `BOTS_BETA=true`, and otherwise any registered account can.
 */
export const botsBetaOn = !selfHosted || env.BOTS_BETA === true;

/**
 * Klang Cloud's developer terms (`/legal/developers`) only exist in Cloud: a self install
 * doesn't make anyone accept them before creating an application.
 */
export const developerTermsRequired = !selfHosted;

/** What the web is told about this instance before signing in (`GET /api/v1/beta`). */
export const instance = instanceInfoOf(env);
