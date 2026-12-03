import { parseReactionEmoji } from '@klang/shared';

import { CustomEmoji } from './custom-emoji.js';

/**
 * The emoji of a poll answer: the character, or the image if it belongs to a server (it's
 * stored like a reaction's, `name:id`). The answer's name is what gets read out, so it isn't
 * there for screen readers.
 */
export function PollAnswerEmoji({ emoji }: { readonly emoji: string }) {
  const parsed = parseReactionEmoji(emoji);
  if (parsed?.kind === 'custom') {
    return (
      <span aria-hidden="true" className="flex shrink-0 leading-none">
        <CustomEmoji id={parsed.id} name={parsed.name} animated={parsed.animated} size="reaction" />
      </span>
    );
  }
  return (
    <span aria-hidden="true" className="shrink-0 text-lg leading-none">
      {emoji}
    </span>
  );
}
