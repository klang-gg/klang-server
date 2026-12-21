/**
 * The ids the panel shows (Klang 0.0.32): the **compatible** one (docs/12, 11.1), the same one
 * the app's "Copy ID" copies and that whoever writes to support pastes, so what the team reads
 * and what it's sent match. The API answers with the internal one, which is what the panel's
 * links and calls keep using (the API takes both); only what's painted goes through here.
 */
import { toCompatId } from '@klang/shared';

/** An internal id → the compatible one, as text. Anything that isn't an id is shown as it is. */
export function shownId(id: string): string {
  if (!/^\d{1,20}$/.test(id)) return id;
  try {
    return toCompatId(BigInt(id)).toString();
  } catch {
    // Negative or past 2084: no generator makes one, so it's shown untouched.
    return id;
  }
}

/**
 * The audit log's targets that have a compatible id: what the app or a bot can name (people,
 * servers, channels, messages, roles, applications and webhooks). Reports, decisions, banners,
 * codes and the rest only live in the panel, so their internal id is the only one.
 */
const WITH_COMPAT_ID: ReadonlySet<string> = new Set([
  'user',
  'guild',
  'channel',
  'message',
  'role',
  'application',
  'webhook',
]);

/** A target's id as the panel shows it: the compatible one when it has one. */
export function shownTargetId(targetType: string, id: string): string {
  return WITH_COMPAT_ID.has(targetType) ? shownId(id) : id;
}
