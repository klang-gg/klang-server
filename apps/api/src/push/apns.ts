/**
 * Apple's push service (APNs), straight from the API (docs/19, M2): HTTP/2 with `node:http2`
 * and a provider token (an ES256 JWT signed with the team's `.p8` key, `node:crypto`). No
 * library and no third party in the middle.
 *
 * - **One connection**, kept open and reused (Apple asks for it: opening one per notification
 *   is treated as a denial of service). It's opened again when Apple closes it (`GOAWAY`) or it
 *   fails.
 * - **The provider token** is signed once and reused for 50 minutes: Apple refuses one older
 *   than an hour and also one renewed more often than every 20 minutes. If Apple says it has
 *   expired anyway (`ExpiredProviderToken`), it's signed again and the notification retried
 *   once.
 * - **A token that's no longer valid** (`410 Unregistered`, `BadDeviceToken`,
 *   `DeviceTokenNotForTopic`) comes back as `invalidToken`: the caller deletes the device.
 *
 * https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
 */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, type ClientHttp2Session } from 'node:http2';

import type { PushNotification, SendResult } from './types.js';

export interface ApnsConfig {
  readonly keyId: string;
  readonly teamId: string;
  /** The `.p8`'s text (PEM). */
  readonly privateKey: string;
  /** The app's bundle id: the `apns-topic`. */
  readonly bundleId: string;
  /** `https://api.push.apple.com`, the sandbox's, or a fake one in the tests (`http://`, h2c). */
  readonly url: string;
}

export const APNS_PRODUCTION = 'https://api.push.apple.com';
export const APNS_SANDBOX = 'https://api.sandbox.push.apple.com';

/** How long a provider token is reused: under Apple's hour, over its 20 minutes. */
const TOKEN_REUSE_MS = 50 * 60_000;
/** How long a request may take before it's given up. */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long a notification is worth keeping if the phone is off: a day. */
const EXPIRATION_S = 24 * 60 * 60;

/** Apple's reasons that mean the token won't ever work again. */
const INVALID_TOKEN_REASONS: ReadonlySet<string> = new Set([
  'Unregistered',
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
]);

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

/** A provider token: `{ alg: ES256, kid }` and `{ iss: team, iat }`, signed with the key. */
export function apnsProviderToken(
  key: KeyObject,
  keyId: string,
  teamId: string,
  nowMs: number,
): string {
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = base64url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${header}.${claims}`;
  // JWS wants the raw r‖s pair, not the DER that `sign` gives by default.
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${base64url(signature)}`;
}

/** A notification as Apple wants it: the alert, the badge, the group and where it goes. */
export function apnsPayload(notification: PushNotification): Record<string, unknown> {
  return {
    aps: {
      alert: { title: notification.title, body: notification.body },
      badge: notification.badge,
      // Without `sound`, it arrives quiet (the rest of a burst, docs/01).
      ...(notification.sound ? { sound: 'default' } : {}),
      // The notification centre stacks a conversation's together.
      'thread-id': notification.group,
    },
    ...notification.data,
  };
}

export class ApnsClient {
  private readonly key: KeyObject;
  private session: ClientHttp2Session | null = null;
  private token: { readonly value: string; readonly at: number } | null = null;

  constructor(
    private readonly config: ApnsConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(config.privateKey);
  }

  private providerToken(): string {
    const now = this.now();
    if (this.token === null || now - this.token.at > TOKEN_REUSE_MS) {
      this.token = {
        value: apnsProviderToken(this.key, this.config.keyId, this.config.teamId, now),
        at: now,
      };
    }
    return this.token.value;
  }

  private connection(): ClientHttp2Session {
    if (this.session !== null && !this.session.closed && !this.session.destroyed) {
      return this.session;
    }
    const session = connect(this.config.url);
    const forget = (): void => {
      if (this.session === session) this.session = null;
    };
    // A failed connection fails its requests (they're answered below); it isn't thrown.
    session.on('error', forget);
    session.on('goaway', forget);
    session.on('close', forget);
    // An idle connection doesn't keep the process alive (closing the API).
    session.unref();
    this.session = session;
    return session;
  }

  /** Sends one notification to one phone. Never throws: what happened comes in the result. */
  async send(deviceToken: string, notification: PushNotification): Promise<SendResult> {
    const first = await this.request(deviceToken, notification);
    if (first.ok || first.reason !== 'ExpiredProviderToken') return first;
    this.token = null;
    return this.request(deviceToken, notification);
  }

  private request(deviceToken: string, notification: PushNotification): Promise<SendResult> {
    return new Promise((resolve) => {
      let session: ClientHttp2Session;
      try {
        session = this.connection();
      } catch (error) {
        resolve({ ok: false, invalidToken: false, status: 0, reason: String(error) });
        return;
      }
      const body = JSON.stringify(apnsPayload(notification));
      const request = session.request({
        ':method': 'POST',
        ':path': `/3/device/${encodeURIComponent(deviceToken)}`,
        authorization: `bearer ${this.providerToken()}`,
        'apns-topic': this.config.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(this.now() / 1000) + EXPIRATION_S),
        // A newer one of the same conversation replaces the one on screen (like the web's `tag`).
        'apns-collapse-id': notification.group.slice(0, 64),
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      let status = 0;
      const chunks: Buffer[] = [];
      request.setTimeout(REQUEST_TIMEOUT_MS, () => {
        request.close();
        resolve({ ok: false, invalidToken: false, status: 0, reason: 'timeout' });
      });
      request.on('response', (headers) => {
        status = headers[':status'] ?? 0;
      });
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('error', (error: Error) => {
        resolve({ ok: false, invalidToken: false, status, reason: error.message });
      });
      request.on('end', () => {
        if (status === 200) {
          resolve({ ok: true });
          return;
        }
        let reason = '';
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reason?: unknown };
          reason = typeof parsed.reason === 'string' ? parsed.reason : '';
        } catch {
          // Not JSON: the status says enough.
        }
        resolve({
          ok: false,
          invalidToken: status === 410 || INVALID_TOKEN_REASONS.has(reason),
          status,
          reason,
        });
      });
      request.end(body);
    });
  }

  /** Closes the connection (the API closing, the tests). */
  close(): void {
    this.session?.close();
    this.session = null;
  }
}
