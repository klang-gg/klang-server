/**
 * The oldest web the gateway still serves without asking it to reload (docs/01, reloading an
 * old web).
 *
 * A tab left open, or the desktop app kept in the tray for days, runs the web it loaded then:
 * after a deploy that breaks old webs (a protocol or API change they don't understand), it would
 * keep running broken. The gateway sends this in every HELLO (`minWebVersion`, docs/03); a web
 * whose own version (`__KLANG_VERSION__`, the root package.json's) is below it reloads itself
 * at a safe moment: not in a call, not with something written in a box, not with a dialog open
 * (apps/web/src/lib/web-reload.ts). On desktop that's the page reload: the app stays open.
 *
 * Raise it in the release that breaks the old webs. In 0.0.21 it was 0.0.20. In 0.0.22 it's
 * 0.0.22 (docs/18, point 12): a 0.0.21 web doesn't know the staff decisions' notices, the
 * feature limits nor the banner, and would show a removal as "you've been sanctioned". It has to
 * go out with the root package.json at 0.0.22: a web of the same release below it would reload.
 * In 0.0.23 it's 0.0.23 (docs/02, incoming webhooks): a 0.0.22 web would paint a webhook's
 * message as a "Deleted user" and wouldn't see its embeds.
 * In 0.0.24 it's 0.0.24 (docs/02, threads): a 0.0.23 web doesn't know threads, and would count
 * a thread's messages (which reach whoever sees its channel) as messages of a channel it doesn't
 * have.
 * In 0.0.25 it's 0.0.25 (docs/03, the BOT tag): a 0.0.24 web would show a bot without its BOT
 * tag, which has to be seen everywhere (docs/12, 1.4).
 * In 0.0.26 it's 0.0.26 (docs/03, commands and interactions): a 0.0.25 web paints a bot's answer to
 * a command as a plain message, never sees its "thinking…" nor its ephemeral messages (it ignores
 * those events) and has no picker, so whoever used a command from it would wait for nothing.
 * In 0.0.27 it's 0.0.27 (docs/02, message components): a 0.0.26 web doesn't know `components`,
 * so it would paint a bot's v2 message empty and its buttons and selects not at all.
 * In 0.0.28 it's 0.0.28 (docs/03, who sees your status): a presence now travels by paths, each one
 * with what it may see, and a 0.0.27 web keeps only the last one that arrives. A friend who shares
 * a server with someone who shows their status only to friends would see them offline (the
 * server's path) or online by chance, depending on the order.
 * In 0.0.29 it's 0.0.29 (docs/06, Stripe): a 0.0.28 web expects Polar's `{ url }` from the checkout
 * routes and can't pay; it reloads into the Stripe payment dialog.
 * In 0.0.30 it's 0.0.30 (docs/12, verified bots past 100 servers): a 0.0.29 web shows the notice
 * that a bot lost its unreviewed intents as a rejected beta request.
 */
import { compareVersions } from './desktop-version.js';

export const MIN_WEB_VERSION = '0.0.30';

/**
 * Whether a web of `version` is below `minimum`. A version that can't be read (`dev`, a
 * malformed minimum) never asks for a reload: a reload loop would be worse than an old tab.
 */
export function webTooOld(version: string, minimum: string): boolean {
  return compareVersions(version, minimum) === -1;
}
