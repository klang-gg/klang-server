/**
 * A bot's profile shows its application's description (Klang 0.0.25; docs/07, point 5), where a
 * person's shows "About me": the same label size and the same text, asked once per bot. Nothing
 * while it arrives or if the app has no description: the profile doesn't jump for it.
 */
import { useTranslation } from 'react-i18next';

import { useBotApplication } from '../lib/applications.js';

export function BotAbout({
  userId,
  lines,
}: {
  readonly userId: string;
  /** In the card, three lines as "About me" (docs/08). */
  readonly lines?: 3;
}) {
  const { t } = useTranslation('people');
  const application = useBotApplication(userId, true);
  const description = application.data?.description.trim() ?? '';
  if (description === '') return null;
  return (
    <div className="flex flex-col gap-1" data-bot-about="">
      <p className="text-xs font-medium text-muted">{t('bot.about')}</p>
      <p
        className={
          lines === 3
            ? 'line-clamp-3 whitespace-pre-line break-words text-base text-primary'
            : 'whitespace-pre-line break-words text-base text-primary'
        }
      >
        {description}
      </p>
    </div>
  );
}
