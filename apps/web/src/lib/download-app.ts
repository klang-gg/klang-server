/**
 * Downloading the desktop app: the landing's downloads page, in the app's language (October
 * 2026). The landing picks the installer by system and explains the
 * steps, so here we only take you there.
 *
 * The routes are the landing's (apps/landing/src/i18n/routes.ts): English at the root
 * (`/download/`) and the others with their lowercase code in front (`/es/download/`,
 * `/pt-br/download/`).
 */
import { DEFAULT_LANGUAGE, isLanguage, platform } from '@klang/shared';

import { LANDING_URL } from './env.js';
import { useInstance } from './instance.js';

/** A landing page in the app's language: `page` without slashes (`download`, `overture`). */
export function landingPageUrl(language: string, page: string): string {
  const actual = isLanguage(language) ? language : DEFAULT_LANGUAGE;
  const segment = actual === DEFAULT_LANGUAGE ? '' : `${actual.toLowerCase()}/`;
  return `${LANDING_URL}/${segment}${page}/`;
}

export function downloadsUrl(language: string): string {
  return landingPageUrl(language, 'download');
}

/**
 * Whether it makes sense to offer it: not from the desktop app itself, nor on a phone or a
 * tablet (touch screen without a mouse), where there's nothing to install.
 */
export function shouldOfferDesktopApp(): boolean {
  if (platform.desktop() !== null) return false;
  // The official app only opens Klang Cloud: a self-hosted install is used in the browser
  // (docs/14), so it isn't offered there.
  if (useInstance.getState().instance.edition === 'self') return false;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return !window.matchMedia('(pointer: coarse) and (hover: none)').matches;
}
