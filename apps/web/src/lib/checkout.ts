/**
 * The payment (Klang 0.0.29, S1; docs/06, "La web: el pago"): Checkout Sessions with Stripe's
 * Elements (`ui_mode: elements`). The dialog, the summary, the pay button and the errors are
 * Klang's (components/checkout-dialog.tsx); only the card fields (the Payment Element) and the
 * wallet buttons (the Express Checkout Element) are Stripe's, in Stripe's frames, styled with
 * the theme in use through the Appearance API.
 *
 * - Nothing of Stripe loads when the app starts: `@stripe/stripe-js` and Stripe.js
 *   are downloaded the first time someone opens a purchase, at the same time as the API creates
 *   the session, and reused afterwards.
 * - Discount codes (0.0.30) are applied with the session's own actions (`applyPromotionCode`),
 *   and the summary shows what Stripe then says: the discount and the price, never ours.
 * - The card goes from Stripe's fields to Stripe without passing through Klang, and what was
 *   bought arrives through the gateway (`SUBSCRIPTION_UPDATE`, `GUILD_TIER_UPDATE`) when Stripe's
 *   webhook does. Confirming only says "paid", which is what the celebration waits for
 *   (lib/celebration.ts).
 */
import type { Product } from '@klang/shared';
import type {
  Appearance,
  CustomFontSource,
  Stripe,
  StripeCheckoutApplyPromotionCodeResult,
  StripeCheckoutElementsSdk,
  StripeCheckoutLoadActionsSuccess,
  StripeCheckoutRemovePromotionCodeResult,
  StripeCheckoutSession,
} from '@stripe/stripe-js';
import { create } from 'zustand';

import type { ExpectedPurchase } from './celebration.js';
import { STRIPE_PUBLISHABLE_KEY } from './env.js';
import { BUILD_EDITION } from './instance.js';

let loading: Promise<Stripe> | null = null;

/**
 * Stripe.js, downloaded once. A failure (no network, a CSP that blocks it, no key) isn't kept:
 * the next purchase tries again.
 */
export function loadStripeOnce(): Promise<Stripe> {
  loading ??= (async () => {
    // A self-hosted build sells nothing and never downloads Stripe.js (docs/14): its CSP doesn't
    // even allow it.
    if (BUILD_EDITION === 'self') throw new Error('A self-hosted install has no billing.');
    if (!STRIPE_PUBLISHABLE_KEY) throw new Error('VITE_STRIPE_PUBLISHABLE_KEY is not set.');
    const { loadStripe } = await import('@stripe/stripe-js');
    const stripe = await loadStripe(STRIPE_PUBLISHABLE_KEY);
    if (!stripe) throw new Error('Stripe.js did not load.');
    return stripe;
  })().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

/** Stripe's test mode (a `pk_test_` key): the dialog says so, as Stripe's page did. */
export const STRIPE_TEST_MODE = (STRIPE_PUBLISHABLE_KEY ?? '').startsWith('pk_test_');

// --- The look: Klang's tokens as Stripe's Appearance API takes them ---

/** A colour as numbers: red, green and blue from 0 to 255, and the opacity from 0 to 1. */
export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/;
const RGB = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/;

/**
 * A token's colour, in the forms Klang's tokens and people's themes write them (`#rgb`,
 * `#rrggbb`, `#rrggbbaa`, `rgb(…)` with commas or spaces and a `/ alpha`). Anything else
 * (`color-mix()`, a name): undefined, and Stripe's theme keeps its own.
 */
export function parseColor(value: string): Rgba | undefined {
  const text = value.trim().toLowerCase();
  const hex = HEX.exec(text)?.[1];
  if (hex !== undefined) {
    const full = hex.length <= 4 ? hex.replace(/./g, (digit) => digit + digit) : hex;
    const channel = (i: number) => parseInt(full.slice(i * 2, i * 2 + 2), 16);
    return {
      r: channel(0),
      g: channel(1),
      b: channel(2),
      a: full.length === 8 ? channel(3) / 255 : 1,
    };
  }
  const rgb = RGB.exec(text);
  if (rgb === null) return undefined;
  const [r, g, b] = [rgb[1], rgb[2], rgb[3]].map((part) => Math.min(255, Number(part)));
  const alpha = rgb[4];
  const a =
    alpha === undefined
      ? 1
      : alpha.endsWith('%')
        ? Number(alpha.slice(0, -1)) / 100
        : Number(alpha);
  if ([r, g, b, a].some((n) => n === undefined || Number.isNaN(n))) return undefined;
  return { r: r ?? 0, g: g ?? 0, b: b ?? 0, a: Math.min(1, a) };
}

/** `#rrggbb`, which is what Stripe's colour variables take (no transparency). */
export function hexOf(color: Rgba): string {
  const two = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${two(color.r)}${two(color.g)}${two(color.b)}`;
}

/** `rgba(…)` with commas, for the shadows in Stripe's rules. */
export function rgbaOf(color: Rgba, opacity = 1): string {
  const a = Math.round(color.a * opacity * 1000) / 1000;
  return `rgba(${String(color.r)}, ${String(color.g)}, ${String(color.b)}, ${String(a)})`;
}

/** The family the fonts below are given inside Stripe's frames, and the same fallbacks. */
const FONT_FAMILY = "Geist, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";

/**
 * Stripe's Elements dressed as Klang's controls (docs/08), with the theme in use: Klang's,
 * light or dark, or someone's own, read from `<html>` when the payment opens.
 *
 * - The fields are Klang's wells: `surface-ground` with a hairline ring, `border-strong` under
 *   the pointer, a 2 px `accent-hover` ring with the focus, the danger colour when invalid;
 *   the labels on top, 13 px, 500, in `text-secondary`, as `TextField`.
 * - What's selected (the payment method's tab) is marked with light, not with the accent.
 * - 8 px corners (`--radius-ui`) and the text size times the person's scales; 16 px on a narrow
 *   screen, as Klang's inputs (iOS zooms below it).
 */
export function checkoutAppearance(
  root: HTMLElement = document.documentElement,
  narrow = typeof window !== 'undefined' && !window.matchMedia('(min-width: 640px)').matches,
): Appearance {
  const style = getComputedStyle(root);
  const token = (name: string) => parseColor(style.getPropertyValue(name));
  const scale = (name: string) => {
    const value = Number(style.getPropertyValue(name).trim() || '1');
    return Number.isFinite(value) && value > 0 ? value : 1;
  };
  const textScale = scale('--text-scale');
  const px = (n: number) => `${String(Math.round(n * 100) / 100)}px`;
  const dark = root.dataset['theme'] !== 'light';

  const ground = token('--surface-ground');
  const raised = token('--surface-raised');
  const hover = token('--surface-hover');
  const primary = token('--text-primary');
  const secondary = token('--text-secondary');
  const muted = token('--text-muted');
  const accent = token('--accent');
  const accentHover = token('--accent-hover') ?? accent;
  const onAccent = token('--on-accent');
  const dangerText = token('--danger-text');
  const danger = token('--danger') ?? dangerText;
  const line = token('--border');
  const lineStrong = token('--border-strong');

  const variables: NonNullable<Appearance['variables']> = {
    fontFamily: FONT_FAMILY,
    fontSmooth: 'always',
    fontSizeBase: px((narrow ? 16 : 14) * textScale),
    fontWeightNormal: '400',
    fontWeightMedium: '500',
    fontWeightBold: '600',
    borderRadius: px(8 * scale('--radius-scale')),
    gridRowSpacing: '16px',
    gridColumnSpacing: '12px',
    labelSpacing: '6px',
    tabSpacing: '8px',
  };
  const color = (name: keyof typeof variables, value: Rgba | undefined) => {
    if (value !== undefined) variables[name] = hexOf(value);
  };
  color('colorPrimary', accent);
  color('colorBackground', ground);
  color('colorText', primary);
  color('colorTextSecondary', secondary);
  color('colorTextPlaceholder', muted);
  color('colorDanger', dangerText);
  color('iconColor', muted);
  color('accessibleColorOnColorPrimary', onAccent);

  const ring = (value: Rgba | undefined, width = 1, opacity = 1) =>
    value === undefined
      ? {}
      : { boxShadow: `inset 0 0 0 ${String(width)}px ${rgbaOf(value, opacity)}` };
  const fill = (value: Rgba | undefined) =>
    value === undefined ? {} : { backgroundColor: hexOf(value) };
  const text = (value: Rgba | undefined) => (value === undefined ? {} : { color: hexOf(value) });
  const focus = accentHover === undefined ? {} : { outline: `2px solid ${hexOf(accentHover)}` };
  const small = { fontSize: px(13 * textScale) };

  return {
    theme: dark ? 'night' : 'stripe',
    labels: 'above',
    inputs: 'spaced',
    variables,
    rules: {
      '.Input': {
        border: 'none',
        ...fill(ground),
        ...ring(line),
        padding: '10px 12px',
        transition: 'box-shadow 150ms cubic-bezier(0.23, 1, 0.32, 1)',
      },
      '.Input:hover': ring(lineStrong, 1, 0.6),
      '.Input:focus': { outline: 'none', ...ring(accentHover, 2) },
      '.Input--invalid': ring(danger),
      '.Label': { ...text(secondary), ...small, fontWeight: '500' },
      '.Error': { ...text(dangerText), ...small },
      '.Tab': { border: 'none', ...fill(raised), ...ring(line), ...text(secondary) },
      '.Tab:hover': { ...fill(hover), ...text(primary) },
      '.Tab:focus': { ...focus, outlineOffset: '2px' },
      '.Tab--selected': { ...fill(hover), ...ring(lineStrong, 1, 0.6), ...text(primary) },
      '.Tab--selected:hover': text(primary),
      '.TabIcon--selected': primary === undefined ? {} : { fill: hexOf(primary) },
      '.TabLabel--selected': text(primary),
      '.Block': { border: 'none', ...fill(raised), ...ring(line) },
      '.AccordionItem': { border: 'none', ...fill(raised), ...ring(line) },
      '.AccordionItem--selected': text(primary),
      '.PickerItem': { border: 'none', ...fill(raised), ...ring(line) },
      '.PickerItem--selected': { ...fill(hover), ...ring(lineStrong, 1, 0.6) },
      '.CheckboxInput': { border: 'none', ...fill(ground), ...ring(lineStrong, 1, 0.6) },
      '.CheckboxInput--checked': fill(accent),
      '.CheckboxLabel': { ...text(secondary), ...small },
      '.DropdownItem--highlight': fill(hover),
      '.TermsText': { ...text(muted), fontSize: px(12 * textScale) },
      '.TermsLink': text(secondary),
    },
  };
}

/** `"url(...)"` out of an `@font-face` `src`, resolved against the page. */
function firstUrl(src: string): string | undefined {
  const match = /url\(\s*(['"]?)([^'")]+)\1\s*\)/.exec(src);
  return match?.[2] === undefined ? undefined : new URL(match[2], document.baseURI).href;
}

function asDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // `readAsDataURL` always gives a string.
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('Could not read the font.'));
    };
    reader.readAsDataURL(blob);
  });
}

let fonts: Promise<CustomFontSource[]> | null = null;

/**
 * Geist inside Stripe's frames, so the fields have Klang's letter. Stripe's frames live on
 * another origin and would need our font files with CORS; they get them as `data:` URLs instead,
 * read from the same files the app already loaded (its `@font-face` rules, each subset with its
 * `unicode-range`, upright only: 15-30 KB each, from the cache). Nothing reaches Google or anyone
 * else. If it fails, Stripe uses the next fallback (the system's sans).
 */
export function checkoutFonts(): Promise<CustomFontSource[]> {
  fonts ??= (async () => {
    const faces: { url: string; unicodeRange: string | undefined }[] = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue; // Another origin's sheet: not ours.
      }
      for (const rule of Array.from(rules)) {
        if (!(rule instanceof CSSFontFaceRule)) continue;
        const family = rule.style.getPropertyValue('font-family').replace(/['"]/g, '').trim();
        const italic = rule.style.getPropertyValue('font-style').trim() === 'italic';
        const url = firstUrl(rule.style.getPropertyValue('src'));
        if (family !== 'Geist Variable' || italic || url === undefined) continue;
        const range = rule.style.getPropertyValue('unicode-range').trim();
        faces.push({ url, unicodeRange: range === '' ? undefined : range });
      }
    }
    return Promise.all(
      faces.map(async ({ url, unicodeRange }) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`The font answered ${String(response.status)}.`);
        const src = `url(${await asDataUrl(await response.blob())})`;
        return {
          family: 'Geist',
          src,
          weight: '100 900',
          display: 'swap',
          ...(unicodeRange === undefined ? {} : { unicodeRange }),
        } satisfies CustomFontSource;
      }),
    );
  })().catch(() => {
    fonts = null;
    return [];
  });
  return fonts;
}

// --- What's open ---

/** What the open payment is for: its title and summary, and what the celebration waits for. */
export type CheckoutPurpose =
  | { readonly kind: 'plan'; readonly product: Product }
  | { readonly kind: 'server'; readonly product: Product; readonly guildId: string }
  | { readonly kind: 'pass' };

export function expectedPurchaseOf(purpose: CheckoutPurpose): ExpectedPurchase {
  return purpose.kind === 'server'
    ? { kind: 'server', guildId: purpose.guildId }
    : { kind: purpose.kind };
}

interface OpenCheckout {
  readonly stripe: Stripe;
  readonly clientSecret: string;
  readonly purpose: CheckoutPurpose;
  /** Paid (`true`) or closed without paying (`false`): called once. */
  readonly finish: (paid: boolean) => void;
}

/**
 * The payment on screen, if there is one: the dialog paints it (components/checkout-dialog.tsx).
 * `busy` while a payment is being confirmed: the dialog can't be closed then.
 */
export const useCheckout = create<{ readonly open: OpenCheckout | null; readonly busy: boolean }>(
  () => ({ open: null, busy: false }),
);

/** Shows the form and waits: true when it's paid, false when the dialog is closed without paying. */
export function openCheckout(input: Omit<OpenCheckout, 'finish'>): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (paid: boolean) => {
      if (done) return;
      done = true;
      useCheckout.setState({ open: null, busy: false });
      resolve(paid);
    };
    useCheckout.setState({ open: { ...input, finish }, busy: false });
  });
}

// --- Stripe's Elements in the dialog ---

/** How long a discount code lasts in a subscription (0.0.30), as Stripe says it. */
export type DiscountDuration =
  | { readonly kind: 'once' }
  | { readonly kind: 'forever' }
  | { readonly kind: 'months'; readonly months: number };

/** The discount code applied to the session (0.0.30). */
export interface CheckoutDiscount {
  /** The code as the person typed it (Stripe's), or null for a coupon without one. */
  readonly code: string | null;
  /** What it takes off, in cents, tax included. */
  readonly amount: number;
  /** For a subscription: how long it lasts. Null for a one-time payment. */
  readonly duration: DiscountDuration | null;
}

/** What the summary shows, from the session: Stripe's numbers, Klang's words. */
export interface CheckoutSummary {
  /** In cents (the currency's minor unit over 100), what `f.price` takes: what's paid now. */
  readonly total: number;
  /** Before the discount, in cents (the price), when there's one. */
  readonly subtotal: number;
  /** The part of `total` that's tax (prices include it): 0 without a tax registration. */
  readonly tax: number;
  /** Lowercase, as Stripe says it (`eur`). */
  readonly currency: string;
  /** A subscription's period; null for a one-time payment (the pass). */
  readonly interval: 'month' | 'year' | null;
  /** The code applied, if any (0.0.30). */
  readonly discount: CheckoutDiscount | null;
  /**
   * What the next period charges, when it isn't `total` (a code for the first payment only):
   * Stripe's own figure, null otherwise.
   */
  readonly next: number | null;
}

/**
 * Stripe's session, as the summary needs it. It reads `total.total.minorUnitsAmount`, the
 * currency and its divisor: `confirm` refuses to run unless the page has read them (Stripe makes
 * sure what's charged is what's on screen).
 */
export function summaryOf(session: StripeCheckoutSession): CheckoutSummary {
  const divisor = session.minorUnitsAmountDivisor || 100;
  const cents = (minor: number) => Math.round((minor * 100) / divisor);
  const interval = session.recurring?.interval;
  const total = cents(session.total.total.minorUnitsAmount);
  const off = cents(session.total.discount.minorUnitsAmount);
  const applied = session.discountAmounts?.[0];
  const recurring = applied?.recurring ?? null;
  const next =
    session.recurring === null ? null : cents(session.recurring.dueNext.total.minorUnitsAmount);
  return {
    total,
    subtotal: cents(session.total.subtotal.minorUnitsAmount),
    tax: cents(session.total.taxInclusive.minorUnitsAmount),
    currency: session.currency,
    interval: interval === 'month' || interval === 'year' ? interval : null,
    discount:
      off > 0
        ? {
            code: applied?.promotionCode ?? null,
            amount: off,
            duration:
              session.recurring === null
                ? null
                : recurring === null
                  ? { kind: 'once' }
                  : recurring.type === 'forever'
                    ? { kind: 'forever' }
                    : { kind: 'months', months: recurring.durationInMonths },
          }
        : null,
    next: next !== null && next !== total ? next : null,
  };
}

/** Why a code wasn't applied, for Klang's sentence in the person's language (0.0.30). */
export type CodeRefusal = 'invalid' | 'minimum' | 'notApplicable' | 'failed';

/** What applying or removing a code ended in. */
export type CodeResult = { readonly ok: true } | { readonly ok: false; readonly why: CodeRefusal };

/**
 * Stripe's refusal in Klang's terms: a code that doesn't exist, is off or has expired
 * (`invalidCode`); one that asks for a bigger amount (`promotionCodeAmountInsufficient`); any
 * other (a code for other products or other customers, which Stripe says only in English).
 */
export function codeRefusalOf(code: string | null): CodeRefusal {
  if (code === 'invalidCode') return 'invalid';
  if (code === 'promotionCodeAmountInsufficient') return 'minimum';
  return 'notApplicable';
}

/** What Stripe's Elements tell the dialog. */
export interface CheckoutListener {
  /** The session's numbers, at the start and whenever they change (the tax, with the address). */
  readonly onSummary: (summary: CheckoutSummary) => void;
  /** The card fields are on screen: the placeholder goes. */
  readonly onReady: () => void;
  /** Whether there are wallet buttons (Apple Pay, Google Pay) above the card fields. */
  readonly onWallets: (shown: boolean) => void;
  /** It couldn't be shown (Stripe.js failed, the session expired). */
  readonly onFailed: (error: unknown) => void;
  /** A payment is being confirmed (the button waits, the dialog can't be closed). */
  readonly onBusy: (busy: boolean) => void;
  /**
   * Why the payment didn't go (Stripe's message, in the session's language), or null to clear
   * it. What Stripe says at its fields (an incomplete or wrong one, a declined card) isn't
   * repeated here.
   */
  readonly onPayError: (message: string | null) => void;
  /** Paid. */
  readonly onPaid: () => void;
}

export interface MountedCheckout {
  /** Our pay button: checks the fields and confirms. */
  readonly pay: () => void;
  /** Applies a discount code (0.0.30); the summary changes through `onSummary`. */
  readonly applyCode: (code: string) => Promise<CodeResult>;
  /** Takes the code off. */
  readonly removeCode: () => Promise<CodeResult>;
  /** Removes Stripe's frames; nothing is said after it. */
  readonly destroy: () => void;
}

/** Where Stripe's frames go, inside Klang's dialog. */
export interface CheckoutSlots {
  readonly wallets: HTMLElement;
  readonly card: HTMLElement;
}

/**
 * Creates the Checkout session's Elements and mounts them in the dialog: the wallet buttons
 * (Express Checkout Element) and the card fields (Payment Element). Card
 * payments stay in Klang: `redirect: 'if_required'` only leaves the page for a payment method
 * that has to (a bank's page), which comes back to the session's `return_url`. 3-D Secure opens
 * in Stripe's own layer over the page.
 */
export function mountCheckout(
  slots: CheckoutSlots,
  open: Pick<OpenCheckout, 'stripe' | 'clientSecret'>,
  listener: CheckoutListener,
  options: {
    readonly appearance?: Appearance;
    readonly fonts?: Promise<CustomFontSource[]>;
  } = {},
): MountedCheckout {
  const state: {
    removed: boolean;
    busy: boolean;
    actions: StripeCheckoutLoadActionsSuccess | null;
    sdk: StripeCheckoutElementsSdk | null;
  } = { removed: false, busy: false, actions: null, sdk: null };
  // Read through a function: it changes while Stripe is awaited.
  const removed = () => state.removed;
  const elements: { destroy: () => void }[] = [];

  const setBusy = (busy: boolean) => {
    state.busy = busy;
    if (!removed()) listener.onBusy(busy);
  };

  const confirm = async (
    extra: Parameters<StripeCheckoutLoadActionsSuccess['confirm']>[0] = {},
  ): Promise<void> => {
    const actions = state.actions;
    if (actions === null || state.busy) return;
    setBusy(true);
    listener.onPayError(null);
    try {
      if (extra.expressCheckoutConfirmEvent === undefined) {
        // The fields first: an incomplete or wrong one says so under itself.
        const checked = await actions.validateElements();
        if (removed()) return;
        if (checked.type === 'error') {
          if (checked.error.code !== 'validation_error') listener.onPayError(checked.error.message);
          return;
        }
      }
      const result = await actions.confirm({ redirect: 'if_required', ...extra });
      if (removed()) return;
      if (result.type === 'success') listener.onPaid();
      // A declined card is said by Stripe at the card number, in the same red: not twice.
      else if (result.error.code !== 'paymentFailed') listener.onPayError(result.error.message);
    } catch (error) {
      if (!removed()) listener.onPayError(error instanceof Error ? error.message : null);
    } finally {
      setBusy(false);
    }
  };

  void (async () => {
    try {
      const fonts = (await options.fonts) ?? [];
      if (removed()) return;
      const sdk = open.stripe.initCheckoutElementsSdk({
        clientSecret: open.clientSecret,
        elementsOptions: {
          ...(options.appearance === undefined ? {} : { appearance: options.appearance }),
          fonts,
          loader: 'never',
        },
      });
      state.sdk = sdk;
      sdk.on('change', (session) => {
        if (!removed()) listener.onSummary(summaryOf(session));
      });
      const loaded = await sdk.loadActions();
      if (removed()) return;
      if (loaded.type === 'error') throw new Error(loaded.error.message);
      state.actions = loaded.actions;
      listener.onSummary(summaryOf(loaded.actions.getSession()));

      const dark = options.appearance?.theme !== 'stripe';
      const wallets = sdk.createExpressCheckoutElement({
        buttonHeight: 44,
        buttonTheme: { applePay: dark ? 'white' : 'black', googlePay: dark ? 'white' : 'black' },
        buttonType: { applePay: 'plain', googlePay: 'plain' },
        layout: { maxColumns: 2, maxRows: 1, overflow: 'auto' },
        paymentMethodOrder: ['apple_pay', 'google_pay'],
        // Only the device's wallets. Not Link (docs/08, "El pago"): its button is a big green bar
        // and its sign-up asks for a phone in four more fields; both looked pasted in.
        paymentMethods: {
          applePay: 'auto',
          googlePay: 'auto',
          link: 'never',
          amazonPay: 'never',
          paypal: 'never',
          klarna: 'never',
        },
      });
      wallets.on('ready', (event) => {
        if (!removed()) listener.onWallets(event.availablePaymentMethods !== undefined);
      });
      wallets.on('confirm', (event) => {
        void confirm({ expressCheckoutConfirmEvent: event });
      });
      wallets.mount(slots.wallets);
      elements.push(wallets);

      const card = sdk.createPaymentElement({
        layout: { type: 'tabs' },
        paymentMethodOrder: ['card'],
        // Apple Pay and Google Pay are the buttons above; Link, nowhere (see above).
        wallets: { applePay: 'never', googlePay: 'never', link: 'never' },
      });
      card.on('ready', () => {
        if (!removed()) listener.onReady();
      });
      card.on('loaderror', (event) => {
        if (!removed()) listener.onFailed(event.error);
      });
      card.mount(slots.card);
      elements.push(card);
    } catch (error) {
      if (!removed()) listener.onFailed(error);
    }
  })();

  /** A code action: never while paying, and its new numbers go to the summary. */
  const withCode = async (
    run: (
      actions: StripeCheckoutLoadActionsSuccess,
    ) => Promise<StripeCheckoutApplyPromotionCodeResult | StripeCheckoutRemovePromotionCodeResult>,
  ): Promise<CodeResult> => {
    const actions = state.actions;
    if (actions === null || state.busy) return { ok: false, why: 'failed' };
    try {
      const result = await run(actions);
      if (result.type === 'error') {
        return { ok: false, why: codeRefusalOf(result.error.code) };
      }
      if (!removed()) listener.onSummary(summaryOf(result.session));
      return { ok: true };
    } catch {
      return { ok: false, why: 'failed' };
    }
  };

  return {
    pay: () => {
      void confirm();
    },
    applyCode: (code) => withCode((actions) => actions.applyPromotionCode(code.trim())),
    removeCode: () => withCode((actions) => actions.removePromotionCode()),
    destroy: () => {
      state.removed = true;
      for (const element of elements.splice(0)) element.destroy();
    },
  };
}
