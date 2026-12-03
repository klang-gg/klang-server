/**
 * The profile pieces of Klang 0.0.28 in the staff log (docs/18): removing the pronouns or the
 * links goes as `bio_remove` with `details.piece`, and someone's avatar, banner or bio in one
 * server as the global action with `details.guild` (no new `staff_action`, so no migration).
 * This says which one a row is, so the log names it.
 */
export type RemovalDetail =
  | { readonly kind: 'piece'; readonly piece: 'pronouns' | 'links' }
  | {
      readonly kind: 'server';
      readonly action: 'avatar_remove' | 'banner_remove' | 'bio_remove';
      readonly server: string;
    };

export function removalDetail(row: {
  readonly action: string;
  readonly details: Record<string, unknown> | null;
}): RemovalDetail | null {
  const details = row.details ?? {};
  if (
    row.action !== 'avatar_remove' &&
    row.action !== 'banner_remove' &&
    row.action !== 'bio_remove'
  ) {
    return null;
  }
  if (typeof details['guild'] === 'string') {
    const server = typeof details['guildName'] === 'string' ? details['guildName'] : '';
    return { kind: 'server', action: row.action, server };
  }
  const piece = details['piece'];
  if (row.action === 'bio_remove' && (piece === 'pronouns' || piece === 'links')) {
    return { kind: 'piece', piece };
  }
  return null;
}
