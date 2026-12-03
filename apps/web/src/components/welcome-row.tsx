/**
 * The welcome message in the conversation (docs/02, welcome messages): a system row,
 * like a pin's, with the phrase it got, in the reader's language. The name opens the profile
 * of whoever joined.
 */
import { welcomePhrase, type Message } from '@klang/shared';
import { Tooltip } from '@klang/ui';
import { ArrowRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import type { OpenProfile } from '../lib/profile-card.js';

export function WelcomeRow({
  message,
  time,
  onViewProfile,
  actions,
  nickname = null,
}: {
  readonly message: Message;
  /** Their nickname in this server, if they have one (docs/02, nicknames): it wins over their name. */
  readonly nickname?: string | null;
  readonly time: string;
  readonly onViewProfile: OpenProfile;
  /** Deleting it, for whoever can: mounted on hover, like in a message. */
  readonly actions?: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const author = message.author;
  // A deleted one leaves no tombstone: there's nothing to read in it.
  if (message.deletedAt !== null) return null;
  const phrase = welcomePhrase(message.welcome);

  return (
    <div data-welcome className="reveal relative flex items-center gap-3 py-0.5 pl-[18px] pr-4">
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center text-online"
      >
        <ArrowRight className="size-4" />
      </span>
      <p className="min-w-0 text-base text-secondary">
        <SafeTrans
          t={t}
          i18nKey={`welcome.phrases.${String(phrase) as '0'}`}
          values={{ name: author ? (nickname ?? author.displayName) : t('welcome.someone') }}
          components={{
            name: author ? (
              <button
                type="button"
                onClick={(event) => {
                  onViewProfile(author, event.currentTarget);
                }}
                className="font-semibold text-primary outline-none hover:underline focus-visible:underline"
              />
            ) : (
              <span className="font-semibold text-primary" />
            ),
          }}
        />{' '}
        <Tooltip
          label={f.date(message.createdAt, {
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
          })}
          side="top"
        >
          <time dateTime={message.createdAt} data-tabular className="text-xs text-muted">
            {time}
          </time>
        </Tooltip>
      </p>
      {/*
        Out of the flow: the button (invisible until hover) measured 28 px and made the row
        taller than its text, with the gap below.
      */}
      {actions ? (
        <span className="absolute inset-y-0 right-4 flex items-center">{actions}</span>
      ) : null}
    </div>
  );
}
