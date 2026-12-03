/**
 * Server settings › Tickets (docs/02, tickets; docs/08): the list of the server's ticket
 * panels and each one's editor, with its preview. Modelled on role panels: the editor replaces
 * the list, with its arrow to go back.
 *
 * Each ticket type (a panel button) has its text and its emoji, the category where its
 * channels are created, its support team (roles), how many each person can have open and the
 * questions answered when opening it. The API decides; whatever it says is shown below.
 */
import {
  MAX_OPEN_TICKETS_PER_USER,
  MAX_TICKET_PANELS,
  MAX_TICKET_QUESTIONS,
  MAX_SUPPORT_ROLES,
  MAX_TICKET_TYPES,
  Permission,
  TICKET_DESCRIPTION_MAX_LENGTH,
  TICKET_LABEL_MAX_LENGTH,
  TICKET_PLACEHOLDER_MAX_LENGTH,
  TICKET_QUESTION_MAX_LENGTH,
  TICKET_TITLE_MAX_LENGTH,
  createTicketPanelSchema,
  getEntitlements,
  reactionText,
  type TicketQuestionStyle,
  type StoredTicketPanel,
  type Server,
} from '@klang/shared';
import {
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  TextAreaField,
  TextField,
  cn,
} from '@klang/ui';
import { ArrowLeft, Lock, Pencil, Plus, X } from '@klang/ui/icons';
import { Gem, SmilePlus, Ticket, TriangleAlert } from 'lucide-react';
import { useId, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { hex, can } from '../lib/servers.js';
import { useDeleteTicketPanel, useSaveTicketPanel, useTicketPanels } from '../lib/tickets.js';
import { plainMessageText } from '../lib/timestamps.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';
import { PollAnswerEmoji } from './poll-answer-emoji.js';
import { NativeSelect } from './server-dialogs.js';
import { TicketPanelCard } from './ticket.js';

interface QuestionDraft {
  readonly id: string;
  readonly label: string;
  readonly placeholder: string;
  readonly style: TicketQuestionStyle;
  readonly required: boolean;
}

interface TypeDraft {
  /** The API's: it doesn't change when editing, so an open ticket still knows which it is. */
  readonly id: string;
  readonly label: string;
  readonly emoji: string | null;
  readonly categoryId: string | null;
  readonly supportRoleIds: readonly string[];
  readonly questions: readonly QuestionDraft[];
  readonly maxOpenPerUser: number;
}

/** What's being edited: the form as is, unvalidated. */
interface PanelDraft {
  /** Without it, a new one. */
  readonly messageId: string | null;
  readonly channelId: string;
  readonly title: string;
  readonly description: string;
  readonly types: readonly TypeDraft[];
}

/** A short id for a new type or question: `[a-z0-9]`, which is what the API asks for. */
function newId(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(4, '0');
}

function newType(): TypeDraft {
  return {
    id: newId(),
    label: '',
    emoji: null,
    categoryId: null,
    supportRoleIds: [],
    questions: [],
    maxOpenPerUser: 1,
  };
}

function newDraft(channelId: string): PanelDraft {
  return { messageId: null, channelId, title: '', description: '', types: [newType()] };
}

function draftOf(panel: StoredTicketPanel): PanelDraft {
  return {
    messageId: panel.messageId,
    channelId: panel.channelId,
    title: panel.title,
    description: panel.description,
    types: panel.options.map((type) => ({
      id: type.id,
      label: type.label,
      emoji: type.emoji,
      categoryId: type.categoryId,
      supportRoleIds: type.supportRoleIds,
      questions: type.questions,
      maxOpenPerUser: type.maxOpenPerUser,
    })),
  };
}

/** What's sent to the API, built from the form. */
function inputOf(d: PanelDraft) {
  return {
    title: d.title.trim(),
    description: d.description.trim(),
    options: d.types.map((type) => ({
      id: type.id,
      label: type.label.trim(),
      emoji: type.emoji,
      categoryId: type.categoryId,
      supportRoleIds: [...type.supportRoleIds],
      questions: type.questions.map((question) => ({
        ...question,
        label: question.label.trim(),
        placeholder: question.placeholder.trim(),
      })),
      maxOpenPerUser: type.maxOpenPerUser,
    })),
  };
}

/** The channels where it can be published: text ones where the viewer can write. */
function publishableChannels(server: Server) {
  return server.channels
    .filter(
      (channel) =>
        channel.type === 'text' &&
        can(channel.permissions, Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES),
    )
    .sort((a, b) => a.position - b.position);
}

/** The server's categories the viewer sees, in their order. */
function categoriesOf(server: Server) {
  return server.channels
    .filter((channel) => channel.type === 'category')
    .sort((a, b) => a.position - b.position);
}

/** The roles that can be support: all except `@everyone`, top to bottom. */
function supportRoles(server: Server) {
  return server.roles.filter((role) => !role.isEveryone).sort((a, b) => b.position - a.position);
}

function PanelTile() {
  return (
    <span
      data-still-icons
      className="flex size-10 shrink-0 items-center justify-center rounded-ui bg-surface-raised text-muted shadow-raised"
    >
      <Ticket aria-hidden="true" className="size-5" />
    </span>
  );
}

// --- The list ---

function PanelRow({
  server,
  panel,
  onEdit,
}: {
  readonly server: Server;
  readonly panel: StoredTicketPanel;
  readonly onEdit: () => void;
}) {
  const { t } = useTranslation('serverSettings');
  const channel = server.channels.find((c) => c.id === panel.channelId);
  const unavailable = panel.options.filter((type) => !type.available).length;
  const summary = [
    t('tickets.overview.channel', {
      channel: channel ? `#${channel.name}` : t('tickets.deletedChannel'),
    }),
    t('tickets.overview.types', { count: panel.options.length }),
  ].join(' ');
  return (
    <li
      data-settings-ticket-panel={panel.title}
      className="flex items-center gap-4 border-b border-line py-3 last:border-b-0"
    >
      <PanelTile />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="truncate text-base font-medium">{panel.title}</p>
        <p className="truncate text-sm text-muted">{summary}</p>
        {unavailable > 0 ? (
          // Shape and colour: the triangle and the amber of warnings (docs/08).
          <p className="flex items-center gap-1.5 text-sm text-warning">
            <span data-still-icons className="contents">
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            </span>
            {t('tickets.disabled', { count: unavailable })}
          </p>
        ) : null}
      </div>
      <IconButton label={t('tickets.edit', { title: panel.title })} size="sm" onClick={onEdit}>
        <Pencil aria-hidden="true" />
      </IconButton>
    </li>
  );
}

function PanelList({
  server,
  panels,
  onEdit,
  onUpgrade,
}: {
  readonly server: Server;
  readonly panels: readonly StoredTicketPanel[];
  readonly onEdit: (draft: PanelDraft) => void;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const max = getEntitlements(server).maxTicketPanels;
  const full = panels.length >= max;
  const channels = publishableChannels(server);

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-4">
          <p className="text-sm font-medium text-secondary">
            {t('tickets.list', { count: panels.length })}
          </p>
          <p
            data-ticket-panel-count=""
            data-tabular
            className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
          >
            {t('tickets.counter', {
              used: f.number(panels.length),
              max: f.number(max),
            })}
          </p>
        </div>
        {panels.length === 0 ? (
          <p className="py-4 text-base text-secondary">{t('tickets.empty')}</p>
        ) : (
          <ul className="flex flex-col">
            {panels.map((panel) => (
              <PanelRow
                key={panel.messageId}
                server={server}
                panel={panel}
                onEdit={() => {
                  onEdit(draftOf(panel));
                }}
              />
            ))}
          </ul>
        )}
      </div>

      {full ? (
        <div className="flex flex-wrap items-center gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
          <span data-still-icons className="contents">
            <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
          </span>
          <p className="min-w-0 flex-1 text-sm text-secondary">
            {panels.length > max
              ? t('tickets.aboveYou', { max: f.number(max) })
              : max >= MAX_TICKET_PANELS
                ? t('tickets.hardLimit', { max: f.number(max) })
                : t('tickets.full')}
          </p>
          {onUpgrade && max < MAX_TICKET_PANELS ? (
            <Button variant="secondary" size="sm" onClick={onUpgrade}>
              <Gem aria-hidden="true" />
              {t('tickets.upgrade')}
            </Button>
          ) : null}
        </div>
      ) : channels.length === 0 ? (
        <p className="text-sm text-muted">{t('tickets.noChannels')}</p>
      ) : (
        <Button
          variant="secondary"
          className="self-start"
          data-create-ticket-panel=""
          onClick={() => {
            onEdit(newDraft(channels[0]?.id ?? ''));
          }}
        >
          <Plus aria-hidden="true" />
          {t('tickets.create')}
        </Button>
      )}
    </div>
  );
}

// --- The editor ---

function Block({
  title,
  right,
  children,
}: {
  readonly title: string;
  readonly right?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-baseline justify-between gap-4">
        <h4 className="text-lg font-semibold">{title}</h4>
        {right}
      </div>
      {children}
    </section>
  );
}

/** What's wrong in a type before sending it: its category or some role no longer exist. */
function problemsOf(server: Server, type: TypeDraft): ('category' | 'role')[] {
  const problems: ('category' | 'role')[] = [];
  if (
    type.categoryId !== null &&
    !server.channels.some((c) => c.id === type.categoryId && c.type === 'category')
  ) {
    problems.push('category');
  }
  if (type.supportRoleIds.some((id) => !server.roles.some((role) => role.id === id))) {
    problems.push('role');
  }
  return problems;
}

/** A ticket type in the editor: its button, its category, its team, its cap and its questions. */
function TypeEditor({
  server,
  type,
  removable,
  onChange,
  onRemove,
}: {
  readonly server: Server;
  readonly type: TypeDraft;
  readonly removable: boolean;
  readonly onChange: (patch: Partial<TypeDraft>) => void;
  readonly onRemove: () => void;
}) {
  const { t } = useTranslation('serverSettings');
  const id = useId();
  const [pickingEmoji, setPickingEmoji] = useState(false);
  const name = type.label.trim() === '' ? t('tickets.labelExample') : type.label.trim();
  const categories = categoriesOf(server);
  const roles = supportRoles(server);
  const remaining = roles.filter((role) => !type.supportRoleIds.includes(role.id));
  const problems = problemsOf(server, type);
  const changeQuestion = (questionId: string, patch: Partial<QuestionDraft>): void => {
    onChange({
      questions: type.questions.map((q) => (q.id === questionId ? { ...q, ...patch } : q)),
    });
  };

  return (
    <li
      data-settings-ticket-type={type.label}
      className="flex flex-col gap-5 border-b border-line pb-6 last:border-b-0 last:pb-0"
    >
      <div className="flex items-end gap-1.5">
        <Popover
          // Modal: opened from a dialog, the dialog's scroll lock took the wheel away from the
          // emoji list, which goes in its own layer outside it.
          modal
          open={pickingEmoji}
          onOpenChange={setPickingEmoji}
        >
          <PopoverTrigger asChild>
            <IconButton
              label={t('tickets.emojiOf', { type: name })}
              tooltip="top"
              onPointerEnter={preloadEmojiPicker}
              onFocus={preloadEmojiPicker}
              className="mb-0.5 rounded-full"
            >
              {type.emoji === null ? (
                <SmilePlus aria-hidden="true" />
              ) : (
                <PollAnswerEmoji emoji={type.emoji} />
              )}
            </IconButton>
          </PopoverTrigger>
          <PopoverContent>
            {type.emoji === null ? null : (
              <div className="flex justify-end px-2 pt-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onChange({ emoji: null });
                    setPickingEmoji(false);
                  }}
                >
                  {t('tickets.removeEmoji')}
                </Button>
              </div>
            )}
            <EmojiPicker
              onSelect={(picked) => {
                onChange({
                  emoji: picked.kind === 'unicode' ? picked.emoji : reactionText(picked),
                });
                setPickingEmoji(false);
              }}
            />
          </PopoverContent>
        </Popover>
        <div className="min-w-0 flex-1">
          <TextField
            label={t('tickets.label')}
            value={type.label}
            maxLength={TICKET_LABEL_MAX_LENGTH}
            placeholder={t('tickets.labelExample')}
            onChange={(event) => {
              onChange({ label: event.target.value.replace(/[\r\n]+/g, ' ') });
            }}
          />
        </div>
        {removable ? (
          <IconButton
            label={t('tickets.removeType', { type: name })}
            tooltip="top"
            size="sm"
            className="mb-1"
            onClick={onRemove}
          >
            <X aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <NativeSelect
          label={t('tickets.category')}
          value={type.categoryId ?? ''}
          onChange={(value) => {
            onChange({ categoryId: value === '' ? null : value });
          }}
        >
          <option value="">{t('tickets.noCategory')}</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
          {problems.includes('category') && type.categoryId !== null ? (
            <option value={type.categoryId}>{t('tickets.deletedCategory')}</option>
          ) : null}
        </NativeSelect>
        <NativeSelect
          label={t('tickets.max')}
          value={String(type.maxOpenPerUser)}
          onChange={(value) => {
            onChange({ maxOpenPerUser: Number(value) });
          }}
        >
          {Array.from({ length: MAX_OPEN_TICKETS_PER_USER }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {t('tickets.maxOption', { count: n })}
            </option>
          ))}
        </NativeSelect>
      </div>
      {problems.includes('category') ? (
        <p className="-mt-3 flex items-center gap-1.5 text-sm text-warning">
          <span data-still-icons className="contents">
            <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
          </span>
          {t('tickets.problems.category')}
        </p>
      ) : null}

      <fieldset className="flex flex-col gap-2">
        <legend className="pb-1 text-sm font-medium text-secondary">{t('tickets.team')}</legend>
        <p id={`${id}-team`} className="text-sm text-muted">
          {t('tickets.teamHint')}
        </p>
        {type.supportRoleIds.length === 0 ? null : (
          <ul aria-describedby={`${id}-team`} className="flex flex-wrap gap-1.5">
            {type.supportRoleIds.map((roleId) => {
              const role = server.roles.find((r) => r.id === roleId);
              const roleName = role?.name ?? t('tickets.deletedRole');
              return (
                <li
                  key={roleId}
                  className={cn(
                    'flex h-8 items-center gap-2 rounded-full bg-surface-raised pl-3 pr-1 text-sm font-medium shadow-raised',
                    role ? 'text-primary' : 'text-warning',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: role?.color ? hex(role.color) : 'var(--text-muted)' }}
                  />
                  {roleName}
                  <IconButton
                    label={t('tickets.removeRole', { role: roleName })}
                    size="xs"
                    className="rounded-full"
                    onClick={() => {
                      onChange({
                        supportRoleIds: type.supportRoleIds.filter((x) => x !== roleId),
                      });
                    }}
                  >
                    <X aria-hidden="true" />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}
        {problems.includes('role') ? (
          <p className="flex items-center gap-1.5 text-sm text-warning">
            <span data-still-icons className="contents">
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            </span>
            {t('tickets.problems.role')}
          </p>
        ) : null}
        {remaining.length > 0 && type.supportRoleIds.length < MAX_SUPPORT_ROLES ? (
          <Menu>
            <MenuTrigger asChild>
              <Button variant="ghost" size="sm" className="self-start" data-add-support-role="">
                <Plus aria-hidden="true" />
                {t('tickets.addRole')}
              </Button>
            </MenuTrigger>
            <MenuContent align="start" className="max-h-72 overflow-y-auto">
              {remaining.map((role) => (
                <MenuItem
                  key={role.id}
                  onSelect={() => {
                    onChange({ supportRoleIds: [...type.supportRoleIds, role.id] });
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: role.color ? hex(role.color) : 'var(--text-muted)' }}
                  />
                  {role.name}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : null}
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="pb-1 text-sm font-medium text-secondary">
          {t('tickets.questions')}
        </legend>
        <p className="text-sm text-muted">{t('tickets.questionsHint')}</p>
        {type.questions.length === 0 ? null : (
          <ul className="flex flex-col gap-4">
            {type.questions.map((question) => {
              const text =
                question.label.trim() === '' ? t('tickets.questionExample') : question.label;
              return (
                <li
                  key={question.id}
                  data-settings-question=""
                  className="flex flex-col gap-2 border-l-2 border-line pl-3"
                >
                  <div className="flex items-end gap-1.5">
                    <div className="min-w-0 flex-1">
                      <TextField
                        label={t('tickets.question')}
                        value={question.label}
                        maxLength={TICKET_QUESTION_MAX_LENGTH}
                        placeholder={t('tickets.questionExample')}
                        onChange={(event) => {
                          changeQuestion(question.id, {
                            label: event.target.value.replace(/[\r\n]+/g, ' '),
                          });
                        }}
                      />
                    </div>
                    <IconButton
                      label={t('tickets.removeQuestion', { question: text })}
                      tooltip="top"
                      size="sm"
                      className="mb-1"
                      onClick={() => {
                        onChange({
                          questions: type.questions.filter((q) => q.id !== question.id),
                        });
                      }}
                    >
                      <X aria-hidden="true" />
                    </IconButton>
                  </div>
                  <TextField
                    label={t('tickets.hint')}
                    value={question.placeholder}
                    maxLength={TICKET_PLACEHOLDER_MAX_LENGTH}
                    hint={t('tickets.hintHelp')}
                    onChange={(event) => {
                      changeQuestion(question.id, {
                        placeholder: event.target.value.replace(/[\r\n]+/g, ' '),
                      });
                    }}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    {/* Short or long, in the well of buttons: the chosen one lit (docs/08). */}
                    <div
                      role="radiogroup"
                      aria-label={t('tickets.answerStyle')}
                      className="flex gap-1 rounded-ui bg-surface-ground p-1"
                    >
                      {(['short', 'long'] as const).map((style) => (
                        <button
                          key={style}
                          type="button"
                          role="radio"
                          aria-checked={question.style === style}
                          onClick={() => {
                            changeQuestion(question.id, { style });
                          }}
                          className={cn(
                            'h-8 rounded-[6px] px-3 text-sm font-medium outline-none',
                            'transition-[background-color,color] duration-150 ease-out',
                            'focus-visible:outline-2 focus-visible:outline-accent-hover',
                            question.style === style
                              ? 'bg-surface-selected text-primary shadow-raised'
                              : 'text-secondary hover:text-primary',
                          )}
                        >
                          {style === 'short' ? t('tickets.short') : t('tickets.long')}
                        </button>
                      ))}
                    </div>
                    <label className="flex items-center gap-2 text-sm text-secondary">
                      <Switch
                        checked={question.required}
                        onCheckedChange={(value) => {
                          changeQuestion(question.id, { required: value });
                        }}
                      />
                      {t('tickets.required')}
                    </label>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {type.questions.length < MAX_TICKET_QUESTIONS ? (
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            data-add-question=""
            onClick={() => {
              onChange({
                questions: [
                  ...type.questions,
                  { id: newId(), label: '', placeholder: '', style: 'short', required: true },
                ],
              });
            }}
          >
            <Plus aria-hidden="true" />
            {t('tickets.addQuestion')}
          </Button>
        ) : null}
      </fieldset>
    </li>
  );
}

function PanelEditor({
  server,
  initial,
  onExit,
}: {
  readonly server: Server;
  readonly initial: PanelDraft;
  readonly onExit: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const save = useSaveTicketPanel(server.id);
  const remove = useDeleteTicketPanel(server.id);
  const [d, setD] = useState(initial);
  const [deleting, setDeleting] = useState(false);
  const change = (patch: Partial<PanelDraft>): void => {
    setD((current) => ({ ...current, ...patch }));
  };
  const changeType = (id: string, patch: Partial<TypeDraft>): void => {
    setD((current) => ({
      ...current,
      types: current.types.map((type) => (type.id === id ? { ...type, ...patch } : type)),
    }));
  };

  const isNew = d.messageId === null;
  const channels = publishableChannels(server);
  const channel = server.channels.find((c) => c.id === d.channelId);
  const input = inputOf(d);
  const hasProblems = d.types.some((type) => problemsOf(server, type).length > 0);
  // The same the API will check: "Post panel" doesn't light up with what won't be valid.
  const valid =
    !hasProblems && createTicketPanelSchema.safeParse({ ...input, channelId: d.channelId }).success;
  const full = d.types.length >= MAX_TICKET_TYPES;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!valid || save.isPending) return;
    save.mutate(
      d.messageId === null
        ? { messageId: null, panel: { ...input, channelId: d.channelId } }
        : { messageId: d.messageId, panel: input },
      { onSuccess: onExit },
    );
  };

  return (
    <form onSubmit={submit} className="flex max-w-2xl flex-col gap-8" data-ticket-editor="">
      <div className="flex items-center gap-3">
        <IconButton label={t('tickets.back')} size="sm" onClick={onExit}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
        <div className="flex min-w-0 flex-col">
          <p className="text-xs font-medium text-muted">{t('sections.tickets')}</p>
          <h3 className="truncate text-2xl font-semibold">
            {isNew ? t('tickets.new') : initial.title}
          </h3>
        </div>
      </div>

      <div className="flex flex-col gap-5">
        {isNew ? (
          <NativeSelect
            label={t('tickets.channel')}
            value={d.channelId}
            onChange={(value) => {
              change({ channelId: value });
            }}
          >
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </NativeSelect>
        ) : (
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-secondary">{t('tickets.channel')}</p>
            <p className="text-base">
              {channel ? `#${channel.name}` : t('tickets.deletedChannel')}
            </p>
            <p className="text-sm text-muted">{t('tickets.fixedChannel')}</p>
          </div>
        )}
        <TextField
          label={t('tickets.title')}
          value={d.title}
          maxLength={TICKET_TITLE_MAX_LENGTH}
          placeholder={t('tickets.titleExample')}
          onChange={(event) => {
            change({ title: event.target.value.replace(/[\r\n]+/g, ' ') });
          }}
        />
        <TextAreaField
          label={t('tickets.description')}
          value={d.description}
          maxLength={TICKET_DESCRIPTION_MAX_LENGTH}
          hint={t('tickets.descriptionHint')}
          onChange={(event) => {
            change({ description: event.target.value });
          }}
        />
      </div>

      <Block
        title={t('tickets.types')}
        right={
          <p
            data-tabular
            className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
          >
            {t('tickets.counter', {
              used: f.number(d.types.length),
              max: f.number(MAX_TICKET_TYPES),
            })}
          </p>
        }
      >
        <p className="-mt-2 text-sm text-muted">{t('tickets.typesHint')}</p>
        <ul className="flex flex-col gap-6">
          {d.types.map((type) => (
            <TypeEditor
              key={type.id}
              server={server}
              type={type}
              removable={d.types.length > 1}
              onChange={(patch) => {
                changeType(type.id, patch);
              }}
              onRemove={() => {
                change({ types: d.types.filter((x) => x.id !== type.id) });
              }}
            />
          ))}
        </ul>
        {full ? null : (
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            data-add-type=""
            onClick={() => {
              change({ types: [...d.types, newType()] });
            }}
          >
            <Plus aria-hidden="true" />
            {t('tickets.addType')}
          </Button>
        )}
      </Block>

      <Block title={t('tickets.preview')}>
        {input.title === '' && input.options.every((type) => type.label === '') ? (
          <p className="text-sm text-muted">{t('tickets.previewEmpty')}</p>
        ) : (
          <div data-ticket-preview="">
            <TicketPanelCard
              title={input.title === '' ? t('tickets.titleExample') : input.title}
              // As text: the Markdown shows in the channel, with its mentions.
              description={input.description === '' ? null : plainMessageText(input.description)}
              buttons={input.options.map((type) => ({
                id: type.id,
                text: type.label === '' ? t('tickets.labelExample') : type.label,
                emoji: type.emoji,
                available: true,
                reason: null,
              }))}
            />
          </div>
        )}
      </Block>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!valid || save.isPending}>
          {isNew ? t('tickets.publish') : t('tickets.save')}
        </Button>
        <Button variant="ghost" onClick={onExit}>
          {t('common:actions.cancel')}
        </Button>
        {isNew ? null : (
          <Button
            variant="ghost"
            className="ml-auto text-danger-text"
            onClick={() => {
              setDeleting(true);
            }}
          >
            {t('tickets.delete')}
          </Button>
        )}
      </div>
      {save.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {save.error.message}
        </p>
      ) : null}

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('tickets.deleteTitle', { title: initial.title })}
        action={t('tickets.delete')}
        pending={remove.isPending}
        error={remove.isError ? remove.error.message : null}
        onConfirm={() => {
          if (d.messageId === null) return;
          remove.mutate(d.messageId, {
            onSuccess: () => {
              setDeleting(false);
              onExit();
            },
          });
        }}
      >
        <p>{t('tickets.deleteText')}</p>
      </ConfirmDialog>
    </form>
  );
}

export function TicketSettings({
  server,
  onUpgrade,
}: {
  readonly server: Server;
  readonly onUpgrade?: (() => void) | undefined;
}) {
  const { t } = useTranslation('serverSettings');
  const panels = useTicketPanels(server.id, true);
  const [editing, setEditing] = useState<PanelDraft | null>(null);

  if (editing !== null) {
    return (
      <PanelEditor
        // Another panel, another form: nothing typed in one carries over to the next.
        key={editing.messageId ?? 'new'}
        server={server}
        initial={editing}
        onExit={() => {
          setEditing(null);
        }}
      />
    );
  }

  return (
    <div className="flex flex-col">
      <h3 className="pb-2 text-2xl font-semibold">{t('sections.tickets')}</h3>
      <p className="max-w-lg pb-6 text-sm text-secondary">{t('tickets.explanation')}</p>
      {panels.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : panels.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {panels.error.message}
        </p>
      ) : (
        <PanelList server={server} panels={panels.data} onEdit={setEditing} onUpgrade={onUpgrade} />
      )}
    </div>
  );
}
