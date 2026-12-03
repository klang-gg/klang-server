/**
 * The closed beta (fase 9, admins only): create invite codes N at a time, see them and
 * revoke them. With the beta closed, creating an account in the app requires one of them.
 *
 * The request body (`cantidad`, `usosMaximos`, `diasDeValidez`, `nota`) is the API's: wire.
 */
import { formatBetaCode, type AdminBetaCode, type CreateBetaCodes } from '@klang/shared';
import { Button, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  PageHeader,
  Loading,
  Tag,
  LoadError,
  LoadMore,
  Section,
  Empty,
} from '../components/common.js';
import { api } from '../lib/api.js';
import { WEB_URL } from '../lib/env.js';
import { formatDate, formatNumber } from '../lib/format.js';
import { routes, useBetaCodes } from '../lib/queries.js';

const FIELD =
  'h-9 w-full rounded-ui bg-surface-ground px-3 text-sm outline-none ring-1 ring-inset ring-line focus:ring-2 focus:ring-accent-hover';

function linkFor(code: string): string | null {
  return WEB_URL ? `${WEB_URL}/?code=${formatBetaCode(code)}` : null;
}

/** A code's status, `billing:beta.status.<status>`, and its tone. */
function statusOf(code: AdminBetaCode): {
  status: 'revoked' | 'expired' | 'usedUp' | 'valid';
  tone: 'good' | 'neutral' | 'bad';
} {
  if (code.revokedAt) return { status: 'revoked', tone: 'bad' };
  if (code.expiresAt && Date.parse(code.expiresAt) <= Date.now()) {
    return { status: 'expired', tone: 'neutral' };
  }
  if (code.uses >= code.maxUses) return { status: 'usedUp', tone: 'neutral' };
  return { status: 'valid', tone: 'good' };
}

/** Copies to the clipboard and says so for a moment. */
function CopyButton({ text, children }: { readonly text: string; readonly children: ReactNode }) {
  const { t } = useTranslation('billing');
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => {
            setDone(false);
          }, 1500);
        });
      }}
    >
      {done ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {done ? t('beta.copied') : children}
    </Button>
  );
}

function FormField({
  label,
  help,
  children,
}: {
  readonly label: string;
  readonly help?: string;
  readonly children: ReactNode;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-medium text-secondary">{label}</span>
      {children}
      {help ? <span className="text-xs text-muted">{help}</span> : null}
    </label>
  );
}

function CreateCodes({ onCreated }: { readonly onCreated: (codes: AdminBetaCode[]) => void }) {
  const { t } = useTranslation('billing');
  const queryClient = useQueryClient();
  const [count, setCount] = useState('10');
  const [uses, setUses] = useState('1');
  const [days, setDays] = useState('30');
  const [note, setNote] = useState('');

  const input: CreateBetaCodes | null = (() => {
    const n = Number(count);
    const u = Number(uses);
    const d = days.trim() === '' ? null : Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 100) return null;
    if (!Number.isInteger(u) || u < 1 || u > 1000) return null;
    if (d !== null && (!Number.isInteger(d) || d < 1 || d > 365)) return null;
    return { count: n, maxUses: u, validDays: d, note: note.trim() };
  })();

  const create = useMutation({
    mutationFn: (data: CreateBetaCodes) =>
      api.post<AdminBetaCode[]>(`${routes.A}/beta-invites`, data),
    onSuccess: (codes) => {
      onCreated(codes);
      setNote('');
      void queryClient.invalidateQueries({ queryKey: ['beta'] });
    },
  });

  return (
    <Section title={t('beta.createTitle')} className="mb-6">
      <form
        className="grid gap-3 sm:grid-cols-[repeat(3,minmax(0,8rem))_minmax(0,1fr)_auto] sm:items-start"
        onSubmit={(e) => {
          e.preventDefault();
          if (input) create.mutate(input);
        }}
      >
        <FormField label={t('beta.count')} help={t('beta.countHelp')}>
          <input
            className={FIELD}
            inputMode="numeric"
            value={count}
            onChange={(e) => {
              setCount(e.target.value);
            }}
          />
        </FormField>
        <FormField label={t('beta.uses')} help={t('beta.usesHelp')}>
          <input
            className={FIELD}
            inputMode="numeric"
            value={uses}
            onChange={(e) => {
              setUses(e.target.value);
            }}
          />
        </FormField>
        <FormField label={t('beta.days')} help={t('beta.daysHelp')}>
          <input
            className={FIELD}
            inputMode="numeric"
            value={days}
            onChange={(e) => {
              setDays(e.target.value);
            }}
          />
        </FormField>
        <FormField label={t('beta.note')} help={t('beta.noteHelp')}>
          <input
            className={FIELD}
            maxLength={200}
            placeholder={t('beta.notePlaceholder')}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </FormField>
        <Button type="submit" className="sm:mt-[22px]" disabled={!input || create.isPending}>
          {create.isPending
            ? t('beta.creating')
            : input
              ? t('beta.create', { count: input.count })
              : t('beta.createNone')}
        </Button>
      </form>
      {create.error ? <LoadError error={create.error} /> : null}
    </Section>
  );
}

function CodeRow({ code }: { readonly code: AdminBetaCode }) {
  const { t } = useTranslation('billing');
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const revoke = useMutation({
    mutationFn: () => api.post(`${routes.A}/beta-invites/${code.id}/revoke`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['beta'] });
    },
  });
  const { status, tone } = statusOf(code);
  const link = linkFor(code.code);

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
      <span
        className={cn(
          'font-mono text-base tracking-wider',
          code.active ? 'text-primary' : 'text-muted line-through',
        )}
      >
        {formatBetaCode(code.code)}
      </span>
      <Tag tone={tone}>{t(`beta.status.${status}`)}</Tag>
      <span data-tabular className="text-sm text-secondary">
        {t('beta.usesOf', { n: formatNumber(code.uses), total: formatNumber(code.maxUses) })}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm text-secondary">{code.note ?? ''}</span>
      <span className="hidden text-xs text-muted lg:block">
        {code.expiresAt
          ? code.createdBy
            ? t('beta.expiresBy', {
                date: formatDate(code.expiresAt),
                name: code.createdBy.username,
              })
            : t('beta.expiresCli', { date: formatDate(code.expiresAt) })
          : code.createdBy
            ? t('beta.noExpiryBy', { name: code.createdBy.username })
            : t('beta.noExpiryCli')}
      </span>
      {code.active ? (
        <span className="flex items-center gap-1">
          <CopyButton text={formatBetaCode(code.code)}>{t('beta.code')}</CopyButton>
          {link ? <CopyButton text={link}>{t('beta.link')}</CopyButton> : null}
          {confirming ? (
            <Button
              size="sm"
              variant="danger"
              disabled={revoke.isPending}
              onClick={() => {
                revoke.mutate();
              }}
            >
              {t('beta.revokeNow')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setConfirming(true);
              }}
            >
              {t('beta.revoke')}
            </Button>
          )}
        </span>
      ) : null}
    </li>
  );
}

export function BetaCodes() {
  const { t } = useTranslation('billing');
  const codes = useBetaCodes();
  const [justCreated, setJustCreated] = useState<AdminBetaCode[]>([]);
  const pages = codes.data?.pages ?? [];
  const list = pages.flatMap((p) => p.items);
  const closed = pages[0]?.closed;

  return (
    <>
      <PageHeader
        title={t('beta.title')}
        description={
          closed === undefined
            ? t('beta.description')
            : closed
              ? t('beta.closedText')
              : t('beta.openText')
        }
        actions={
          closed === undefined ? null : (
            <Tag tone={closed ? 'accent' : 'neutral'}>
              {closed ? t('beta.closed') : t('beta.open')}
            </Tag>
          )
        }
      />

      <CreateCodes onCreated={setJustCreated} />

      {justCreated.length > 0 ? (
        <Section
          title={t('beta.justCreated', { n: formatNumber(justCreated.length) })}
          className="mb-6"
          actions={
            <CopyButton
              text={justCreated.map((c) => linkFor(c.code) ?? formatBetaCode(c.code)).join('\n')}
            >
              {WEB_URL ? t('beta.allLinks') : t('beta.allCodes')}
            </CopyButton>
          }
        >
          <p className="font-mono text-sm leading-7 tracking-wider text-primary">
            {justCreated.map((c) => formatBetaCode(c.code)).join('   ')}
          </p>
        </Section>
      ) : null}

      {codes.isPending ? (
        <Loading />
      ) : codes.error ? (
        <LoadError error={codes.error} />
      ) : list.length === 0 ? (
        <Empty>{t('beta.empty')}</Empty>
      ) : (
        <>
          <ul aria-label={t('beta.codes')} className="flex flex-col gap-1.5">
            {list.map((code) => (
              <CodeRow key={code.id} code={code} />
            ))}
          </ul>
          <LoadMore
            hasMore={codes.hasNextPage}
            loading={codes.isFetchingNextPage}
            onLoad={() => {
              void codes.fetchNextPage();
            }}
          />
        </>
      )}
    </>
  );
}
