/**
 * The payment dialog (Klang 0.0.29; docs/08, "El pago"): Klang's own dialog, with Stripe's card
 * fields in it. One for the whole app (main.tsx), painted while a payment is open
 * (lib/checkout.ts): the dialog that opened it has stepped aside and comes back when this one
 * closes, paid or not.
 *
 * From top to bottom: what's bought (the title), the summary in Klang's words with Stripe's
 * numbers (the price in the currency charged, the period, the taxes and, with a discount code,
 * its line), "Have a code?" (0.0.30), the wallet buttons if the device has one (Apple Pay,
 * Google Pay), the card fields (Stripe's Payment Element), the errors, our pay button and a quiet
 * line about who handles the card. Stripe's fields wear the theme in use (`checkoutAppearance`).
 *
 * Escape and the X close it; a click outside doesn't (a half-filled form isn't thrown away by a
 * stray click), and nothing does while a payment is being confirmed.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import { formatOvertureNumber } from '@klang/shared';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  Skeleton,
  TooltipProvider,
} from '@klang/ui';
import { Lock, X } from '@klang/ui/icons';
import { TicketPercent } from 'lucide-react';
import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import {
  STRIPE_TEST_MODE,
  checkoutAppearance,
  checkoutFonts,
  mountCheckout,
  useCheckout,
  type CheckoutDiscount,
  type CheckoutPurpose,
  type CheckoutSummary,
  type CodeRefusal,
  type MountedCheckout,
} from '../lib/checkout.js';
import { usePassInProgress } from '../lib/overture.js';

/** The key of each product's name (`subscription` namespace). */
const NAME_KEY = {
  plus: 'plans.plus',
  pro: 'plans.pro',
  tier1: 'plans.tier1',
  tier2: 'plans.tier2',
} as const;

function useServerName(purpose: CheckoutPurpose): string | null {
  return useGatewayStore((s) =>
    purpose.kind === 'server'
      ? (s.servers.find((x) => x.id === purpose.guildId)?.name ?? null)
      : null,
  );
}

function useTitle(purpose: CheckoutPurpose): string {
  const { t } = useTranslation('subscription');
  const serverName = useServerName(purpose);
  if (purpose.kind === 'pass') return t('overture.purchase.button');
  const plan = t(NAME_KEY[purpose.product]);
  return purpose.kind === 'server' && serverName !== null
    ? t('checkout.titleServer', { server: serverName, tier: plan })
    : t('card.upgradeTo', { plan });
}

export function CheckoutDialog() {
  const open = useCheckout((s) => s.open);
  const busy = useCheckout((s) => s.busy);
  const isOpen = open !== null;
  // What was open stays painted while the dialog fades out (adjusting state in the render,
  // not in an effect: React's pattern for keeping a previous value).
  const [shown, setShown] = useState(open);
  if (open !== null && open !== shown) setShown(open);

  // Not a modal Radix dialog: Stripe opens its own layer over the page for 3-D Secure and wallets
  // (a frame appended to <body>), and a modal dialog would take the focus back from it and
  // block its clicks (Radix traps the focus and sets `pointer-events: none` on <body>). The
  // app underneath is made `inert` instead, which leaves out only what isn't inside it: this
  // dialog and Stripe's layer. A real effect on the DOM, undone when the payment closes.
  useEffect(() => {
    const root = document.getElementById('root');
    if (!isOpen || !root) return;
    root.inert = true;
    return () => {
      root.inert = false;
    };
  }, [isOpen]);

  if (shown === null) return null;
  return (
    <Dialog
      modal={false}
      open={isOpen}
      onOpenChange={(next) => {
        if (!next && !busy) open?.finish(false);
      }}
    >
      {isOpen
        ? createPortal(
            <div
              aria-hidden="true"
              className="fixed inset-0 z-50 animate-[fade-in_200ms_var(--ease-out)] bg-black/55 backdrop-blur-[3px]"
            />,
            document.body,
          )
        : null}
      {/* Its own tooltips (the X of a discount code): it lives outside the app's layout. */}
      <TooltipProvider delayDuration={400} skipDelayDuration={300}>
        <CheckoutContent key={shown.clientSecret} open={shown} />
      </TooltipProvider>
    </Dialog>
  );
}

type Open = NonNullable<ReturnType<typeof useCheckout.getState>['open']>;

function CheckoutContent({ open }: { readonly open: Open }) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const title = useTitle(open.purpose);
  const [summary, setSummary] = useState<CheckoutSummary | null>(null);
  const [ready, setReady] = useState(false);
  const [wallets, setWallets] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useCheckout((s) => s.busy);
  const [checkout, setCheckout] = useState<MountedCheckout | null>(null);
  // The elements as state, not refs: the dialog's portal paints a frame later than this
  // component, and the effect has to run again when they're there.
  const [walletSlot, setWalletSlot] = useState<HTMLDivElement | null>(null);
  const [cardSlot, setCardSlot] = useState<HTMLDivElement | null>(null);
  // Discount codes (0.0.30): what a screen reader hears when one goes on or off, and whether
  // taking one off failed.
  const [codeNews, setCodeNews] = useState('');
  const [removing, setRemoving] = useState(false);
  const [removeFailed, setRemoveFailed] = useState(false);
  const payRef = useRef<HTMLButtonElement>(null);

  // Mounting Stripe's frames is a real effect (outside React), removed on unmount.
  useEffect(() => {
    if (!walletSlot || !cardSlot) return;
    const mounted = mountCheckout(
      { wallets: walletSlot, card: cardSlot },
      open,
      {
        onSummary: setSummary,
        onReady: () => {
          setReady(true);
        },
        onWallets: setWallets,
        onFailed: () => {
          setFailed(true);
        },
        onBusy: (next) => {
          useCheckout.setState({ busy: next });
        },
        onPayError: setError,
        onPaid: () => {
          open.finish(true);
        },
      },
      { appearance: checkoutAppearance(), fonts: checkoutFonts() },
    );
    setCheckout(mounted);
    return () => {
      mounted.destroy();
      setCheckout(null);
    };
  }, [walletSlot, cardSlot, open]);

  const price = summary === null ? null : f.price(summary.total, summary.currency);
  const action =
    open.purpose.kind === 'pass'
      ? price === null
        ? t('overture.purchase.button')
        : t('checkout.pay', { price })
      : t('checkout.subscribe');
  const codesUsable = ready && !busy && checkout !== null;

  const applyCode = async (code: string): Promise<CodeRefusal | null> => {
    if (checkout === null) return 'failed';
    const result = await checkout.applyCode(code);
    if (!result.ok) return result.why;
    setRemoveFailed(false);
    setCodeNews(t('checkout.code.applied', { code: code.trim() }));
    // The field goes away with the code applied: the focus goes on to paying.
    payRef.current?.focus();
    return null;
  };
  const removeCode = async () => {
    if (checkout === null || removing) return;
    setRemoving(true);
    setRemoveFailed(false);
    const result = await checkout.removeCode();
    setRemoving(false);
    if (result.ok) setCodeNews(t('checkout.code.removed'));
    else setRemoveFailed(true);
  };

  return (
    <DialogContent
      title={title}
      size="md"
      onInteractOutside={(event) => {
        event.preventDefault();
      }}
      onEscapeKeyDown={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      {failed ? (
        <p role="alert" className="text-sm text-danger-text">
          {t('errors.couldNotOpen')}
        </p>
      ) : null}
      <div data-checkout className={failed ? 'hidden' : 'flex flex-col gap-5'}>
        <div className="flex flex-col gap-3">
          <Summary
            purpose={open.purpose}
            summary={summary}
            price={price}
            onRemoveCode={
              codesUsable && !removing
                ? () => {
                    void removeCode();
                  }
                : null
            }
          />
          {removeFailed ? (
            <p role="alert" className="text-sm text-danger-text">
              {t('checkout.code.errors.removeFailed')}
            </p>
          ) : null}
          {summary !== null && summary.discount === null ? (
            <CodeField disabled={!codesUsable} onApply={applyCode} />
          ) : null}
          <span role="status" className="sr-only">
            {codeNews}
          </span>
        </div>

        <div className="relative flex flex-col gap-5">
          {ready ? null : (
            <div role="status" className="absolute inset-x-0 top-0 flex flex-col gap-4">
              <span className="sr-only">{t('checkout.loading')}</span>
              <div className="grid grid-cols-2 gap-2">
                <Skeleton className="h-14" />
                <Skeleton className="h-14" />
              </div>
              <Skeleton className="h-4 w-1/4" />
              <Skeleton className="h-10 w-full" />
              <div className="grid grid-cols-2 gap-3">
                <Skeleton className="h-10" />
                <Skeleton className="h-10" />
              </div>
            </div>
          )}
          {/* Stripe's wallet buttons, when the device has one; the card fields, always. */}
          <div className={wallets && ready ? 'flex flex-col gap-4' : 'hidden'}>
            <div ref={setWalletSlot} data-checkout-wallets />
            <p className="text-sm text-muted">{t('checkout.orCard')}</p>
          </div>
          <div
            ref={setCardSlot}
            data-checkout-card
            className={
              ready
                ? 'min-h-[12rem] animate-[fade-in_200ms_var(--ease-out)]'
                : 'min-h-[12rem] opacity-0'
            }
          />
        </div>

        <div className="flex flex-col gap-3">
          {error === null ? null : (
            <p role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          )}
          <Button
            ref={payRef}
            size="lg"
            className="w-full"
            data-checkout-pay
            disabled={!ready || busy || checkout === null}
            aria-busy={busy}
            onClick={() => {
              checkout?.pay();
            }}
          >
            {busy ? (
              <span
                aria-hidden="true"
                className="size-4 animate-spin rounded-full border-2 border-on-accent/40 border-t-on-accent"
              />
            ) : null}
            {action}
          </Button>
          <span role="status" className="sr-only">
            {busy ? t('checkout.processing') : ''}
          </span>
          <div className="flex items-start gap-2 text-xs text-muted">
            <Lock aria-hidden="true" className="mt-px size-3.5 shrink-0" />
            <span className="text-pretty">
              {STRIPE_TEST_MODE ? (
                <Badge variant="outline" className="mr-1.5 align-[1px]">
                  {t('checkout.testMode')}
                </Badge>
              ) : null}
              {t('checkout.description')}
            </span>
          </div>
        </div>
      </div>
    </DialogContent>
  );
}

/**
 * What's being bought, in Klang's words: the product (and the server it's for), whether it
 * renews, the taxes, and the price with its period. The numbers are Stripe's (the session's
 * total, in the currency it charges), so what's said is what's charged. With a discount code
 * (0.0.30), the price before it struck through, the code's line under a hairline and, if only
 * the first payment is discounted, what the next ones cost.
 */
function Summary({
  purpose,
  summary,
  price,
  onRemoveCode,
}: {
  readonly purpose: CheckoutPurpose;
  readonly summary: CheckoutSummary | null;
  readonly price: string | null;
  /** Takes the discount code off; null while it can't (loading, paying, already removing). */
  readonly onRemoveCode: (() => void) | null;
}) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const serverName = useServerName(purpose);
  const passNumber = usePassInProgress((s) => s.nextNumber);

  const name = purpose.kind === 'pass' ? t('checkout.passName') : t(NAME_KEY[purpose.product]);
  const interval = summary?.interval ?? null;
  const detail =
    purpose.kind === 'pass'
      ? passNumber === null
        ? null
        : t('overture.purchase.hint', { number: formatOvertureNumber(passNumber) })
      : interval === null
        ? null
        : purpose.kind === 'server' && serverName !== null
          ? t(`checkout.renewsFor.${interval}`, { server: serverName })
          : t(`checkout.renews.${interval}`);
  const taxes =
    summary === null
      ? null
      : summary.tax > 0
        ? t('checkout.taxIncluded', { amount: f.price(summary.tax, summary.currency) })
        : t('checkout.taxesIncluded');
  // A code for the first payment only: today's price isn't the period's (Stripe's figures).
  const next = summary?.next ?? null;
  const then =
    next === null || interval === null || summary === null
      ? null
      : t(`checkout.then.${interval}`, { price: f.price(next, summary.currency) });
  const period =
    summary === null
      ? null
      : interval === null
        ? t('checkout.once')
        : next !== null
          ? t('checkout.today')
          : t(`checkout.per.${interval}`);
  const discount = summary?.discount ?? null;

  return (
    <section
      data-checkout-summary
      className="flex flex-col rounded-card bg-surface-raised px-4 py-3.5 shadow-raised"
    >
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold text-primary">{name}</p>
          {detail === null ? null : <p className="pt-0.5 text-sm text-secondary">{detail}</p>}
          {then === null ? null : (
            <p data-checkout-then className="pt-0.5 text-sm text-secondary">
              {then}
            </p>
          )}
          {taxes === null ? (
            <Skeleton className="mt-1.5 h-3.5 w-28" />
          ) : (
            <p className="pt-0.5 text-sm text-muted">{taxes}</p>
          )}
        </div>
        <div className="shrink-0 text-right">
          {price === null || summary === null ? (
            <Skeleton className="ml-auto h-6 w-16" />
          ) : (
            <p className="flex items-baseline justify-end gap-2">
              {discount === null ? null : (
                <s data-tabular className="text-sm text-muted">
                  <span className="sr-only">{t('checkout.discount.before')} </span>
                  {f.price(summary.subtotal, summary.currency)}
                </s>
              )}
              <span data-tabular data-checkout-total className="text-xl font-semibold text-primary">
                {price}
              </span>
            </p>
          )}
          {period === null ? null : <p className="text-sm text-muted">{period}</p>}
        </div>
      </div>
      {discount === null || summary === null ? null : (
        <DiscountLine discount={discount} currency={summary.currency} onRemove={onRemoveCode} />
      )}
    </section>
  );
}

/**
 * The code applied, under a hairline inside the summary (0.0.30): the code as typed, how long it
 * lasts, what it takes off and the X that takes it off. The numbers are Stripe's.
 */
function DiscountLine({
  discount,
  currency,
  onRemove,
}: {
  readonly discount: CheckoutDiscount;
  readonly currency: string;
  readonly onRemove: (() => void) | null;
}) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const duration = discount.duration;
  const lasts =
    duration === null
      ? null
      : duration.kind === 'months'
        ? t('checkout.discount.months', { count: duration.months })
        : t(`checkout.discount.${duration.kind}`);
  return (
    <div
      data-checkout-discount
      className="mt-3 flex animate-[fade-in_200ms_var(--ease-out)] items-center gap-2.5 border-t border-line pt-3 text-sm"
    >
      <TicketPercent aria-hidden="true" className="size-4 shrink-0 text-secondary" />
      <p className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <span className="truncate font-mono text-[0.8125rem] font-medium text-primary">
          {discount.code ?? t('checkout.discount.label')}
        </span>
        {lasts === null ? null : <span className="text-muted">{lasts}</span>}
      </p>
      <span data-tabular className="shrink-0 text-secondary">
        −{f.price(discount.amount, currency)}
      </span>
      <IconButton
        size="xs"
        label={t('checkout.code.remove')}
        disabled={onRemove === null}
        className="-mr-1.5"
        onClick={() => {
          onRemove?.();
        }}
      >
        <X aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/**
 * "Have a code?" (0.0.30): a quiet link that opens the field. Stripe checks the code
 * (`applyPromotionCode`); what it refuses is said in Klang's words, in the person's language.
 * Neither is violet: the pay button is the only one.
 */
function CodeField({
  disabled,
  onApply,
}: {
  readonly disabled: boolean;
  /** Null when it went on; otherwise, why not. */
  readonly onApply: (code: string) => Promise<CodeRefusal | null>;
}) {
  const { t } = useTranslation('subscription');
  const id = useId();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [checking, setChecking] = useState(false);
  const [refusal, setRefusal] = useState<CodeRefusal | null>(null);

  if (!open) {
    return (
      <button
        type="button"
        data-checkout-code-open
        className="self-start rounded-ui text-sm text-secondary underline-offset-4 transition-colors duration-150 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
        onClick={() => {
          setOpen(true);
        }}
      >
        {t('checkout.code.open')}
      </button>
    );
  }

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (checking || disabled || value.trim() === '') return;
    setChecking(true);
    setRefusal(null);
    const why = await onApply(value);
    setChecking(false);
    setRefusal(why);
  };

  return (
    <form
      data-checkout-code
      className="flex animate-[fade-in_200ms_var(--ease-out)] flex-col gap-1.5"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <label htmlFor={id} className="text-sm font-medium text-secondary">
        {t('checkout.code.label')}
      </label>
      <div className="flex gap-2">
        <Input
          id={id}
          // Opened on purpose: the next thing is typing it.
          autoFocus
          value={value}
          readOnly={checking}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={64}
          aria-invalid={refusal === null ? undefined : true}
          aria-describedby={refusal === null ? undefined : `${id}-error`}
          className="min-w-0 flex-1 font-mono uppercase"
          onChange={(event) => {
            setValue(event.target.value);
            setRefusal(null);
          }}
        />
        <Button
          type="submit"
          variant="secondary"
          className="h-10"
          disabled={disabled || checking || value.trim() === ''}
          aria-busy={checking}
        >
          {checking ? (
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-line-strong border-t-primary"
            />
          ) : null}
          {t('checkout.code.apply')}
        </Button>
      </div>
      {refusal === null ? null : (
        <p id={`${id}-error`} role="alert" className="text-sm text-danger-text">
          {t(`checkout.code.errors.${refusal}`)}
        </p>
      )}
      <span role="status" className="sr-only">
        {checking ? t('checkout.code.checking') : ''}
      </span>
    </form>
  );
}
