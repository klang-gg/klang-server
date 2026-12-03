/**
 * Reloading a web older than the gateway serves (docs/01, reloading an old web; docs/03, HELLO).
 *
 * Every HELLO says the oldest web the gateway serves (`minWebVersion`). If this one is older,
 * it reloads itself, but only at a safe moment, and without telling anyone: nothing jarring.
 * Safe means:
 *  - not in a voice channel or a call (voice.ts registers it as a blocker);
 *  - nothing written and unsent: no composer with text, attachments or a reply
 *    (`data-unsaved`), no text area with something in it, no focused field with text;
 *  - no dialog open (settings, a form);
 *  - and the page hidden (a background tab, the desktop window in the tray) or nobody touching
 *    it for a minute.
 *
 * If the published web isn't newer yet (the gateway deployed before Cloudflare), the reload
 * would bring the same version back: one reload per minimum every 10 minutes, at most, written
 * in `sessionStorage`. On desktop it's the same page reload; the app stays open.
 */
import { webTooOld } from '@klang/shared';

import { VERSION } from './env.js';

/** How long without input counts as nobody using the page. */
export const IDLE_MS = 60_000;
/** One reload per minimum at most this often (the published web may not have caught up). */
export const RELOAD_RETRY_MS = 10 * 60_000;
const CHECK_EVERY_MS = 15_000;
const LAST_RELOAD_KEY = 'klang:web-reload';

/** What decides it, gathered from the page (so the rule can be tested without one). */
export interface ReloadMoment {
  readonly busy: boolean;
  readonly hidden: boolean;
  readonly idleMs: number;
  /** The last reload asked for this same minimum, in ms since the epoch, or null. */
  readonly lastReloadAt: number | null;
  readonly now: number;
}

/** Whether now is a good moment to reload, given that the web is too old. */
export function isSafeToReload(moment: ReloadMoment): boolean {
  if (moment.busy) return false;
  if (!moment.hidden && moment.idleMs < IDLE_MS) return false;
  return moment.lastReloadAt === null || moment.now - moment.lastReloadAt >= RELOAD_RETRY_MS;
}

const blockers: (() => boolean)[] = [];

/** Something that, while it says true, rules a reload out (a call). */
export function registerReloadBlocker(blocker: () => boolean): void {
  blockers.push(blocker);
}

/** Something written and not sent, or being written, or a dialog open. */
function pageBusy(): boolean {
  if (blockers.some((blocker) => blocker())) return true;
  if (document.querySelector('[data-unsaved], [role="dialog"], [role="alertdialog"]')) return true;
  // An empty box with the focus (the composer keeps it) loses nothing; one with text does.
  const active = document.activeElement;
  if (active instanceof HTMLInputElement && active.value.trim() !== '') return true;
  if (active instanceof HTMLElement && active.isContentEditable && active.textContent.trim()) {
    return true;
  }
  for (const box of document.querySelectorAll('textarea')) {
    if (box.value.trim() !== '') return true;
  }
  return false;
}

function lastReloadFor(minimum: string): number | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(LAST_RELOAD_KEY) ?? 'null') as {
      minimum?: unknown;
      at?: unknown;
    } | null;
    return stored?.minimum === minimum && typeof stored.at === 'number' ? stored.at : null;
  } catch {
    return null;
  }
}

let required: string | null = null;
let lastInput = Date.now();
let watching = false;

function check(): void {
  if (required === null) return;
  const now = Date.now();
  const safe = isSafeToReload({
    busy: pageBusy(),
    hidden: document.visibilityState === 'hidden',
    idleMs: now - lastInput,
    lastReloadAt: lastReloadFor(required),
    now,
  });
  if (!safe) return;
  try {
    sessionStorage.setItem(LAST_RELOAD_KEY, JSON.stringify({ minimum: required, at: now }));
  } catch {
    // Without storage there's no way to avoid a loop: better not to reload.
    return;
  }
  window.location.reload();
}

function watch(): void {
  if (watching) return;
  watching = true;
  const touched = (): void => {
    lastInput = Date.now();
  };
  for (const type of ['keydown', 'pointerdown', 'wheel'] as const) {
    window.addEventListener(type, touched, { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', check);
  window.setInterval(check, CHECK_EVERY_MS);
}

/** From each HELLO: if this web is below the minimum, reload when it's safe. */
export function noteMinWebVersion(minimum: unknown): void {
  if (typeof minimum !== 'string' || !webTooOld(VERSION, minimum)) {
    required = null;
    return;
  }
  required = minimum;
  watch();
  check();
}
