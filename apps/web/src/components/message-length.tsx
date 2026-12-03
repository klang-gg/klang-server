import { MESSAGE_MAX_LENGTH } from '@klang/shared';
import { cn } from '@klang/ui';
import { useTranslation } from 'react-i18next';

import { convertTypedChannels } from '../lib/channel-mentions.js';
import { convertTypedEmojis, serversWithEmojis } from '../lib/emojis.js';
import { useGatewayStore } from '../lib/gateway-store.js';
import type { MessageLength } from '../lib/message-length.js';
import { toWireForm } from '../lib/readable-edit.js';
import type { MentionCandidate } from '../lib/suggestions.js';

/**
 * Under a message being written or edited, near its limit (Klang 0.0.28.1; docs/08, the
 * composer): the count against the limit on the right, like a bio's or a bot form's, and over it,
 * on the left in red, how many are left over and why it doesn't go out. Nothing far from the limit.
 *
 * `id` names the reason (`{id}-reason`) and the count (`{id}-counter`), for the field's
 * `aria-describedby`.
 */
export function MessageLengthNote({
  id,
  length,
  className,
}: {
  readonly id: string;
  readonly length: MessageLength;
  readonly className?: string | undefined;
}) {
  const { t } = useTranslation(['chat', 'common']);
  if (!length.counting) return null;
  const over = length.over > 0;

  return (
    <div data-message-length="" className={cn('flex items-start gap-3', className)}>
      {over ? (
        <p id={`${id}-reason`} className="min-w-0 flex-1 text-pretty text-sm text-danger-text">
          {t('composer.tooLong', { count: length.over, max: MESSAGE_MAX_LENGTH })}
        </p>
      ) : (
        <span className="flex-1" />
      )}
      <p
        id={`${id}-counter`}
        className={cn(
          'shrink-0 text-xs tabular-nums',
          over ? 'font-medium text-danger-text' : 'text-muted',
        )}
      >
        <span aria-hidden="true">
          {length.length}/{MESSAGE_MAX_LENGTH}
        </span>
        <span className="sr-only">
          {t('common:characterCount', {
            count: MESSAGE_MAX_LENGTH,
            written: String(length.length),
          })}
        </span>
      </p>
    </div>
  );
}

/** What the field's `aria-describedby` points at, if anything shows. */
export function messageLengthDescribedBy(id: string, length: MessageLength): string | undefined {
  if (!length.counting) return undefined;
  return length.over > 0 ? `${id}-reason ${id}-counter` : `${id}-counter`;
}

/**
 * A message as it goes out: what was picked in the suggestions (`mentions`), the `#channels`
 * and the `:emojis:` typed by hand, in their wire form. The composer and editing send this, and
 * count it.
 */
export function messageWire(
  typed: string,
  mentions: ReadonlyMap<string, string>,
  searchChannels: ((query: string) => MentionCandidate[]) | undefined,
): string {
  return convertTypedEmojis(
    convertTypedChannels(toWireForm(typed, mentions), searchChannels),
    serversWithEmojis(useGatewayStore.getState().servers),
  );
}
