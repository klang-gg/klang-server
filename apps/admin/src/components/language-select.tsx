/**
 * The panel's language selector (docs/01, languages): each language in its own name. The
 * choice is noted in this browser (i18n/initial-language.ts); without one, the panel follows
 * the browser's language, and English if it isn't one of ours.
 */
import { LANGUAGES, LANGUAGE_NAMES, isLanguage } from '@klang/shared';
import { cn } from '@klang/ui';
import { Languages } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { activeLanguage, switchLanguage } from '../i18n/index.js';

export function LanguageSelect({ className }: { readonly className?: string }) {
  const { t } = useTranslation();
  return (
    <label
      className={cn(
        'flex h-9 items-center gap-2 rounded-ui px-2.5 text-sm text-secondary hover:bg-surface-hover hover:text-primary',
        className,
      )}
    >
      <Languages aria-hidden="true" className="size-4 shrink-0" />
      <select
        aria-label={t('language')}
        value={activeLanguage()}
        onChange={(event) => {
          const chosen = event.target.value;
          if (isLanguage(chosen)) void switchLanguage(chosen).catch(() => undefined);
        }}
        className="min-w-0 flex-1 cursor-pointer bg-transparent text-sm text-inherit outline-none"
      >
        {LANGUAGES.map((language) => (
          <option key={language} value={language} lang={language}>
            {LANGUAGE_NAMES[language]}
          </option>
        ))}
      </select>
    </label>
  );
}
