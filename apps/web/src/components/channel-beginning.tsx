import { Hash, Ticket, Volume2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * The very top of a channel, when there's no more history to load. In a voice channel it
 * says what its chat is for: what's written stays, whether or not someone is inside.
 */
export function ChannelBeginning({
  name,
  topic,
  isVoice,
  isTicket = false,
  compact = false,
}: {
  readonly name: string;
  readonly topic: string | null;
  readonly isVoice: boolean;
  /** A ticket carries its icon, as in the channel list. */
  readonly isTicket?: boolean;
  /** In the side panel, smaller: it's a narrow column. */
  readonly compact?: boolean;
}) {
  const { t } = useTranslation('servers');
  const Icon = isVoice ? Volume2 : isTicket ? Ticket : Hash;
  return (
    <div
      className={
        compact
          ? 'flex animate-[rise-in_400ms_var(--ease-out)_both] flex-col items-start gap-2 px-4 pb-4 pt-8'
          : 'flex animate-[rise-in_400ms_var(--ease-out)_both] flex-col items-start gap-3 px-4 pb-4 pt-12'
      }
    >
      <span
        className={
          compact
            ? 'flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary shadow-raised'
            : 'flex size-16 items-center justify-center rounded-[20px] bg-surface-raised text-secondary shadow-raised'
        }
      >
        <Icon aria-hidden="true" className={compact ? 'size-6' : 'size-8'} />
      </span>
      <h2 className={compact ? 'text-xl font-semibold' : 'text-3xl font-semibold'}>
        {isVoice ? t('channel.welcomeVoice', { name }) : t('channel.welcome', { name })}
      </h2>
      <p className="max-w-prose text-base text-secondary">
        {topic ??
          (isVoice ? t('channel.beginningVoice', { name }) : t('channel.beginning', { name }))}
      </p>
    </div>
  );
}
