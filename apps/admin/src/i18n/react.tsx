/** The texts of `@klang/ui` ("Close", presence) in the panel's active language. */
import { UiTextsProvider, type UiTexts } from '@klang/ui';
import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export function LocalizedUiTexts({ children }: { readonly children: ReactNode }) {
  const { t } = useTranslation('common');
  const texts = useMemo<UiTexts>(
    () => ({
      close: t('close'),
      characterCount: (written, max) =>
        t('characterCount', { count: max, written: String(written) }),
      // The shared components show who's invisible as offline, as the app does; the panel's
      // own rows tell the staff the truth (`PresenceNow`).
      presence: {
        online: t('presence.online'),
        idle: t('presence.idle'),
        dnd: t('presence.dnd'),
        invisible: t('presence.offline'),
        offline: t('presence.offline'),
      },
    }),
    [t],
  );
  return <UiTextsProvider texts={texts}>{children}</UiTextsProvider>;
}
