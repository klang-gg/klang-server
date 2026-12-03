/**
 * Deciding (docs/18, how it's built; docs/02, the decision): what used to be "Sanction". The
 * staff picks a **reason from the catalog**, and from it come the treatment and the types it
 * allows; then the type, how long, which limits, the messages it's based on, the note for the
 * person and the internal note. On the right, **the notice as the person will get it**, composed
 * by the API without writing anything (`POST /sanctions/preview`), in their language or the
 * staff's.
 *
 * Choices of this design (to approve, docs/08):
 * - The reason goes first, not the type: you know why before you know how much, and a type
 *   picked first would hide reasons (a restricted one never allows a warning). The types it
 *   doesn't allow stay visible but off, with why in their tooltip.
 * - The reason list is a combobox that collapses into a row once chosen, so the dialog doesn't
 *   carry 25 rows while the rest is filled in.
 * - The footer says what's still missing instead of a disabled button that doesn't say why.
 * - Ctrl+Enter (⌘+Enter) decides, from anywhere in the dialog.
 *
 * The same dialog removes messages (`mode: 'remove_messages'`): the type is fixed and the
 * messages are what's removed (1–50, of the same author: docs/02, removing content).
 */
import {
  DECISION_DURATIONS,
  LANGUAGE_NAMES,
  isLanguage,
  DECISION_TYPES_FOR,
  offeredReasons,
  reasonAllows,
  reasonEntry,
  type DecisionType,
  type FeatureLimitKind,
  type ReasonCode,
  type RemovablePiece,
  type SnapshotMessage,
} from '@klang/shared';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DecisionNoticeView,
  IconButton,
  cn,
} from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { EyeOff, Search, ShieldAlert, X } from 'lucide-react';
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { useNoticePreview, type DecisionInput } from '../lib/decisions.js';
import { formatDate, formatNumber } from '../lib/format.js';
import { routes } from '../lib/queries.js';

import { MessageText } from './message-text.js';

/**
 * Whom it's about: a person, a server (whose owner gets the notice) or, from 0.0.25, a bot's
 * application (its owner gets it; `id` is the application's, which is also the bot's).
 */
export type DecisionSubject =
  | { readonly kind: 'user'; readonly id: string; readonly name: string }
  | { readonly kind: 'server'; readonly id: string; readonly name: string }
  | { readonly kind: 'application'; readonly id: string; readonly name: string };

/** The duration names, `decisions:durations.<name>`. */
const DURATION_NAMES: Record<number, 'h1' | 'h12' | 'd1' | 'd3' | 'w1' | 'd30' | 'd90' | 'd365'> = {
  1: 'h1',
  12: 'h12',
  24: 'd1',
  72: 'd3',
  168: 'w1',
  720: 'd30',
  2160: 'd90',
  8760: 'd365',
};

/** What a report's reason suggests in the catalog; the staff confirms it. */
const SUGGESTED: Record<string, ReasonCode | undefined> = {
  child_safety: 'child_sexual_content',
  illegal: 'illegal_other',
  self_harm: 'self_harm_promotion',
  harassment: 'harassment',
  spam: 'spam',
};
export const suggestedReason = (reportReason: string): ReasonCode | null =>
  SUGGESTED[reportReason] ?? null;

/** Without accents nor case: "acoso" finds "Acoso", "spam" finds "Spam, estafas…". */
const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

const SEGMENT =
  'inline-flex h-8 items-center rounded-[6px] px-3 text-sm font-medium text-secondary outline-none transition-[background-color,color] duration-150 hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover aria-pressed:bg-surface-hover aria-pressed:text-primary aria-pressed:shadow-raised disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-secondary';
const WELL =
  'w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70';

function Label({ children, htmlFor }: { readonly children: ReactNode; readonly htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="text-xs font-medium text-muted">
      {children}
    </label>
  );
}

export function TreatmentTag({
  treatment,
}: {
  readonly treatment: 'standard' | 'protected' | 'restricted';
}) {
  const { t } = useTranslation('decisions');
  if (treatment === 'standard') return null;
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-2xs font-semibold',
        treatment === 'restricted'
          ? 'bg-danger/15 text-danger-text'
          : 'bg-surface-hover text-secondary',
      )}
    >
      {treatment === 'restricted' ? (
        <ShieldAlert aria-hidden="true" className="size-3" />
      ) : (
        <EyeOff aria-hidden="true" className="size-3" />
      )}
      {t(`treatments.${treatment}`)}
    </span>
  );
}

/**
 * The reason: a search box and the catalog grouped by rule; chosen, one row with "Change".
 * The focus stays in the box: the arrows choose and Enter takes (a combobox, like the
 * quick switcher of the app).
 */
export function ReasonPicker({
  value,
  onChange,
  codes,
  suggested,
}: {
  readonly value: ReasonCode | null;
  readonly onChange: (code: ReasonCode | null) => void;
  readonly codes: readonly ReasonCode[];
  readonly suggested: boolean;
}) {
  const { t } = useTranslation('decisions');
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const found = useMemo(() => {
    const needle = fold(q.trim());
    return codes.filter((code) => {
      if (needle === '') return true;
      const entry = reasonEntry(code);
      return [t(`reasons.${code}.name`), t(`rules.${entry.rule}`), code].some((text) =>
        fold(text).includes(needle),
      );
    });
  }, [codes, q, t]);

  if (value !== null) {
    const entry = reasonEntry(value);
    return (
      <div
        data-reason-chosen={value}
        className="flex items-center gap-3 rounded-ui bg-surface-raised px-3 py-2.5 shadow-raised"
      >
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-base font-medium text-primary">
            {t(`reasons.${value}.name`)}
            <TreatmentTag treatment={entry.treatment} />
          </p>
          <p className="mt-0.5 text-sm text-muted text-pretty">
            {suggested
              ? t('dialog.suggested', { rule: t(`rules.${entry.rule}`) })
              : t(`rules.${entry.rule}`)}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            onChange(null);
            setQ('');
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
        >
          {t('dialog.change')}
        </Button>
      </div>
    );
  }

  // Grouped by rule, in the catalog's order.
  const groups: { rule: string; codes: ReasonCode[] }[] = [];
  for (const code of found) {
    const rule = reasonEntry(code).rule;
    const last = groups.at(-1);
    if (last?.rule === rule) last.codes.push(code);
    else groups.push({ rule, codes: [code] });
  }
  const activeCode = found[Math.min(active, found.length - 1)];

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (found.length === 0 ? 0 : (i + step + found.length) % found.length));
    } else if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && activeCode) {
      event.preventDefault();
      onChange(activeCode);
    } else if (event.key === 'Escape' && q !== '') {
      // Escape clears before it closes the dialog.
      event.preventDefault();
      event.stopPropagation();
      setQ('');
    }
  };

  return (
    <div className="flex flex-col overflow-hidden rounded-ui bg-surface-ground ring-1 ring-inset ring-line focus-within:ring-2 focus-within:ring-accent-hover/70">
      <div className="flex h-10 items-center gap-2 border-b border-line px-3">
        <Search aria-hidden="true" className="size-4 shrink-0 text-muted" />
        <input
          ref={inputRef}
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeCode ? `${listId}-${activeCode}` : undefined}
          aria-label={t('dialog.searchReasons')}
          placeholder={t('dialog.searchReasons')}
          value={q}
          onChange={(event) => {
            setQ(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent text-base text-primary outline-none placeholder:text-muted"
        />
        <kbd className="hidden shrink-0 text-2xs text-muted sm:inline">
          {t('dialog.searchKeys')}
        </kbd>
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-label={t('dialog.reason')}
        className="max-h-64 overflow-y-auto p-1"
      >
        {groups.length === 0 ? (
          <li className="px-3 py-6 text-center text-sm text-muted text-pretty">
            {t('dialog.noReasons', { q: q.trim() })}
          </li>
        ) : (
          groups.map((group) => (
            <li key={group.rule} role="presentation">
              <p className="px-2.5 pb-1 pt-2 text-xs font-medium text-muted">
                {t(`rules.${group.rule as 'rules-spam'}`)}
              </p>
              <ul role="presentation" className="flex flex-col gap-0.5">
                {group.codes.map((code) => (
                  <li
                    key={code}
                    id={`${listId}-${code}`}
                    role="option"
                    aria-selected={code === activeCode}
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => {
                      onChange(code);
                    }}
                    onMouseMove={() => {
                      setActive(found.indexOf(code));
                    }}
                    className="flex h-9 cursor-pointer items-center gap-2 rounded-[6px] px-2.5 text-base text-primary aria-selected:bg-surface-hover"
                  >
                    <span className="min-w-0 flex-1 truncate">{t(`reasons.${code}.name`)}</span>
                    <TreatmentTag treatment={reasonEntry(code).treatment} />
                  </li>
                ))}
              </ul>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}

/** A checkbox row: the box, a title and a dimmed line. */
function CheckRow({
  checked,
  onChange,
  title,
  detail,
  disabled,
}: {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly disabled?: boolean;
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer items-start gap-3 rounded-ui px-3 py-2 transition-colors duration-150 hover:bg-surface-hover',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
        className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[var(--accent)]"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-base text-primary">{title}</span>
        {detail ? (
          <span className="mt-0.5 block text-sm text-muted text-pretty">{detail}</span>
        ) : null}
      </span>
    </label>
  );
}

export function DecisionDialog({
  open,
  onClose,
  subject,
  reportId,
  reportReason,
  messages = [],
  place,
  mode = 'decide',
  automated = false,
  recipientLanguage,
  piece,
  onDone,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly subject: DecisionSubject;
  readonly reportId?: string;
  /** The report's reason: it suggests one from the catalog. */
  readonly reportReason?: string;
  /** The subject's messages it can be based on (the report's copy). */
  readonly messages?: readonly SnapshotMessage[];
  /** Where those messages are: "#general in Klang Club", "a direct message". */
  readonly place?: string;
  readonly mode?: 'decide' | 'remove_messages' | 'remove_piece';
  /**
   * Removing something of a profile or a server (`mode: 'remove_piece'`): which piece (for the
   * notice's preview), its route, the dialog's title and button, and what's removed, as it's seen.
   */
  readonly piece?: {
    readonly kind: RemovablePiece;
    readonly endpoint: string;
    readonly title: string;
    readonly action: string;
    readonly view: ReactNode;
    /** Someone's profile in one server (Klang 0.0.28): the server, for the preview. */
    readonly guildId?: string;
  };
  /** It came from an alert (the AutoMod, the raid one): the box comes ticked. */
  readonly automated?: boolean;
  /** The person's language, for the preview's toggle ("Español"). */
  readonly recipientLanguage?: string;
  readonly onDone?: (decided: { type: DecisionType; reasonCode: ReasonCode }) => void;
}) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const titleId = useId();
  const suggestion = reportReason ? suggestedReason(reportReason) : null;
  const removing = mode !== 'decide';
  const removingMessages = mode === 'remove_messages';
  const application = subject.kind === 'application';
  const kinds: readonly DecisionType[] = removing
    ? ['content_removal']
    : subject.kind === 'user'
      ? DECISION_TYPES_FOR.user.filter((type) => type !== 'content_removal')
      : application
        ? // A bot's content is removed from its messages and its profile (U20), not from here.
          DECISION_TYPES_FOR.application.filter((type) => type !== 'content_removal')
        : ['guild_suspension'];

  // The codes the panel offers for what can be done here.
  const codes = useMemo(
    () => offeredReasons().filter((code) => kinds.some((type) => reasonAllows(code, type))),
    // `kinds` is derived from the two props below.
    [mode, subject.kind],
  );

  const [reason, setReason] = useState<ReasonCode | null>(
    suggestion && codes.includes(suggestion) ? suggestion : null,
  );
  const [chosenType, setType] = useState<DecisionType>(kinds[0] ?? 'warning');
  const [hours, setHours] = useState<number>(72);
  const [limitHours, setLimitHours] = useState<number>(24 * 7);
  const [limits, setLimits] = useState<FeatureLimitKind[]>([]);
  const [picked, setPicked] = useState<string[]>(() =>
    messages.filter((m) => m.reported).map((m) => m.id),
  );
  const [isAutomated, setAutomated] = useState(automated);
  const [statement, setStatement] = useState('');
  const [internalNote, setInternalNote] = useState('');
  const [evidence, setEvidence] = useState(false);
  const [authority, setAuthority] = useState<'sent' | 'not_required' | null>(null);
  const [reference, setReference] = useState('');
  const [previewIn, setPreviewIn] = useState<'recipient' | 'staff'>('recipient');

  const entry = reason ? reasonEntry(reason) : null;
  const restricted = entry?.treatment === 'restricted';
  const protectedCase = entry?.treatment === 'protected';
  // A type the reason doesn't allow falls to the first one it does.
  const allowed = (type: DecisionType) => (reason ? reasonAllows(reason, type) : true);
  const type = allowed(chosenType) ? chosenType : (kinds.find(allowed) ?? chosenType);
  const allowedLimits = entry?.limits ?? [];
  const chosenLimits = limits.filter((l) => allowedLimits.includes(l));
  const duration = type === 'suspension' ? hours : type === 'feature_limit' ? limitHours : null;

  const missing: string | null = !reason
    ? t('dialog.missing.reason')
    : type === 'feature_limit' && chosenLimits.length === 0
      ? t('dialog.missing.limits')
      : removingMessages && picked.length === 0
        ? t('dialog.missing.messages')
        : restricted && !evidence
          ? t('dialog.missing.evidence')
          : restricted && authority === null
            ? t('dialog.missing.authority')
            : internalNote.trim().length < 10
              ? t('dialog.missing.internalNote')
              : null;

  const input: DecisionInput | null = reason
    ? {
        type,
        ...(subject.kind === 'user'
          ? { userId: subject.id }
          : application
            ? { applicationId: subject.id }
            : { guildId: subject.id }),
        ...(reportId ? { reportId } : {}),
        reasonCode: reason,
        automatedDetection: isAutomated,
        statement: restricted ? '' : statement.trim(),
        // The preview doesn't carry the internal note: it never goes in the notice.
        internalNote: '',
        ...(duration === null ? {} : { durationHours: duration }),
        ...(type === 'feature_limit' ? { limits: chosenLimits } : {}),
        // An application's notice names it and nothing else: no messages (docs/18, U9).
        ...(mode === 'decide' && picked.length > 0 && !restricted && !application
          ? { messageIds: picked }
          : {}),
        ...(removingMessages ? { messageIds: picked } : {}),
        ...(piece ? { piece: piece.kind } : {}),
        ...(piece?.guildId === undefined ? {} : { guildId: piece.guildId }),
      }
    : null;
  const preview = useNoticePreview(open ? input : null);

  const decide = useMutation({
    mutationFn: () => {
      if (input === null) throw new Error('No reason');
      const body: DecisionInput = {
        ...input,
        internalNote: internalNote.trim(),
        ...(restricted
          ? {
              evidenceConfirmed: evidence,
              authorityNotice: authority ?? 'not_required',
              ...(reference.trim() ? { authorityReference: reference.trim() } : {}),
            }
          : {}),
      };
      if (application) {
        // Its own route suspends it: the same body, without the type nor the target.
        const { type: _type, applicationId: _a, ...decision } = body;
        return api.post(`${routes.A}/applications/${subject.id}/suspend`, decision);
      }
      if (piece) {
        // The route of the piece takes the content decision alone (docs/09).
        const { type: _type, userId: _u, guildId: _g, piece: _p, ...content } = body;
        return api.post(`${routes.A}${piece.endpoint}`, content);
      }
      return removingMessages
        ? api.post(`${routes.A}/messages/remove`, body)
        : api.post(`${routes.A}/sanctions`, body);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries();
      if (reason) onDone?.({ type, reasonCode: reason });
      onClose();
    },
  });

  const submit = (): void => {
    if (missing === null && !decide.isPending) decide.mutate();
  };

  const action = piece
    ? piece.action
    : removingMessages
      ? t('dialog.actions.content_removal', { count: picked.length })
      : type === 'suspension'
        ? t('dialog.actions.suspension', {
            duration: t(`durations.${DURATION_NAMES[hours] ?? 'd3'}`),
          })
        : type === 'ban'
          ? t('dialog.actions.ban', { name: subject.name })
          : t(
              `dialog.actions.${type as 'warning' | 'feature_limit' | 'guild_suspension' | 'application_suspension'}`,
            );

  const until =
    duration === null ? null : new Date(Date.now() + duration * 3_600_000).toISOString();
  const shown = previewIn === 'recipient' ? preview.data?.recipient : preview.data?.staff;
  const theirLocale = preview.data?.recipient.locale;
  const theirLanguage =
    recipientLanguage ??
    (theirLocale && isLanguage(theirLocale)
      ? LANGUAGE_NAMES[theirLocale]
      : t('dialog.preview.theirs'));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent bare className="h-[min(52rem,calc(100dvh-2rem))] max-h-none max-w-[68rem]">
        <div
          data-decision-dialog={mode}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              submit();
            }
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <header className="flex shrink-0 items-start gap-3 border-b border-line px-6 pb-4 pt-5">
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-xl font-semibold">
                {piece
                  ? piece.title
                  : removingMessages
                    ? t('dialog.removeTitle', { count: messages.length, name: subject.name })
                    : t('dialog.title', { name: subject.name })}
              </DialogTitle>
              <p className="pt-0.5 text-sm text-secondary">
                {reportId
                  ? t('dialog.fromReport', { id: reportId })
                  : subject.kind === 'server'
                    ? t('dialog.serverReview')
                    : application
                      ? t('dialog.applicationReview')
                      : t('dialog.staffReview')}
              </p>
            </div>
            <DialogClose asChild>
              <IconButton tooltip={false} label={t('common:close')} size="sm" className="-mr-2">
                <X aria-hidden="true" />
              </IconButton>
            </DialogClose>
          </header>

          <div className="flex min-h-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto">
            {/* The form. */}
            <div
              data-decision-form
              className="flex min-h-0 flex-col gap-6 px-6 py-5 lg:w-[34rem] lg:shrink-0 lg:overflow-y-auto"
            >
              <section className="flex flex-col gap-2">
                <Label>{t('dialog.reason')}</Label>
                <ReasonPicker
                  value={reason}
                  onChange={setReason}
                  codes={codes}
                  suggested={reason !== null && reason === suggestion}
                />
                {protectedCase ? (
                  <p
                    data-treatment-help="protected"
                    className="flex items-start gap-2 text-sm text-secondary text-pretty"
                  >
                    <EyeOff aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
                    {t('treatmentHelp.protected')}
                  </p>
                ) : null}
              </section>

              {/* Restricted: what it means and the two confirmations, first, before anything
                  else is filled in (docs/18, the three treatments). */}
              {restricted ? (
                <section
                  data-restricted-checks
                  className="flex flex-col gap-3 rounded-card bg-danger/[0.06] p-4 ring-1 ring-inset ring-danger/40"
                >
                  <div className="flex flex-col gap-1">
                    <p className="flex items-center gap-2 text-base font-semibold text-danger-text">
                      <ShieldAlert aria-hidden="true" className="size-4" />
                      {t('dialog.restricted.title')}
                    </p>
                    <p className="text-sm text-secondary text-pretty">
                      {t('treatmentHelp.restricted')}
                    </p>
                  </div>
                  <div className="-mx-3 flex flex-col">
                    <CheckRow
                      checked={evidence}
                      onChange={setEvidence}
                      title={t('dialog.restricted.evidence')}
                      detail={t('dialog.restricted.evidenceHelp')}
                    />
                  </div>
                  <fieldset className="flex flex-col gap-1">
                    <legend className="pb-1 text-xs font-medium text-muted">
                      {t('dialog.restricted.authority')}
                    </legend>
                    {(['sent', 'not_required'] as const).map((value) => (
                      <div key={value} className="flex flex-col gap-2">
                        <label className="flex cursor-pointer items-start gap-3 py-1">
                          <input
                            type="radio"
                            name={`${titleId}-authority`}
                            checked={authority === value}
                            onChange={() => {
                              setAuthority(value);
                            }}
                            className="mt-1 size-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-base text-primary">
                              {t(`dialog.restricted.${value}`)}
                            </span>
                            <span className="block text-sm text-muted">
                              {t(`dialog.restricted.${value}Help`)}
                            </span>
                          </span>
                        </label>
                        {value === 'sent' && authority === 'sent' ? (
                          <input
                            value={reference}
                            maxLength={200}
                            onChange={(event) => {
                              setReference(event.target.value);
                            }}
                            aria-label={t('dialog.restricted.reference')}
                            placeholder={t('dialog.restricted.reference')}
                            className={cn(WELL, 'ml-7 h-9 w-[calc(100%-1.75rem)] py-0')}
                          />
                        ) : null}
                      </div>
                    ))}
                  </fieldset>
                </section>
              ) : null}

              {removing ? null : (
                <section className="flex flex-col gap-2">
                  <Label>{t('dialog.what')}</Label>
                  <div
                    role="group"
                    aria-label={t('dialog.what')}
                    className="flex w-fit flex-wrap gap-0.5 rounded-ui bg-surface-ground p-0.5 ring-1 ring-inset ring-line"
                  >
                    {kinds.map((option) => (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={type === option}
                        disabled={!allowed(option)}
                        title={allowed(option) ? undefined : t('dialog.notAllowed')}
                        onClick={() => {
                          setType(option);
                        }}
                        className={SEGMENT}
                      >
                        {t(`types.${option}`)}
                      </button>
                    ))}
                  </div>
                  {type === 'suspension' || type === 'ban' ? (
                    <p className="text-sm text-muted text-pretty">
                      {type === 'ban'
                        ? t('dialog.signupBlockBan')
                        : t('dialog.signupBlockSuspension')}
                    </p>
                  ) : null}
                </section>
              )}

              {duration !== null ? (
                <section className="flex flex-col gap-2">
                  <Label>{t('dialog.howLong')}</Label>
                  <div
                    role="group"
                    aria-label={t('dialog.howLong')}
                    className="flex w-fit flex-wrap gap-0.5 rounded-ui bg-surface-ground p-0.5 ring-1 ring-inset ring-line"
                  >
                    {(type === 'suspension'
                      ? DECISION_DURATIONS.suspension
                      : DECISION_DURATIONS.feature_limit
                    ).map((h) => (
                      <button
                        key={h}
                        type="button"
                        aria-pressed={duration === h}
                        onClick={() => {
                          if (type === 'suspension') setHours(h);
                          else setLimitHours(h);
                        }}
                        className={SEGMENT}
                      >
                        {t(`durations.${DURATION_NAMES[h] ?? 'd1'}`)}
                      </button>
                    ))}
                  </div>
                  {until ? (
                    <p data-tabular className="text-sm text-muted">
                      {t('dialog.until', { date: formatDate(until) })}
                    </p>
                  ) : null}
                </section>
              ) : null}

              {type === 'feature_limit' && allowedLimits.length > 0 ? (
                <section className="flex flex-col gap-1">
                  <Label>{t('dialog.whichLimits')}</Label>
                  <div className="-mx-3 flex flex-col">
                    {allowedLimits.map((kind) => (
                      <CheckRow
                        key={kind}
                        checked={chosenLimits.includes(kind)}
                        onChange={(on) => {
                          setLimits((current) =>
                            on ? [...current, kind] : current.filter((k) => k !== kind),
                          );
                        }}
                        title={t(`limits.${kind}.name`)}
                        detail={t(`limits.${kind}.effect`)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {piece ? (
                <section className="flex flex-col gap-2">
                  <Label>{t('dialog.toRemovePiece')}</Label>
                  {piece.view}
                </section>
              ) : null}

              {messages.length > 0 ? (
                <section className="flex flex-col gap-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <Label>{removing ? t('dialog.toRemove') : t('dialog.basedOn')}</Label>
                    <span data-tabular className="text-xs text-muted">
                      {t('dialog.pickedOf', {
                        picked: formatNumber(picked.length),
                        total: formatNumber(messages.length),
                      })}
                    </span>
                  </div>
                  {restricted && !removing ? (
                    <p className="text-sm text-muted">{t('dialog.restrictedNoFacts')}</p>
                  ) : (
                    <ul className="flex flex-col overflow-hidden rounded-ui bg-surface-ground ring-1 ring-inset ring-line">
                      {place ? (
                        <li className="border-b border-line px-3 py-1.5 text-xs text-muted">
                          {place}
                        </li>
                      ) : null}
                      {messages.map((m) => {
                        const on = picked.includes(m.id);
                        return (
                          <li key={m.id}>
                            <label className="flex cursor-pointer items-start gap-3 px-3 py-2 transition-colors duration-150 hover:bg-surface-hover">
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={(event) => {
                                  const checked = event.target.checked;
                                  setPicked((current) =>
                                    checked
                                      ? [...current, m.id]
                                      : current.filter((id) => id !== m.id),
                                  );
                                }}
                                className="mt-1 size-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                              />
                              <span className="min-w-0 flex-1">
                                <span data-tabular className="block text-xs text-muted">
                                  {formatDate(m.createdAt)}
                                  {m.reported ? (
                                    <span className="ml-2 font-semibold text-danger-text">
                                      {t('dialog.reported')}
                                    </span>
                                  ) : null}
                                </span>
                                <MessageText
                                  text={m.content}
                                  className="line-clamp-2 text-sm text-primary"
                                />
                              </span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {restricted || removing ? null : (
                    <p className="text-sm text-muted text-pretty">{t('dialog.basedOnHelp')}</p>
                  )}
                </section>
              ) : null}

              <section className="-mx-3 flex flex-col">
                <CheckRow
                  checked={isAutomated}
                  onChange={setAutomated}
                  title={t('dialog.automated')}
                  detail={t('dialog.automatedHelp')}
                />
              </section>

              <section className="flex flex-col gap-2">
                <Label htmlFor={`${titleId}-statement`}>
                  {application
                    ? t('dialog.statementOwner')
                    : t('dialog.statement', { name: subject.name })}
                </Label>
                {restricted ? (
                  <p className="text-sm text-muted">{t('dialog.statementRestricted')}</p>
                ) : (
                  <>
                    <textarea
                      id={`${titleId}-statement`}
                      value={statement}
                      onChange={(event) => {
                        setStatement(event.target.value);
                      }}
                      rows={3}
                      maxLength={1000}
                      placeholder={t('dialog.statementPlaceholder')}
                      className={WELL}
                    />
                    <p
                      className={cn(
                        'text-sm text-pretty',
                        protectedCase ? 'text-warning' : 'text-muted',
                      )}
                    >
                      {protectedCase ? t('dialog.statementProtected') : t('dialog.statementHelp')}
                    </p>
                  </>
                )}
              </section>

              <section className="flex flex-col gap-2">
                <div className="flex items-baseline justify-between gap-3">
                  <Label htmlFor={`${titleId}-internal`}>{t('dialog.internalNote')}</Label>
                  {internalNote.length > 800 ? (
                    <span data-tabular className="text-xs text-muted">
                      {formatNumber(internalNote.length)}/{formatNumber(1000)}
                    </span>
                  ) : null}
                </div>
                <textarea
                  id={`${titleId}-internal`}
                  value={internalNote}
                  onChange={(event) => {
                    setInternalNote(event.target.value);
                  }}
                  rows={3}
                  maxLength={1000}
                  placeholder={t('dialog.internalPlaceholder')}
                  className={WELL}
                />
                <p className="text-sm text-muted text-pretty">{t('dialog.internalHelp')}</p>
              </section>
            </div>

            {/* The notice, as the person will get it. */}
            <aside
              aria-label={t('dialog.preview.label')}
              className="flex min-h-0 flex-1 flex-col border-line bg-surface-base max-lg:border-t lg:border-l"
            >
              <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line px-5">
                <p className="truncate text-sm font-medium text-secondary">
                  {application
                    ? t('dialog.preview.titleOwner')
                    : t('dialog.preview.title', { name: subject.name })}
                </p>
                <div
                  role="group"
                  aria-label={t('dialog.preview.language')}
                  className="flex shrink-0 gap-0.5 rounded-ui bg-surface-ground p-0.5 ring-1 ring-inset ring-line"
                >
                  {(['recipient', 'staff'] as const).map((who) => (
                    <button
                      key={who}
                      type="button"
                      aria-pressed={previewIn === who}
                      onClick={() => {
                        setPreviewIn(who);
                      }}
                      className={cn(SEGMENT, 'h-7 px-2.5 text-xs')}
                    >
                      {who === 'recipient' ? theirLanguage : t('dialog.preview.yours')}
                    </button>
                  ))}
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                {input === null ? (
                  <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                    <span className="flex size-12 items-center justify-center rounded-full bg-surface-raised shadow-raised">
                      <Search aria-hidden="true" className="size-5 text-muted" />
                    </span>
                    <p className="max-w-xs text-sm text-muted text-pretty">
                      {t('dialog.preview.empty')}
                    </p>
                  </div>
                ) : shown ? (
                  <div
                    className={cn(
                      'transition-opacity duration-150',
                      preview.isPlaceholderData || preview.isFetching
                        ? 'opacity-60'
                        : 'opacity-100',
                    )}
                  >
                    <DecisionNoticeView
                      notice={shown}
                      size="sm"
                      statementLabel={t('notice.statement')}
                      appealSlot={
                        <span
                          aria-hidden="true"
                          className="flex h-12 items-center justify-center rounded-ui border border-dashed border-line-strong text-xs text-muted"
                        >
                          {t('dialog.preview.appealBox')}
                        </span>
                      }
                    />
                  </div>
                ) : preview.error ? (
                  <p role="alert" className="text-sm text-danger-text">
                    {preview.error.message}
                  </p>
                ) : (
                  <div aria-hidden="true" className="flex animate-pulse flex-col gap-3">
                    <div className="h-6 w-2/3 rounded-ui bg-surface-raised" />
                    <div className="h-4 w-full rounded-ui bg-surface-raised" />
                    <div className="h-24 w-full rounded-card bg-surface-raised" />
                  </div>
                )}
              </div>
            </aside>
          </div>

          <footer className="flex shrink-0 flex-wrap items-center gap-3 border-t border-line bg-surface-raised px-6 py-3">
            <p
              aria-live="polite"
              className={cn(
                'min-w-0 flex-1 text-sm',
                decide.error ? 'text-danger-text' : 'text-muted',
              )}
            >
              {decide.error ? decide.error.message : (missing ?? t('dialog.shortcut'))}
            </p>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              variant="danger"
              data-decide
              disabled={missing !== null || decide.isPending}
              onClick={submit}
            >
              {action}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  );
}
