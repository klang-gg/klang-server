/**
 * The edition (Klang 0.0.30, docs/14): Klang Cloud (`cloud`) or a self-hosted install (`self`).
 * Both run the same code; the edition is what switches off what only exists in Cloud (billing,
 * the Overture Pass, Cloud's legal pages) and what's optional in a self install (Discovery, the
 * bots' beta, email).
 *
 * The server processes read it from `KLANG_EDITION` (env.ts, required in production). The web
 * learns it, with the rest of what it needs to know about the instance, from the `READY`
 * (`instance`, docs/03) once signed in, and from `GET /api/v1/beta` before (the sign-in and
 * sign-up screens, which already ask it): no new request at startup.
 */
import { z } from 'zod';

import { SCREEN_SHARE_QUALITIES, type QualityId } from './entitlements.js';

export const EDITIONS = ['cloud', 'self'] as const;
export const editionSchema = z.enum(EDITIONS);
export type Edition = z.infer<typeof editionSchema>;

const videoQualitySchema = z.object({
  width: z.int().min(1),
  height: z.int().min(1),
  fps: z.int().min(1),
});

/** What the operator of a self install lowered (entitlements.ts, `SelfLimits`). */
export const selfLimitsSchema = z.object({
  maxUploadBytes: z.int().min(1).optional(),
  maxStorageBytes: z.int().min(1).optional(),
  maxScreenShareQuality: videoQualitySchema.optional(),
  maxCameraQuality: videoQualitySchema.optional(),
  maxVoiceBitrate: z.int().min(1).optional(),
  maxSimultaneousStreams: z.int().min(1).optional(),
});

/**
 * What a client knows about the instance it talks to. In Klang Cloud it's always the same
 * (`CLOUD_INSTANCE`); in a self install it follows the operator's variables (docs/14).
 */
export const instanceInfoSchema = z.object({
  edition: editionSchema,
  /**
   * Whether plans are sold here: Klang Cloud. Without it there's no "Subscription" section, no
   * upsell, no Overture Pass and nothing of Stripe is loaded. (In Cloud's development without a
   * Stripe key it's still true: the app says "billing unavailable", as before.)
   */
  billing: z.boolean(),
  /** Discovery: always in Cloud; in a self install, only with `DISCOVERY_ENABLED=true`. */
  discovery: z.boolean(),
  /**
   * Whether this instance sends email (verifying the address, resetting the password). Cloud,
   * always; a self install, with a mail provider configured.
   */
  email: z.boolean(),
  /**
   * Where the terms and the privacy policy are. Null in Cloud (its own pages, `/legal/*`); in a
   * self install, the operator's (`TERMS_URL`, `PRIVACY_URL`), or null if not given: then no
   * link shows.
   */
  termsUrl: z.url().nullable(),
  privacyUrl: z.url().nullable(),
  /**
   * Where to write to whoever runs the instance (`CONTACT_EMAIL`): what a refused sign-up or the
   * panel points people to. Klang Cloud's comes from its environment, never from the code; unset,
   * null, and those texts say it without an address. Optional to read: a gateway or an API from
   * before it doesn't send it.
   */
  contactEmail: z.email().nullable().optional(),
  /** Self only: the limits the operator lowered. Null in Cloud, where the plans decide. */
  limits: selfLimitsSchema.nullable(),
  /**
   * Whether bots exist here (`BOTS_ENABLED`, Klang 0.0.31): on in Cloud, off in a self install
   * unless the operator turns them on. Off, the web offers nothing of bots (Settings › Developers
   * says so in one sentence, no portal, no Integrations › Bots, `/` is text); the server refuses
   * anyway (403 `4090`). Optional to read: a gateway or an API from before it doesn't send it,
   * and then it's on, as it always was.
   */
  bots: z.boolean().optional(),
});
export type InstanceInfo = z.infer<typeof instanceInfoSchema>;

export const CLOUD_INSTANCE: InstanceInfo = {
  edition: 'cloud',
  billing: true,
  discovery: true,
  email: true,
  termsUrl: null,
  privacyUrl: null,
  contactEmail: null,
  limits: null,
  bots: true,
};

/** A screen share or camera quality by its id (`1080p60`), as the variables write it. */
export function qualityById(id: QualityId) {
  const found = SCREEN_SHARE_QUALITIES.find((quality) => quality.id === id);
  if (found === undefined) throw new Error(`unknown quality ${id}`);
  return found.quality;
}
