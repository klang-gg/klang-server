/**
 * Modified clients (docs/02, modified clients; docs/09): the signs that the app
 * someone uses isn't ours as is, for example a tampered desktop `app.asar` that fakes Pro
 * from its preload.
 *
 * The list is **closed**: the web only reports these, the API accepts no others and the
 * panel shows them by name. The names are in English, like the other technical data that
 * gets stored. A signal showing up punishes nothing: it's recorded and flagged, nothing more.
 *
 * What each one looks at (apps/web/src/lib/modified-client.ts):
 * - `klangcord_flag`: `window.__KLANGCORD_FULL_PRO__ === true`.
 * - `klangcord_pill`: a `#klangcord-pill` element on the page.
 * - `klangcord_theme`: a `<style id="klangcord-theme">` on the page.
 * - `json_parse_patched`, `response_json_patched`, `rtc_set_parameters_patched` and
 *   `get_display_media_patched`: `JSON.parse`, `Response.prototype.json`,
 *   `RTCRtpSender.prototype.setParameters` and `navigator.mediaDevices.getDisplayMedia` are no
 *   longer the browser's. Only in the desktop app, where there are no extensions.
 */
import { z } from 'zod';

import type { AdminPerson } from './platform-moderation.js';

export const MODIFIED_CLIENT_SIGNALS = [
  'klangcord_flag',
  'klangcord_pill',
  'klangcord_theme',
  'json_parse_patched',
  'response_json_patched',
  'rtc_set_parameters_patched',
  'get_display_media_patched',
] as const;

export type ModifiedClientSignal = (typeof MODIFIED_CLIENT_SIGNALS)[number];

/**
 * `POST /users/@me/modified-client`: the signals seen, at least one and without repeats.
 * Nothing else: not the version, not the system, not what the client does.
 */
export const reportModifiedClientSchema = z.strictObject({
  signals: z
    .array(z.enum(MODIFIED_CLIENT_SIGNALS))
    .min(1)
    .max(MODIFIED_CLIENT_SIGNALS.length)
    .refine((signals) => new Set(signals).size === signals.length, {
      message: 'Repeated signals',
    }),
});

export type ModifiedClientReport = z.infer<typeof reportModifiedClientSchema>;

/** What the panel knows about an account's modified client. */
export interface AdminModifiedClient {
  /** The ones from the last time it was seen. */
  readonly signals: readonly ModifiedClientSignal[];
  /** ISO of the first time and the last. */
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

/** A row of the panel's list: who, and their modified client. */
export interface AdminModifiedClientRow extends AdminPerson, AdminModifiedClient {}

/**
 * The list's cursor (it goes from the most recent last-seen to the oldest): the row's
 * last-seen time in milliseconds and its id, which breaks ties. An id alone doesn't work,
 * because the order is by date and the date changes every time it's seen again.
 */
export const modifiedClientsCursorSchema = z
  .string()
  .regex(/^\d{1,15}_\d{1,20}$/)
  .transform((text) => {
    const [ms = '0', id = '0'] = text.split('_');
    return { lastSeenAt: new Date(Number(ms)), userId: BigInt(id) };
  });

export function modifiedClientCursor(row: {
  readonly lastSeenAt: Date;
  readonly userId: bigint;
}): string {
  return `${row.lastSeenAt.getTime().toString()}_${row.userId.toString()}`;
}
