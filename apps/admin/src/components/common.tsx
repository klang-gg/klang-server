/**
 * The pieces every panel screen repeats: header, sections, rows, status labels and the
 * search box.
 */
import type { AdminPerson, PresenceStatus } from '@klang/shared';
import { Avatar, Button, Presence, cn } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import { Search, Volume2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export function PageHeader({
  title,
  description,
  actions,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
}) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h1>
        {description ? <p className="mt-1 text-sm text-secondary">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function Section({
  title,
  children,
  actions,
  className,
}: {
  readonly title?: string;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  readonly className?: string;
}) {
  return (
    <section className={cn('rounded-card bg-surface-raised p-4 shadow-raised', className)}>
      {title || actions ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          {title ? <h2 className="text-sm font-semibold text-secondary">{title}</h2> : <span />}
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** A figure on the overview. */
export function Stat({
  label,
  value,
  detail,
  alert,
}: {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
  readonly alert?: boolean;
}) {
  return (
    <div className="rounded-card bg-surface-raised p-4 shadow-raised">
      <p className="text-xs font-medium text-muted">{label}</p>
      <p
        data-tabular
        className={cn(
          'mt-1 text-2xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-3xl',
          alert && 'text-danger-text',
        )}
      >
        {value}
      </p>
      {detail ? <p className="mt-1 text-xs text-secondary">{detail}</p> : null}
    </div>
  );
}

/** The tones of a label. The keys are passed as strings by the screens. */
const TONES = {
  neutral: 'bg-surface-hover text-secondary',
  good: 'bg-success/15 text-online',
  warning: 'bg-warning/15 text-warning',
  bad: 'bg-danger/15 text-danger-text',
  accent: 'bg-accent-soft text-accent-text',
} as const;

export function Tag({
  tone = 'neutral',
  children,
}: {
  readonly tone?: keyof typeof TONES;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center rounded-full px-2 text-2xs font-semibold',
        TONES[tone],
      )}
    >
      {children}
    </span>
  );
}

/** A person, linked to their page. */
export function PersonLink({
  person,
  noLink,
}: {
  readonly person: AdminPerson | null;
  readonly noLink?: boolean;
}) {
  const { t } = useTranslation();
  if (!person) return <span className="text-muted">{t('deletedUser')}</span>;
  const inner = (
    <>
      <Avatar size="xs" name={person.displayName} src={person.avatarUrl} />
      <span className="truncate font-medium text-primary">{person.displayName}</span>
      <span className="truncate text-xs text-muted">@{person.username}</span>
    </>
  );
  if (noLink) return <span className="inline-flex min-w-0 items-center gap-1.5">{inner}</span>;
  return (
    <Link
      to="/users/$id"
      params={{ id: person.id }}
      className="inline-flex min-w-0 items-center gap-1.5 rounded-ui hover:underline"
      onClick={(event) => {
        event.stopPropagation();
      }}
    >
      {inner}
    </Link>
  );
}

/** Debounced search box: it doesn't request anything until you stop typing. */
export function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder: string;
}) {
  const [typed, setTyped] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (typed !== value) onChange(typed);
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [typed, value, onChange]);
  return (
    <label className="flex h-10 w-full max-w-md items-center gap-2 rounded-ui bg-surface-ground px-3 ring-1 ring-inset ring-line focus-within:ring-accent-hover/60">
      <Search aria-hidden="true" className="size-4 text-muted" />
      <input
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-full min-w-0 flex-1 bg-transparent text-base text-primary outline-none placeholder:text-muted"
      />
    </label>
  );
}

export function Empty({ children }: { readonly children: ReactNode }) {
  return <p className="py-10 text-center text-sm text-muted">{children}</p>;
}

export function Loading() {
  const { t } = useTranslation();
  return <p className="py-10 text-center text-sm text-muted">{t('loading')}</p>;
}

export function LoadError({ error }: { readonly error: unknown }) {
  const { t } = useTranslation();
  return (
    <p role="alert" className="py-10 text-center text-sm text-danger-text">
      {error instanceof Error ? error.message : t('loadFailed')}
    </p>
  );
}

/** "Load more" at the end of a paginated list. */
export function LoadMore({
  hasMore,
  loading,
  onLoad,
}: {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly onLoad: () => void;
}) {
  const { t } = useTranslation();
  if (!hasMore) return null;
  return (
    <div className="flex justify-center pt-4">
      <Button variant="secondary" size="sm" disabled={loading} onClick={onLoad}>
        {loading ? t('loading') : t('loadMore')}
      </Button>
    </div>
  );
}

/** A "field: value" pair on a detail page. */
export function Field({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 truncate text-sm text-primary">{children}</dd>
    </div>
  );
}

const PRESENCE_STATUSES = ['online', 'idle', 'dnd', 'invisible', 'offline'] as const;

/**
 * How someone is right now, with the same shape as in the app. The staff is told the
 * truth: whoever is invisible shows as online (and it's noted that they went invisible).
 */
export function PresenceNow({
  status,
  inVoice = false,
}: {
  readonly status: string;
  readonly inVoice?: boolean;
}) {
  const { t } = useTranslation();
  const known = PRESENCE_STATUSES.find((s) => s === status);
  const shape = (
    ['online', 'idle', 'dnd'].includes(status)
      ? status
      : status === 'invisible'
        ? 'online'
        : 'offline'
  ) as PresenceStatus;
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-secondary">
      <Presence status={shape} />
      {known ? t(`presence.${known}`) : status}
      {inVoice ? (
        <span className="inline-flex items-center gap-1 text-online">
          · <Volume2 aria-hidden="true" className="size-3.5" /> {t('presence.inVoice')}
        </span>
      ) : null}
    </span>
  );
}
