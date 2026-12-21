/**
 * What "Copy ID" copies (Klang 0.0.25; docs/12, 11.1), shared by the web and the phone
 * (docs/19): always the **compatible** id. It's what a bot, a webhook or the staff panel take,
 * and the app's routes take both, so pasting it anywhere works.
 */
import { toCompatId } from '@klang/shared';

/** A server's, a channel's, a conversation's, a person's or a message's compatible id. */
export function copyableId(id: string): string {
  return toCompatId(BigInt(id)).toString();
}

/**
 * A role's "Copy ID" (Klang 0.0.26): its compatible id, as bots read it. `@everyone` is the
 * exception: bots know it by the server's id, as in Discord (packages/bot-api, `ids.ts`), so
 * that's what it copies.
 */
export function copyableRoleId(
  role: { readonly id: string; readonly isEveryone: boolean },
  guildId: string,
): string {
  return copyableId(role.isEveryone ? guildId : role.id);
}
