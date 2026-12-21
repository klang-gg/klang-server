/**
 * Tickets in the conversation (docs/08, tickets; docs/02, tickets).
 *
 * - **The panel**: a card like a role panel's, with one button per ticket type. Clicking one
 *   answers its questions in a dialog (if it has none, it opens straight away) and takes
 *   whoever opens it to their new channel. What no longer opens is shown dimmed with the
 *   padlock and says why; the API decides.
 * - **The welcome** of the ticket's channel: a system row ("Ana opened a ticket") with
 *   the ticket's card below (number, type, who opened it, who's handling it and the answers)
 *   and the buttons of the moment according to its status and who's looking. Closing and
 *   deleting ask for confirmation; adding someone opens a member search, and transferring it
 *   to another person, the same search with only the staff.
 * - **The lines** of what happens ("Bea claimed the ticket"), like a pin's. The transfer
 *   one, highlighted for whoever receives it, like a message that names them.
 */
import { selectUser, useGatewayStore, useMembers } from '@klang/client/gateway-store';
import { isPending } from '@klang/client/messages';
import {
  ErrorCode,
  MAX_TICKET_QUESTIONS,
  TRANSFER_REFUSAL_REASONS,
  unavailableTicketTypeReasonSchema,
  TICKET_SHORT_ANSWER_MAX_LENGTH,
  TICKET_LONG_ANSWER_MAX_LENGTH,
  type GuildMember,
  type Message,
  type UnavailableTicketTypeReason,
  type TransferRefusalReason,
  type TicketPanel,
  type TicketQuestion,
  type PublicUser,
  type Server,
  type MessageTicket,
} from '@klang/shared';
import {
  Avatar,
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  TextAreaField,
  TextField,
  Tooltip,
  showToast,
  cn,
} from '@klang/ui';
import { Lock, UserPlus, X } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { Forward, Hand, LockOpen, Ticket, Trash2, UserMinus } from 'lucide-react';
import { useId, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import { gateway } from '../lib/gateway.js';
import type { OpenProfile } from '../lib/profile-card.js';
import {
  transferCandidates,
  myTicketActions,
  useOpenTicket,
  useTicketAction,
  useTransferTicket,
  useTicketMember,
  type TicketAction,
} from '../lib/tickets.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { PollAnswerEmoji } from './poll-answer-emoji.js';

/**
 * The i18n keys of the API's reasons (`details.reason`, @klang/shared): `ticketPanel.reasons`
 * and `ticket.transfer.reasons`. The reasons travel, so they're mapped to the keys explicitly.
 */
const UNAVAILABLE_KEY = {
  category_deleted: 'categoryDeleted',
  no_manager: 'noOwner',
  manager_lacks_permission: 'noPermission',
} as const satisfies Record<UnavailableTicketTypeReason, string>;

const TRANSFER_REFUSAL_KEY = {
  already_handling: 'alreadyHandling',
  self: 'isYou',
  not_member: 'notInServer',
  not_on_team: 'notInTeam',
  timed_out: 'timedOut',
} as const satisfies Record<TransferRefusalReason, string>;

/** The number as it's read: `0042`, like the channel. */
export function formatTicketNumber(number: number): string {
  return String(number).padStart(4, '0');
}

// --- The panel ---

/** A button already resolved: its text and whether it opens now. */
export interface TicketButton {
  readonly id: string;
  readonly text: string;
  readonly emoji: string | null;
  readonly available: boolean;
  readonly reason: UnavailableTicketTypeReason | null;
}

/** With no life of its own: used by the message and the Settings preview, which look the same. */
export function TicketPanelCard({
  title,
  description,
  buttons,
  pressing,
  onPress,
}: {
  readonly title: string;
  readonly description: ReactNode;
  readonly buttons: readonly TicketButton[];
  /** The one being opened (without questions): it looks busy until the API answers. */
  readonly pressing?: string | null;
  /** Without it (the preview), the buttons do nothing. */
  readonly onPress?: ((button: TicketButton) => void) | undefined;
}) {
  const { t } = useTranslation('chat');
  const id = useId();
  const reasonText = (reason: UnavailableTicketTypeReason | null): string =>
    reason === null
      ? t('ticketPanel.cannotOpen')
      : t(`ticketPanel.reasons.${UNAVAILABLE_KEY[reason]}`);
  const buttonFor = (button: TicketButton) => (
    <button
      type="button"
      // Dimmed but focusable and clickable: when clicked it says why it does nothing.
      aria-disabled={!button.available || onPress === undefined}
      aria-busy={pressing === button.id || undefined}
      aria-describedby={button.available ? undefined : `${id}-unavailable`}
      data-ticket-type={button.text}
      onClick={() => {
        onPress?.(button);
      }}
      className={cn(
        'flex min-h-9 max-w-full items-center gap-2 rounded-ui px-3 py-1.5 text-left text-base font-medium pointer-coarse:min-h-11',
        'ring-1 ring-inset outline-none transition-[background-color,box-shadow,color,transform,opacity] duration-150 ease-out',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
        !button.available
          ? 'cursor-not-allowed bg-surface-base text-muted opacity-60 ring-line'
          : 'bg-surface-base text-secondary ring-line hover:bg-surface-hover hover:text-primary hover:ring-line-strong/60 active:scale-[0.97]',
        pressing === button.id && 'cursor-progress opacity-70',
        onPress === undefined && 'cursor-default active:scale-100',
      )}
    >
      {button.emoji === null ? (
        <span data-still-icons className="contents">
          <Ticket aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </span>
      ) : (
        <PollAnswerEmoji emoji={button.emoji} />
      )}
      <span className="min-w-0 break-words">{button.text}</span>
      {button.available ? null : (
        // It says how the button is, it's not an action: still (docs/08).
        <span data-still-icons className="contents">
          <Lock aria-hidden="true" className="size-3.5 shrink-0" />
        </span>
      )}
    </button>
  );

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-ticket-panel={title}
      className="mt-1 w-full max-w-[440px] rounded-card bg-surface-raised p-3 shadow-raised sm:p-4"
    >
      <h3
        id={`${id}-title`}
        className="text-balance break-words text-lg font-semibold text-primary"
      >
        {title}
      </h3>
      {description === null ? null : (
        <div className="whitespace-pre-wrap break-words pt-1 text-base text-secondary">
          {description}
        </div>
      )}
      <ul aria-labelledby={`${id}-title`} className="flex flex-wrap gap-1.5 pt-3">
        {buttons.map((button) => (
          <li key={button.id}>
            {button.available ? (
              buttonFor(button)
            ) : (
              // The reason, in its tooltip: the same the notice says when clicked.
              <Tooltip label={reasonText(button.reason)} side="top">
                {buttonFor(button)}
              </Tooltip>
            )}
          </li>
        ))}
      </ul>
      {buttons.some((button) => !button.available) ? (
        <p id={`${id}-unavailable`} className="pt-2 text-sm text-muted">
          {t('ticketPanel.someCannotOpen')}
        </p>
      ) : null}
    </section>
  );
}

/** A panel's buttons, as they go in its message. */
export function ticketPanelButtons(panel: TicketPanel): TicketButton[] {
  return panel.options.map((option): TicketButton => ({
    id: option.id,
    text: option.label,
    emoji: option.emoji,
    available: option.available,
    // In Spanish from a 0.0.20 or 0.0.21 API (docs/17, the values).
    reason: option.available ? null : (option.reason ?? null),
  }));
}

/**
 * A ticket type's questions, in a dialog, before opening it. "Open ticket" is the only
 * action with the accent and can't be clicked until the required ones are answered.
 */
function OpenDialog({
  open,
  onOpenChange,
  title,
  questions,
  pending,
  error,
  onOpen,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly questions: readonly TicketQuestion[];
  readonly pending: boolean;
  readonly error: string | null;
  readonly onOpen: (answers: { questionId: string; answer: string }[]) => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const id = useId();
  const [answers, setAnswers] = useState<Readonly<Record<string, string>>>({});
  const valid = questions.every(
    (question) => !question.required || (answers[question.id] ?? '').trim() !== '',
  );

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!valid || pending) return;
    onOpen(
      questions
        .map((question) => ({
          questionId: question.id,
          answer: (answers[question.id] ?? '').trim(),
        }))
        .filter((answer) => answer.answer !== ''),
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(value: boolean) => {
        if (!value) setAnswers({});
        onOpenChange(value);
      }}
    >
      <DialogContent
        title={title}
        description={t('ticketPanel.form.description')}
        size="md"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={!valid || pending}>
              {t('ticketPanel.form.open')}
            </Button>
          </>
        }
      >
        <form
          id={`${id}-form`}
          onSubmit={submit}
          className="flex flex-col gap-5"
          data-ticket-form=""
        >
          {questions.slice(0, MAX_TICKET_QUESTIONS).map((question, index) => {
            const value = answers[question.id] ?? '';
            const change = (text: string): void => {
              setAnswers((before) => ({ ...before, [question.id]: text }));
            };
            const common = {
              label: question.label,
              value,
              placeholder: question.placeholder === '' ? undefined : question.placeholder,
              required: question.required,
              hint: question.required ? undefined : t('ticketPanel.form.optional'),
              // The first one: you type as soon as it opens.
              autoFocus: index === 0,
            };
            return question.style === 'long' ? (
              <TextAreaField
                key={question.id}
                {...common}
                maxLength={TICKET_LONG_ANSWER_MAX_LENGTH}
                onChange={(event) => {
                  change(event.target.value);
                }}
              />
            ) : (
              <TextField
                key={question.id}
                {...common}
                maxLength={TICKET_SHORT_ANSWER_MAX_LENGTH}
                onChange={(event) => {
                  change(event.target.value.replace(/[\r\n]+/g, ' '));
                }}
              />
            );
          })}
          {error === null ? null : (
            <p role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function MessageTicketPanel({
  message,
  panel,
  description,
}: {
  readonly message: Message;
  readonly panel: TicketPanel;
  readonly description: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const open = useOpenTicket(message.channelId, message.id);
  /** The type whose form is open. */
  const [asking, setAsking] = useState<string | null>(null);
  /** The ones the API said don't open, even if they did when read, with their reason. */
  const [disabled, setDisabled] = useState<ReadonlyMap<string, UnavailableTicketTypeReason | null>>(
    () => new Map(),
  );

  const buttons = ticketPanelButtons(panel).map((button): TicketButton =>
    disabled.has(button.id)
      ? { ...button, available: false, reason: disabled.get(button.id) ?? button.reason }
      : button,
  );
  const type = panel.options.find((option) => option.id === asking);

  const reasonText = (reason: UnavailableTicketTypeReason | null): string =>
    reason === null
      ? t('ticketPanel.cannotOpen')
      : t(`ticketPanel.reasons.${UNAVAILABLE_KEY[reason]}`);

  /** Opens the ticket and goes to its channel; if the API says that button no longer opens, it's dimmed. */
  const openTicket = (optionId: string, answers: { questionId: string; answer: string }[]) => {
    open.mutate(
      { optionId, answers },
      {
        onSuccess: ({ channelId }) => {
          setAsking(null);
          void navigate({
            to: '/servers/$guildId/$channelId',
            params: { guildId: message.guildId, channelId },
          });
        },
        onError: (error) => {
          if (
            error instanceof ApiRequestError &&
            error.code === ErrorCode.TICKET_OPTION_UNAVAILABLE
          ) {
            const read = (error.details as { reason?: unknown } | null)?.reason;
            const parsed = unavailableTicketTypeReasonSchema.safeParse(read);
            const reason = parsed.success ? parsed.data : null;
            setDisabled((before) => new Map([...before, [optionId, reason]]));
            setAsking(null);
            showToast(reasonText(reason), { kind: 'error' });
            return;
          }
          // With the form open, the failure is said inside; without it, in a notice.
          if (asking === null) {
            showToast(error instanceof ApiRequestError ? error.message : t('ticketPanel.failed'), {
              kind: 'error',
            });
          }
        },
      },
    );
  };

  const onPress = (button: TicketButton): void => {
    if (!button.available) {
      showToast(reasonText(button.reason), { kind: 'error' });
      return;
    }
    if (open.isPending) return;
    const option = panel.options.find((o) => o.id === button.id);
    if (!option) return;
    if (option.questions.length === 0) {
      openTicket(option.id, []);
      return;
    }
    open.reset();
    setAsking(option.id);
  };

  return (
    <>
      <TicketPanelCard
        title={panel.title}
        description={description}
        buttons={buttons}
        pressing={open.isPending && asking === null ? open.variables.optionId : null}
        // Just published (unconfirmed) it looks as it will, but can't be clicked yet.
        onPress={isPending(message) ? undefined : onPress}
      />
      {type ? (
        <OpenDialog
          // Another type, another form: nothing typed in one carries over to the next.
          key={type.id}
          open
          onOpenChange={(value) => {
            if (!value) setAsking(null);
          }}
          title={type.label}
          questions={type.questions}
          pending={open.isPending}
          error={
            open.isError
              ? open.error instanceof ApiRequestError
                ? open.error.message
                : t('ticketPanel.failed')
              : null
          }
          onOpen={(answers) => {
            openTicket(type.id, answers);
          }}
        />
      ) : null}
    </>
  );
}

// --- In the ticket's channel ---

/** Whose an id is: their name in the server and their profile, if known. */
export type ResolvePerson = (
  id: string,
) => { readonly name: string; readonly user?: PublicUser } | null;

/** Someone's name, which leads to their profile if known. */
function PersonName({
  name,
  user,
  onViewProfile,
}: {
  readonly name: string;
  readonly user: PublicUser | undefined;
  readonly onViewProfile: OpenProfile;
}) {
  if (!user) return <span className="font-semibold text-primary">{name}</span>;
  return (
    <button
      type="button"
      onClick={(event) => {
        onViewProfile(user, event.currentTarget);
      }}
      className="font-semibold text-primary outline-none hover:underline focus-visible:underline"
    >
      {name}
    </button>
  );
}

/** Each line's icon: the shape says what happened, without colour (docs/08). */
const LINE_ICON = {
  opened: Ticket,
  claimed: Hand,
  closed: Lock,
  reopened: LockOpen,
  added: UserPlus,
  removed: UserMinus,
  transferred: Forward,
  // Closed only because whoever opened it is gone: it's a closing, with its padlock.
  opener_left: Lock,
} as const;

/** A ticket's system row: the line, and in the welcome, the card below. */
export function TicketRow({
  message,
  time,
  resolvePerson,
  onViewProfile,
  actions,
  mentioned = false,
}: {
  readonly message: Message;
  readonly time: string;
  readonly resolvePerson: ResolvePerson;
  readonly onViewProfile: OpenProfile;
  /** Delete the line, for whoever can: mounted on hover, like in a message. */
  readonly actions?: ReactNode;
  /**
   * Whether the line mentions you (the one transferring the ticket to you, the only one that
   * notifies): highlighted like a message that names you.
   */
  readonly mentioned?: boolean;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const event = message.ticketEvent;
  // A deleted line leaves no tombstone: there's nothing to read in it.
  if (message.deletedAt !== null || !event) return null;
  const author = message.author;
  const ofAuthor = author ? resolvePerson(author.id) : null;
  const target = event.userId ? resolvePerson(event.userId) : null;
  const Icon = LINE_ICON[event.action];

  return (
    <div data-ticket-line={event.action} className="flex flex-col">
      <div
        data-mention={mentioned || undefined}
        className={cn(
          'reveal relative flex items-center gap-3 py-0.5 pl-[18px] pr-4',
          // Like a message that names you (conversation.tsx): the dissolved accent and its stripe.
          mentioned &&
            'bg-accent-soft/70 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-accent-text',
        )}
      >
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center text-muted"
        >
          <Icon className="size-4" />
        </span>
        <p className="min-w-0 text-base text-secondary">
          <SafeTrans
            t={t}
            i18nKey={`ticket.lines.${event.action}`}
            values={{
              name: ofAuthor?.name ?? author?.displayName ?? t('ticket.someone'),
              person: target?.name ?? t('ticket.someone'),
            }}
            components={{
              name: (
                <PersonName
                  name={ofAuthor?.name ?? author?.displayName ?? t('ticket.someone')}
                  user={ofAuthor?.user ?? author ?? undefined}
                  onViewProfile={onViewProfile}
                />
              ),
              person: (
                <PersonName
                  name={target?.name ?? t('ticket.someone')}
                  user={target?.user}
                  onViewProfile={onViewProfile}
                />
              ),
            }}
          />{' '}
          <Tooltip
            label={f.date(message.createdAt, {
              year: 'numeric',
              month: 'numeric',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              second: '2-digit',
            })}
            side="top"
          >
            <time dateTime={message.createdAt} data-tabular className="text-xs text-muted">
              {time}
            </time>
          </Tooltip>
        </p>
        {actions ? (
          <span className="absolute inset-y-0 right-4 flex items-center">{actions}</span>
        ) : null}
      </div>
      {event.action === 'opened' && message.ticket ? (
        <TicketCard
          message={message}
          ticket={message.ticket}
          resolvePerson={resolvePerson}
          onViewProfile={onViewProfile}
        />
      ) : null}
    </div>
  );
}

/**
 * The ticket's card: number and status, type, who opened it and who's handling it, the
 * answers and the buttons of the moment. What's painted is decided by `myTicketActions`
 * with what's on the client; the API checks it again on each action.
 */
function TicketCard({
  message,
  ticket,
  resolvePerson,
  onViewProfile,
}: {
  readonly message: Message;
  readonly ticket: MessageTicket;
  readonly resolvePerson: ResolvePerson;
  readonly onViewProfile: OpenProfile;
}) {
  const { t } = useTranslation('chat');
  const me = useGatewayStore(selectUser);
  // Only this server's and this channel's: a new message elsewhere doesn't repaint it.
  const server = useGatewayStore((state) => state.servers.find((s) => s.id === message.guildId));
  const channel = server?.channels.find((c) => c.id === message.channelId);
  const action = useTicketAction(message.channelId);
  const [confirming, setConfirming] = useState<'close' | 'delete' | null>(null);
  const [people, setPeople] = useState(false);
  const [transferring, setTransferring] = useState(false);

  const { isStaff, buttons } = myTicketActions({
    ticket,
    server,
    channelPermissions: channel?.permissions,
    myId: me?.id,
    now: Date.now(),
  });
  const number = formatTicketNumber(ticket.number);
  const opener = ticket.openedBy === null ? null : resolvePerson(ticket.openedBy);
  const handler = ticket.claimedBy === null ? null : resolvePerson(ticket.claimedBy);
  // Whoever opened it is who writes the welcome: if they aren't loaded, they come from there.
  const author = message.author?.id === ticket.openedBy ? message.author : null;

  const run = (what: TicketAction): void => {
    action.mutate(what, {
      onSuccess: () => {
        setConfirming(null);
      },
      onError: (error) => {
        if (confirming !== null) return;
        showToast(error instanceof ApiRequestError ? error.message : t('ticket.failed'), {
          kind: 'error',
        });
      },
    });
  };

  const BUTTONS = {
    claim: { Icon: Hand, text: t('ticket.actions.claim') },
    close: { Icon: Lock, text: t('ticket.actions.close') },
    reopen: { Icon: LockOpen, text: t('ticket.actions.reopen') },
    delete: { Icon: Trash2, text: t('ticket.actions.delete') },
  } as const;

  return (
    <section
      aria-label={t('ticket.number', { number })}
      data-ticket={number}
      data-status={ticket.status}
      className="mb-1 ml-[54px] mr-4 mt-1 max-w-[440px] rounded-card bg-surface-raised p-3 shadow-raised sm:p-4 max-sm:ml-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-lg font-semibold text-primary" data-tabular>
          {t('ticket.number', { number })}
        </h3>
        {/* Shape and text: the padlock says "closed" without depending on colour (docs/08). */}
        <p
          className={cn(
            'flex shrink-0 items-center gap-1.5 text-sm',
            ticket.status === 'open' ? 'text-secondary' : 'text-muted',
          )}
        >
          {ticket.status === 'closed' ? (
            <span data-still-icons className="contents">
              <Lock aria-hidden="true" className="size-3.5" />
            </span>
          ) : null}
          {ticket.status === 'open' ? t('ticket.open') : t('ticket.closed')}
        </p>
      </div>
      <p className="break-words text-sm text-secondary">{ticket.label}</p>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 pt-3 text-sm">
        <dt className="text-muted">{t('ticket.openedBy')}</dt>
        <dd className="min-w-0 truncate">
          <PersonName
            name={opener?.name ?? author?.displayName ?? t('ticket.someone')}
            user={opener?.user ?? author ?? undefined}
            onViewProfile={onViewProfile}
          />
        </dd>
        <dt className="text-muted">{t('ticket.handledBy')}</dt>
        <dd className="min-w-0 truncate" data-handler="">
          {ticket.claimedBy === null ? (
            <span className="text-muted">{t('ticket.nobody')}</span>
          ) : (
            <PersonName
              name={handler?.name ?? t('ticket.someone')}
              user={handler?.user}
              onViewProfile={onViewProfile}
            />
          )}
        </dd>
      </dl>

      {ticket.answers.length === 0 ? null : (
        <dl className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
          {ticket.answers.map((answer, index) => (
            <div key={index} className="flex flex-col gap-0.5">
              <dt className="text-sm text-muted">{answer.question}</dt>
              <dd className="whitespace-pre-wrap break-words text-base text-primary">
                {answer.answer}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {buttons.length === 0 && !(isStaff && ticket.status === 'open') ? null : (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
          {buttons
            .filter((what) => what !== 'delete')
            .map((what) => {
              const { Icon, text } = BUTTONS[what];
              return (
                <Button
                  key={what}
                  variant="secondary"
                  size="sm"
                  disabled={action.isPending}
                  onClick={() => {
                    if (what === 'close') setConfirming(what);
                    else run(what);
                  }}
                >
                  <Icon aria-hidden="true" />
                  {text}
                </Button>
              );
            })}
          {isStaff && ticket.status === 'open' ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setPeople(true);
              }}
            >
              <UserPlus aria-hidden="true" />
              {t('ticket.actions.people')}
            </Button>
          ) : null}
          {/* Transfer it to another staff member: the same as claiming, for someone else. */}
          {isStaff && ticket.status === 'open' ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setTransferring(true);
              }}
            >
              <Forward aria-hidden="true" />
              {t('ticket.actions.transfer')}
            </Button>
          ) : null}
          {/* What can't be undone, at the end and apart (docs/08). */}
          {buttons.includes('delete') ? (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto text-danger-text"
              disabled={action.isPending}
              onClick={() => {
                setConfirming('delete');
              }}
            >
              <Trash2 aria-hidden="true" />
              {BUTTONS.delete.text}
            </Button>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={confirming === 'close'}
        onOpenChange={(value) => {
          if (!value) setConfirming(null);
        }}
        title={t('ticket.closeTitle', { number })}
        action={t('ticket.actions.close')}
        dangerous={false}
        pending={action.isPending}
        error={action.isError ? action.error.message : null}
        onConfirm={() => {
          run('close');
        }}
      >
        <p>
          {isStaff && ticket.openedBy !== me?.id
            ? t('ticket.closeTextStaff')
            : t('ticket.closeTextOwn')}
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'delete'}
        onOpenChange={(value) => {
          if (!value) setConfirming(null);
        }}
        title={t('ticket.deleteTitle', { number })}
        action={t('ticket.actions.delete')}
        pending={action.isPending}
        error={action.isError ? action.error.message : null}
        onConfirm={() => {
          run('delete');
        }}
      >
        <p>{t('ticket.deleteText')}</p>
      </ConfirmDialog>
      {people && server ? (
        <PeopleDialog
          guildId={server.id}
          channelId={message.channelId}
          number={number}
          opener={ticket.openedBy}
          // Whoever has a member overwrite that lets them see it and didn't open it: the added ones.
          added={(channel?.viewOverwrites?.allow ?? []).filter(
            (id) => id !== ticket.openedBy && !server.roles.some((role) => role.id === id),
          )}
          resolvePerson={resolvePerson}
          onClose={() => {
            setPeople(false);
          }}
        />
      ) : null}
      {transferring && server ? (
        <TransferDialog
          server={server}
          channelId={message.channelId}
          number={number}
          supportRoleIds={ticket.supportRoleIds}
          handler={ticket.claimedBy}
          me={me?.id}
          onClose={() => {
            setTransferring(false);
          }}
        />
      ) : null}
    </section>
  );
}

/**
 * Add or remove someone from the ticket: the added ones, with their X, and a search of the
 * server's members, like the one in Settings › Members (what's loaded, and the rest from the
 * gateway).
 */
function PeopleDialog({
  guildId,
  channelId,
  number,
  opener,
  added,
  resolvePerson,
  onClose,
}: {
  readonly guildId: string;
  readonly channelId: string;
  readonly number: string;
  readonly opener: string | null;
  readonly added: readonly string[];
  readonly resolvePerson: ResolvePerson;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const f = useFormatter();
  const members = useMembers(guildId);
  const change = useTicketMember(channelId);
  const [search, setSearch] = useState('');
  /** What came from the gateway when searching: what wasn't loaded. */
  const [remote, setRemote] = useState<readonly GuildMember[]>([]);

  const q = search.trim().toLowerCase();
  const already = new Set([...added, ...(opener === null ? [] : [opener])]);
  const byId = new Map([...Object.values(members), ...remote].map((m) => [m.user.id, m]));
  const results =
    q === ''
      ? []
      : [...byId.values()]
          .filter(
            (m) =>
              (m.nickname ?? m.user.displayName).toLowerCase().includes(q) ||
              m.user.username.toLowerCase().includes(q),
          )
          .sort((a, b) =>
            f.compare(a.nickname ?? a.user.displayName, b.nickname ?? b.user.displayName),
          )
          .slice(0, 8);

  const nameOf = (id: string): string => {
    const member = byId.get(id);
    return (
      resolvePerson(id)?.name ??
      (member ? (member.nickname ?? member.user.displayName) : t('ticket.someone'))
    );
  };

  const run = (userId: string, remove: boolean): void => {
    change.mutate(
      { userId, remove },
      {
        onError: (error) => {
          showToast(error instanceof ApiRequestError ? error.message : t('ticket.failed'), {
            kind: 'error',
          });
        },
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(value: boolean) => {
        if (!value) onClose();
      }}
    >
      <DialogContent
        title={t('ticket.people.title', { number })}
        description={t('ticket.people.description')}
        size="sm"
        onEscapeKeyDown={(event) => {
          // Escape clears the search before closing.
          if (search !== '') {
            event.preventDefault();
            setSearch('');
          }
        }}
      >
        <div className="flex flex-col gap-5" data-ticket-people="">
          <section className="flex flex-col gap-1">
            <h4 className="pb-1 text-sm font-medium text-secondary">{t('ticket.people.added')}</h4>
            {added.length === 0 ? (
              <p className="text-sm text-muted">{t('ticket.people.noneAdded')}</p>
            ) : (
              <ul className="flex flex-col">
                {added.map((id) => {
                  const name = nameOf(id);
                  const user = resolvePerson(id)?.user ?? byId.get(id)?.user;
                  return (
                    <li key={id} className="flex min-h-10 items-center gap-3">
                      <Avatar
                        size="sm"
                        name={name}
                        src={user?.avatarUrl ?? null}
                        accentColor={user?.accentColor ?? null}
                      />
                      <span className="min-w-0 flex-1 truncate text-base">{name}</span>
                      <IconButton
                        label={t('ticket.people.remove', { name })}
                        size="sm"
                        disabled={change.isPending}
                        onClick={() => {
                          run(id, true);
                        }}
                      >
                        <X aria-hidden="true" />
                      </IconButton>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="flex flex-col gap-2">
            <Input
              type="search"
              value={search}
              placeholder={t('ticket.people.search')}
              aria-label={t('ticket.people.search')}
              autoFocus
              onChange={(event) => {
                const text = event.target.value;
                setSearch(text);
                // What isn't loaded is requested: that way anyone can be found.
                if (text.trim() !== '') {
                  void gateway.searchMembers(guildId, text.trim()).then(setRemote);
                }
              }}
            />
            {q !== '' && results.length === 0 ? (
              <p className="text-sm text-muted">{t('ticket.people.noResults')}</p>
            ) : (
              <ul className="flex flex-col">
                {results.map((member) => {
                  const name = member.nickname ?? member.user.displayName;
                  const inside = already.has(member.user.id);
                  return (
                    <li key={member.user.id}>
                      <button
                        type="button"
                        disabled={inside || change.isPending}
                        aria-label={inside ? name : t('ticket.people.add', { name })}
                        onClick={() => {
                          run(member.user.id, false);
                        }}
                        className={cn(
                          'flex min-h-10 w-full items-center gap-3 rounded-ui px-2 text-left outline-none',
                          'transition-[background-color] duration-150 ease-out',
                          'focus-visible:outline-2 focus-visible:outline-accent-hover',
                          inside ? 'cursor-default' : 'hover:bg-surface-hover',
                        )}
                      >
                        <Avatar
                          size="sm"
                          name={name}
                          src={member.user.avatarUrl}
                          accentColor={member.user.accentColor}
                        />
                        <span className="min-w-0 flex-1 truncate text-base">{name}</span>
                        <span className="shrink-0 text-sm text-muted">
                          {inside ? (
                            t('ticket.people.canSee')
                          ) : (
                            <span data-still-icons className="contents">
                              <UserPlus aria-hidden="true" className="size-4" />
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Why it can't be transferred to someone, as the API says it (`4051`), or `null`. */
function transferBlockReason(error: unknown): TransferRefusalReason | null {
  if (!(error instanceof ApiRequestError)) return null;
  if (error.code !== ErrorCode.TICKET_TRANSFER_NOT_ALLOWED) return null;
  const read = (error.details as { reason?: unknown } | null)?.reason;
  return TRANSFER_REFUSAL_REASONS.find((reason) => reason === read) ?? null;
}

/**
 * Transfer the ticket to another staff member: the "Add someone" search, with only this
 * ticket's staff who could handle it (`transferCandidates`), without whoever is already
 * handling it nor you. Without typing anything the loaded ones show; when typing, what isn't
 * loaded is also requested from the gateway. When choosing someone it's transferred to them and
 * the dialog closes: the new line and the card already say so. If the API says no, the reason
 * is said inside.
 */
function TransferDialog({
  server,
  channelId,
  number,
  supportRoleIds,
  handler,
  me,
  onClose,
}: {
  readonly server: Server;
  readonly channelId: string;
  readonly number: string;
  readonly supportRoleIds: readonly string[];
  readonly handler: string | null;
  readonly me: string | undefined;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const f = useFormatter();
  const members = useMembers(server.id);
  const transfer = useTransferTicket(channelId);
  const [search, setSearch] = useState('');
  /** What came from the gateway when searching: what wasn't loaded. */
  const [remote, setRemote] = useState<readonly GuildMember[]>([]);

  const q = search.trim().toLowerCase();
  const byId = new Map([...Object.values(members), ...remote].map((m) => [m.user.id, m]));
  const candidates = transferCandidates({
    server,
    channelId,
    supportRoleIds,
    members: [...byId.values()],
    claimedBy: handler,
    myId: me,
    now: Date.now(),
  });
  const results = candidates
    .filter(
      (m) =>
        q === '' ||
        (m.nickname ?? m.user.displayName).toLowerCase().includes(q) ||
        m.user.username.toLowerCase().includes(q),
    )
    .sort((a, b) => f.compare(a.nickname ?? a.user.displayName, b.nickname ?? b.user.displayName))
    .slice(0, 8);

  const reason = transfer.isError ? transferBlockReason(transfer.error) : null;
  const error = !transfer.isError
    ? null
    : reason !== null
      ? t(`ticket.transfer.reasons.${TRANSFER_REFUSAL_KEY[reason]}`)
      : transfer.error instanceof ApiRequestError
        ? transfer.error.message
        : t('ticket.failed');

  return (
    <Dialog
      open
      onOpenChange={(value: boolean) => {
        if (!value) onClose();
      }}
    >
      <DialogContent
        title={t('ticket.transfer.title', { number })}
        description={t('ticket.transfer.description')}
        size="sm"
        onEscapeKeyDown={(event) => {
          // Escape clears the search before closing.
          if (search !== '') {
            event.preventDefault();
            setSearch('');
          }
        }}
      >
        <div className="flex flex-col gap-2" data-ticket-transfer="">
          <Input
            type="search"
            value={search}
            placeholder={t('ticket.transfer.search')}
            aria-label={t('ticket.transfer.search')}
            autoFocus
            onChange={(event) => {
              const text = event.target.value;
              setSearch(text);
              transfer.reset();
              // What isn't loaded is requested; then only staff remain.
              if (text.trim() !== '') {
                void gateway.searchMembers(server.id, text.trim()).then(setRemote);
              }
            }}
          />
          {results.length === 0 ? (
            <p className="py-2 text-sm text-muted">
              {q === '' ? t('ticket.transfer.nobody') : t('ticket.transfer.noResults')}
            </p>
          ) : (
            <ul className="flex flex-col">
              {results.map((member) => {
                const name = member.nickname ?? member.user.displayName;
                const choosing = transfer.isPending && transfer.variables === member.user.id;
                return (
                  <li key={member.user.id}>
                    <button
                      type="button"
                      disabled={transfer.isPending}
                      aria-busy={choosing || undefined}
                      aria-label={t('ticket.transfer.to', { name })}
                      onClick={() => {
                        transfer.mutate(member.user.id, { onSuccess: onClose });
                      }}
                      className={cn(
                        'flex min-h-10 w-full items-center gap-3 rounded-ui px-2 text-left outline-none',
                        'transition-[background-color,opacity] duration-150 ease-out',
                        'focus-visible:outline-2 focus-visible:outline-accent-hover',
                        'hover:bg-surface-hover disabled:cursor-default',
                        transfer.isPending && !choosing && 'opacity-60',
                      )}
                    >
                      <Avatar
                        size="sm"
                        name={name}
                        src={member.user.avatarUrl}
                        accentColor={member.user.accentColor}
                      />
                      <span className="min-w-0 flex-1 truncate text-base">{name}</span>
                      <span data-still-icons className="contents">
                        <Forward aria-hidden="true" className="size-4 shrink-0 text-muted" />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {error === null ? null : (
            <p role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
