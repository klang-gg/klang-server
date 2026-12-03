/**
 * What React needs from the language: the shared UI's texts and following the account's
 * language.
 */
import type { Language } from '@klang/shared';
import { UiTextsProvider, type UiTexts } from '@klang/ui';
import { useEffect, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { deviceLanguage, rememberLanguageChoice } from './initial-language.js';

import { switchLanguage } from './index.js';

/** The texts of `@klang/ui` ("Close", presence) in the active language. */
export function LocalizedUiTexts({ children }: { readonly children: ReactNode }) {
  const { t } = useTranslation('common');
  const texts = useMemo<UiTexts>(
    () => ({
      close: t('actions.close'),
      characterCount: (written, max) =>
        t('characterCount', { count: max, written: String(written) }),
      presence: {
        online: t('presence.online'),
        idle: t('presence.idle'),
        dnd: t('presence.dnd'),
        invisible: t('presence.invisible'),
        offline: t('presence.offline'),
      },
    }),
    [t],
  );
  return <UiTextsProvider texts={texts}>{children}</UiTextsProvider>;
}

/**
 * Puts the app in the account's language as soon as its settings are known, and notes it
 * for the next startup (initial-language.ts). `undefined` means they aren't known yet: the
 * startup one stays. `null` is "Same as device", and then it also follows its changes
 * (the browser's `languagechange` event).
 *
 * It's an effect and not a computation because changing language means changing something
 * outside React (i18next, the document's `lang`, the desktop app), like `useApplyTheme`
 * with the theme.
 */
export function useAccountLanguage(chosen: Language | null | undefined): void {
  useEffect(() => {
    if (chosen === undefined) return;
    rememberLanguageChoice(chosen);
    void switchLanguage(chosen ?? deviceLanguage()).catch(() => undefined);
    if (chosen !== null) return;

    const onChange = (): void => {
      void switchLanguage(deviceLanguage()).catch(() => undefined);
    };
    window.addEventListener('languagechange', onChange);
    return () => {
      window.removeEventListener('languagechange', onChange);
    };
  }, [chosen]);
}
