/**
 * The Overture Pass in the app (docs/06): the card to buy it, what its owner sees in
 * Settings › Subscription, redeeming a gift code, the profile badge and who gives a
 * server its lifetime Tier 1.
 *
 * The numbers are the real ones: the counter comes from the API every time it is looked
 * at, and each pass's number is given when the payment completes, never before (docs/06,
 * pass number and counter).
 */
import { selectUser, useGatewayStore } from '@klang/client/gateway-store';
import {
  ErrorCode,
  OVERTURE_PRICE,
  OVERTURE_TOTAL_SEATS,
  canShowSalesFigures,
  formatGiftCode,
  formatOvertureNumber,
  isOvertureOnSale,
  effectiveTier,
  type MyPass,
  type ServerOverture,
} from '@klang/shared';
import { Avatar, Button, Switch, TextField, Tooltip, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { Copy, Ticket } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter, type Formatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { landingPageUrl } from '../lib/download-app.js';
import { useSellsPlans } from '../lib/instance.js';
import { toClipboard } from '../lib/menu-actions.js';
import {
  payForPass,
  useRedeemGiftCode,
  usePendingGiftCode,
  useEditMyPass,
  useChoosePassServer,
  useJoinOvertureServer,
  useOvertureState,
  useMyOverture,
  usePassInProgress,
} from '../lib/overture.js';
import {
  openSettings,
  closeSettings,
  purchaseErrorKey,
  usePayment,
  useSaleCurrency,
} from '../lib/subscription.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { SettingsRow } from './privacy-settings.js';

/** The pass image (the landing's one, small). */
const PASS_IMAGE = '/overture/pass.webp';

function formatDate(f: Formatter, iso: string): string {
  return f.date(new Date(iso), { day: 'numeric', month: 'long', year: 'numeric' });
}

/**
 * For whoever can buy it while it is on sale (in presale, only the older accounts: the
 * API decides it in `puedeComprar`). With the same message and counter as the landing.
 */
export function OverturePurchaseCard() {
  const { t, i18n } = useTranslation('subscription');
  const f = useFormatter();
  const status = useOvertureState();
  const mine = useMyOverture();
  const payment = usePayment((s) => s.state);
  const currency = useSaleCurrency();
  const onItsWay = usePassInProgress((s) => s.nextNumber);
  const [paying, setPaying] = useState(false);

  const data = status.data;
  if (!data || !isOvertureOnSale(data.phase) || mine.data?.canBuy !== true) {
    // Paid and waiting for the number: the notice, until the pass arrives (and with it, the
    // owner's view instead of this card).
    return paying && payment.phase === 'paid' ? (
      <p role="status" className="text-sm text-secondary">
        {t('overture.purchase.activating')}
      </p>
    ) : null;
  }
  // No sales figure until more than 15 are sold (@klang/shared, `canShowSalesFigures`).
  const figures = canShowSalesFigures(data.sold);
  const next = figures ? (mine.data.nextNumber ?? onItsWay) : null;

  return (
    <section
      data-setting="overture"
      aria-label="Overture Pass"
      className="flex items-center gap-5 rounded-card bg-surface-raised p-5 shadow-raised max-sm:flex-col max-sm:items-start"
    >
      <img
        src={PASS_IMAGE}
        alt=""
        width={96}
        height={96}
        className="size-24 shrink-0 select-none"
        draggable={false}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <p className="text-base text-pretty">
          {figures
            ? t('overture.purchase.text', {
                price: f.price(OVERTURE_PRICE, currency),
                left: data.left,
                total: OVERTURE_TOTAL_SEATS,
              })
            : t('overture.purchase.textWithoutNumbers', {
                price: f.price(OVERTURE_PRICE, currency),
              })}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            disabled={payment.phase === 'opening'}
            onClick={() => {
              setPaying(true);
              void payForPass({
                stepAside: closeSettings,
                restore: () => {
                  openSettings('subscription', 'overture');
                },
              });
            }}
          >
            {t('overture.purchase.button')}
          </Button>
          {/* What it includes, told whole: the landing's page, in the app's language. */}
          <Button asChild variant="secondary">
            <a href={landingPageUrl(i18n.language, 'overture')} target="_blank" rel="noreferrer">
              {t('overture.purchase.learnMore')}
            </a>
          </Button>
          {next === null ? null : (
            <p className="text-sm text-muted">
              {t('overture.purchase.hint', { number: formatOvertureNumber(next) })}
            </p>
          )}
        </div>
        {paying && payment.phase === 'error' ? (
          <p role="alert" className="text-sm text-danger-text">
            {payment.error instanceof ApiRequestError &&
            payment.error.code === ErrorCode.OVERTURE_SOLD_OUT
              ? payment.error.message
              : t(purchaseErrorKey(payment.error))}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** What whoever has the pass sees, at the top of Settings › Subscription. */
export function MyOverturePass() {
  const mine = useMyOverture();
  const pass = mine.data?.pass ?? null;
  if (!pass) return null;
  return <PassView pass={pass} />;
}

function PassView({ pass }: { readonly pass: MyPass }) {
  const { t } = useTranslation('subscription');
  const edit = useEditMyPass();
  const number = formatOvertureNumber(pass.number);

  return (
    <section data-setting="overture" aria-label="Overture Pass" className="flex flex-col gap-3">
      <div className="flex items-center gap-4">
        <img
          src={PASS_IMAGE}
          alt=""
          width={64}
          height={64}
          className="size-16 shrink-0 select-none"
          draggable={false}
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <h4 className="text-lg font-semibold" data-tabular>
            {t('overture.mine.title', { number })}
          </h4>
          <p className="text-sm text-secondary">{t('overture.mine.text')}</p>
        </div>
      </div>

      <div className="flex flex-col divide-y divide-line">
        <SettingsRow
          title={t('overture.mine.badge.title')}
          setting="overture-badge"
          action={
            <Switch
              label={t('overture.mine.badge.title')}
              checked={pass.showBadge}
              disabled={edit.isPending}
              onCheckedChange={(value) => {
                edit.mutate({ showBadge: value });
              }}
            />
          }
        >
          {t('overture.mine.badge.description', { number })}
        </SettingsRow>
        <SettingsRow
          title={t('overture.mine.founders.title')}
          setting="overture-founders"
          action={
            <Switch
              label={t('overture.mine.founders.title')}
              checked={pass.showInFounders}
              disabled={edit.isPending}
              onCheckedChange={(value) => {
                edit.mutate({ showInFounders: value });
              }}
            />
          }
        >
          {t('overture.mine.founders.description')}
        </SettingsRow>
        <PassServer pass={pass} />
        <PassCodes pass={pass} />
        <OvertureServer pass={pass} />
      </div>
    </section>
  );
}

/** The lifetime Tier 1: to which server, and when it can be moved again. */
function PassServer({ pass }: { readonly pass: MyPass }) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const servers = useGatewayStore((s) => s.servers);
  const me = useGatewayStore(selectUser);
  const choose = useChoosePassServer();
  const chosen = pass.server?.guildId ?? null;
  const locked = pass.nextChangeAt !== null;
  /** The one about to be chosen, waiting for confirmation (null: none; undefined: nothing). */
  const [toChoose, setToChoose] = useState<{ id: string | null; name: string } | undefined>();

  const nameOf = (id: string | null): string =>
    servers.find((s) => s.id === id)?.name ?? pass.server?.name ?? '';
  // Changing it starts the 30 days: from today.
  const in30Days = formatDate(f, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString());

  const confirmation = (() => {
    if (toChoose === undefined) return null;
    if (toChoose.id === null) {
      return {
        title: t('overture.mine.server.confirm.removeTitle', { server: nameOf(chosen) }),
        text:
          pass.nextChangeAt === null
            ? t('overture.mine.server.confirm.removeTextNow')
            : t('overture.mine.server.confirm.removeText', {
                date: formatDate(f, pass.nextChangeAt),
              }),
        action: t('overture.mine.server.confirm.remove'),
        dangerous: true,
      };
    }
    return {
      title: t('overture.mine.server.confirm.giveTitle', { server: toChoose.name }),
      text:
        chosen === null
          ? t('overture.mine.server.confirm.giveText', { date: in30Days })
          : t('overture.mine.server.confirm.moveText', {
              previous: nameOf(chosen),
              date: in30Days,
            }),
      action: t('overture.mine.server.confirm.give'),
      dangerous: false,
    };
  })();

  return (
    <div
      data-setting="overture-server"
      role="radiogroup"
      aria-labelledby="overture-server-title"
      className="flex flex-col gap-0.5 py-4"
    >
      <p id="overture-server-title" className="text-base text-primary">
        {t('overture.mine.server.title')}
      </p>
      <p className="pb-2 text-sm text-muted text-pretty">
        {pass.nextChangeAt === null
          ? t('overture.mine.server.description')
          : t('overture.mine.server.next', {
              date: formatDate(f, pass.nextChangeAt),
            })}
      </p>
      {servers.length === 0 ? (
        <p className="text-sm text-muted">{t('overture.mine.server.noServers')}</p>
      ) : (
        <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
          {[
            { id: null, name: t('overture.mine.server.none'), iconUrl: null, tier: 0 },
            ...servers.map((s) => ({
              id: s.id,
              name: s.name,
              iconUrl: s.iconUrl,
              // The tier it already has some other way (someone pays for it, a gift, another
              // pass): this pass's would add nothing, and the API doesn't allow it (docs/06).
              tier: s.overture?.userId === me?.id ? 0 : effectiveTier(s),
            })),
          ].map((server) => {
            const active = chosen === server.id;
            // Removing it is always possible; putting it on another one, only after the 30 days.
            const unavailable = !active && server.id !== null && (locked || server.tier > 0);
            return (
              <label
                key={server.id ?? 'none'}
                className={cn(
                  'relative flex h-10 cursor-pointer items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                  active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
                  unavailable && 'cursor-not-allowed opacity-60 hover:bg-transparent',
                )}
              >
                <input
                  type="radio"
                  name="overture-server"
                  checked={active}
                  disabled={choose.isPending || unavailable}
                  onChange={() => {
                    choose.reset();
                    setToChoose({ id: server.id, name: server.name });
                  }}
                  className="sr-only"
                />
                {server.id === null ? null : (
                  <Avatar name={server.name} src={server.iconUrl} shape="square" size="xs" />
                )}
                <span className="min-w-0 flex-1 truncate text-base">{server.name}</span>
                {!active && server.tier > 0 ? (
                  <span className="shrink-0 text-sm text-muted">
                    {t('overture.mine.server.alreadyHas', { tier: server.tier })}
                  </span>
                ) : null}
                {active ? (
                  <span data-still-icons className="contents">
                    <Check aria-hidden="true" className="size-4 text-accent-text" />
                  </span>
                ) : null}
              </label>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setToChoose(undefined);
        }}
        title={confirmation?.title ?? ''}
        action={confirmation?.action ?? ''}
        dangerous={confirmation?.dangerous ?? false}
        pending={choose.isPending}
        error={
          choose.error
            ? choose.error instanceof ApiRequestError
              ? choose.error.message
              : t('overture.mine.server.failed')
            : null
        }
        onConfirm={() => {
          if (toChoose === undefined) return;
          choose.mutate(toChoose.id, {
            onSuccess: () => {
              setToChoose(undefined);
            },
          });
        }}
      >
        <p className="text-pretty">{confirmation?.text}</p>
      </ConfirmDialog>
    </div>
  );
}

/** The three one-month Plus codes, with who has used them. */
function PassCodes({ pass }: { readonly pass: MyPass }) {
  const { t } = useTranslation('subscription');
  const [copied, setCopied] = useState<string | null>(null);

  return (
    <div data-setting="overture-codes" className="flex flex-col gap-0.5 py-4">
      <p className="text-base text-primary">{t('overture.mine.codes.title')}</p>
      <p className="pb-2 text-sm text-muted text-pretty">{t('overture.mine.codes.description')}</p>
      <ul className="flex flex-col gap-1">
        {pass.codes.map((code) => {
          const readable = formatGiftCode(code.code);
          const used = code.redeemedBy !== null;
          return (
            <li
              key={code.code}
              className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 rounded-ui bg-surface-raised px-3 py-2"
            >
              <Ticket aria-hidden="true" className="size-4 shrink-0 text-muted" />
              <code
                className={cn(
                  'font-mono text-sm tracking-wide',
                  used ? 'text-muted line-through' : 'text-primary',
                )}
              >
                {readable}
              </code>
              <span className="min-w-0 flex-1 truncate text-sm text-muted">
                {code.redeemedBy
                  ? t('overture.mine.codes.usedBy', { name: code.redeemedBy.name })
                  : t('overture.mine.codes.unused')}
              </span>
              {used ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t('overture.mine.codes.copyLinkOf', { code: readable })}
                  onClick={() => {
                    const link = new URL(`/gift/${readable}`, window.location.origin).toString();
                    void toClipboard(link).then((done) => {
                      if (done) setCopied(code.code);
                    });
                  }}
                >
                  <Copy aria-hidden="true" />
                  {copied === code.code
                    ? t('overture.mine.codes.copied')
                    : t('overture.mine.codes.copyLink')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The private Overture server: you join with a button, no invite to pass around. */
function OvertureServer({ pass }: { readonly pass: MyPass }) {
  const { t } = useTranslation('subscription');
  const join = useJoinOvertureServer();
  if (!pass.privateServer.available) return null;
  return (
    <SettingsRow
      title={t('overture.mine.privateServer.title')}
      setting="overture-private-server"
      action={
        <Button
          variant={pass.privateServer.joined ? 'secondary' : 'primary'}
          size="sm"
          disabled={join.isPending || pass.privateServer.joined}
          onClick={() => {
            join.mutate();
          }}
        >
          {pass.privateServer.joined
            ? t('overture.mine.privateServer.inside')
            : join.isPending
              ? t('overture.mine.privateServer.joining')
              : t('overture.mine.privateServer.connect')}
        </Button>
      }
    >
      {t('overture.mine.privateServer.description')}
    </SettingsRow>
  );
}

/**
 * "Have a gift code?": for registered accounts without a plan. A code that arrives by
 * link (`/gift/:code`) comes already filled in.
 */
export function RedeemGiftCode({
  onRedeemed,
}: {
  /** On submitting it: so that whoever renders this keeps it shown even if the plan changes. */
  readonly onRedeemed?: () => void;
}) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const pending = usePendingGiftCode((s) => s.code);
  const [code, setCode] = useState(pending ?? '');
  const redeem = useRedeemGiftCode();

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (code.trim() === '') return;
    // Before the response: the new plan arrives through the gateway at the same time or
    // earlier, and whoever renders this would remove it with it (without a free plan,
    // redeeming is no longer offered).
    onRedeemed?.();
    redeem.mutate(code, {
      onSuccess: () => {
        usePendingGiftCode.setState({ code: null });
      },
    });
  };

  return (
    <form
      data-setting="gift-code"
      onSubmit={submit}
      className="flex flex-col gap-2 rounded-card bg-surface-raised p-4"
    >
      <p className="text-base text-primary">{t('giftCode.title')}</p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <TextField
            label={t('giftCode.field')}
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setCode(event.target.value);
              redeem.reset();
            }}
            className="font-mono uppercase"
          />
        </div>
        <Button type="submit" variant="secondary" disabled={redeem.isPending || code.trim() === ''}>
          {redeem.isPending ? t('giftCode.redeeming') : t('giftCode.redeem')}
        </Button>
      </div>
      {redeem.data ? (
        <p role="status" className="text-sm text-secondary">
          {t('giftCode.done', { date: formatDate(f, redeem.data.until) })}
        </p>
      ) : null}
      {redeem.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {redeem.error instanceof ApiRequestError ? redeem.error.message : t('giftCode.failed')}
        </p>
      ) : null}
    </form>
  );
}

/**
 * The pass, small: the card with its slot and the K. It takes the badges' colour
 * (`currentColor`, the text accent, like the subscriber diamond), and the slot and the K
 * are holes: it reads the same on any background and in any theme.
 */
function PassIcon({ className }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className}>
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M5 1.5h6A2.5 2.5 0 0 1 13.5 4v9a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 13V4A2.5 2.5 0 0 1 5 1.5Zm1.6 2.2a.7.7 0 0 0 0 1.4h2.8a.7.7 0 0 0 0-1.4H6.6ZM5.6 7.2a.8.8 0 0 1 1.6 0v4.6a.8.8 0 0 1-1.6 0V7.2Zm4.5-.3a.8.8 0 0 1 1.1 1.1L9.4 9.5l1.8 1.8a.8.8 0 1 1-1.1 1.1L7.8 10.1a.8.8 0 0 1 0-1.2l2.3-2Z"
      />
    </svg>
  );
}

/** "Overture #042" on a profile, in the icon's tooltip: everyone sees it, if its owner shows it. */
export function OvertureBadge({ passNumber }: { readonly passNumber: number | null | undefined }) {
  const { t } = useTranslation('subscription');
  // The Overture Pass is Klang Cloud's: a self-hosted install never shows it (docs/14).
  const billing = useSellsPlans();
  if (passNumber == null || !billing) return null;
  const text = t('overture.badge', { number: formatOvertureNumber(passNumber) });
  return (
    <Tooltip label={text} side="top">
      <span role="img" aria-label={text} className="inline-flex shrink-0 text-accent-text">
        <PassIcon className="size-4" />
      </span>
    </Tooltip>
  );
}

/** Who gives a server its lifetime Tier 1, in one sentence (or null if nobody). */
export function useServerOvertureText(
  guildId: string,
  overture: ServerOverture | null | undefined,
): string | null {
  const { t } = useTranslation('subscription');
  const billing = useSellsPlans();
  const name = useGatewayStore((state) => {
    if (!overture) return null;
    const member = state.members[guildId]?.[overture.userId];
    return (
      member?.nickname ??
      member?.user.displayName ??
      state.profiles[overture.userId]?.displayName ??
      null
    );
  });
  if (!overture || !billing) return null;
  const number = formatOvertureNumber(overture.number);
  return name === null
    ? t('overture.server.anonymous', { number })
    : t('overture.server.givesTier', { name, number });
}
