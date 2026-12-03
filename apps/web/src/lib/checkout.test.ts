import type {
  Stripe,
  StripeCheckoutApplyPromotionCodeResult,
  StripeCheckoutConfirmResult,
  StripeCheckoutElementsSdkOptions,
  StripeCheckoutSession,
  StripeCheckoutValidateElementsResult,
} from '@stripe/stripe-js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkoutAppearance,
  expectedPurchaseOf,
  hexOf,
  mountCheckout,
  openCheckout,
  parseColor,
  rgbaOf,
  codeRefusalOf,
  summaryOf,
  useCheckout,
  type CheckoutListener,
  type CheckoutSummary,
} from './checkout.js';

describe('the colours of the tokens, as Stripe takes them', () => {
  it('reads the forms Klang’s tokens and people’s themes use', () => {
    expect(parseColor(' #1C1C21 ')).toEqual({ r: 28, g: 28, b: 33, a: 1 });
    expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor('#ffffff12')?.a).toBeCloseTo(0.07, 2);
    expect(parseColor('rgb(255 255 255 / 0.07)')).toEqual({ r: 255, g: 255, b: 255, a: 0.07 });
    expect(parseColor('rgba(15, 15, 25, 0.09)')).toEqual({ r: 15, g: 15, b: 25, a: 0.09 });
    expect(parseColor('rgb(0 0 0 / 50%)')?.a).toBe(0.5);
    // Anything else is left to Stripe's theme.
    for (const other of ['', 'red', 'color-mix(in oklch, red, blue)', 'url(x)', '#12345']) {
      expect(parseColor(other), other).toBeUndefined();
    }
  });

  it('writes hex for the variables and rgba for the shadows', () => {
    const line = { r: 255, g: 255, b: 255, a: 0.07 };
    expect(hexOf(line)).toBe('#ffffff');
    expect(rgbaOf(line)).toBe('rgba(255, 255, 255, 0.07)');
    expect(rgbaOf({ r: 107, g: 107, b: 120, a: 1 }, 0.6)).toBe('rgba(107, 107, 120, 0.6)');
  });
});

describe('Stripe’s fields dressed as Klang’s controls', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const dark: Record<string, string> = {
    '--surface-ground': '#0b0b0e',
    '--surface-raised': '#1a1a1f',
    '--surface-hover': '#232329',
    '--text-primary': '#ececf1',
    '--text-secondary': '#a3a3ad',
    '--text-muted': '#8a8a95',
    '--accent': '#6d4aff',
    '--accent-hover': '#7452ff',
    '--on-accent': '#ffffff',
    '--danger': '#d63c42',
    '--danger-text': '#ff6b70',
    '--border': 'rgb(255 255 255 / 0.07)',
    '--border-strong': '#6b6b78',
  };

  function root(tokens: Record<string, string>, theme: 'dark' | 'light' = 'dark') {
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (name: string) => tokens[name] ?? '',
    }));
    return { dataset: { theme } } as unknown as HTMLElement;
  }

  it('the theme in use: its wells, its text, its accent, its line', () => {
    const appearance = checkoutAppearance(root(dark), false);
    expect(appearance.theme).toBe('night');
    expect(appearance.labels).toBe('above');
    expect(appearance.variables).toMatchObject({
      colorPrimary: '#6d4aff',
      colorBackground: '#0b0b0e',
      colorText: '#ececf1',
      colorTextSecondary: '#a3a3ad',
      colorTextPlaceholder: '#8a8a95',
      colorDanger: '#ff6b70',
      fontSizeBase: '14px',
      borderRadius: '8px',
    });
    expect(appearance.variables?.fontFamily).toMatch(/^Geist, /);
    // A field: the well with its hairline, the accent ring with the focus.
    expect(appearance.rules?.['.Input']).toMatchObject({
      backgroundColor: '#0b0b0e',
      boxShadow: 'inset 0 0 0 1px rgba(255, 255, 255, 0.07)',
    });
    expect(appearance.rules?.['.Input:focus']).toMatchObject({
      boxShadow: 'inset 0 0 0 2px rgba(116, 82, 255, 1)',
    });
    // What's selected, with light: never with the accent.
    expect(JSON.stringify(appearance.rules?.['.Tab--selected'])).not.toContain('#6d4aff');
  });

  it('light, a person’s theme, their text size and corners, and a phone', () => {
    const tokens = {
      ...dark,
      '--surface-ground': '#efeff2',
      '--accent': '#c2185b',
      '--text-scale': '1.2',
      '--radius-scale': '0.5',
    };
    const appearance = checkoutAppearance(root(tokens, 'light'), true);
    expect(appearance.theme).toBe('stripe');
    expect(appearance.variables).toMatchObject({
      colorPrimary: '#c2185b',
      colorBackground: '#efeff2',
      // 16 px on a narrow screen (iOS zooms below it), times the person's scale.
      fontSizeBase: '19.2px',
      borderRadius: '4px',
    });
  });

  it('a colour Stripe can’t take is left to its theme, not sent broken', () => {
    const appearance = checkoutAppearance(
      root({ ...dark, '--accent': 'color-mix(in oklch, red, blue)' }),
      false,
    );
    expect(appearance.variables?.colorPrimary).toBeUndefined();
    expect(appearance.variables?.colorBackground).toBe('#0b0b0e');
  });
});

describe('the payment on screen', () => {
  it('waits for the dialog: paid or closed, once', async () => {
    const stripe = {} as Stripe;
    const paid = openCheckout({ stripe, clientSecret: 'cs_1', purpose: { kind: 'pass' } });
    const open = useCheckout.getState().open;
    expect(open?.clientSecret).toBe('cs_1');
    useCheckout.setState({ busy: true });
    open?.finish(true);
    // Closing afterwards (the dialog's fade) changes nothing.
    open?.finish(false);
    await expect(paid).resolves.toBe(true);
    expect(useCheckout.getState()).toMatchObject({ open: null, busy: false });
  });

  it('celebrates what was bought: a plan, a server’s tier or the pass', () => {
    expect(expectedPurchaseOf({ kind: 'plan', product: 'pro' })).toEqual({ kind: 'plan' });
    expect(expectedPurchaseOf({ kind: 'server', product: 'tier2', guildId: '9' })).toEqual({
      kind: 'server',
      guildId: '9',
    });
    expect(expectedPurchaseOf({ kind: 'pass' })).toEqual({ kind: 'pass' });
  });
});

const amount = (minorUnitsAmount: number) => ({ minorUnitsAmount, amount: '' });

function session(overrides: Partial<StripeCheckoutSession> = {}): StripeCheckoutSession {
  return {
    currency: 'eur',
    minorUnitsAmountDivisor: 100,
    canConfirm: true,
    recurring: { interval: 'month', dueNext: { total: amount(999) } },
    discountAmounts: null,
    total: {
      total: amount(999),
      subtotal: amount(999),
      discount: amount(0),
      taxInclusive: amount(173),
    },
    ...overrides,
  } as unknown as StripeCheckoutSession;
}

/** A session with a discount code applied (0.0.30), as Stripe returns it. */
function discounted(
  recurring: StripeCheckoutSession['discountAmounts'] extends (infer D)[] | null
    ? D extends { recurring: infer R }
      ? R
      : never
    : never,
  options: { readonly next?: number; readonly oneTime?: boolean } = {},
): StripeCheckoutSession {
  return session({
    recurring: options.oneTime
      ? null
      : ({
          interval: 'month',
          dueNext: { total: amount(options.next ?? 500) },
        } as unknown as StripeCheckoutSession['recurring']),
    discountAmounts: [
      {
        ...amount(499),
        displayName: 'Half price',
        promotionCode: 'VERANO50',
        recurring,
        percentOff: 50,
      },
    ],
    total: {
      total: amount(500),
      subtotal: amount(999),
      discount: amount(499),
      taxInclusive: amount(0),
    } as unknown as StripeCheckoutSession['total'],
  });
}

describe('the summary, from Stripe’s session', () => {
  it('the total and its tax in cents, the currency and the period', () => {
    expect(summaryOf(session())).toEqual({
      total: 999,
      subtotal: 999,
      tax: 173,
      currency: 'eur',
      interval: 'month',
      discount: null,
      next: null,
    });
    // The pass: one payment.
    expect(summaryOf(session({ recurring: null })).interval).toBeNull();
  });

  it('a discount code: Stripe’s amount, the code typed and how long it lasts (0.0.30)', () => {
    const forever = summaryOf(discounted({ type: 'forever' }));
    expect(forever).toMatchObject({ total: 500, subtotal: 999, next: null });
    expect(forever.discount).toEqual({
      code: 'VERANO50',
      amount: 499,
      duration: { kind: 'forever' },
    });
    expect(
      summaryOf(discounted({ type: 'repeating', durationInMonths: 3 })).discount,
    ).toMatchObject({ duration: { kind: 'months', months: 3 } });
    // Only the first payment: the next ones cost what Stripe says they cost.
    const once = summaryOf(discounted(null, { next: 999 }));
    expect(once.discount?.duration).toEqual({ kind: 'once' });
    expect(once.next).toBe(999);
    // The pass: no duration, no next payment.
    const pass = summaryOf(discounted(null, { oneTime: true }));
    expect(pass.discount?.duration).toBeNull();
    expect(pass.next).toBeNull();
  });

  it('Stripe’s refusals of a code, in Klang’s terms', () => {
    expect(codeRefusalOf('invalidCode')).toBe('invalid');
    expect(codeRefusalOf('promotionCodeAmountInsufficient')).toBe('minimum');
    // Another product's, another customer's, already used: Stripe says it only in English.
    expect(codeRefusalOf(null)).toBe('notApplicable');
  });
});

/** Stripe's Checkout Elements SDK, faked: what was created, mounted and confirmed. */
function fakeStripe(
  options: {
    readonly load?: 'error';
    readonly validate?: StripeCheckoutValidateElementsResult;
    readonly confirm?: StripeCheckoutConfirmResult;
    readonly applyCode?: StripeCheckoutApplyPromotionCodeResult | 'throw';
  } = {},
) {
  const log: string[] = [];
  const handlers: Record<string, ((event: unknown) => void) | undefined> = {};
  const inits: StripeCheckoutElementsSdkOptions[] = [];
  const confirms: unknown[] = [];
  const codes: string[] = [];
  const element = (name: string) => ({
    on: (event: string, handler: (event: unknown) => void) => {
      handlers[`${name}:${event}`] = handler;
    },
    mount: () => {
      log.push(`mount ${name}`);
    },
    destroy: () => {
      log.push(`destroy ${name}`);
    },
  });
  const stripe = {
    initCheckoutElementsSdk: (init: StripeCheckoutElementsSdkOptions) => {
      inits.push(init);
      return {
        on: (_event: 'change', handler: (s: StripeCheckoutSession) => void) => {
          handlers['change'] = handler as (event: unknown) => void;
        },
        loadActions: () =>
          Promise.resolve(
            options.load === 'error'
              ? { type: 'error', error: { message: 'expired', code: null } }
              : {
                  type: 'success',
                  actions: {
                    getSession: () => session(),
                    validateElements: () =>
                      Promise.resolve(options.validate ?? { type: 'success', session: session() }),
                    confirm: (args: unknown) => {
                      confirms.push(args);
                      return Promise.resolve(
                        options.confirm ?? { type: 'success', session: session() },
                      );
                    },
                    applyPromotionCode: (code: string) => {
                      codes.push(code);
                      if (options.applyCode === 'throw') {
                        return Promise.reject(new Error('offline'));
                      }
                      return Promise.resolve(
                        options.applyCode ?? {
                          type: 'success',
                          session: discounted({ type: 'forever' }),
                        },
                      );
                    },
                    removePromotionCode: () => {
                      codes.push('(removed)');
                      return Promise.resolve({ type: 'success', session: session() });
                    },
                  },
                },
          ),
        createExpressCheckoutElement: () => element('wallets'),
        createPaymentElement: () => element('card'),
      };
    },
  } as unknown as Stripe;
  return { stripe, log, handlers, inits, confirms, codes };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const slots = { wallets: {} as HTMLElement, card: {} as HTMLElement };

function listener(): { [K in keyof CheckoutListener]: ReturnType<typeof vi.fn> } {
  return {
    onSummary: vi.fn(),
    onReady: vi.fn(),
    onWallets: vi.fn(),
    onFailed: vi.fn(),
    onBusy: vi.fn(),
    onPayError: vi.fn(),
    onPaid: vi.fn(),
  };
}

describe('Stripe’s Elements in the dialog', () => {
  it('mounts the wallets and the card fields, styled and with our fonts, and says what’s on', async () => {
    const fake = fakeStripe();
    const events = listener();
    mountCheckout(slots, { stripe: fake.stripe, clientSecret: 'cs_a' }, events, {
      appearance: { theme: 'night' },
      fonts: Promise.resolve([{ family: 'Geist', src: 'url(data:font/woff2;base64,AA)' }]),
    });
    await flush();
    expect(fake.inits[0]).toMatchObject({
      clientSecret: 'cs_a',
      elementsOptions: { appearance: { theme: 'night' }, fonts: [{ family: 'Geist' }] },
    });
    expect(fake.log).toEqual(['mount wallets', 'mount card']);
    expect(events.onSummary).toHaveBeenCalledWith(expect.objectContaining({ total: 999 }));
    fake.handlers['card:ready']?.({});
    fake.handlers['wallets:ready']?.({ availablePaymentMethods: undefined });
    expect(events.onReady).toHaveBeenCalledTimes(1);
    expect(events.onWallets).toHaveBeenCalledWith(false);
  });

  it('our button checks the fields and confirms without leaving the page: paid', async () => {
    const fake = fakeStripe();
    const events = listener();
    const checkout = mountCheckout(slots, { stripe: fake.stripe, clientSecret: 'cs_b' }, events);
    await flush();
    checkout.pay();
    await flush();
    expect(fake.confirms).toEqual([{ redirect: 'if_required' }]);
    expect(events.onBusy.mock.calls).toEqual([[true], [false]]);
    expect(events.onPaid).toHaveBeenCalledTimes(1);
  });

  it('a field to fix and a declined card are said by Stripe at its fields, not twice', async () => {
    const invalid = fakeStripe({
      validate: {
        type: 'error',
        error: { code: 'validation_error', message: 'Incomplete', validation_errors: [] },
      },
    });
    const first = listener();
    const firstCheckout = mountCheckout(
      slots,
      { stripe: invalid.stripe, clientSecret: 'cs_c' },
      first,
    );
    await flush();
    firstCheckout.pay();
    await flush();
    await flush();
    expect(invalid.confirms).toEqual([]);
    expect(first.onPayError).not.toHaveBeenCalledWith(expect.any(String));

    const declined = fakeStripe({
      confirm: {
        type: 'error',
        error: { code: 'paymentFailed', message: 'Declined', paymentFailed: { declineCode: null } },
      },
    });
    const second = listener();
    const secondCheckout = mountCheckout(
      slots,
      { stripe: declined.stripe, clientSecret: 'cs_d' },
      second,
    );
    await flush();
    secondCheckout.pay();
    await flush();
    await flush();
    expect(second.onPaid).not.toHaveBeenCalled();
    expect(second.onPayError).not.toHaveBeenCalledWith(expect.any(String));
  });

  it('anything else is said under our button', async () => {
    const fake = fakeStripe({
      confirm: {
        type: 'error',
        error: { code: null, message: 'The session is no longer active.' },
      },
    });
    const events = listener();
    const eventsCheckout = mountCheckout(
      slots,
      { stripe: fake.stripe, clientSecret: 'cs_e' },
      events,
    );
    await flush();
    eventsCheckout.pay();
    await flush();
    await flush();
    expect(events.onPayError).toHaveBeenLastCalledWith('The session is no longer active.');
    expect(events.onBusy).toHaveBeenLastCalledWith(false);
  });

  it('a wallet confirms with its own event, without checking the card fields', async () => {
    const fake = fakeStripe({
      validate: { type: 'error', error: { code: null, message: 'x', validation_errors: [] } },
    });
    const events = listener();
    mountCheckout(slots, { stripe: fake.stripe, clientSecret: 'cs_f' }, events);
    await flush();
    const event = { expressPaymentType: 'google_pay' };
    fake.handlers['wallets:confirm']?.(event);
    await flush();
    expect(fake.confirms).toEqual([
      { redirect: 'if_required', expressCheckoutConfirmEvent: event },
    ]);
    expect(events.onPaid).toHaveBeenCalledTimes(1);
  });

  it('a session that can’t be shown is said, not thrown; once removed, nothing is said', async () => {
    const broken = fakeStripe({ load: 'error' });
    const failed = listener();
    mountCheckout(slots, { stripe: broken.stripe, clientSecret: 'cs_g' }, failed);
    await flush();
    expect(failed.onFailed).toHaveBeenCalledTimes(1);

    const fake = fakeStripe();
    const events = listener();
    const checkout = mountCheckout(slots, { stripe: fake.stripe, clientSecret: 'cs_h' }, events);
    await flush();
    checkout.destroy();
    expect(fake.log).toEqual(['mount wallets', 'mount card', 'destroy wallets', 'destroy card']);
    fake.handlers['card:ready']?.({});
    fake.handlers['change']?.(session());
    expect(events.onReady).not.toHaveBeenCalled();
    expect(events.onSummary).toHaveBeenCalledTimes(1);
  });
});

describe('discount codes in the dialog (0.0.30)', () => {
  it('a code goes to Stripe trimmed, and the summary takes Stripe’s numbers; removing it too', async () => {
    const fake = fakeStripe();
    const events = listener();
    const checkout = mountCheckout(slots, { stripe: fake.stripe, clientSecret: 'cs_i' }, events);
    await flush();
    expect(await checkout.applyCode('  VERANO50 ')).toEqual({ ok: true });
    expect(fake.codes).toEqual(['VERANO50']);
    const shown = events.onSummary.mock.lastCall?.[0] as CheckoutSummary | undefined;
    expect(shown?.total).toBe(500);
    expect(shown?.discount?.amount).toBe(499);
    expect(await checkout.removeCode()).toEqual({ ok: true });
    expect(events.onSummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ total: 999, discount: null }),
    );
  });

  it('what Stripe refuses, and what fails, comes back as Klang’s reason', async () => {
    const refusing = fakeStripe({
      applyCode: { type: 'error', error: { code: 'invalidCode', message: 'Invalid' } },
    });
    const events = listener();
    const checkout = mountCheckout(
      slots,
      { stripe: refusing.stripe, clientSecret: 'cs_j' },
      events,
    );
    await flush();
    expect(await checkout.applyCode('NOPE')).toEqual({ ok: false, why: 'invalid' });
    expect(events.onSummary).toHaveBeenCalledTimes(1);

    const offline = fakeStripe({ applyCode: 'throw' });
    const other = mountCheckout(
      slots,
      { stripe: offline.stripe, clientSecret: 'cs_k' },
      listener(),
    );
    await flush();
    expect(await other.applyCode('VERANO50')).toEqual({ ok: false, why: 'failed' });
  });

  it('nothing is applied before Stripe is ready', async () => {
    const fake = fakeStripe();
    const checkout = mountCheckout(
      slots,
      { stripe: fake.stripe, clientSecret: 'cs_l' },
      listener(),
    );
    expect(await checkout.applyCode('VERANO50')).toEqual({ ok: false, why: 'failed' });
    expect(fake.codes).toEqual([]);
  });
});
