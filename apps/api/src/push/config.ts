/**
 * Which push transports this API has (docs/19, M2; docs/10): Apple's with the three `APNS_*`,
 * Google's with `FCM_SERVICE_ACCOUNT`. Without either, the phone's notifications are off: nothing
 * is queued on sending and the consumer doesn't start (a self-hosted install, docs/14, or
 * development without the keys). Devices are still registered, so turning them on later needs
 * nothing from the phones.
 */
import type { PushPlatform } from '@klang/shared';

import { env } from '../env.js';

import { APNS_PRODUCTION, APNS_SANDBOX, ApnsClient } from './apns.js';
import { FCM_URL, FcmClient } from './fcm.js';
import type { PushTransport } from './types.js';

/** Whether this API sends any notification at all. */
export function pushEnabled(): boolean {
  return env.APNS_KEY_ID !== undefined || env.FCM_SERVICE_ACCOUNT !== undefined;
}

/** The transports this API has, by platform (created once, on first use). */
export function createTransports(): Partial<Record<PushPlatform, PushTransport>> {
  const transports: Partial<Record<PushPlatform, PushTransport>> = {};
  if (
    env.APNS_KEY_ID !== undefined &&
    env.APNS_TEAM_ID !== undefined &&
    env.APNS_PRIVATE_KEY !== undefined
  ) {
    transports.ios = new ApnsClient({
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      privateKey: env.APNS_PRIVATE_KEY,
      bundleId: env.APNS_BUNDLE_ID,
      url: env.APNS_URL ?? (env.APNS_ENVIRONMENT === 'sandbox' ? APNS_SANDBOX : APNS_PRODUCTION),
    });
  }
  if (env.FCM_SERVICE_ACCOUNT !== undefined) {
    transports.android = new FcmClient({
      account: env.FCM_SERVICE_ACCOUNT,
      url: env.FCM_URL ?? FCM_URL,
      tokenUrl: env.FCM_TOKEN_URL ?? env.FCM_SERVICE_ACCOUNT.tokenUri,
    });
  }
  return transports;
}
