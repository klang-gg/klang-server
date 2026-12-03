/**
 * The translation namespaces: one JSON per namespace and per language (`locales/<language>/`).
 * Each one is a part of the app, so whoever translates or changes texts knows where to look.
 * If one is added, it goes here, in each language's `index.ts` and as a file in each one.
 */
export const NAMESPACES = [
  /** What shows up everywhere: actions, presence, UI texts. */
  'common',
  /** API errors by their code, and validation ones. */
  'errors',
  /** The app's landing page, signing in, signing up, password recovery, the beta. */
  'auth',
  /** The conversation: messages, composer, attachments, emojis and GIFs. */
  'chat',
  /** Friends, direct messages, the list, the rail, your card, profiles, the desktop app. */
  'people',
  /** The bell and system notifications. */
  'notifications',
  /** Reporting, sanctions and staff warnings. */
  'moderation',
  /** Servers: channels, invites, members and their dialogs. */
  'servers',
  /** A server's settings: roles, permissions, banner. */
  'serverSettings',
  /** Your settings: profile, account, security, appearance, voice, desktop, language. */
  'settings',
  /** Plans, payment and server tiers. */
  'subscription',
  /** Voice, video, screen sharing and calls. */
  'voice',
  /** Privacy and terms: the frame (the texts go separately, one per language). */
  'legal',
  /** The message search (filters, results, history) and pinned messages. */
  'search',
  /** Settings › Games, what you're playing on your card and your profile. */
  'games',
  /** Discovery: the page of open servers and its setting in each server. */
  'discovery',
  /** Settings › Appearance: themes, the editor, the gallery and a link's theme. */
  'themes',
  /** The right-click menus: a person, a channel, a server, a message. */
  'menus',
  /** A server's stats: the dashboards, the widgets and the metrics catalog. */
  'stats',
  /** The staff's decisions from 0.0.22: their notice, the appeal, Staff decisions in Settings, the limits and the global banner. */
  'decisions',
  /** Bots (0.0.25): the developer portal, installing a bot and Settings › Developers. */
  'developers',
] as const;

export type Namespace = (typeof NAMESPACES)[number];
