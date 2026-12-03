/**
 * Opening an invite in the desktop app from the browser (docs/01, opening an invite in
 * the app), like Discord: the page tries `klang://invite/<code>` and, if there's no app, nothing
 * happens and you stay on the web.
 *
 * There's no way to know from the page whether the app is installed, so:
 *  - In Chrome, Edge and other desktop Chromiums it's tried **by itself**, once per invite and
 *    tab, and only if the page was reached from outside (not navigating within the web). There
 *    a scheme without an app does nothing, and one with an app brings up the browser's "Open
 *    Klang?".
 *  - In Firefox and Safari, no: a scheme without an app shows an error page or notice. There,
 *    as everywhere, the "Open in app" button remains, which is your decision.
 *  - On mobile there's no desktop app: it's neither tried nor offered.
 */
import { desktopInviteLink, platform } from '@klang/shared';

/** What the browser says about itself that matters here; from `navigator`, or by hand in the tests. */
export interface BrowserInfo {
  readonly userAgent: string;
  /** `navigator.userAgentData`, which only Chromiums have. */
  readonly userAgentData?: {
    readonly brands?: readonly { readonly brand: string }[];
    readonly mobile?: boolean;
  };
}

/** Phones and tablets (also the iPad that pretends to be a Mac: it has a touch screen). */
function isMobile(browser: BrowserInfo, touch: boolean): boolean {
  if (browser.userAgentData?.mobile === true) return true;
  if (/Android|iPhone|iPad|iPod|Mobile|CrOS/i.test(browser.userAgent)) return true;
  return browser.userAgent.includes('Macintosh') && touch;
}

/** Whether it makes sense to offer the app: on a computer and outside the app itself. */
export function canOfferApp(browser: BrowserInfo, touch: boolean, inApp: boolean): boolean {
  return !inApp && !isMobile(browser, touch);
}

/** Whether it's tried by itself: only in Chromium (see above). */
export function triesAutomatically(browser: BrowserInfo): boolean {
  return browser.userAgentData?.brands?.some((brand) => brand.brand === 'Chromium') === true;
}

/**
 * The page the tab was opened with. It's noted when this module loads, which goes in the
 * web's first chunk: if the invite isn't this one, it was reached by navigating within (a link
 * in a message, the return after signing in) and it isn't tried by itself.
 */
const INITIAL_PAGE = typeof location === 'undefined' ? '' : location.pathname;

function storageKey(code: string): string {
  return `klang:open-in-app:${code}`;
}

function currentBrowser(): BrowserInfo {
  return navigator;
}

/** What the invite page needs to know, once, when it mounts. */
export function appOffer(code: string): { readonly offer: boolean; readonly auto: boolean } {
  const browser = currentBrowser();
  const offer = canOfferApp(browser, navigator.maxTouchPoints > 1, platform.desktop() !== null);
  if (!offer) return { offer, auto: false };
  let alreadyTried = false;
  try {
    alreadyTried = sessionStorage.getItem(storageKey(code)) !== null;
  } catch {
    // Without storage (strict private window): better not to try than to repeat it.
    alreadyTried = true;
  }
  const auto =
    !alreadyTried &&
    triesAutomatically(browser) &&
    INITIAL_PAGE.replace(/\/$/, '') === `/invite/${code}`;
  return { offer, auto };
}

/** Tries to open it in the app. If there's no app, nothing happens: the page stays there. */
export function openInApp(code: string): void {
  try {
    sessionStorage.setItem(storageKey(code), '1');
  } catch {
    // Same as above: without storage only the memory is lost.
  }
  // With a link and not with `location`: for the browser it's the same (it hands the scheme to
  // the system and the page stays where it is), and a click can be observed in the tests,
  // while `location.assign` can't be replaced.
  const link = document.createElement('a');
  link.href = desktopInviteLink(code);
  link.rel = 'noopener';
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}
