/**
 * The staff audit log's rows (docs/02, the staff audit log): the whole log (admins, with
 * filters) and the tab of an account or a server (the staff). By day, newest first; each row
 * says who, what and on what (a link when it's an account, a server or a report), the reason
 * quoted under it and, in small chips, what the details add (the catalog reason, the outcome).
 */
import {
  REASON_CODES,
  REPORT_OUTCOMES,
  type AdminLogRow,
  type AdminStaffMember,
} from '@klang/shared';
import { Avatar, cn } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { activeLanguage } from '../i18n/index.js';
import type { AuditFilters } from '../lib/decisions.js';
import { formatDay } from '../lib/format.js';
import { shownTargetId } from '../lib/ids.js';
import { removalDetail } from '../lib/removals.js';

import { SearchBox } from './common.js';

/** The actions that already had a text, `users:auditLog.actions.<action>`. */
const OLD_ACTIONS = [
  'login',
  'staff_update',
  'report_view',
  'report_resolve',
  'report_dismiss',
  'content_view',
  'investigation_open',
  'user_view',
  'guild_view',
  'sanction_create',
  'sanction_revoke',
  'message_remove',
  'avatar_remove',
  'banner_remove',
  'bio_remove',
  'display_name_reset',
  'guild_icon_remove',
  'guild_banner_remove',
  'beta_invite_create',
  'beta_invite_revoke',
  'billing_view',
  'subscription_cancel',
  'subscription_revoke',
  'order_refund',
  'plan_grant_create',
  'plan_grant_revoke',
  'game_create',
  'game_update',
  'game_task_start',
  'discovery_hide',
  'discovery_unhide',
  'discovery_feature',
  'discovery_unfeature',
  'overture_revoke',
  'channel_view',
  'investigation_close',
] as const;

/** The 0.0.22 ones (docs/02, new actions in `staff_action`), `decisions:audit.actions.<action>`. */
const NEW_ACTIONS = [
  'report_legal_hold',
  'report_legal_hold_lift',
  'staff_note_create',
  'relationships_view',
  'relationships_remove',
  'messages_delete_all',
  'sessions_revoke',
  'shared_accounts_view',
  'guild_joins_pause',
  'guild_joins_resume',
  'platform_banner_create',
  'platform_banner_cancel',
  'signup_block_lift',
  // 0.0.23: removing an incoming webhook.
  'webhook_remove',
  // 0.0.26: clearing a flagged sign-up and searching the refused ones.
  'signup_flag_clear',
  'signup_attempts_search',
] as const;

/** Bots (Klang 0.0.25, migrations 0072 and 0073), `bots:audit.actions.<action>`. */
const BOT_ACTIONS = [
  'bot_developer_add',
  'bot_developer_remove',
  'application_view',
  'application_suspend',
  'application_unsuspend',
  // U15 (migration 0073): requests to join the beta.
  'bot_beta_request_approve',
  'bot_beta_request_reject',
  // Klang 0.0.28 (D.10, migration 0077): verifying bots.
  'application_verification_approve',
  'application_verification_reject',
] as const;

/** The filter's groups, so the 49 actions aren't one long list. */
export const ACTION_GROUPS = {
  decisions: [
    'sanction_create',
    'sanction_revoke',
    'message_remove',
    'messages_delete_all',
    'avatar_remove',
    'banner_remove',
    'bio_remove',
    'display_name_reset',
    'guild_icon_remove',
    'guild_banner_remove',
  ],
  reports: [
    'report_view',
    'report_resolve',
    'report_dismiss',
    'report_legal_hold',
    'report_legal_hold_lift',
    'staff_note_create',
  ],
  reading: [
    'content_view',
    'channel_view',
    'investigation_open',
    'investigation_close',
    'user_view',
    'guild_view',
    'relationships_view',
    'shared_accounts_view',
    'signup_attempts_search',
    'billing_view',
  ],
  accounts: ['relationships_remove', 'sessions_revoke', 'signup_block_lift', 'signup_flag_clear'],
  servers: [
    'guild_joins_pause',
    'guild_joins_resume',
    'discovery_hide',
    'discovery_unhide',
    'discovery_feature',
    'discovery_unfeature',
    'webhook_remove',
  ],
  platform: [
    'platform_banner_create',
    'platform_banner_cancel',
    'staff_update',
    'login',
    'beta_invite_create',
    'beta_invite_revoke',
  ],
  billing: [
    'subscription_cancel',
    'subscription_revoke',
    'order_refund',
    'plan_grant_create',
    'plan_grant_revoke',
    'overture_revoke',
  ],
  games: ['game_create', 'game_update', 'game_task_start'],
  bots: [
    'bot_developer_add',
    'bot_developer_remove',
    'application_view',
    'application_suspend',
    'application_unsuspend',
    'bot_beta_request_approve',
    'bot_beta_request_reject',
    'application_verification_approve',
    'application_verification_reject',
  ],
} as const;

export function useActionLabel(): (action: string) => string {
  const { t } = useTranslation(['users', 'decisions', 'bots']);
  return (action) => {
    const old = OLD_ACTIONS.find((a) => a === action);
    if (old) return t(`users:auditLog.actions.${old}`);
    const fresh = NEW_ACTIONS.find((a) => a === action);
    if (fresh) return t(`decisions:audit.actions.${fresh}`);
    const bot = BOT_ACTIONS.find((a) => a === action);
    return bot ? t(`bots:audit.actions.${bot}`) : action;
  };
}

/**
 * A row's label: its action, or, for the profile pieces of 0.0.28 that share one, which piece
 * and where (`removalDetail`).
 */
function useRowLabel(): (row: AdminLogRow) => string {
  const { t } = useTranslation('decisions');
  const actionLabel = useActionLabel();
  return (row) => {
    const detail = removalDetail(row);
    if (detail === null) return actionLabel(row.action);
    return detail.kind === 'piece'
      ? t(`audit.pieces.${detail.piece}`)
      : t(`audit.inServer.${detail.action}`, { server: detail.server });
  };
}

function Target({ row }: { readonly row: AdminLogRow }) {
  const { t } = useTranslation('decisions');
  if (!row.targetType || !row.targetId) return null;
  const id = row.targetId;
  // What's painted is the compatible id, the one the app copies (0.0.32); the link, the internal.
  const shown = shownTargetId(row.targetType, id);
  const label = t(`audit.targets.${row.targetType as 'user'}`, { defaultValue: row.targetType });
  const text = (
    <>
      {label} <span className="font-mono">{shown.slice(-6)}</span>
    </>
  );
  const cls = 'text-xs text-accent-text hover:underline';
  if (row.targetType === 'user') {
    return (
      <Link to="/users/$id" params={{ id }} className={cls} title={shown}>
        {text}
      </Link>
    );
  }
  if (row.targetType === 'guild') {
    return (
      <Link to="/servers/$id" params={{ id }} className={cls} title={shown}>
        {text}
      </Link>
    );
  }
  if (row.targetType === 'application') {
    return (
      <Link to="/applications/$id" params={{ id }} className={cls} title={shown}>
        {text}
      </Link>
    );
  }
  if (row.targetType === 'report') {
    return (
      <Link to="/reports/$id" params={{ id }} search={{}} className={cls} title={shown}>
        {text}
      </Link>
    );
  }
  return (
    <span className="text-xs text-muted" title={shown}>
      {text}
    </span>
  );
}

/** What the details add, in chips: the catalog reason, the outcome, how many. */
function Chips({ row }: { readonly row: AdminLogRow }) {
  const { t } = useTranslation('decisions');
  const d = row.details ?? {};
  const chips: ReactNode[] = [];
  const code = REASON_CODES.find((c) => c === d['reasonCode']);
  if (code) chips.push(t(`reasons.${code}.name`));
  const outcome = REPORT_OUTCOMES.find((o) => o === d['outcome']);
  if (outcome) chips.push(t(`outcomes.${outcome}`));
  if (typeof d['count'] === 'number') chips.push(t('audit.count', { count: d['count'] }));
  if (chips.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {chips.map((chip, i) => (
        <span
          key={i}
          className="inline-flex h-5 items-center rounded-full bg-surface-hover px-2 text-2xs font-medium text-secondary"
        >
          {chip}
        </span>
      ))}
    </span>
  );
}

/** "14:32", in the panel's language. */
const time = (iso: string) =>
  new Intl.DateTimeFormat(activeLanguage(), { hour: '2-digit', minute: '2-digit' }).format(
    new Date(iso),
  );

export function AuditRows({
  rows,
  withTarget = true,
  label,
}: {
  readonly rows: readonly AdminLogRow[];
  /** In an account's or a server's tab the target is the page itself. */
  readonly withTarget?: boolean;
  readonly label: string;
}) {
  const { t } = useTranslation(['decisions', 'common']);
  const rowLabel = useRowLabel();
  const days: { day: string; rows: AdminLogRow[] }[] = [];
  for (const row of rows) {
    const day = formatDay(row.createdAt);
    const last = days.at(-1);
    if (last?.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return (
    <div aria-label={label} className="flex flex-col gap-4">
      {days.map(({ day, rows: list }) => (
        <section key={day} className="flex flex-col gap-1.5">
          <h3 className="px-1 text-xs font-medium text-muted">{day}</h3>
          <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
            {list.map((row) => (
              <li key={row.id} data-audit-row={row.action} className="flex gap-3 px-4 py-2.5">
                <span
                  data-tabular
                  className="w-16 shrink-0 whitespace-nowrap pt-0.5 text-xs text-muted"
                >
                  {time(row.createdAt)}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    <span className="inline-flex items-center gap-1.5">
                      <Avatar
                        size="xs"
                        name={row.staff?.displayName ?? '?'}
                        src={row.staff?.avatarUrl ?? null}
                      />
                      <span className="font-medium text-primary">
                        {row.staff?.displayName ?? t('common:deletedUser')}
                      </span>
                    </span>
                    <span className="text-secondary">{rowLabel(row)}</span>
                    {withTarget ? <Target row={row} /> : null}
                    <Chips row={row} />
                  </p>
                  {row.reason ? (
                    <p className="text-sm text-secondary [overflow-wrap:anywhere]">
                      {t('common:quoted', { text: row.reason })}
                    </p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

const SELECT =
  'h-10 min-w-0 max-w-56 rounded-ui bg-surface-ground px-2.5 text-sm text-primary outline-none ring-1 ring-inset ring-line focus:ring-2 focus:ring-accent-hover/70 [color-scheme:dark]';

/** The whole log's filters: who, what, on what and the text of the reason. */
export function AuditFiltersBar({
  value,
  onChange,
  staff,
}: {
  readonly value: AuditFilters;
  readonly onChange: (value: AuditFilters) => void;
  readonly staff: readonly AdminStaffMember[];
}) {
  const { t } = useTranslation(['decisions', 'users']);
  const actionLabel = useActionLabel();
  const set = (patch: Partial<AuditFilters>) => {
    const next: Record<string, string> = {};
    for (const [key, v] of Object.entries({ ...value, ...patch })) if (v) next[key] = v;
    onChange(next);
  };
  const any = Object.values(value).some(Boolean);
  return (
    <div data-audit-filters className="mb-4 flex flex-wrap items-center gap-2">
      <div className="w-full max-w-xs">
        {/* It asks when you stop typing, like every search box of the panel. */}
        <SearchBox
          value={value.q ?? ''}
          onChange={(q) => {
            set({ q });
          }}
          placeholder={t('audit.filters.text')}
        />
      </div>
      <select
        aria-label={t('audit.filters.staff')}
        value={value.staffId ?? ''}
        onChange={(event) => {
          set({ staffId: event.target.value });
        }}
        className={cn(SELECT, !value.staffId && 'text-muted')}
      >
        <option value="">{t('audit.filters.anyone')}</option>
        {staff.map((m) => (
          <option key={m.user.id} value={m.user.id}>
            {m.user.displayName}
          </option>
        ))}
      </select>
      <select
        aria-label={t('audit.filters.action')}
        value={value.action ?? ''}
        onChange={(event) => {
          set({ action: event.target.value });
        }}
        className={cn(SELECT, !value.action && 'text-muted')}
      >
        <option value="">{t('audit.filters.anyAction')}</option>
        {Object.entries(ACTION_GROUPS).map(([group, actions]) => (
          <optgroup key={group} label={t(`audit.groups.${group as keyof typeof ACTION_GROUPS}`)}>
            {actions.map((a) => (
              <option key={a} value={a}>
                {actionLabel(a)}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <span className="flex items-center gap-0">
        <select
          aria-label={t('audit.filters.targetType')}
          value={value.targetType ?? ''}
          onChange={(event) => {
            set({
              targetType: event.target.value,
              ...(event.target.value ? {} : { targetId: '' }),
            });
          }}
          className={cn(SELECT, 'rounded-r-none', !value.targetType && 'text-muted')}
        >
          <option value="">{t('audit.filters.anyTarget')}</option>
          {(['user', 'guild', 'report', 'sanction', 'channel', 'application'] as const).map((k) => (
            <option key={k} value={k}>
              {t(`audit.targets.${k}`)}
            </option>
          ))}
        </select>
        <input
          value={value.targetId ?? ''}
          disabled={!value.targetType}
          inputMode="numeric"
          placeholder={t('audit.filters.targetId')}
          aria-label={t('audit.filters.targetId')}
          onChange={(event) => {
            set({ targetId: event.target.value.replace(/[^\d]/g, '') });
          }}
          className={cn(SELECT, '-ml-px w-44 rounded-l-none font-mono disabled:opacity-50')}
        />
      </span>
      {any ? (
        <button
          type="button"
          onClick={() => {
            onChange({});
          }}
          className="inline-flex h-10 items-center gap-1 rounded-ui px-2.5 text-sm text-secondary outline-none hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          <X aria-hidden="true" className="size-4" />
          {t('audit.filters.clear')}
        </button>
      ) : null}
      {value.q ? (
        <p className="basis-full text-xs text-muted">{t('audit.filters.textNote')}</p>
      ) : null}
    </div>
  );
}
