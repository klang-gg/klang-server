/**
 * The tooltip's sentence of a reaction chip (docs/08): who has reacted, in the reader's
 * language. The rest of the reactions (who has reacted, how a chip animates) is the client's, in
 * @klang/client/reactions.
 */
import { reactionName } from '@klang/client/reactions';
import type { TFunction } from 'i18next';

/**
 * "Ana, Bea and Luis reacted with 👍", "You, Ana and 36 others reacted with
 * :fiesta:" (docs/08): three names at most, you first if you've reacted (and then two more),
 * and the rest counted. `nombres` are the others, without you, in the list's order. Null if
 * there's nobody to name yet (the list hasn't arrived): the tooltip shows it's loading.
 */
export function reactionSentence(
  input: {
    readonly mine: boolean;
    readonly names: readonly string[];
    readonly total: number;
    readonly emoji: string;
  },
  t: TFunction<'chat'>,
  list: (items: readonly string[]) => string,
): string | null {
  const visible = input.names.slice(0, input.mine ? 2 : 3);
  if (!input.mine && visible.length === 0) return null;
  const named = visible.length + (input.mine ? 1 : 0);
  const rest = Math.max(0, input.total - named);
  const parts = [
    ...(input.mine ? [t('message.reaction.who.you')] : []),
    ...visible,
    ...(rest > 0 ? [t('message.reaction.who.more', { count: rest })] : []),
  ];
  // `names` and `emoji` are the i18n interpolation variables.
  const values = { names: list(parts), emoji: reactionName(input.emoji) };
  return input.mine
    ? t('message.reaction.who.withYou', { ...values, count: parts.length })
    : t('message.reaction.who.people', { ...values, count: parts.length });
}
