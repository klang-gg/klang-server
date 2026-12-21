/**
 * The phone's notifications (docs/19, M2; docs/02, `push_devices`): what the app sends to
 * register its device and what each notification carries for the app to open it. Shared by the
 * API and the app, so both read the same.
 */
import { z } from 'zod';

import { languageSchema } from './languages.js';
import { snowflakeSchema } from './user.js';

/** Apple's (APNs) or Google's (FCM). */
export const PUSH_PLATFORMS = ['ios', 'android'] as const;
export const pushPlatformSchema = z.enum(PUSH_PLATFORMS);
export type PushPlatform = z.infer<typeof pushPlatformSchema>;

/**
 * `PUT /users/@me/push-device`: this session's phone. The token as the system gives it
 * (`getDevicePushTokenAsync`): 64 hex characters on iOS, about 160 on Android, only printable
 * characters without spaces. The language, the app's on that phone.
 */
export const pushDeviceRequestSchema = z.strictObject({
  platform: pushPlatformSchema,
  token: z
    .string()
    .min(8)
    .max(4096)
    .regex(/^[A-Za-z0-9_:.-]+$/),
  locale: languageSchema,
});
export type PushDeviceRequest = z.infer<typeof pushDeviceRequestSchema>;

/**
 * What a message's notification carries for the app, besides its text: where to go when it's
 * tapped. As strings (FCM's `data` only takes strings). `guildId` is the conversation's (a DM
 * and a group have one too, docs/02).
 */
export const pushDataSchema = z.object({
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  guildId: snowflakeSchema,
});
export type PushData = z.infer<typeof pushDataSchema>;

/**
 * The Android notification channels the app creates and the API names (Android 8+ decides the
 * sound by channel): the first of a burst sounds, the rest of the same conversation arrive quiet.
 */
export const ANDROID_CHANNEL_MESSAGES = 'messages';
export const ANDROID_CHANNEL_QUIET = 'messages-quiet';
