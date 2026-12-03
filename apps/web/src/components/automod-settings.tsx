/**
 * Server settings › AutoMod (docs/02, AutoMod; docs/08): the server's rules with their
 * switch, each one's editor and the four types to add another.
 *
 * The editor replaces the list, with its arrow to go back, like the theme one. What's typed is
 * validated with the same schema as the API (`automodRuleInputSchema`), so "Save"
 * doesn't light up with something the server is going to reject; even so, whatever the API
 * says is shown below.
 */
import {
  TIMEOUT_DURATIONS,
  AUTOMOD_MAX_MENTIONS,
  AUTOMOD_MAX_KEYWORDS,
  AUTOMOD_MAX_RULES,
  automodRuleInputSchema,
  type AutomodRule,
  type AutomodRuleInput,
  type Server,
  type AutomodRuleType,
} from '@klang/shared';
import {
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Switch,
  TextAreaField,
  TextField,
  cn,
} from '@klang/ui';
import {
  ArrowLeft,
  AtSign,
  Link2,
  MessageSquareText,
  Pencil,
  Plus,
  UserPlus,
  X,
} from '@klang/ui/icons';
import { Lock } from 'lucide-react';
import { useState, type ComponentType, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { useDeleteAutomodRule, useSaveAutomodRule, useAutomodRules } from '../lib/automod.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { NativeSelect } from './server-dialogs.js';

const TYPES: readonly AutomodRuleType[] = ['keyword', 'links', 'invites', 'mention_spam'];

const ICONS: Record<AutomodRuleType, ComponentType<{ className?: string }>> = {
  keyword: MessageSquareText,
  links: Link2,
  invites: UserPlus,
  mention_spam: AtSign,
};

/** What's being edited: the form as is, unvalidated. */
interface RuleDraft {
  readonly id: string | null;
  readonly type: AutomodRuleType;
  readonly name: string;
  readonly enabled: boolean;
  readonly keywords: string;
  readonly exceptions: string;
  readonly onlyAllowed: boolean;
  readonly domains: string;
  readonly maxMentions: string;
  readonly block: boolean;
  readonly alert: boolean;
  readonly alertChannel: string;
  readonly timeout: boolean;
  /** Seconds, as the dropdown's text (one of `TIMEOUT_DURATIONS`). */
  readonly timeoutDuration: string;
  readonly exemptRoles: readonly string[];
  readonly exemptChannels: readonly string[];
}

/** One per line or comma-separated, without the empty ones. */
function lines(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function newDraft(type: AutomodRuleType, name: string): RuleDraft {
  return {
    id: null,
    type,
    name,
    enabled: true,
    keywords: '',
    exceptions: '',
    onlyAllowed: false,
    domains: '',
    maxMentions: '5',
    block: true,
    alert: false,
    alertChannel: '',
    timeout: false,
    timeoutDuration: String(TIMEOUT_DURATIONS[0]),
    exemptRoles: [],
    exemptChannels: [],
  };
}

function draftOf(rule: AutomodRule): RuleDraft {
  const alert = rule.actions.find((a) => a.type === 'alert');
  const timeout = rule.actions.find((a) => a.type === 'timeout');
  const domains = rule.config.allowedDomains ?? [];
  return {
    id: rule.id,
    type: rule.type,
    name: rule.name,
    enabled: rule.enabled,
    keywords: (rule.config.keywords ?? []).join('\n'),
    exceptions: (rule.config.allow ?? []).join('\n'),
    onlyAllowed: domains.length > 0,
    domains: domains.join('\n'),
    maxMentions: String(rule.config.maxMentions ?? 5),
    block: rule.actions.some((a) => a.type === 'block'),
    alert: alert !== undefined,
    alertChannel: alert?.type === 'alert' ? alert.channelId : '',
    timeout: timeout !== undefined,
    timeoutDuration: String(
      timeout?.type === 'timeout' ? timeout.durationSeconds : TIMEOUT_DURATIONS[0],
    ),
    exemptRoles: rule.exemptRoleIds,
    exemptChannels: rule.exemptChannelIds,
  };
}

/** What's sent to the API, built from the form. */
function inputOf(draft: RuleDraft): AutomodRuleInput {
  const common = {
    name: draft.name,
    enabled: draft.enabled,
    actions: [
      ...(draft.block ? [{ type: 'block' as const }] : []),
      ...(draft.alert ? [{ type: 'alert' as const, channelId: draft.alertChannel }] : []),
      ...(draft.timeout
        ? [
            {
              type: 'timeout' as const,
              durationSeconds: Number(draft.timeoutDuration),
            },
          ]
        : []),
    ],
    exemptRoleIds: [...draft.exemptRoles],
    exemptChannelIds: [...draft.exemptChannels],
  };
  switch (draft.type) {
    case 'keyword':
      return {
        ...common,
        type: 'keyword',
        config: { keywords: lines(draft.keywords), allow: lines(draft.exceptions) },
      };
    case 'links':
      return {
        ...common,
        type: 'links',
        config: { allowedDomains: draft.onlyAllowed ? lines(draft.domains) : [] },
      };
    case 'invites':
      return { ...common, type: 'invites', config: {} };
    case 'mention_spam':
      return {
        ...common,
        type: 'mention_spam',
        config: { maxMentions: Number(draft.maxMentions) },
      };
  }
}

// --- The list ---

/** What the rule does, in a sentence: "12 words.", "All links.". */
function useSummary(server: Server) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const channelName = (id: string): string => {
    const found = server.channels.find((c) => c.id === id);
    return found ? `#${found.name}` : t('automod.deletedChannel');
  };
  return (rule: AutomodRule): string => {
    const what =
      rule.type === 'keyword'
        ? t('automod.overview.keyword', { count: rule.config.keywords?.length ?? 0 })
        : rule.type === 'links'
          ? (rule.config.allowedDomains ?? []).length === 0
            ? t('automod.overview.linksAll')
            : t('automod.overview.linksExcept', { count: rule.config.allowedDomains?.length ?? 0 })
          : rule.type === 'invites'
            ? t('automod.overview.invites')
            : t('automod.overview.mention_spam', { count: rule.config.maxMentions ?? 0 });
    const alert = rule.actions.find((a) => a.type === 'alert');
    const blocks = rule.actions.some((a) => a.type === 'block');
    const timeout = rule.actions.find((a) => a.type === 'timeout');
    const does =
      alert?.type === 'alert'
        ? blocks
          ? t('automod.overview.blocksAndAlerts', { channel: channelName(alert.channelId) })
          : t('automod.overview.alerts', { channel: channelName(alert.channelId) })
        : blocks
          ? t('automod.overview.blocks')
          : null;
    const timesOut =
      timeout?.type === 'timeout'
        ? t('automod.overview.timesOut', { duration: f.duration(timeout.durationSeconds) })
        : null;
    return [what, does, timesOut].filter((part) => part !== null).join(' ');
  };
}

function TypeTile({ type }: { readonly type: AutomodRuleType }) {
  const Icon = ICONS[type];
  return (
    <span
      data-still-icons
      className="flex size-10 shrink-0 items-center justify-center rounded-ui bg-surface-raised text-muted shadow-raised"
    >
      <Icon aria-hidden="true" className="size-5" />
    </span>
  );
}

function RuleRow({
  server,
  rule,
  onEdit,
}: {
  readonly server: Server;
  readonly rule: AutomodRule;
  readonly onEdit: () => void;
}) {
  const { t } = useTranslation('serverSettings');
  const save = useSaveAutomodRule(server.id);
  const summary = useSummary(server);
  return (
    <li
      data-automod-rule={rule.name}
      className="flex items-center gap-4 border-b border-line py-3 last:border-b-0"
    >
      <TypeTile type={rule.type} />
      <div className={cn('flex min-w-0 flex-1 flex-col gap-0.5', !rule.enabled && 'opacity-60')}>
        <p className="truncate text-base font-medium">{rule.name}</p>
        <p className="truncate text-sm text-muted">{summary(rule)}</p>
      </div>
      <IconButton label={t('automod.edit', { name: rule.name })} size="sm" onClick={onEdit}>
        <Pencil aria-hidden="true" />
      </IconButton>
      <Switch
        label={t('automod.enabled', { name: rule.name })}
        checked={save.isPending ? !rule.enabled : rule.enabled}
        disabled={save.isPending}
        onCheckedChange={(value) => {
          save.mutate({ id: rule.id, rule: { enabled: value } });
        }}
      />
    </li>
  );
}

function RuleList({
  server,
  rules,
  onEdit,
}: {
  readonly server: Server;
  readonly rules: readonly AutomodRule[];
  readonly onEdit: (draft: RuleDraft) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const f = useFormatter();
  const full = rules.length >= AUTOMOD_MAX_RULES;
  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-4">
          <p className="text-sm font-medium text-secondary">
            {t('automod.list', { count: rules.length })}
          </p>
          <p
            data-rule-count=""
            data-tabular
            className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
          >
            {t('automod.counter', {
              used: f.number(rules.length),
              max: f.number(AUTOMOD_MAX_RULES),
            })}
          </p>
        </div>
        {rules.length === 0 ? (
          <p className="py-4 text-base text-secondary">{t('automod.empty')}</p>
        ) : (
          <ul className="flex flex-col">
            {rules.map((rule) => (
              <RuleRow
                key={rule.id}
                server={server}
                rule={rule}
                onEdit={() => {
                  onEdit(draftOf(rule));
                }}
              />
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <p className="text-sm font-medium text-secondary">{t('automod.add')}</p>
        {full ? (
          <p className="flex items-center gap-2 rounded-card bg-surface-raised px-4 py-3 text-sm text-secondary shadow-raised">
            <span data-still-icons className="contents">
              <Lock aria-hidden="true" className="size-4 shrink-0 text-muted" />
            </span>
            {t('automod.full', { max: f.number(AUTOMOD_MAX_RULES) })}
          </p>
        ) : (
          <ul className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            {TYPES.map((type) => (
              <li key={type}>
                <button
                  type="button"
                  data-add-rule={type}
                  onClick={() => {
                    onEdit(newDraft(type, t(`automod.types.${type}.name`)));
                  }}
                  className="flex size-full items-start gap-3 rounded-card bg-surface-raised p-3 text-left shadow-raised outline-none transition-[background-color] duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover"
                >
                  <TypeTile type={type} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-base font-medium">{t(`automod.types.${type}.name`)}</span>
                    <span className="text-sm text-muted">
                      {t(`automod.types.${type}.description`)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// --- The editor ---

function Block({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <h4 className="text-lg font-semibold">{title}</h4>
      {children}
    </section>
  );
}

/** A row with its switch and what it explains, like the Discovery ones. */
function ToggleOption({
  title,
  description,
  checked,
  onChange,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly onChange: (value: boolean) => void;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
      <div className="flex items-center justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <p className="text-base font-medium">{title}</p>
          <p className="text-sm text-muted">{description}</p>
        </div>
        <Switch label={title} checked={checked} onCheckedChange={onChange} />
      </div>
      {checked ? children : null}
    </div>
  );
}

/** Exempt roles or channels: chips with their X and a menu to add the missing ones. */
function ExemptPicker({
  title,
  addLabel,
  selected,
  options,
  onChange,
}: {
  readonly title: string;
  readonly addLabel: string;
  readonly selected: readonly string[];
  readonly options: readonly { readonly id: string; readonly name: string }[];
  readonly onChange: (ids: readonly string[]) => void;
}) {
  const { t } = useTranslation('serverSettings');
  const nameOf = (id: string) => options.find((o) => o.id === id)?.name ?? t('automod.deleted');
  const remaining = options.filter((o) => !selected.includes(o.id));
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium text-secondary">{title}</p>
      <div className="flex flex-wrap items-center gap-2">
        {selected.map((id) => (
          <span
            key={id}
            className="flex h-8 items-center gap-1 rounded-full bg-surface-raised pl-3 pr-1 text-sm shadow-raised"
          >
            {nameOf(id)}
            <IconButton
              label={t('automod.removeExempt', { name: nameOf(id) })}
              size="xs"
              tooltip={false}
              onClick={() => {
                onChange(selected.filter((other) => other !== id));
              }}
            >
              <X aria-hidden="true" />
            </IconButton>
          </span>
        ))}
        {remaining.length > 0 ? (
          <Menu>
            <MenuTrigger asChild>
              <Button variant="ghost" size="sm">
                <Plus aria-hidden="true" />
                {addLabel}
              </Button>
            </MenuTrigger>
            <MenuContent align="start" className="max-h-72 overflow-y-auto">
              {remaining.map((o) => (
                <MenuItem
                  key={o.id}
                  onSelect={() => {
                    onChange([...selected, o.id]);
                  }}
                >
                  {o.name}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : null}
      </div>
    </div>
  );
}

function RuleEditor({
  server,
  initial,
  onExit,
}: {
  readonly server: Server;
  readonly initial: RuleDraft;
  readonly onExit: () => void;
}) {
  const { t } = useTranslation(['serverSettings', 'common']);
  const f = useFormatter();
  const save = useSaveAutomodRule(server.id);
  const remove = useDeleteAutomodRule(server.id);
  const [d, setD] = useState(initial);
  const [deleting, setDeleting] = useState(false);
  const change = (patch: Partial<RuleDraft>): void => {
    setD((current) => ({ ...current, ...patch }));
  };

  // The same the API will check: "Save" doesn't light up with something that won't be valid.
  const input = inputOf(d);
  const valid = automodRuleInputSchema.safeParse(input).success;
  const keywordCount = lines(d.keywords).length;
  const conversations = server.channels.filter((c) => c.type !== 'category');
  const roles = server.roles
    .filter((r) => !r.isEveryone)
    .sort((x, y) => y.position - x.position)
    .map((r) => ({ id: r.id, name: `@${r.name}` }));
  const channels = server.channels.map((c) => ({
    id: c.id,
    name: c.type === 'category' ? c.name : `#${c.name}`,
  }));

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (!valid) return;
    save.mutate({ id: d.id, rule: input }, { onSuccess: onExit });
  };

  return (
    <form onSubmit={submit} className="flex max-w-2xl flex-col gap-8" data-automod-editor="">
      <div className="flex items-center gap-3">
        <IconButton label={t('automod.back')} size="sm" onClick={onExit}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
        <div className="flex min-w-0 flex-col">
          <p className="text-xs font-medium text-muted">{t(`automod.types.${d.type}.name`)}</p>
          <h3 className="truncate text-2xl font-semibold">
            {d.id === null ? t('automod.new') : initial.name}
          </h3>
        </div>
      </div>

      <TextField
        label={t('automod.name')}
        value={d.name}
        maxLength={60}
        onChange={(event) => {
          change({ name: event.target.value });
        }}
      />

      <Block title={t('automod.whatItChecks')}>
        {d.type === 'keyword' ? (
          <>
            <TextAreaField
              label={t('automod.words')}
              value={d.keywords}
              hint={t('automod.wordsHint', {
                count: keywordCount,
                max: AUTOMOD_MAX_KEYWORDS,
              })}
              placeholder={t('automod.wordsExample')}
              onChange={(event) => {
                change({ keywords: event.target.value });
              }}
            />
            <TextAreaField
              label={t('automod.exceptions')}
              value={d.exceptions}
              hint={t('automod.exceptionsHint')}
              onChange={(event) => {
                change({ exceptions: event.target.value });
              }}
            />
          </>
        ) : d.type === 'links' ? (
          <ToggleOption
            title={t('automod.allowSomeDomains')}
            description={t('automod.allowSomeDomainsHint')}
            checked={d.onlyAllowed}
            onChange={(value) => {
              change({ onlyAllowed: value });
            }}
          >
            <TextAreaField
              label={t('automod.domains')}
              value={d.domains}
              hint={t('automod.domainsHint')}
              placeholder="youtube.com"
              onChange={(event) => {
                change({ domains: event.target.value });
              }}
            />
          </ToggleOption>
        ) : d.type === 'invites' ? (
          <p className="text-base text-secondary">{t('automod.invitesText')}</p>
        ) : (
          <TextField
            label={t('automod.maxMentions')}
            type="number"
            inputMode="numeric"
            min={1}
            max={AUTOMOD_MAX_MENTIONS}
            value={d.maxMentions}
            hint={t('automod.maxMentionsHint', { max: AUTOMOD_MAX_MENTIONS })}
            onChange={(event) => {
              change({ maxMentions: event.target.value });
            }}
          />
        )}
      </Block>

      <Block title={t('automod.whatItDoes')}>
        <ToggleOption
          title={t('automod.block')}
          description={t('automod.blockHint')}
          checked={d.block}
          onChange={(value) => {
            change({ block: value });
          }}
        />
        <ToggleOption
          title={t('automod.alert')}
          description={t('automod.alertHint')}
          checked={d.alert}
          onChange={(value) => {
            change({ alert: value });
          }}
        >
          <NativeSelect
            label={t('automod.alertChannel')}
            value={d.alertChannel}
            onChange={(value) => {
              change({ alertChannel: value });
            }}
          >
            <option value="">{t('automod.chooseChannel')}</option>
            {conversations.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </NativeSelect>
        </ToggleOption>
        <ToggleOption
          title={t('automod.timeout')}
          description={t('automod.timeoutHint')}
          checked={d.timeout}
          onChange={(value) => {
            change({ timeout: value });
          }}
        >
          <NativeSelect
            label={t('automod.timeoutDuration')}
            value={d.timeoutDuration}
            onChange={(value) => {
              change({ timeoutDuration: value });
            }}
          >
            {TIMEOUT_DURATIONS.map((seconds) => (
              <option key={seconds} value={String(seconds)}>
                {f.duration(seconds)}
              </option>
            ))}
          </NativeSelect>
        </ToggleOption>
        {!d.block && !d.alert && !d.timeout ? (
          <p className="text-sm text-muted">{t('automod.atLeastOneAction')}</p>
        ) : null}
      </Block>

      <Block title={t('automod.exemptions')}>
        <p className="text-sm text-muted">{t('automod.exemptionsHint')}</p>
        <ExemptPicker
          title={t('automod.exemptRoles')}
          addLabel={t('automod.addRole')}
          selected={d.exemptRoles}
          options={roles}
          onChange={(ids) => {
            change({ exemptRoles: ids });
          }}
        />
        <ExemptPicker
          title={t('automod.exemptChannels')}
          addLabel={t('automod.addChannel')}
          selected={d.exemptChannels}
          options={channels}
          onChange={(ids) => {
            change({ exemptChannels: ids });
          }}
        />
      </Block>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!valid || save.isPending}>
          {t('automod.save')}
        </Button>
        <Button variant="ghost" onClick={onExit}>
          {t('common:actions.cancel')}
        </Button>
        {d.id === null ? null : (
          <Button
            variant="ghost"
            className="ml-auto text-danger-text"
            onClick={() => {
              setDeleting(true);
            }}
          >
            {t('automod.delete')}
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
        title={t('automod.deleteTitle', { name: initial.name })}
        action={t('automod.delete')}
        pending={remove.isPending}
        error={remove.isError ? remove.error.message : null}
        onConfirm={() => {
          if (d.id === null) return;
          remove.mutate(d.id, {
            onSuccess: () => {
              setDeleting(false);
              onExit();
            },
          });
        }}
      >
        <p>{t('automod.deleteText')}</p>
      </ConfirmDialog>
    </form>
  );
}

export function AutomodSettings({ server }: { readonly server: Server }) {
  const { t } = useTranslation('serverSettings');
  const rules = useAutomodRules(server.id, true);
  const [editing, setEditing] = useState<RuleDraft | null>(null);

  if (editing !== null) {
    return (
      <RuleEditor
        // Another rule, another form: nothing typed in one carries over to the next.
        key={editing.id ?? `new-${editing.type}`}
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
      <h3 className="pb-2 text-2xl font-semibold">{t('sections.automod')}</h3>
      <p className="max-w-lg pb-6 text-sm text-secondary">{t('automod.explanation')}</p>
      {rules.isPending ? (
        <p className="text-sm text-muted">{t('status.loading')}</p>
      ) : rules.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {rules.error.message}
        </p>
      ) : (
        <RuleList server={server} rules={rules.data} onEdit={setEditing} />
      )}
    </div>
  );
}
