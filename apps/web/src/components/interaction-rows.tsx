/**
 * What using a bot's command leaves in the conversation, only for whoever used it (Klang 0.0.26;
 * docs/08, "El selector de comandos"; docs/03, "Comandos e interacciones"):
 *
 * - the **row of the interaction**, where the answer is going to appear: "Sending /dado…", then
 *   "Dado is thinking…" with the typing dots if the bot asked for time, and "The application
 *   didn't respond" with "Dismiss" if it didn't answer. The answer takes its place (and its key
 *   in the list: lib/interactions.ts, `localRowKey`), so nothing jumps;
 * - the line under an **ephemeral message**: "Only you can see this." and "Dismiss".
 *
 * Small and in the conversation's chunk: they're painted the moment Enter is pressed. Each row
 * subscribes to its own interaction and nothing else.
 */
import type { Message } from '@klang/shared';
import { Avatar, cn } from '@klang/ui';
import { CircleAlert, Eye } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { dismissPending, removeEphemeral, usePendingInteraction } from '../lib/interactions.js';

import { BotTag } from './bot-tag.js';
import { TypingDots } from './typing.js';

/**
 * "Dismiss", inline after its sentence: without side padding, so that when it doesn't fit and goes
 * to the next line it starts where the sentence does (on a phone it had a stray indent), and never
 * split in two. The focus ring goes outside it.
 */
const DISMISS =
  'whitespace-nowrap rounded-ui font-medium text-secondary underline-offset-2 outline-none transition-colors duration-150 ease-out hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover';

export const PendingInteractionRow = memo(function PendingInteractionRow({
  nonce,
  compact,
}: {
  readonly nonce: string;
  readonly compact: boolean;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const pending = usePendingInteraction(nonce);
  if (pending === undefined) return null;
  const { application } = pending;
  const name = application.name;

  const body =
    pending.phase === 'failed' ? (
      // The circle beside the sentence, and "Dismiss" flowing after it (under the sentence, not
      // under the circle, when it doesn't fit).
      <div className="flex gap-1.5 text-message">
        <CircleAlert aria-hidden="true" className="mt-[3px] size-4 shrink-0 text-danger-text" />
        <p className="min-w-0">
          <span className="text-danger-text">{t('commands.row.failed')}</span>{' '}
          <button
            type="button"
            onClick={() => {
              dismissPending(nonce);
            }}
            className={cn(DISMISS, 'text-sm')}
          >
            {t('commands.row.dismiss')}
          </button>
        </p>
      </div>
    ) : pending.phase === 'thinking' ? (
      <p className="flex items-center gap-2 text-message text-muted">
        <TypingDots className="text-muted" />
        {t('commands.row.thinking', { name })}
      </p>
    ) : (
      <p className="text-message text-muted">
        {pending.contextMenu === true
          ? t('commands.row.sendingContextMenu', { command: pending.command })
          : t('commands.row.sending', { command: pending.command })}
      </p>
    );

  return (
    <article
      data-interaction-row={nonce}
      data-phase={pending.phase}
      className={cn(
        'relative animate-[message-in_200ms_var(--ease-out)] px-4',
        compact ? 'pb-0.5 pt-1' : 'pb-0.5 pt-3',
      )}
    >
      {compact ? (
        <div className="flex items-baseline gap-2">
          <time
            dateTime={pending.createdAt}
            data-tabular
            className="w-14 shrink-0 whitespace-nowrap text-right text-xs text-muted"
          >
            {f.time(pending.createdAt)}
          </time>
          <span className="shrink-0 text-message font-semibold text-primary">{name}</span>
          <BotTag tooltip={false} />
          <div className="min-w-0 flex-1">{body}</div>
        </div>
      ) : (
        <div className="flex gap-3">
          <div className="mt-0.5 w-10 shrink-0">
            <Avatar name={name} src={application.iconUrl} size="lg" />
          </div>
          <div className="min-w-0 flex-1">
            <header className="flex items-baseline gap-2">
              <span className="truncate text-message font-semibold text-primary">{name}</span>
              <BotTag tooltip={false} />
              <time
                dateTime={pending.createdAt}
                data-tabular
                className="shrink-0 text-xs text-muted"
              >
                {f.time(pending.createdAt)}
              </time>
            </header>
            {body}
          </div>
        </div>
      )}
    </article>
  );
});

/**
 * Under an ephemeral message: it's only yours, and it goes when dismissed (or on a reload, P5).
 * The eye says how it is: it doesn't move (docs/08, status icons).
 */
export function EphemeralNote({
  message,
  className,
}: {
  readonly message: Pick<Message, 'id' | 'channelId'>;
  readonly className?: string;
}) {
  const { t } = useTranslation('chat');
  // The eye in its own column and the sentence with "Dismiss" flowing after it: inline when it
  // fits; when not, "Dismiss" goes under the sentence's first letter, never under the eye.
  return (
    <div data-ephemeral-note="" className={cn('flex gap-1.5 pt-1 text-sm text-muted', className)}>
      <span data-still-icons className="flex h-[18px] shrink-0 items-center">
        <Eye aria-hidden="true" className="size-3.5" />
      </span>
      <p className="min-w-0 text-pretty">
        {t('commands.ephemeral.onlyYou')}{' '}
        <button
          type="button"
          aria-label={t('commands.ephemeral.dismissLabel')}
          onClick={() => {
            removeEphemeral({ id: message.id, channelId: message.channelId });
          }}
          className={DISMISS}
        >
          {t('commands.ephemeral.dismiss')}
        </button>
      </p>
    </div>
  );
}
