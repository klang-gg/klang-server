/**
 * What the desktop app and an invite's page need to open one in the app: our own
 * `klang://` protocol and an invite's code.
 *
 * Separate from `invites.ts` and without dependencies (not even Zod): the desktop's
 * main process and the web's Worker import only this (`@klang/shared/desktop-links`),
 * and have no reason to carry anything else.
 */

/** The web route that opens an invite. */
export const INVITE_PATH = '/invite/';

/**
 * An invite's code, on its own: what the API, the desktop app and the Worker accept.
 * Up to 32 for the Tier 2 custom invite; a generated one has 8.
 */
export const INVITE_CODE_PATTERN = /^[A-Za-z0-9-]{1,32}$/;

export function isInviteCode(code: string): boolean {
  return INVITE_CODE_PATTERN.test(code);
}

/** Our own protocol's scheme: `klang://invite/<code>` opens the desktop app. */
export const DESKTOP_PROTOCOL = 'klang';

export function desktopInviteLink(code: string): string {
  return `${DESKTOP_PROTOCOL}://invite/${code}`;
}

/**
 * Which web route a `klang://` link that reaches the desktop app opens, or `null` if it
 * isn't one we understand.
 *
 * It's the only thing that decides where the window navigates with something coming from
 * outside (another app, any page), so it trusts nothing: only `klang://invite/<code>`
 * (with one trailing slash at most), without user, password, port, query or hash, and a
 * valid code. Everything else is ignored; an arbitrary route is never opened.
 */
export function desktopLinkRoute(link: unknown): string | null {
  if (typeof link !== 'string' || link.length > 64) return null;
  // The scheme and the host can arrive in upper case (some systems normalise them and
  // others don't); the code already accepts both and is passed as is.
  const code = /^klang:\/\/invite\/([A-Za-z0-9-]{1,32})\/?$/i.exec(link)?.[1];
  return code === undefined ? null : `${INVITE_PATH}${code}`;
}
