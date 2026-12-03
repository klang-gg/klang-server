/**
 * The developer portal, inside the web (Klang 0.0.25; docs/07, point 1; docs/08, "El portal de
 * desarrolladores"): `/developers`, your applications and creating one, and
 * `/developers/:applicationId`, an application with its three tabs in the header —General, Bot
 * and Install—. Only for the accounts of the closed beta (N3); the API decides again.
 *
 * In the app's panel, like Friends or Discover: the frame keeps its rail and its list. One violet
 * per screen (docs/08): "New application" on the list, the token's "Copy" while it's shown, and
 * "Save changes" in the bar of what's unsaved.
 */
import {
  APPLICATION_DESCRIPTION_MAX_LENGTH,
  APPLICATION_NAME_MAX_LENGTH,
  INTERACTIONS_ENDPOINT_URL_MAX_LENGTH,
  MAX_APPLICATIONS_PER_DEVELOPER,
  PRIVILEGED_INTENTS_FREE_GUILDS,
  applicationNameProblem,
  installLink,
  reviewedIntentsOfFlags,
  type Application,
  type DeveloperStatus,
} from '@klang/shared';
import {
  Avatar,
  Badge,
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Skeleton,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TextAreaField,
  TextField,
  cn,
} from '@klang/ui';
import { ArrowLeft, Check } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  Bot,
  ChevronRight,
  Code,
  Copy,
  ImageUp,
  KeyRound,
  Plus,
  TriangleAlert,
  Trash2,
} from 'lucide-react';
import { useEffect, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import {
  BOT_DOCS_URL,
  DEVELOPER_TERMS_PATH,
  developersView,
  forgetToken,
  interactionsUrlFailure,
  revealToken,
  useApplication,
  useApplicationIcon,
  useApplications,
  useCreateApplication,
  useDeleteApplication,
  useDeveloperStatus,
  useResetToken,
  useRevealedToken,
  useSetInteractionsEndpoint,
  useUpdateApplication,
} from '../lib/applications.js';
import { BOT_PERMISSION_GROUPS } from '../lib/bots.js';
import { useBotsOn } from '../lib/instance.js';
import { toClipboard } from '../lib/menu-actions.js';
import { useCurrentUser } from '../lib/session.js';

import { VerificationTab } from './application-verification.js';
import { BetaRequest } from './beta-request.js';
import { BotPermissionTicks } from './bot-permissions.js';
import { BotTag } from './bot-tag.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CredentialChangeDialog, useCredentialConfirmation } from './credential-change-dialog.js';
import { ImageCropper } from './image-cropper.js';
import { OutsideLink } from './outside-link.js';
import { EmptyState, Pane } from './pane.js';
import { useTwoFactor } from './security-settings.js';

/** What the API says, already in the reader's language, or `fallback`. */
function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.message : fallback;
}

/** "Copy" that answers where it's looked at: it turns into "Copied" (docs/08, notices). */
function CopyButton({
  text,
  label,
  variant = 'secondary',
  className,
}: {
  readonly text: string;
  readonly label: string;
  readonly variant?: 'primary' | 'secondary';
  readonly className?: string;
}) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant={variant}
      size="sm"
      className={className}
      onClick={() => {
        void toClipboard(text).then((done) => {
          if (!done) return;
          setCopied(true);
          setTimeout(() => {
            setCopied(false);
          }, 2000);
        });
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied ? t('actions.copied') : label}
    </Button>
  );
}

/** The name's problem in words, or null (the same rule as the API: `applicationNameProblem`). */
function useNameError() {
  const { t } = useTranslation('developers');
  return (name: string): string | null => {
    const problem = applicationNameProblem(name);
    return problem === null ? null : t(`name.errors.${problem}`);
  };
}

/** A block of a tab: its title (18 px) and the line that says what it's for. */
function Block({
  title,
  description,
  children,
  id,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly id?: string;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-lg font-semibold">
          {title}
        </h2>
        {description === undefined ? null : (
          <p className="max-w-xl text-sm text-secondary text-pretty">{description}</p>
        )}
      </div>
      {children}
    </section>
  );
}

// --- The gate: the closed beta ---

/**
 * What everything in the portal waits for: whether this account is in the beta. Outside it, a
 * screen that says so, how to ask to join (U15) and where to read about bots, instead of a list
 * that would fail.
 */
function useBetaGate(): { readonly status: DeveloperStatus | undefined; readonly gate: ReactNode } {
  const { t } = useTranslation('developers');
  const { data: me } = useCurrentUser();
  const botsOn = useBotsOn();
  const status = useDeveloperStatus(me != null && !me.isAnonymous && botsOn);
  const view = developersView(botsOn, me?.isAnonymous === true, status);
  // Bots off here (0.0.31; nothing in the app leads here then, but an address can): one
  // sentence, as in Settings › Developers.
  if (view === 'off') {
    return {
      status: undefined,
      gate: (
        <Pane title={t('title')} icon={Code}>
          <div data-developers-closed="" data-bots-off="">
            <EmptyState title={t('unavailable')} icon={Bot} />
          </div>
        </Pane>
      ),
    };
  }
  if (view === 'closed') {
    return {
      status: status.data,
      gate: (
        <Pane title={t('title')} icon={Code}>
          <div data-developers-closed="">
            <EmptyState title={t('beta.closedTitle')} icon={Bot}>
              <p className="max-w-md text-base text-secondary text-pretty">
                {t('beta.closedText')}
              </p>
              {/* Asking to join (U15), or where the request stands. */}
              <BetaRequest status={status.data} />
              <p className="text-sm">
                <OutsideLink href={BOT_DOCS_URL}>{t('beta.readDocs')}</OutsideLink>
              </p>
            </EmptyState>
          </div>
        </Pane>
      ),
    };
  }
  if (status.error) {
    return {
      status: undefined,
      gate: (
        <Pane title={t('title')} icon={Code}>
          <p role="alert" className="text-sm text-danger-text">
            {messageOf(status.error, t('failed'))}
          </p>
        </Pane>
      ),
    };
  }
  if (!status.data) {
    return {
      status: undefined,
      gate: (
        <Pane title={t('title')} icon={Code}>
          <div aria-hidden="true" className="flex flex-col gap-3">
            <Skeleton className="h-4 w-80 max-w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        </Pane>
      ),
    };
  }
  return { status: status.data, gate: null };
}

// --- Creating ---

function CreateApplicationDialog({
  open,
  onOpenChange,
  termsAccepted,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Already accepted: no box to tick. */
  readonly termsAccepted: boolean;
}) {
  const { t } = useTranslation(['developers', 'common']);
  const nameError = useNameError();
  const create = useCreateApplication();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [touched, setTouched] = useState(false);
  const error = touched && name.trim() !== '' ? nameError(name) : null;
  const ready = nameError(name) === null && (termsAccepted || accepted);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (!ready || create.isPending) return;
    create.mutate(
      { name, acceptTerms: !termsAccepted && accepted },
      {
        onSuccess: (created) => {
          // The token, once: the Bot tab shows it as soon as it opens.
          revealToken(created.application.id, created.token);
          onOpenChange(false);
          void navigate({
            to: '/developers/$applicationId',
            params: { applicationId: created.application.id },
            search: { tab: 'bot' },
          });
        },
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(value: boolean) => {
        if (!value) {
          setName('');
          setTouched(false);
          setAccepted(false);
          create.reset();
        }
        onOpenChange(value);
      }}
    >
      <DialogContent
        title={t('create.title')}
        size="sm"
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
            <Button type="submit" form="create-application" disabled={!ready || create.isPending}>
              {create.isPending ? t('create.creating') : t('create.action')}
            </Button>
          </>
        }
      >
        <form id="create-application" onSubmit={submit} className="flex flex-col gap-5">
          <p className="text-base text-secondary text-pretty">{t('create.text')}</p>
          <TextField
            label={t('name.label')}
            value={name}
            autoFocus
            maxLength={APPLICATION_NAME_MAX_LENGTH}
            error={error ?? undefined}
            hint={t('name.hint')}
            onChange={(event) => {
              setName(event.target.value);
            }}
            onBlur={() => {
              setTouched(true);
            }}
          />
          {termsAccepted ? null : (
            <label className="flex cursor-pointer items-start gap-3 rounded-card bg-surface-ground p-3 ring-1 ring-inset ring-line">
              <input
                type="checkbox"
                checked={accepted}
                onChange={(event) => {
                  setAccepted(event.target.checked);
                }}
                className="mt-0.5 size-4 shrink-0 cursor-pointer accent-accent"
              />
              <span className="text-sm text-secondary text-pretty">
                <SafeTrans
                  t={t}
                  i18nKey="create.terms"
                  components={{
                    terms: <OutsideLink href={DEVELOPER_TERMS_PATH}>{null}</OutsideLink>,
                  }}
                />
              </span>
            </label>
          )}
          {create.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {messageOf(create.error, t('failed'))}
            </p>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- The list: /developers ---

function ApplicationRow({ application }: { readonly application: Application }) {
  const { t } = useTranslation('developers');
  return (
    <li>
      <Link
        to="/developers/$applicationId"
        params={{ applicationId: application.id }}
        data-application={application.id}
        data-animates-images
        className="flex items-center gap-3 rounded-ui px-3 py-2.5 outline-none transition-colors duration-150 ease-out hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent-hover"
      >
        <Avatar name={application.name} src={application.iconUrl} shape="square" size="lg" />
        <span className="min-w-0 flex-1 leading-tight">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-base font-medium">{application.name}</span>
            {application.suspension ? <Badge variant="outline">{t('list.suspended')}</Badge> : null}
          </span>
          <span className="block truncate text-sm text-muted" data-tabular>
            {application.guildCount === 0
              ? t('list.noServers')
              : t('list.servers', { count: application.guildCount })}
          </span>
        </span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
      </Link>
    </li>
  );
}

export function DevelopersHome() {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  const { status, gate } = useBetaGate();
  const list = useApplications(status?.developer === true);
  const [creating, setCreating] = useState(false);
  // Back on the list, a token that was shown and not dismissed is forgotten: it was once.
  // (An effect and not an unmount: React's strict mode runs cleanups on mount.)
  useEffect(() => {
    forgetToken();
  }, []);
  if (gate !== null || !status) return gate;

  const applications = list.data ?? [];
  const full = applications.length >= MAX_APPLICATIONS_PER_DEVELOPER;
  const newApplication = (
    <Button
      size="sm"
      disabled={full}
      onClick={() => {
        setCreating(true);
      }}
    >
      <Plus aria-hidden="true" />
      {t('list.new')}
    </Button>
  );

  return (
    <Pane title={t('title')} icon={Code} actions={newApplication}>
      <div className="flex flex-col gap-6">
        <p className="max-w-xl text-base text-secondary text-pretty">
          {t('list.intro')} <OutsideLink href={BOT_DOCS_URL}>{t('list.docs')}</OutsideLink>
        </p>
        {status.botsEnabled ? null : (
          <p className="flex items-start gap-2 rounded-card bg-surface-raised p-3 text-sm text-secondary ring-1 ring-inset ring-warning/40">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
            {t('beta.off')}
          </p>
        )}

        <section aria-labelledby="applications-title" className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-4 px-3">
            <h2 id="applications-title" className="text-sm font-medium text-secondary">
              {t('list.title')}
            </h2>
            <p
              data-application-count=""
              data-tabular
              className={cn('text-sm', full ? 'font-medium text-primary' : 'text-muted')}
            >
              {t('list.counter', {
                used: f.number(applications.length),
                max: f.number(MAX_APPLICATIONS_PER_DEVELOPER),
              })}
            </p>
          </div>
          {list.isPending ? (
            <div aria-hidden="true" className="flex flex-col gap-0.5">
              {[0, 1].map((i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                  <Skeleton className="size-10 rounded-card" />
                  <Skeleton className="h-3.5 w-40" />
                </div>
              ))}
            </div>
          ) : list.error ? (
            <p role="alert" className="px-3 text-sm text-danger-text">
              {messageOf(list.error, t('failed'))}
            </p>
          ) : applications.length === 0 ? (
            <EmptyState title={t('list.emptyTitle')} icon={Bot}>
              <p className="max-w-sm text-base text-secondary text-pretty">{t('list.emptyText')}</p>
            </EmptyState>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {applications.map((application) => (
                <ApplicationRow key={application.id} application={application} />
              ))}
            </ul>
          )}
          {full ? <p className="px-3 text-sm text-muted">{t('list.full')}</p> : null}
        </section>
      </div>

      <CreateApplicationDialog
        open={creating}
        onOpenChange={setCreating}
        termsAccepted={status.termsAccepted}
      />
    </Pane>
  );
}

// --- An application: /developers/:applicationId ---

export type ApplicationTab = 'general' | 'bot' | 'install' | 'verification';

/** What hasn't been saved can't be overlooked: the bar of the role editor (docs/08). */
function UnsavedBar({
  pending,
  onUndo,
  onSave,
}: {
  readonly pending: boolean;
  readonly onUndo: () => void;
  readonly onSave: () => void;
}) {
  const { t } = useTranslation(['developers', 'common']);
  return (
    <div className="sticky bottom-0 -mx-2 mt-2 flex animate-[rise-in_220ms_var(--ease-out)] items-center gap-3 rounded-card bg-surface-raised p-3 shadow-overlay">
      <p className="min-w-0 flex-1 text-sm text-secondary">{t('unsaved')}</p>
      <Button variant="ghost" size="sm" onClick={onUndo}>
        {t('common:actions.undo')}
      </Button>
      <Button size="sm" disabled={pending} onClick={onSave}>
        {pending ? t('common:actions.saving') : t('common:actions.saveChanges')}
      </Button>
    </div>
  );
}

function GeneralTab({ application }: { readonly application: Application }) {
  const { t } = useTranslation(['developers', 'common']);
  const nameError = useNameError();
  const update = useUpdateApplication(application.id);
  const icon = useApplicationIcon(application.id);
  const remove = useDeleteApplication(application.id);
  const navigate = useNavigate();
  const [name, setName] = useState(application.name);
  const [description, setDescription] = useState(application.description);
  const [toCrop, setToCrop] = useState<File | null>(null);
  const [deleting, setDeleting] = useState(false);
  const error = nameError(name);
  const dirty = name.trim() !== application.name || description.trim() !== application.description;

  const save = (): void => {
    if (error !== null) return;
    update.mutate({
      ...(name.trim() === application.name ? {} : { name: name.trim() }),
      ...(description.trim() === application.description
        ? {}
        : { description: description.trim() }),
    });
  };

  if (toCrop) {
    return (
      <ImageCropper
        key={`${toCrop.name}-${String(toCrop.lastModified)}`}
        file={toCrop}
        onCancel={() => {
          setToCrop(null);
        }}
        onDone={(cropped) => {
          setToCrop(null);
          icon.mutate(cropped);
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <div className="flex items-center gap-5">
        <Avatar
          name={application.name}
          src={application.iconUrl}
          shape="square"
          size="xl"
          animate="always"
        />
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" disabled={icon.isPending} asChild>
              <label className="cursor-pointer">
                <ImageUp aria-hidden="true" />
                {icon.isPending ? t('general.icon.uploading') : t('general.icon.change')}
                <input
                  type="file"
                  name="application-icon"
                  accept="image/png,image/jpeg,image/webp"
                  className="sr-only"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) setToCrop(file);
                    event.target.value = '';
                  }}
                />
              </label>
            </Button>
            {application.iconUrl === null ? null : (
              <Button
                variant="ghost"
                size="sm"
                disabled={update.isPending}
                onClick={() => {
                  update.mutate({ icon: null });
                }}
              >
                {t('general.icon.remove')}
              </Button>
            )}
          </div>
          <p className="text-sm text-muted">{t('general.icon.hint')}</p>
          {icon.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {messageOf(icon.error, t('general.icon.failed'))}
            </p>
          ) : null}
        </div>
      </div>

      <TextField
        label={t('name.label')}
        value={name}
        maxLength={APPLICATION_NAME_MAX_LENGTH}
        error={error ?? undefined}
        onChange={(event) => {
          setName(event.target.value);
        }}
      />
      <TextAreaField
        label={t('general.description.label')}
        value={description}
        maxLength={APPLICATION_DESCRIPTION_MAX_LENGTH}
        hint={t('general.description.hint')}
        onChange={(event) => {
          setDescription(event.target.value);
        }}
      />

      <div className="flex flex-col gap-1.5">
        <p id="application-id-label" className="text-sm font-medium text-secondary">
          {t('general.id.label')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code
            aria-labelledby="application-id-label"
            data-application-id=""
            className="flex h-9 min-w-0 items-center rounded-ui bg-surface-ground px-3 font-mono text-sm text-primary ring-1 ring-inset ring-line"
          >
            <span className="truncate">{application.compatId}</span>
          </code>
          <CopyButton text={application.compatId} label={t('common:actions.copy')} />
        </div>
        <p className="text-sm text-muted">{t('general.id.hint')}</p>
      </div>

      <InteractionsEndpoint application={application} />

      {update.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {messageOf(update.error, t('failed'))}
        </p>
      ) : null}

      <div className="flex flex-col gap-3 border-t border-line pt-6">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold">{t('general.delete.title')}</h2>
          <p className="max-w-xl text-sm text-secondary text-pretty">{t('general.delete.text')}</p>
        </div>
        <Button
          variant="ghost"
          className="self-start text-danger-text hover:bg-danger hover:text-on-danger"
          onClick={() => {
            setDeleting(true);
          }}
        >
          <Trash2 aria-hidden="true" />
          {t('general.delete.action')}
        </Button>
      </div>

      {dirty ? (
        <UnsavedBar
          pending={update.isPending}
          onUndo={() => {
            setName(application.name);
            setDescription(application.description);
          }}
          onSave={save}
        />
      ) : null}

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('general.delete.confirmTitle', { name: application.name })}
        action={t('general.delete.action')}
        typeToConfirm={application.name}
        pending={remove.isPending}
        error={remove.error ? messageOf(remove.error, t('failed')) : null}
        onConfirm={() => {
          remove.mutate(application.name, {
            onSuccess: () => {
              setDeleting(false);
              void navigate({ to: '/developers' });
            },
          });
        }}
      >
        <p>{t('general.delete.confirmText')}</p>
      </ConfirmDialog>
    </div>
  );
}

/**
 * The public key and the interactions URL (0.0.26, U5; docs/08, the portal): the key in mono in a
 * well with "Copy", like the app's ID; the URL with its own "Save URL", apart from the bar of what's
 * unsaved, because saving it checks it (a few seconds) and can fail on its own. What failed is
 * said under the field, by the part of the check.
 */
function InteractionsEndpoint({ application }: { readonly application: Application }) {
  const { t } = useTranslation(['developers', 'common']);
  const saved = application.interactionsEndpointUrl;
  const save = useSetInteractionsEndpoint(application.id);
  const [url, setUrl] = useState(saved ?? '');
  const [done, setDone] = useState<'saved' | 'removed' | null>(null);
  const failure = interactionsUrlFailure(save.error);
  const changed = url.trim() !== (saved ?? '');
  const error =
    failure === null
      ? save.error
        ? messageOf(save.error, t('failed'))
        : undefined
      : t(`general.endpoint.errors.${failure.check}`, { status: failure.status ?? '—' });

  const submit = (next: string | null): void => {
    setDone(null);
    save.mutate(next, {
      onSuccess: (updated) => {
        // As the API stored it (a URL can come back normalised: `https://a.dev` → `https://a.dev/`).
        setUrl(updated.interactionsEndpointUrl ?? '');
        setDone(next === null ? 'removed' : 'saved');
      },
    });
  };

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <p id="public-key-label" className="text-sm font-medium text-secondary">
          {t('general.publicKey.label')}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code
            aria-labelledby="public-key-label"
            data-public-key=""
            className="flex h-9 min-w-0 max-w-full items-center rounded-ui bg-surface-ground px-3 font-mono text-sm text-primary ring-1 ring-inset ring-line"
          >
            <span className="truncate">{application.verifyKey}</span>
          </code>
          <CopyButton text={application.verifyKey} label={t('common:actions.copy')} />
        </div>
        <p className="text-sm text-muted">{t('general.publicKey.hint')}</p>
      </div>

      <form
        className="flex flex-col gap-3"
        data-interactions-endpoint=""
        onSubmit={(event) => {
          event.preventDefault();
          if (!changed || save.isPending) return;
          submit(url.trim() === '' ? null : url.trim());
        }}
      >
        <TextField
          label={t('general.endpoint.label')}
          type="url"
          inputMode="url"
          spellCheck={false}
          autoComplete="off"
          placeholder="https://"
          value={url}
          maxLength={INTERACTIONS_ENDPOINT_URL_MAX_LENGTH}
          error={error}
          hint={t('general.endpoint.hint')}
          onChange={(event) => {
            setUrl(event.target.value);
            setDone(null);
            save.reset();
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="secondary" size="sm" disabled={!changed || save.isPending}>
            {save.isPending ? t('general.endpoint.checking') : t('general.endpoint.save')}
          </Button>
          {saved === null || save.isPending ? null : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setUrl('');
                submit(null);
              }}
            >
              {t('general.endpoint.remove')}
            </Button>
          )}
          {done === null ? null : (
            <p role="status" className="flex items-center gap-1.5 text-sm text-secondary">
              <Check aria-hidden="true" className="size-4 text-success" />
              {done === 'saved' ? t('general.endpoint.saved') : t('general.endpoint.removed')}
            </p>
          )}
        </div>
      </form>
    </>
  );
}

/** The token: once, right after creating or resetting it; afterwards, only its dates. */
function TokenBlock({ application }: { readonly application: Application }) {
  const { t } = useTranslation(['developers', 'common']);
  const f = useFormatter();
  const revealed = useRevealedToken((state) =>
    state.revealed?.applicationId === application.id ? state.revealed.token : null,
  );
  const twoFactor = useTwoFactor();
  const confirm = useCredentialConfirmation(twoFactor.data === true);
  const reset = useResetToken(application.id);
  const [resetting, setResetting] = useState(false);
  const [now] = useState(() => Date.now());

  return (
    <Block id="token-title" title={t('bot.token.title')} description={t('bot.token.text')}>
      {revealed === null ? (
        <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-4 shadow-raised">
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-card bg-surface-hover text-muted">
              <KeyRound aria-hidden="true" className="size-5" />
            </span>
            <div className="min-w-0 flex-1 text-sm leading-snug">
              {application.token ? (
                <>
                  <p className="text-base font-medium text-primary">
                    {t('bot.token.createdOn', {
                      date: f.date(application.token.createdAt, {
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric',
                      }),
                    })}
                  </p>
                  <p className="text-muted" data-token-used="">
                    {application.token.lastUsedAt === null
                      ? t('bot.token.neverUsed')
                      : t('bot.token.lastUsed', {
                          when: f.timeAgo(application.token.lastUsedAt, now),
                        })}
                  </p>
                </>
              ) : (
                <p className="text-base text-secondary">{t('bot.token.none')}</p>
              )}
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="self-start"
            onClick={() => {
              setResetting(true);
            }}
          >
            {t('bot.token.reset')}
          </Button>
        </div>
      ) : (
        <div
          data-token-revealed=""
          className="flex flex-col gap-3 rounded-card bg-surface-raised p-4 shadow-raised ring-1 ring-inset ring-warning/40"
        >
          <p className="flex items-start gap-2 text-sm font-medium text-primary">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
            {t('bot.token.onceWarning')}
          </p>
          <code
            data-token=""
            aria-label={t('bot.token.title')}
            className="block select-all break-all rounded-ui bg-surface-ground px-3 py-2.5 font-mono text-sm text-primary ring-1 ring-inset ring-line"
          >
            {revealed}
          </code>
          <div className="flex flex-wrap gap-2">
            <CopyButton text={revealed} label={t('bot.token.copy')} variant="primary" />
            <Button variant="ghost" size="sm" onClick={forgetToken}>
              {t('bot.token.saved')}
            </Button>
          </div>
        </div>
      )}

      <CredentialChangeDialog
        open={resetting}
        onOpenChange={(open) => {
          setResetting(open);
          if (!open) confirm.reset();
        }}
        title={t('bot.token.resetTitle')}
        description={t('bot.token.resetText')}
        action={t('bot.token.reset')}
        submitting={reset.isPending}
        errors={confirm.errors}
        needsCode={confirm.needsCode}
        password={confirm.password}
        onPassword={confirm.onPassword}
        code={confirm.code}
        onCode={confirm.onCode}
        ready={confirm.ready}
        onSubmit={() => {
          reset.mutate(confirm.credentials(), {
            onSuccess: (created) => {
              revealToken(application.id, created.token);
              setResetting(false);
              confirm.reset();
            },
            onError: confirm.fail,
          });
        }}
      />
    </Block>
  );
}

function BotTab({
  application,
  onVerification,
}: {
  readonly application: Application;
  /** Goes to the Verification tab, where the review of an intent is asked (Klang 0.0.30). */
  readonly onVerification: () => void;
}) {
  const { t } = useTranslation(['developers', 'common']);
  const f = useFormatter();
  const update = useUpdateApplication(application.id);
  const [username, setUsername] = useState(application.bot.username);
  const changed = username.trim() !== application.bot.username;

  const toggle = (intent: 'guildMembers' | 'messageContent', on: boolean): void => {
    update.mutate({ intents: { [intent]: on } });
  };
  // Past 100 servers only the reviewed intents work (Klang 0.0.30): the others ask for review.
  const reviewed = reviewedIntentsOfFlags(application.flags);
  const pastFree = application.guildCount > PRIVILEGED_INTENTS_FREE_GUILDS;
  const review = (intent: 'guildMembers' | 'messageContent') =>
    reviewed[intent]
      ? ('reviewed' as const)
      : pastFree && !application.intents[intent]
        ? ('needed' as const)
        : null;

  return (
    <div className="flex flex-col gap-10">
      <Block id="bot-title" title={t('bot.profile.title')} description={t('bot.profile.text')}>
        <div
          data-animates-images
          className="flex items-center gap-3 rounded-card bg-surface-raised p-3 shadow-raised"
        >
          <Avatar
            name={application.bot.displayName}
            src={application.bot.avatarUrl}
            accentColor={application.bot.accentColor}
            size="lg"
          />
          <span className="min-w-0 leading-tight">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-base font-semibold">
                {application.bot.displayName}
              </span>
              <BotTag verified={application.verified} />
            </span>
            <span className="block truncate text-sm text-muted">{application.bot.username}</span>
          </span>
        </div>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed) update.mutate({ username: username.trim() });
          }}
        >
          <div className="min-w-52 flex-1">
            <TextField
              label={t('bot.username.label')}
              value={username}
              maxLength={32}
              autoComplete="off"
              hint={t('bot.username.hint')}
              onChange={(event) => {
                setUsername(event.target.value);
              }}
            />
          </div>
          {changed ? (
            <Button type="submit" variant="secondary" disabled={update.isPending}>
              {t('bot.username.save')}
            </Button>
          ) : null}
        </form>
      </Block>

      <TokenBlock application={application} />

      <Block
        id="intents-title"
        title={t('bot.intents.title')}
        description={t('bot.intents.text', {
          servers: f.number(PRIVILEGED_INTENTS_FREE_GUILDS),
        })}
      >
        <div className="flex flex-col rounded-card bg-surface-raised px-4 shadow-raised">
          <IntentRow
            title={t('bot.intents.members.title')}
            text={t('bot.intents.members.text')}
            checked={application.intents.guildMembers}
            disabled={update.isPending}
            review={review('guildMembers')}
            onReview={onVerification}
            onChange={(on) => {
              toggle('guildMembers', on);
            }}
          />
          <IntentRow
            title={t('bot.intents.content.title')}
            text={t('bot.intents.content.text')}
            checked={application.intents.messageContent}
            disabled={update.isPending}
            review={review('messageContent')}
            onReview={onVerification}
            onChange={(on) => {
              toggle('messageContent', on);
            }}
          />
          <IntentRow
            title={t('bot.intents.presences.title')}
            text={t('bot.intents.presences.text')}
            later={t('bot.intents.later')}
            checked={false}
            disabled
            onChange={() => undefined}
          />
        </div>
      </Block>

      {update.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {messageOf(update.error, t('failed'))}
        </p>
      ) : null}
    </div>
  );
}

function IntentRow({
  title,
  text,
  later,
  checked,
  disabled,
  review = null,
  onReview,
  onChange,
}: {
  readonly title: string;
  readonly text: string;
  /** "Later": not offered yet. */
  readonly later?: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  /**
   * Klang 0.0.30: `reviewed` by the Klang team (it works past 100 servers), or `needed`: the
   * bot is past 100 servers and it can't be turned on without the review.
   */
  readonly review?: 'reviewed' | 'needed' | null;
  readonly onReview?: () => void;
  readonly onChange: (on: boolean) => void;
}) {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  return (
    <div
      data-intent-review-state={review ?? undefined}
      className={cn(
        'flex flex-col gap-2.5 border-b border-line py-3.5 last:border-b-0',
        later !== undefined && 'opacity-60',
      )}
    >
      <label className="flex items-center gap-4">
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2 text-base font-medium">
            {title}
            {later === undefined ? null : <Badge variant="outline">{later}</Badge>}
            {review === 'reviewed' ? (
              <Badge variant="outline">{t('bot.intents.reviewed')}</Badge>
            ) : review === 'needed' ? (
              <Badge variant="outline">{t('bot.intents.reviewNeeded')}</Badge>
            ) : null}
          </span>
          <span className="block text-sm text-muted text-pretty">{text}</span>
        </span>
        <Switch
          checked={checked}
          disabled={disabled || review === 'needed'}
          label={title}
          onCheckedChange={onChange}
        />
      </label>
      {review === 'needed' ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="min-w-0 flex-1 basis-60 text-sm text-secondary text-pretty">
            {t('bot.intents.reviewNeededText', {
              servers: f.number(PRIVILEGED_INTENTS_FREE_GUILDS),
            })}
          </span>
          <Button variant="secondary" size="sm" onClick={onReview}>
            {t('bot.intents.askReview')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function InstallTab({ application }: { readonly application: Application }) {
  const { t } = useTranslation(['developers', 'common']);
  const f = useFormatter();
  // What a bot usually needs to answer in a channel: see it and write in it.
  const [permissions, setPermissions] = useState<bigint>(1024n | 2048n);
  const link = installLink(window.location.origin, application, permissions);

  return (
    <div className="flex flex-col gap-10">
      <Block
        id="install-link-title"
        title={t('install.link.title')}
        description={t('install.link.text')}
      >
        <div className="flex flex-col gap-2">
          <code
            data-install-link=""
            className="block select-all break-all rounded-ui bg-surface-ground px-3 py-2.5 font-mono text-sm text-primary ring-1 ring-inset ring-line"
          >
            {link}
          </code>
          <div className="flex flex-wrap items-center gap-3">
            <CopyButton text={link} label={t('install.link.copy')} />
            <span className="text-sm text-muted" data-tabular>
              {t('install.link.where', {
                count: application.guildCount,
                used: f.number(application.guildCount),
                max: f.number(application.guildLimit),
              })}
            </span>
          </div>
        </div>
      </Block>

      <Block
        id="install-permissions-title"
        title={t('install.permissions.title')}
        description={t('install.permissions.text')}
      >
        <BotPermissionTicks
          groups={BOT_PERMISSION_GROUPS}
          value={permissions}
          onChange={setPermissions}
          columns
        />
      </Block>
    </div>
  );
}

export function ApplicationPage({
  applicationId,
  tab,
  onTab,
}: {
  readonly applicationId: string;
  readonly tab: ApplicationTab;
  readonly onTab: (tab: ApplicationTab) => void;
}) {
  const { t } = useTranslation(['developers', 'common']);
  const { status, gate } = useBetaGate();
  const application = useApplication(applicationId, status?.developer === true);
  const navigate = useNavigate();
  if (gate !== null || !status) return gate;

  const data = application.data;
  const header = (
    // On a phone, the tabs go on their own row under the name: beside it, neither fits.
    <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2.5 sm:h-14 sm:flex-nowrap sm:px-5 sm:py-0">
      <IconButton
        label={t('page.back')}
        size="sm"
        tooltip="bottom"
        onClick={() => {
          void navigate({ to: '/developers' });
        }}
      >
        <ArrowLeft aria-hidden="true" />
      </IconButton>
      {data ? (
        <>
          <Avatar name={data.name} src={data.iconUrl} shape="square" size="sm" />
          <h1 className="min-w-0 truncate max-sm:flex-1 text-lg font-semibold tracking-tight">
            {data.name}
          </h1>
          <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-line max-sm:hidden" />
          <TabsList
            aria-label={t('page.sections')}
            className="min-w-0 overflow-x-auto [scrollbar-width:none] max-sm:order-last max-sm:w-full"
          >
            <TabsTrigger value="general">{t('page.general')}</TabsTrigger>
            <TabsTrigger value="bot">{t('page.bot')}</TabsTrigger>
            <TabsTrigger value="install">{t('page.install')}</TabsTrigger>
            <TabsTrigger value="verification">{t('page.verification')}</TabsTrigger>
          </TabsList>
        </>
      ) : (
        <Skeleton className="h-4 w-40" />
      )}
    </header>
  );

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        onTab(value as ApplicationTab);
      }}
      className="flex min-w-0 flex-1 flex-col"
    >
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="w-full max-w-3xl px-5 py-6 sm:px-8">
          {application.error ? (
            <EmptyState title={t('page.notFound')} icon={Bot}>
              <Button variant="secondary" asChild>
                <Link to="/developers">{t('page.backToList')}</Link>
              </Button>
            </EmptyState>
          ) : !data ? (
            <div aria-hidden="true" className="flex flex-col gap-4">
              <Skeleton className="size-20 rounded-card" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-24 w-full" />
            </div>
          ) : (
            <>
              {data.suspension ? (
                <p
                  data-application-suspended=""
                  className="mb-6 flex items-start gap-2 rounded-card bg-surface-raised p-3 text-sm text-secondary ring-1 ring-inset ring-warning/40"
                >
                  <TriangleAlert
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-warning"
                  />
                  {t('page.suspended')}
                </p>
              ) : null}
              {/* Each tab starts from what's saved: switching applications remounts it. */}
              <TabsContent value="general" key={`general-${data.id}`}>
                <GeneralTab key={`${data.name}\u0000${data.description}`} application={data} />
              </TabsContent>
              <TabsContent value="bot" key={`bot-${data.id}`}>
                <BotTab
                  key={data.bot.username}
                  application={data}
                  onVerification={() => {
                    onTab('verification');
                  }}
                />
              </TabsContent>
              <TabsContent value="install" key={`install-${data.id}`}>
                <InstallTab application={data} />
              </TabsContent>
              <TabsContent value="verification" key={`verification-${data.id}`}>
                <VerificationTab
                  application={data}
                  onDescription={() => {
                    onTab('general');
                  }}
                />
              </TabsContent>
            </>
          )}
        </div>
      </div>
    </Tabs>
  );
}
