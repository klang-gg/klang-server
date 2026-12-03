/**
 * Settings › Language (docs/00, languages).
 *
 * "Same as device" first, which is what someone who hasn't chosen has, and then the ten,
 * each in its own name: whoever looks for theirs recognises it that way, even if the app is
 * in a language they don't understand. Next to it, small, its name in the current language.
 * Choosing one applies it right away, saves it to the account and changes it in all your open
 * sessions (USER_SETTINGS_UPDATE).
 */
import { LANGUAGES, LANGUAGE_NAMES, type Language } from '@klang/shared';
import { Separator, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { useTranslation } from 'react-i18next';

import { deviceLanguage } from '../i18n/index.js';
import { useSettings, useUpdateSettings } from '../lib/session.js';

/** A language's name in another one, capitalised: it stands alone, like a label. */
function nameIn(language: Language, locale: string): string | null {
  try {
    const name = new Intl.DisplayNames([locale], { type: 'language' }).of(language);
    if (!name) return null;
    return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  } catch {
    return null;
  }
}

function LanguageOption({
  active,
  value,
  name,
  detail,
  lang,
  onSelect,
}: {
  readonly active: boolean;
  readonly value: string;
  readonly name: string;
  readonly detail: string | null;
  /** The name's language, so screen readers pronounce it right. */
  readonly lang?: string;
  readonly onSelect: () => void;
}) {
  return (
    <label
      className={cn(
        'relative flex h-11 cursor-pointer items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
        active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
      )}
    >
      <input
        type="radio"
        name="locale"
        value={value}
        checked={active}
        onChange={onSelect}
        className="sr-only"
      />
      <span lang={lang} className="min-w-0 flex-1 truncate text-base">
        {name}
      </span>
      {detail ? <span className="shrink-0 truncate text-sm text-muted">{detail}</span> : null}
      <span data-still-icons className="flex size-4 shrink-0">
        {active ? <Check aria-hidden="true" className="size-4 text-accent-text" /> : null}
      </span>
    </label>
  );
}

export function LanguageSettings() {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const { data: settings } = useSettings(true);
  const updateSettings = useUpdateSettings();
  const current = i18n.resolvedLanguage ?? i18n.language;
  const chosen = settings?.locale;
  const fromDevice = deviceLanguage();

  const choose = (locale: Language | null): void => {
    updateSettings.mutate({ locale });
  };

  return (
    <>
      <h3 className="pb-2 text-2xl font-semibold">{t('language.title')}</h3>
      <p className="max-w-sm pb-6 text-sm text-muted text-pretty">{t('language.explanation')}</p>
      <fieldset data-setting="language" className="flex max-w-sm flex-col gap-1">
        <legend className="sr-only">{t('language.legend')}</legend>
        <LanguageOption
          active={settings !== undefined && chosen === null}
          value="device"
          name={t('common:language.sameAsDevice')}
          detail={LANGUAGE_NAMES[fromDevice]}
          onSelect={() => {
            choose(null);
          }}
        />
        <Separator className="my-1" />
        {LANGUAGES.map((language) => {
          const translated = language === current ? null : nameIn(language, current);
          return (
            <LanguageOption
              key={language}
              active={chosen === language}
              value={language}
              name={LANGUAGE_NAMES[language]}
              lang={language}
              detail={translated === LANGUAGE_NAMES[language] ? null : translated}
              onSelect={() => {
                choose(language);
              }}
            />
          );
        })}
      </fieldset>
    </>
  );
}
