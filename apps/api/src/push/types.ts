/**
 * What the push transports (apns.ts, fcm.ts) take and give back: the same for Apple and Google.
 */
import type { PushData } from '@klang/shared';

/** One notification, already in its reader's language. */
export interface PushNotification {
  readonly title: string;
  readonly body: string;
  /** The number on the app's icon: mentions and unread DMs (docs/01, the phone's notifications). */
  readonly badge: number;
  /** Whether it sounds: the first of a burst in a conversation, yes; the rest, quiet. */
  readonly sound: boolean;
  /** The conversation (its channel): a newer one replaces the older one on screen. */
  readonly group: string;
  /** Where tapping it goes. */
  readonly data: PushData;
}

export type SendResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** Apple or Google say this token will never work again: the device is deleted. */
      readonly invalidToken: boolean;
      readonly status: number;
      readonly reason: string;
    };

/** A transport: Apple's or Google's, or a fake one in the tests. */
export interface PushTransport {
  send(deviceToken: string, notification: PushNotification): Promise<SendResult>;
  close(): void;
}
