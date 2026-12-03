/**
 * What's in each Settings section, for its side menu's search box.
 *
 * It's an index written by hand and not a walk of the DOM: sections that aren't open aren't
 * mounted, and what's searched isn't always what the screen says (`teclado` leads to noise
 * suppression, `2fa` to two-factor authentication). Each setting has a key that's also its
 * `data-setting` in the section, so that it can be pointed out on arrival.
 *
 * The texts (each setting's name and the words it's found with) are in the translations,
 * namespace `settings` (`index.*`): each language sets its own, and the search is in the
 * active language. Only the keys go here; the caller gives the texts.
 *
 * If you add a setting, add it here and in the JSON's `index`: otherwise, the search box
 * doesn't find it.
 */
import { LANGUAGE_NAMES } from '@klang/shared';

export type SettingsSection =
  | 'profile'
  | 'account'
  | 'security'
  | 'privacy'
  | 'subscription'
  | 'developers'
  | 'appearance'
  | 'messages'
  | 'notifications'
  | 'voice'
  | 'games'
  | 'desktop'
  | 'streamer'
  | 'language';

/**
 * What each section is called in the address (`/settings/$section`): the URLs are what's
 * linked from outside, so they don't follow the inner names (which are also i18n key fragments:
 * `sections.<section>`) even where they match.
 */
export const SETTINGS_SECTION_IN_URL = {
  profile: 'profile',
  account: 'account',
  security: 'security',
  privacy: 'privacy',
  subscription: 'subscription',
  developers: 'developers',
  appearance: 'appearance',
  messages: 'messages',
  notifications: 'notifications',
  voice: 'voice',
  games: 'games',
  desktop: 'desktop',
  streamer: 'streamer-mode',
  language: 'language',
} as const satisfies Record<SettingsSection, string>;

/** The section of an address (`streamer-mode` → `streamer`); null if it's none. */
export function settingsSectionFromUrl(inUrl: string): SettingsSection | null {
  for (const [section, name] of Object.entries(SETTINGS_SECTION_IN_URL)) {
    if (name === inUrl) return section as SettingsSection;
  }
  return null;
}

/**
 * The menu, grouped as in Discord: what's yours and what's about how the app works on this
 * device. Profile goes first because it's what people come looking for most, and that's why
 * it's also what opens by default. Each group's label is its key in the translations
 * (namespace `settings`); each section's name, `sections.<section>`.
 */
export const SETTINGS_GROUPS: readonly {
  readonly label: 'groups.yourAccount' | 'groups.app';
  readonly sections: readonly SettingsSection[];
}[] = [
  {
    label: 'groups.yourAccount',
    // Developers (0.0.25): for everyone since 0.0.26, so that people learn bots exist. Outside
    // the bots' closed beta it says what they are and how to ask to join.
    sections: ['profile', 'account', 'security', 'privacy', 'subscription', 'developers'],
  },
  // Games goes here and not in "Your account" even though your games are stored in it: it's
  // what the desktop app sees on this computer, like voice. Who sees it is Privacy.
  {
    label: 'groups.app',
    sections: [
      'appearance',
      'messages',
      'notifications',
      'voice',
      'games',
      'desktop',
      'streamer',
      'language',
    ],
  },
];

/** The sections that only exist in the desktop app. */
const DESKTOP_ONLY: ReadonlySet<SettingsSection> = new Set(['desktop']);

/** The sections that only exist where plans are sold (Klang Cloud, docs/14). */
const BILLING_ONLY: ReadonlySet<SettingsSection> = new Set(['subscription']);

/**
 * The sections someone sees: the desktop ones only on the desktop, and Subscription only where
 * plans are sold (not in a self-hosted install, 0.0.30).
 */
export function visibleSettingsSections(
  desktop: boolean,
  billing = true,
): readonly SettingsSection[] {
  return SETTINGS_GROUPS.flatMap((group) => group.sections).filter(
    (section) => (desktop || !DESKTOP_ONLY.has(section)) && (billing || !BILLING_ONLY.has(section)),
  );
}

/**
 * The names of the languages, each in its own ("English", "Deutsch", "日本語"): they go with
 * the language setting in all of them, so that whoever types their own finds it even if the
 * app is in one they don't understand. They're proper names, not texts to translate.
 */
const ALL_LANGUAGE_NAMES = Object.values(LANGUAGE_NAMES).join(' ');

interface IndexedSetting {
  readonly section: SettingsSection;
  /** The one of the section's `data-setting`. */
  readonly key: string;
  /**
   * Where its texts are in the translations: `index.<text>.title`, as it's called on
   * screen, and `index.<text>.words`, others someone would search it with.
   */
  readonly text: string;
  /** Words that find it in any language, besides the translated ones. */
  readonly extra?: string;
  /** A setting of a section that's always visible, but that only exists on desktop. */
  readonly desktopOnly?: boolean;
}

const INDEX = [
  { section: 'profile', key: 'avatar', text: 'avatar' },
  { section: 'profile', key: 'banner', text: 'banner' },
  { section: 'profile', key: 'display-name', text: 'name' },
  { section: 'profile', key: 'bio', text: 'bio' },
  { section: 'profile', key: 'color', text: 'color' },
  // Klang 0.0.28: pronouns, the custom status, the two-colour theme and the links.
  { section: 'profile', key: 'pronouns', text: 'pronouns' },
  { section: 'profile', key: 'custom-status', text: 'customStatus' },
  { section: 'profile', key: 'profile-theme', text: 'profileTheme' },
  { section: 'profile', key: 'links', text: 'links' },
  { section: 'account', key: 'username', text: 'username' },
  { section: 'account', key: 'email', text: 'email' },
  { section: 'security', key: 'password', text: 'password' },
  { section: 'security', key: 'two-factor', text: 'twoFactor' },
  { section: 'security', key: 'sessions', text: 'sessions' },
  { section: 'privacy', key: 'direct-messages', text: 'directMessages' },
  { section: 'privacy', key: 'message-requests', text: 'messageRequests' },
  { section: 'privacy', key: 'friend-requests', text: 'friendRequests' },
  { section: 'privacy', key: 'presence-audience', text: 'presenceAudience' },
  { section: 'privacy', key: 'show-game', text: 'showGame' },
  { section: 'privacy', key: 'show-recent-games', text: 'showRecent' },
  { section: 'privacy', key: 'appear-in-stats', text: 'showInStats' },
  { section: 'privacy', key: 'show-mutuals', text: 'showMutuals' },
  { section: 'privacy', key: 'download-data', text: 'download' },
  { section: 'privacy', key: 'delete-account', text: 'delete' },
  { section: 'subscription', key: 'plan', text: 'plan' },
  { section: 'subscription', key: 'tier', text: 'tier' },
  { section: 'appearance', key: 'theme', text: 'theme' },
  { section: 'appearance', key: 'custom-themes', text: 'ownThemes' },
  { section: 'appearance', key: 'accent', text: 'accent' },
  { section: 'appearance', key: 'text-size', text: 'fontSize' },
  { section: 'appearance', key: 'corners', text: 'corners' },
  { section: 'messages', key: 'density', text: 'density' },
  { section: 'notifications', key: 'bell', text: 'bell' },
  { section: 'notifications', key: 'message-sound', text: 'messageSound' },
  { section: 'notifications', key: 'desktop-notifications', text: 'desktopNotifications' },
  { section: 'notifications', key: 'notify-from', text: 'notifyFrom' },
  {
    section: 'notifications',
    key: 'calls-to-front',
    text: 'callsToFront',
    desktopOnly: true,
  },
  { section: 'voice', key: 'devices', text: 'devices' },
  { section: 'voice', key: 'mic-test', text: 'micTest' },
  { section: 'voice', key: 'volume', text: 'volume' },
  { section: 'voice', key: 'noise', text: 'noiseSuppression' },
  { section: 'voice', key: 'echo', text: 'echoCancellation' },
  { section: 'voice', key: 'auto-gain', text: 'autoGain' },
  { section: 'voice', key: 'sounds', text: 'sounds' },
  { section: 'voice', key: 'screen-sounds', text: 'screenSounds' },
  { section: 'voice', key: 'ringtones', text: 'ringtones' },
  { section: 'voice', key: 'ptt', text: 'ptt' },
  { section: 'voice', key: 'shortcuts', text: 'keybinds' },
  { section: 'games', key: 'current-game', text: 'currentGame' },
  { section: 'games', key: 'custom-games', text: 'ownGames' },
  { section: 'desktop', key: 'launch-at-login', text: 'startup' },
  { section: 'desktop', key: 'close-to-tray', text: 'close' },
  { section: 'streamer', key: 'streamer-mode', text: 'streamerMode' },
  { section: 'streamer', key: 'streamer-auto', text: 'streamerAuto' },
  { section: 'streamer', key: 'streamer-hides', text: 'streamerHides' },
  { section: 'language', key: 'language', text: 'language', extra: ALL_LANGUAGE_NAMES },
] as const satisfies readonly IndexedSetting[];

type IndexText = (typeof INDEX)[number]['text'];

/** The keys (namespace `settings`) of the texts the search box searches in. */
export type SettingsSearchKey =
  `sections.${SettingsSection}` | `index.${IndexText}.title` | `index.${IndexText}.words`;

/**
 * Each key's text in the active language: in the app, the `t` of the `settings` namespace; in
 * the tests, the Spanish JSON. That way the search is in the language of whoever types.
 */
export type SettingsSearchTexts = (key: SettingsSearchKey) => string;

/** Without capitals or accents: `contraseña`, `Contrasena` and `CONTRASEÑA` are the same. */
function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

function wordsOf(text: string): string[] {
  return normalize(text)
    .split(/[^\p{L}\p{N}@]+/u)
    .filter((word) => word !== '');
}

/** Whether some word starts with what's typed: `contra` finds `contraseña`. */
function matches(term: string, words: readonly string[]): boolean {
  return words.some((word) => word.startsWith(term));
}

export interface SettingsSearchResult {
  readonly section: SettingsSection;
  /** The specific setting; null if what was found is the whole section. */
  readonly setting: string | null;
  /** Already in the active language. */
  readonly title: string;
}

/** Just enough for the list to fit in the menu without scrolling. */
const MAX = 8;

/**
 * What matches what's typed: each word has to start one of the setting's (its name, its other
 * words or its section's name). First the sections by their name, then the settings that
 * match by their name and then those that match by the rest; on a tie, in the menu's order.
 */
export function searchSettings(
  query: string,
  {
    desktop,
    billing = true,
    texts,
  }: {
    readonly desktop: boolean;
    /** Whether plans are sold here: without it, Subscription isn't found (docs/14). */
    readonly billing?: boolean;
    readonly texts: SettingsSearchTexts;
  },
): SettingsSearchResult[] {
  const terms = wordsOf(query);
  if (terms.length === 0) return [];
  const visible = visibleSettingsSections(desktop, billing);

  const candidates: { result: SettingsSearchResult; points: number; order: number }[] = [];

  visible.forEach((section, position) => {
    const sectionName = texts(`sections.${section}`);
    const ofSection = wordsOf(sectionName);
    if (terms.every((term) => matches(term, ofSection))) {
      candidates.push({
        result: { section, setting: null, title: sectionName },
        points: 3,
        order: position * 100,
      });
      // If what's typed is the section's name, the section is enough: all its settings
      // aren't listed after it.
      return;
    }

    INDEX.forEach((setting: IndexedSetting & { readonly text: IndexText }, index) => {
      if (setting.section !== section || (setting.desktopOnly === true && !desktop)) return;
      const title = texts(`index.${setting.text}.title`);
      const ofTitle = wordsOf(title);
      const ofSetting = [
        ...ofTitle,
        ...wordsOf(texts(`index.${setting.text}.words`)),
        ...wordsOf(setting.extra ?? ''),
      ];
      // `voz eco`: one word can be the section's and another the setting's.
      const all = [...ofSetting, ...ofSection];
      if (!terms.every((term) => matches(term, all))) return;
      // Typed whole, the title wins over others that only contain it: "tema" is the app's
      // theme before "Tema del perfil" (0.0.28).
      const exact =
        ofTitle.length === terms.length && ofTitle.every((word, i) => word === terms[i]);
      candidates.push({
        result: { section, setting: setting.key, title },
        points: exact ? 2.5 : terms.some((term) => matches(term, ofTitle)) ? 2 : 1,
        order: position * 100 + index + 1,
      });
    });
  });

  return candidates
    .sort((a, b) => b.points - a.points || a.order - b.order)
    .slice(0, MAX)
    .map((candidate) => candidate.result);
}
