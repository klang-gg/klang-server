/**
 * Google's push service (Firebase Cloud Messaging, HTTP v1), straight from the API (docs/19,
 * M2). Each request carries an OAuth access token that the API gets itself from the service
 * account: a JWT signed with its key (RS256, `node:crypto`) traded at Google's token endpoint.
 * No library (no `firebase-admin`) and no third party in the middle.
 *
 * - **The access token** lives an hour; it's reused until a minute before it expires, and asked
 *   for again if FCM answers 401.
 * - **A token that's no longer valid** (`UNREGISTERED`, the app was uninstalled or the token
 *   renewed; `SENDER_ID_MISMATCH`, it belongs to another Firebase project) comes back as
 *   `invalidToken`: the caller deletes the device.
 *
 * https://firebase.google.com/docs/cloud-messaging/send/v1-api
 */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';

import { ANDROID_CHANNEL_MESSAGES, ANDROID_CHANNEL_QUIET } from '@klang/shared';
import type { ServiceAccount } from '@klang/shared/env';

import type { PushNotification, SendResult } from './types.js';

export const FCM_URL = 'https://fcm.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
/** The access token is asked for again this long before it expires. */
const TOKEN_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** FCM's error codes that mean the token won't ever work again. */
const INVALID_TOKEN_CODES: ReadonlySet<string> = new Set(['UNREGISTERED', 'SENDER_ID_MISMATCH']);

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface FcmConfig {
  readonly account: ServiceAccount;
  /** FCM's base URL (a fake one in the tests). */
  readonly url: string;
  /** Where the access token is asked for (the account's `token_uri`, or a fake one). */
  readonly tokenUrl: string;
}

/** The JWT the service account signs to ask for an access token (Google's "JWT bearer" grant). */
export function serviceAccountAssertion(
  key: KeyObject,
  account: Pick<ServiceAccount, 'clientEmail'>,
  audience: string,
  nowMs: number,
): string {
  const iat = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({ iss: account.clientEmail, scope: SCOPE, aud: audience, iat, exp: iat + 3600 }),
  ).toString('base64url');
  const input = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(input), key).toString('base64url');
  return `${input}.${signature}`;
}

/** A notification as FCM wants it (`message`, without the token). Its `data` only takes strings. */
export function fcmMessage(notification: PushNotification): Record<string, unknown> {
  return {
    notification: { title: notification.title, body: notification.body },
    data: { ...notification.data },
    android: {
      priority: 'HIGH',
      // A day, like APNs: a notification from yesterday is no longer news.
      ttl: '86400s',
      collapse_key: notification.group,
      notification: {
        // A newer one of the same conversation replaces the one on screen (like the web's `tag`).
        tag: notification.group,
        // Android decides the sound by channel (the app creates both, docs/19 M2).
        channel_id: notification.sound ? ANDROID_CHANNEL_MESSAGES : ANDROID_CHANNEL_QUIET,
        notification_count: notification.badge,
      },
    },
  };
}

export class FcmClient {
  private readonly key: KeyObject;
  private accessToken: { readonly value: string; readonly until: number } | null = null;

  constructor(
    private readonly config: FcmConfig,
    private readonly fetchImpl: Fetch = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(config.account.privateKey);
  }

  private async token(): Promise<string> {
    if (this.accessToken !== null && this.now() < this.accessToken.until) {
      return this.accessToken.value;
    }
    const assertion = serviceAccountAssertion(
      this.key,
      this.config.account,
      this.config.account.tokenUri,
      this.now(),
    );
    const response = await this.fetchImpl(this.config.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`FCM token: HTTP ${String(response.status)}`);
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string') throw new Error('FCM token: no access_token');
    const lifetime = typeof body.expires_in === 'number' ? body.expires_in * 1000 : 3_600_000;
    this.accessToken = {
      value: body.access_token,
      until: this.now() + lifetime - TOKEN_MARGIN_MS,
    };
    return body.access_token;
  }

  /** Sends one notification to one phone. Never throws: what happened comes in the result. */
  async send(deviceToken: string, notification: PushNotification): Promise<SendResult> {
    const first = await this.request(deviceToken, notification);
    if (first.ok || first.status !== 401) return first;
    this.accessToken = null;
    return this.request(deviceToken, notification);
  }

  private async request(deviceToken: string, notification: PushNotification): Promise<SendResult> {
    try {
      const response = await this.fetchImpl(
        `${this.config.url}/v1/projects/${encodeURIComponent(this.config.account.projectId)}/messages:send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await this.token()}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ message: { token: deviceToken, ...fcmMessage(notification) } }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (response.ok) return { ok: true };
      const code = errorCodeOf(await response.json().catch(() => null));
      return {
        ok: false,
        invalidToken: INVALID_TOKEN_CODES.has(code),
        status: response.status,
        reason: code,
      };
    } catch (error) {
      return { ok: false, invalidToken: false, status: 0, reason: String(error) };
    }
  }

  close(): void {
    this.accessToken = null;
  }
}

/** FCM's own code (`details[].errorCode`), or its status (`NOT_FOUND`…), or empty. */
function errorCodeOf(body: unknown): string {
  const error = (body as { error?: { status?: unknown; details?: unknown } } | null)?.error;
  if (error === undefined) return '';
  if (Array.isArray(error.details)) {
    for (const detail of error.details as { errorCode?: unknown }[]) {
      if (typeof detail.errorCode === 'string') return detail.errorCode;
    }
  }
  return typeof error.status === 'string' ? error.status : '';
}
