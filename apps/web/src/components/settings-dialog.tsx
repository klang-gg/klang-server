import { platform } from '@klang/shared';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  IconButton,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from '@klang/ui';
import {
  AtSign,
  AudioLines,
  Check,
  Languages,
  LogOut,
  MessageSquareText,
  Palette,
  Lock,
  ShieldCheck,
  UserRound,
  X,
  type Icon,
} from '@klang/ui/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Bell, Code, Gamepad2, Monitor, Radio, Search } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { authClient } from '../lib/auth-client.js';
import { VERSION } from '../lib/env.js';
import { useSellsPlans } from '../lib/instance.js';
import { useCurrentUser, useSettings, useUpdateSettings } from '../lib/session.js';
import {
  SETTINGS_GROUPS,
  searchSettings,
  visibleSettingsSections,
  type SettingsSearchResult,
} from '../lib/settings-index.js';
import {
  openSettings,
  closeSettings,
  useSettingsDialog,
  type SettingsSection,
} from '../lib/subscription.js';

import { AccountSettings } from './account-settings.js';
import { AppearanceSettings } from './appearance-settings.js';
import { DesktopSettings } from './desktop.js';
import { DeveloperSettings } from './developer-settings.js';
import { GamesSettings } from './games-settings.js';
import { LanguageSettings } from './language-settings.js';
import { NotificationSettings } from './notification-settings.js';
import { PlanGem, PlanShine } from './plan-gem.js';
import { PrivacySettings } from './privacy-settings.js';
import { ProfileSettings } from './profile-settings.js';
import { SecuritySettings } from './security-settings.js';
import { StreamerModeSettings } from './streamer-mode.js';
import { SubscriptionSection } from './subscription.js';
import { VoiceSettings } from './voice-settings.js';

/** The density, drawn: two cozy rows or five compact ones. */
function DensityThumbnail({ compact }: { readonly compact: boolean }) {
  return (
    <div className="flex h-full flex-col justify-center gap-2 bg-surface-ground p-3">
      {(compact ? [0, 1, 2, 3] : [0, 1]).map((row) => (
        <div key={row} className="flex items-center gap-1.5">
          {compact ? null : <span className="size-4 shrink-0 rounded-full bg-surface-hover" />}
          <span className="flex flex-1 flex-col gap-1">
            {compact ? null : <span className="h-1 w-1/3 rounded-full bg-line-strong/60" />}
            <span className="h-1 w-3/4 rounded-full bg-surface-hover" />
          </span>
        </div>
      ))}
    </div>
  );
}

/** The name of each option, as a key of the `settings` namespace: translated when painted. */
type OptionLabel = `messages.densities.${'cozy' | 'compact'}`;

interface Option<T> {
  readonly value: T;
  readonly label: OptionLabel;
  readonly preview: ReactNode;
}

/**
 * Mutually exclusive options in cards with a drawing.
 *
 * With real radios underneath: the keyboard already knows how to walk a radio group, and
 * reimplementing it with `div`s is how accessibility gets lost without noticing.
 */
function Cards<T extends string>({
  legend,
  name,
  setting,
  options,
  value,
  onChange,
}: {
  readonly legend: string;
  readonly name: string;
  /** Its key in the search index. */
  readonly setting: string;
  readonly options: readonly Option<T>[];
  readonly value: T | undefined;
  readonly onChange: (value: T) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <fieldset data-setting={setting} className="flex flex-col gap-3">
      <legend className="pb-3 text-base font-semibold">{legend}</legend>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {options.map((option) => {
          const active = value === option.value;

          return (
            <label key={option.value} className="group/option flex cursor-pointer flex-col gap-2">
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={active}
                onChange={() => {
                  onChange(option.value);
                }}
                className="peer sr-only"
              />
              <span
                className={cn(
                  'relative block h-20 overflow-hidden rounded-card ring-1 transition-[box-shadow] duration-150 ease-out',
                  'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-hover',
                  active ? 'ring-2 ring-accent' : 'ring-line group-hover/option:ring-line-strong',
                )}
              >
                {option.preview}
                {active ? (
                  <span
                    data-still-icons
                    className="absolute right-1.5 top-1.5 flex size-5 animate-[pop-in_160ms_var(--ease-out)] items-center justify-center rounded-full bg-accent text-on-accent"
                  >
                    <Check aria-hidden="true" className="size-3" strokeWidth={3} />
                  </span>
                ) : null}
              </span>
              <span
                className={cn('text-base', active ? 'font-medium text-primary' : 'text-secondary')}
              >
                {t(option.label)}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

const DENSITIES: Option<'cozy' | 'compact'>[] = [
  {
    value: 'cozy',
    label: 'messages.densities.cozy',
    preview: <DensityThumbnail compact={false} />,
  },
  {
    value: 'compact',
    label: 'messages.densities.compact',
    preview: <DensityThumbnail compact />,
  },
];

const SECTION_ICON: Readonly<Record<SettingsSection, Icon>> = {
  profile: UserRound,
  account: AtSign,
  security: ShieldCheck,
  privacy: Lock,
  // The plan's colored gem, the same as in the conversation list (docs/08).
  subscription: PlanGem,
  developers: Code,
  appearance: Palette,
  messages: MessageSquareText,
  notifications: Bell,
  voice: AudioLines,
  games: Gamepad2,
  desktop: Monitor,
  streamer: Radio,
  language: Languages,
};

/**
 * The sections, in two groups with their heading ("Your account", "App"): with ten
 * sections, an unbroken list reads worse than two of five. Each group is its own tab list,
 * so the arrows walk one group and Tab jumps to the next. On mobile only the icons remain,
 * and the heading gives way to a thin line.
 */
function SectionMenu() {
  const { t } = useTranslation('settings');
  const desktop = platform.isDesktop();
  const billing = useSellsPlans();
  const groupId = useId();

  return (
    <div className="flex flex-col gap-4 max-sm:gap-2">
      {SETTINGS_GROUPS.map((group, position) => {
        const sections = group.sections.filter((s) =>
          visibleSettingsSections(desktop, billing).includes(s),
        );
        const headingId = `${groupId}-${String(position)}`;
        return (
          <div
            key={group.label}
            className={cn(
              'flex flex-col gap-1',
              position > 0 && 'max-sm:border-t max-sm:border-line max-sm:pt-2',
            )}
          >
            <p id={headingId} className="px-3 pb-0.5 text-xs font-medium text-muted max-sm:sr-only">
              {t(group.label)}
            </p>
            <TabsList aria-labelledby={headingId}>
              {sections.map((section) => {
                const Icon = SECTION_ICON[section];
                // Subscription shines like the plan row of the conversation list (docs/08).
                const shines = section === 'subscription';
                return (
                  <TabsTrigger
                    key={section}
                    value={section}
                    className={shines ? 'plan-shine' : undefined}
                  >
                    {shines ? <PlanShine /> : null}
                    <Icon aria-hidden="true" />
                    <span className="max-sm:sr-only">{t(`sections.${section}`)}</span>
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </div>
        );
      })}
    </div>
  );
}

/** What can be focused inside a setting, to bring the focus to it on arrival. */
const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Points at the setting reached from the search box: brings it into view and makes it
 * flash, like the message you jump to from a reply; and if it was reached with the search
 * box focused, it hands it the focus, to carry on with the keyboard without looking for it
 * again. Some sections wait for their data before painting, so it's looked for during a
 * few frames.
 */
function useHighlightSetting(
  content: RefObject<HTMLDivElement | null>,
  focusOnArrival: RefObject<boolean>,
): void {
  const highlighted = useSettingsDialog((a) => a.highlighted);

  useEffect(() => {
    if (!highlighted) return;
    let frame = 0;
    let attempts = 0;
    const find = (): void => {
      const setting = content.current?.querySelector<HTMLElement>(
        `[role="tabpanel"][data-state="active"] [data-setting="${CSS.escape(highlighted.setting)}"]`,
      );
      if (!setting) {
        attempts += 1;
        if (attempts < 30) frame = requestAnimationFrame(find);
        return;
      }
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      setting.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
      // Removing the class and putting it back restarts the flash if it was already on.
      setting.classList.remove('setting-match');
      setting.getBoundingClientRect();
      setting.classList.add('setting-match');
      setTimeout(() => {
        setting.classList.remove('setting-match');
      }, 2000);
      if (focusOnArrival.current) {
        // In a group of options, the selected one: focus on another would look like another choice.
        const target =
          setting.querySelector<HTMLElement>('input[type="radio"]:checked') ??
          setting.querySelector<HTMLElement>(FOCUSABLE);
        target?.focus({ preventScroll: true });
      }
      focusOnArrival.current = false;
    };
    frame = requestAnimationFrame(find);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [highlighted, content, focusOnArrival]);
}

/**
 * Ctrl+F (⌘F on Mac) focuses the search box while Settings is the topmost thing. Outside
 * Settings, or with another dialog on top, it's still the browser's find.
 */
function useSearchShortcut(field: RefObject<HTMLInputElement | null>): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'f' || !(event.ctrlKey || event.metaKey)) return;
      if (event.altKey || event.shiftKey) return;
      const dialog = field.current?.closest('[role="dialog"]');
      const open = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
      if (!dialog || open[open.length - 1] !== dialog) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [field]);
}

/**
 * What was found, in place of the menu while searching: each setting with its section
 * below. The arrows move from the search box (the focus doesn't leave it) and Enter or a
 * click take you there.
 */
function SettingsResults({
  id,
  query,
  results,
  active,
  onActive,
  onSelect,
}: {
  readonly id: string;
  readonly query: string;
  readonly results: readonly SettingsSearchResult[];
  readonly active: number;
  readonly onActive: (position: number) => void;
  readonly onSelect: (result: SettingsSearchResult) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <div className="flex flex-col gap-1">
      <div
        id={id}
        role="listbox"
        aria-label={t('dialog.search.matches')}
        className="flex flex-col gap-1"
      >
        {results.map((result, position) => {
          const Icon = SECTION_ICON[result.section];
          const selected = position === active;
          return (
            <div
              key={`${result.section}-${result.setting ?? ''}`}
              id={`${id}-${String(position)}`}
              role="option"
              aria-selected={selected}
              // The focus stays in the search box: that way the arrows keep working.
              onPointerDown={(event) => {
                event.preventDefault();
              }}
              onPointerMove={() => {
                if (!selected) onActive(position);
              }}
              onClick={() => {
                onSelect(result);
              }}
              className={cn(
                'flex cursor-pointer select-none items-center gap-2.5 rounded-ui px-3 py-1.5 transition-colors duration-150 ease-out',
                selected ? 'bg-surface-hover text-primary' : 'text-secondary',
              )}
            >
              <Icon aria-hidden="true" className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-base font-medium">{result.title}</span>
                {result.setting === null ? null : (
                  <span className="block truncate text-xs text-muted">
                    {t(`sections.${result.section}`)}
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>
      {results.length === 0 ? (
        <p role="status" className="px-3 py-1.5 text-sm text-muted text-pretty">
          {t('dialog.search.nothing', { query: query.trim() })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Settings in a wide modal with a side menu, like in any desktop application: the search
 * box at the top, the sections on the left, what you change on the right, and sign out
 * apart and at the bottom, far from everything that's touched often.
 *
 * On open, the focus goes to the dialog and not to the search box: on mobile it would bring
 * up the keyboard unasked. With Tab, or with Ctrl+F, you get to it.
 */
export function SettingsDialog() {
  const open = useSettingsDialog((a) => a.open);
  const section = useSettingsDialog((a) => a.section);
  const wide = useSettingsDialog((a) => a.wide);
  const onOpenChange = (next: boolean) => {
    if (next) openSettings(section);
    else closeSettings();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        bare
        size="xl"
        // 64 rem: Settings › Profile fits its form and the preview side by side, with room
        // for a scrollbar (docs/08). While a theme is edited it widens so the editor's two
        // columns fit (docs/08, themes), sliding its edges outwards from the centre: never a
        // jump.
        className={cn(
          'h-[min(720px,85dvh)] max-w-[64rem] transition-[max-width] duration-[240ms] ease-[var(--ease-out)] motion-reduce:transition-none',
          wide && 'max-w-6xl',
        )}
        focusDialog
        // With something typed in the search box, Escape clears it; it only closes when empty.
        onEscapeKeyDown={(event) => {
          const active = document.activeElement;
          if (
            active instanceof HTMLInputElement &&
            active.hasAttribute('data-settings-search') &&
            active.value !== ''
          ) {
            event.preventDefault();
          }
        }}
      >
        <SettingsContent
          onClose={() => {
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

/** What's inside: it's mounted on open, so the search starts empty every time. */
function SettingsContent({ onClose }: { readonly onClose: () => void }) {
  const { t } = useTranslation(['settings', 'common']);
  const section = useSettingsDialog((a) => a.section);
  const billing = useSellsPlans();
  const { data: user } = useCurrentUser();
  const { data: settings } = useSettings(Boolean(user));
  const updateSettings = useUpdateSettings();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const focusOnArrival = useRef(false);
  const resultsId = useId();
  useHighlightSetting(content, focusOnArrival);
  useSearchShortcut(field);
  // Every section, and the theme editor that replaces Appearance (it's what widens
  // Settings), starts at its heading. The content box is one for all of them and kept the
  // scroll of the one before: going to the editor from "Create theme", down the page, cut
  // its heading. A setting reached from the search scrolls to itself afterwards, on its
  // next frame (`useHighlightSetting`).
  const wide = useSettingsDialog((a) => a.wide);
  useEffect(() => {
    content.current?.scrollTo({ top: 0 });
  }, [section, wide]);

  const signOut = useMutation({
    mutationFn: async () => {
      await authClient.signOut();
    },
    onSuccess: async () => {
      queryClient.clear();
      await navigate({ to: '/' });
    },
  });

  const searching = query.trim() !== '';
  const results = searchSettings(query, {
    desktop: platform.isDesktop(),
    billing,
    texts: (key) => t(key),
  });
  const shortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘F' : 'Ctrl+F';

  const search = (text: string): void => {
    setQuery(text);
    setActive(0);
  };
  const go = (result: SettingsSearchResult): void => {
    focusOnArrival.current = result.setting !== null && document.activeElement === field.current;
    search('');
    openSettings(result.section, result.setting ?? undefined);
  };

  return (
    <Tabs
      value={section}
      onValueChange={(value) => {
        openSettings(value as SettingsSection);
      }}
      orientation="vertical"
      // When wide, the search box heads the menu; on mobile, where the menu is only icons,
      // it takes the whole width at the top and its results cover the section while searching.
      className="grid min-h-0 flex-1 grid-cols-[14rem_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] max-sm:grid-cols-[auto_minmax(0,1fr)]"
    >
      <div className="col-start-1 row-start-1 flex flex-col gap-3 border-r border-line bg-surface-raised px-3 pb-3 pt-5 max-sm:col-span-2 max-sm:border-b max-sm:border-r-0 max-sm:py-3 max-sm:pr-14">
        <DialogTitle className="px-3 text-lg font-semibold max-sm:sr-only">
          {t('dialog.title')}
        </DialogTitle>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted"
          />
          <Input
            ref={field}
            role="combobox"
            aria-label={t('dialog.search.label')}
            aria-expanded={searching}
            aria-controls={resultsId}
            aria-autocomplete="list"
            aria-activedescendant={
              searching && results[active] ? `${resultsId}-${String(active)}` : undefined
            }
            data-settings-search=""
            autoComplete="off"
            spellCheck={false}
            placeholder={t('dialog.search.placeholder')}
            value={query}
            onChange={(event) => {
              search(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (results.length === 0) return;
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                setActive((before) => (before + step + results.length) % results.length);
              } else if (event.key === 'Enter') {
                const result = results[active];
                if (!result) return;
                event.preventDefault();
                go(result);
              } else if (event.key === 'Escape' && query !== '') {
                search('');
              }
            }}
            className="peer h-9 pl-8 pr-9"
          />
          {query === '' ? (
            <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-[6px] bg-surface-hover px-1.5 py-px font-sans text-2xs text-muted peer-focus:hidden max-sm:hidden">
              {shortcut}
            </kbd>
          ) : (
            <IconButton
              tooltip={false}
              label={t('dialog.search.clear')}
              size="xs"
              className="absolute right-1.5 top-1/2 -translate-y-1/2"
              onClick={() => {
                search('');
                field.current?.focus();
              }}
            >
              <X aria-hidden="true" />
            </IconButton>
          )}
        </div>
      </div>

      <nav
        aria-label={t('dialog.navigation')}
        className={cn(
          'col-start-1 row-start-2 flex min-h-0 flex-col gap-4 overflow-y-auto border-r border-line bg-surface-raised px-3 pb-3 pt-1 max-sm:pt-3',
          searching && 'max-sm:col-span-2 max-sm:border-r-0',
        )}
      >
        {searching ? (
          <SettingsResults
            id={resultsId}
            query={query}
            results={results}
            active={active}
            onActive={setActive}
            onSelect={go}
          />
        ) : (
          <SectionMenu />
        )}

        <div className="mt-auto border-t border-line pt-3">
          <Button
            variant="ghost"
            className="w-full justify-start px-3 text-danger-text hover:bg-danger hover:text-on-danger"
            onClick={() => {
              signOut.mutate();
            }}
            disabled={signOut.isPending}
          >
            <LogOut aria-hidden="true" />
            <span className={cn(!searching && 'max-sm:sr-only')}>
              {signOut.isPending ? t('dialog.loggingOut') : t('dialog.logOut')}
            </span>
          </Button>
          {/* Klang's version (docs/13, versions), to know which one each person has when
              talking about a bug. The desktop's, if any, in Settings › Desktop. */}
          <p
            className={cn(
              'px-3 pt-2 text-xs tabular-nums text-muted',
              !searching && 'max-sm:sr-only',
            )}
          >
            {t('dialog.version', { version: VERSION })}
          </p>
        </div>
      </nav>

      {/* Outside what scrolls: it stays at hand even if you scroll down a long section,
          and with the dialog's background so nothing crosses beneath it. */}
      <DialogClose asChild>
        <IconButton
          tooltip={false}
          label={t('common:actions.close')}
          size="sm"
          className="absolute right-4 top-4 z-10 bg-surface-overlay max-sm:top-3.5 max-sm:bg-transparent"
        >
          <X aria-hidden="true" />
        </IconButton>
      </DialogClose>

      <div
        ref={content}
        className={cn(
          // On the right, the X's lane (right-4 + its width): what scrolls never passes
          // beneath it.
          'col-start-2 row-span-2 row-start-1 min-w-0 overflow-y-auto py-7 pl-8 pr-16 max-sm:row-span-1 max-sm:row-start-2 max-sm:px-4 max-sm:py-5',
          searching && 'max-sm:hidden',
        )}
      >
        {/* Mounted even when not visible: what you've typed in your profile is still there
                when you come back from another section. It's lost when closing Settings, as
                when closing the dialog it used to be. */}
        <TabsContent
          value="profile"
          forceMount
          className="flex flex-col gap-1 data-[state=inactive]:hidden"
        >
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.profile')}</h3>
          <ProfileSettings
            onGoToRegister={() => {
              onClose();
            }}
          />
        </TabsContent>

        <TabsContent value="account" className="flex flex-col gap-1">
          <h3 className="pb-3 text-2xl font-semibold">{t('sections.account')}</h3>
          <AccountSettings
            onGoToRegister={() => {
              onClose();
            }}
          />
        </TabsContent>

        <TabsContent value="appearance" className="flex flex-col gap-1">
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.appearance')}</h3>
          <AppearanceSettings />
        </TabsContent>

        <TabsContent value="messages" className="flex flex-col gap-1">
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.messages')}</h3>
          <Cards
            legend={t('messages.density')}
            setting="density"
            name="density"
            options={DENSITIES}
            value={settings?.density}
            onChange={(density) => {
              updateSettings.mutate({ density });
            }}
          />
          <p className="pt-3 text-sm text-muted">{t('messages.explanation')}</p>
        </TabsContent>

        <TabsContent value="notifications" className="flex flex-col gap-1">
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.notifications')}</h3>
          <NotificationSettings />
        </TabsContent>

        <TabsContent value="voice" className="flex flex-col gap-1">
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.voice')}</h3>
          <VoiceSettings />
        </TabsContent>

        <TabsContent value="games" className="flex flex-col gap-1">
          <h3 className="pb-3 text-2xl font-semibold">{t('sections.games')}</h3>
          <GamesSettings />
        </TabsContent>

        {/* Only where plans are sold: a self-hosted install has no Subscription (docs/14). */}
        {billing ? (
          <TabsContent value="subscription" className="flex flex-col gap-1">
            <h3 className="pb-6 text-2xl font-semibold">{t('sections.subscription')}</h3>
            <SubscriptionSection />
          </TabsContent>
        ) : null}

        <TabsContent value="developers" className="flex flex-col gap-1">
          <h3 className="pb-3 text-2xl font-semibold">{t('sections.developers')}</h3>
          <DeveloperSettings />
        </TabsContent>

        <TabsContent value="security" className="flex flex-col gap-1">
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.security')}</h3>
          <SecuritySettings
            onGoToRegister={() => {
              onClose();
            }}
          />
        </TabsContent>

        <TabsContent value="desktop" className="flex flex-col gap-1">
          <h3 className="pb-6 text-2xl font-semibold">{t('sections.desktop')}</h3>
          <DesktopSettings />
        </TabsContent>

        <TabsContent value="streamer" className="flex flex-col gap-1">
          <h3 className="pb-3 text-2xl font-semibold">{t('sections.streamer')}</h3>
          <StreamerModeSettings />
        </TabsContent>

        <TabsContent value="privacy" className="flex flex-col gap-1">
          <h3 className="pb-3 text-2xl font-semibold">{t('sections.privacy')}</h3>
          <PrivacySettings />
        </TabsContent>

        <TabsContent value="language" className="flex flex-col gap-1">
          <LanguageSettings />
        </TabsContent>
      </div>
    </Tabs>
  );
}
