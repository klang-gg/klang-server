/**
 * The prompt to turn on browser notifications (lib/browser-notifications.ts): a thin strip at
 * the top, the one used for connection notices, shown once when someone has written to you
 * while Klang was in the background and the browser didn't have permission yet. It never asks
 * on its own: "Turn on notifications" is the gesture that lets the browser ask. No accent, like the
 * streamer mode one: it's a suggestion, not something waiting for you.
 */
import { Bell } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  dismissNotificationInvite,
  requestNotificationPermission,
  useBrowserNotifications,
} from '../lib/browser-notifications.js';

const LINK =
  'rounded-ui px-1 font-semibold text-primary underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover';

export function BrowserNotificationsPrompt() {
  const { t } = useTranslation('notifications');
  const prompting = useBrowserNotifications((state) => state.inviting);
  if (!prompting) return null;
  return (
    <div
      role="status"
      data-notifications-prompt
      className="flex min-h-8 shrink-0 flex-wrap animate-[fade-in_200ms_var(--ease-out)] items-center justify-center gap-3 bg-surface-raised px-4 py-1 text-sm text-secondary"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Bell aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
        <span className="text-pretty">{t('invite.text')}</span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={() => {
            void requestNotificationPermission();
          }}
          className={LINK}
        >
          {t('invite.enable')}
        </button>
        <button
          type="button"
          onClick={dismissNotificationInvite}
          className="rounded-ui px-1 text-muted underline-offset-2 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          {t('invite.notNow')}
        </button>
      </span>
    </div>
  );
}
