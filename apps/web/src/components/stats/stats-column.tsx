/**
 * The frame's column in a server's stats (docs/08, stats): the way back to the
 * server and the dashboards, the shared ones and yours, like the rows of the conversation
 * list (the selected one, lit). Each dashboard has its menu in the "⋯" and on right-click:
 * rename, duplicate, move it and delete it, only when allowed.
 */
import { selectUser, useGatewayStore } from '@klang/client/gateway-store';
import {
  MAX_SHARED_DASHBOARDS,
  MAX_PERSONAL_DASHBOARDS,
  DASHBOARD_TEMPLATES,
  DEFAULT_RANGE,
  canEditDashboard,
  templateWidgets,
  type Dashboard,
  type DashboardTemplate,
  type Server,
} from '@klang/shared';
import {
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  MenuAtPoint,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  Skeleton,
  showToast,
  cn,
} from '@klang/ui';
import { ArrowLeft, Plus } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  ArrowDown,
  ArrowUp,
  Copy,
  LayoutDashboard,
  MoreHorizontal,
  Pencil,
  Trash2,
  Users,
  UserRound,
} from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import {
  errorMessage,
  useDeleteDashboard,
  useCreateDashboard,
  useEditDashboard,
  useReorderDashboards,
  useDashboards,
} from '../../lib/stats.js';
import { ConfirmDialog } from '../confirm-dialog.js';

const ROW =
  'group/panel flex h-10 items-center gap-2.5 rounded-ui pl-2 pr-1 outline-none transition-[background-color,color] duration-150 ease-out ' +
  'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover';

type OpenDialog =
  | { readonly kind: 'create'; readonly shared: boolean }
  | { readonly kind: 'rename'; readonly panel: Dashboard }
  | { readonly kind: 'delete'; readonly panel: Dashboard };

/** Create a dashboard: name, whose it is and which template. */
function CreateDashboardDialog({
  server,
  isShared,
  canShare,
  onOpenChange,
}: {
  readonly server: Server;
  readonly isShared: boolean;
  readonly canShare: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('stats');
  const navigate = useNavigate();
  const create = useCreateDashboard(server.id);
  const [name, setName] = useState('');
  const [forEveryone, setForEveryone] = useState(isShared && canShare);
  const [template, setTemplate] = useState<DashboardTemplate>('overview');

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    const finalName = name.trim() || t(`templates.${template}.name`);
    create.mutate(
      {
        shared: forEveryone,
        name: finalName,
        widgets: templateWidgets(template),
        range: DEFAULT_RANGE,
        compare: true,
      },
      {
        onSuccess: (panel) => {
          onOpenChange(false);
          void navigate({
            to: '/servers/$guildId/stats',
            params: { guildId: server.id },
            search: { panel: panel.id },
          });
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        title={t('create.title')}
        size="lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('editor.cancel')}
            </Button>
            <Button type="submit" form="create-dashboard" disabled={create.isPending}>
              {t('create.button')}
            </Button>
          </>
        }
      >
        <form id="create-dashboard" onSubmit={submit} className="flex flex-col gap-5">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-secondary">{t('create.name')}</span>
            <Input
              autoFocus
              value={name}
              maxLength={40}
              placeholder={t(`templates.${template}.name`)}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>
          {canShare ? (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-sm font-medium text-secondary">
                {t('create.whoCanSee')}
              </legend>
              <div
                role="radiogroup"
                aria-label={t('create.whoCanSee')}
                className="grid gap-2 sm:grid-cols-2"
              >
                {[true, false].map((value) => (
                  <button
                    key={String(value)}
                    type="button"
                    role="radio"
                    aria-checked={forEveryone === value}
                    onClick={() => {
                      setForEveryone(value);
                    }}
                    className={cn(
                      'flex items-start gap-3 rounded-card p-3 text-left outline-none ring-1 ring-inset transition-colors duration-150',
                      'focus-visible:outline-2 focus-visible:outline-accent-hover',
                      forEveryone === value
                        ? 'bg-surface-selected ring-line-strong'
                        : 'ring-line hover:bg-surface-hover',
                    )}
                  >
                    {value ? (
                      <Users aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
                    ) : (
                      <UserRound aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
                    )}
                    <span className="flex flex-col gap-0.5">
                      <span className="text-sm font-medium">
                        {value ? t('create.shared') : t('create.personal')}
                      </span>
                      <span className="text-xs text-muted [text-wrap:pretty]">
                        {value ? t('create.sharedText') : t('create.personalText')}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </fieldset>
          ) : null}
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium text-secondary">
              {t('create.template')}
            </legend>
            <div role="radiogroup" className="grid gap-2 sm:grid-cols-3">
              {DASHBOARD_TEMPLATES.map((p) => (
                <button
                  key={p}
                  type="button"
                  role="radio"
                  aria-checked={template === p}
                  onClick={() => {
                    setTemplate(p);
                  }}
                  className={cn(
                    'flex flex-col gap-1 rounded-card p-3 text-left outline-none ring-1 ring-inset transition-colors duration-150',
                    'focus-visible:outline-2 focus-visible:outline-accent-hover',
                    template === p
                      ? 'bg-surface-selected ring-line-strong'
                      : 'ring-line hover:bg-surface-hover',
                  )}
                >
                  <span className="text-sm font-medium">{t(`templates.${p}.name`)}</span>
                  <span className="text-xs text-muted [text-wrap:pretty]">
                    {t(`templates.${p}.text`)}
                  </span>
                </button>
              ))}
            </div>
          </fieldset>
          {create.isError ? (
            <p role="alert" className="text-sm text-danger-text">
              {errorMessage(create.error, t('create.error'))}
            </p>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RenameDialog({
  server,
  panel,
  onOpenChange,
}: {
  readonly server: Server;
  readonly panel: Dashboard;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('stats');
  const edit = useEditDashboard(server.id);
  const [name, setName] = useState(panel.name);
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        title={t('rename.title')}
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('editor.cancel')}
            </Button>
            <Button
              type="submit"
              form="rename-dashboard"
              disabled={edit.isPending || name.trim() === ''}
            >
              {t('rename.button')}
            </Button>
          </>
        }
      >
        <form
          id="rename-dashboard"
          onSubmit={(event) => {
            event.preventDefault();
            edit.mutate(
              { id: panel.id, changes: { name: name.trim() } },
              {
                onSuccess: () => {
                  onOpenChange(false);
                },
              },
            );
          }}
        >
          <Input
            autoFocus
            aria-label={t('create.name')}
            value={name}
            maxLength={40}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          {edit.isError ? (
            <p role="alert" className="mt-2 text-sm text-danger-text">
              {errorMessage(edit.error, t('rename.error'))}
            </p>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function StatsColumn({
  server,
  selected,
}: {
  readonly server: Server;
  readonly selected: string | null;
}) {
  const { t } = useTranslation('stats');
  const dashboards = useDashboards(server.id);
  const me = useGatewayStore(selectUser);
  const create = useCreateDashboard(server.id);
  const remove = useDeleteDashboard(server.id);
  const reorder = useReorderDashboards(server.id);
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [menu, setMenu] = useState<{ panel: Dashboard; x: number; y: number } | null>(null);
  const permissions = BigInt(server.permissions);
  const data = dashboards.data;
  const shared = data?.shared ?? [];
  const mine = data?.mine ?? [];
  const current = selected ?? shared[0]?.id ?? mine[0]?.id ?? null;

  const duplicate = (panel: Dashboard): void => {
    create.mutate(
      {
        // The copy is yours: it's the way to take a shared one and change it to your liking.
        shared: false,
        name: t('menu.copyOf', { name: panel.name }).slice(0, 40),
        widgets: panel.widgets,
        range: panel.range,
        compare: panel.compare,
      },
      {
        onSuccess: (copy) => {
          showToast(t('menu.duplicated'));
          void navigate({
            to: '/servers/$guildId/stats',
            params: { guildId: server.id },
            search: { panel: copy.id },
          });
        },
        onError: (error) => {
          showToast(errorMessage(error, t('create.error')), { kind: 'error' });
        },
      },
    );
  };

  const move = (panel: Dashboard, step: -1 | 1): void => {
    const list = panel.ownerId === null ? shared : mine;
    const ids = list.map((p) => p.id);
    const i = ids.indexOf(panel.id);
    const j = i + step;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j] ?? panel.id, ids[i] ?? panel.id];
    reorder.mutate({ shared: panel.ownerId === null, ids });
  };

  const options = (panel: Dashboard) => {
    const editable = canEditDashboard(permissions, panel, me?.id ?? '');
    const list = panel.ownerId === null ? shared : mine;
    const index = list.findIndex((p) => p.id === panel.id);
    return (
      <>
        <MenuLabel>{panel.name}</MenuLabel>
        {editable ? (
          <MenuItem
            onSelect={() => {
              setDialog({ kind: 'rename', panel });
            }}
          >
            <Pencil aria-hidden="true" />
            {t('menu.rename')}
          </MenuItem>
        ) : null}
        <MenuItem
          disabled={mine.length >= MAX_PERSONAL_DASHBOARDS}
          onSelect={() => {
            duplicate(panel);
          }}
        >
          <Copy aria-hidden="true" />
          {t('menu.duplicate')}
        </MenuItem>
        {editable && index > 0 ? (
          <MenuItem
            onSelect={() => {
              move(panel, -1);
            }}
          >
            <ArrowUp aria-hidden="true" />
            {t('menu.upload')}
          </MenuItem>
        ) : null}
        {editable && index < list.length - 1 ? (
          <MenuItem
            onSelect={() => {
              move(panel, 1);
            }}
          >
            <ArrowDown aria-hidden="true" />
            {t('menu.moveDown')}
          </MenuItem>
        ) : null}
        {editable ? (
          <>
            <MenuSeparator />
            <MenuItem
              danger
              onSelect={() => {
                setDialog({ kind: 'delete', panel });
              }}
            >
              <Trash2 aria-hidden="true" />
              {t('menu.delete')}
            </MenuItem>
          </>
        ) : null}
      </>
    );
  };

  const row = (panel: Dashboard) => {
    const active = panel.id === current;
    return (
      <div
        key={panel.id}
        className="relative"
        data-menu-open={menu?.panel.id === panel.id ? '' : undefined}
      >
        <Link
          to="/servers/$guildId/stats"
          params={{ guildId: server.id }}
          search={{ panel: panel.id }}
          aria-current={active ? 'page' : undefined}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenu({ panel, x: event.clientX, y: event.clientY });
          }}
          className={cn(
            ROW,
            'pr-10',
            active
              ? 'bg-surface-selected text-primary'
              : 'text-secondary hover:bg-surface-raised hover:text-primary',
          )}
        >
          <LayoutDashboard aria-hidden="true" className="size-[18px] shrink-0" />
          <span className="min-w-0 flex-1 truncate text-base font-medium">{panel.name}</span>
        </Link>
        <IconButton
          label={t('menu.options', { name: panel.name })}
          size="xs"
          className="reveal absolute right-1.5 top-1.5 opacity-0 focus-visible:opacity-100 group-hover/panel:opacity-100 [div:hover>&]:opacity-100"
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            setMenu({ panel, x: box.left, y: box.bottom + 4 });
          }}
        >
          <MoreHorizontal aria-hidden="true" />
        </IconButton>
      </div>
    );
  };

  const section = (
    title: string,
    list: readonly Dashboard[],
    isShared: boolean,
    canCreate: boolean,
    cap: number,
  ) => (
    <section aria-label={title} className="flex flex-col gap-0.5">
      <div className="flex h-8 items-center justify-between pl-2 pr-1 pt-2">
        <p className="text-xs font-medium text-muted">{title}</p>
        {canCreate && list.length < cap ? (
          <IconButton
            label={isShared ? t('column.createShared') : t('column.createPersonal')}
            size="xs"
            animation={false}
            onClick={() => {
              setDialog({ kind: 'create', shared: isShared });
            }}
          >
            <Plus aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>
      {list.map(row)}
      {list.length === 0 && data ? (
        <p className="px-2 py-1 text-sm text-muted [text-wrap:pretty]">
          {isShared ? t('column.noShared') : t('column.noPersonal')}
        </p>
      ) : null}
    </section>
  );

  return (
    <div className="flex w-full shrink-0 flex-col md:w-sidebar">
      <header className="flex h-14 shrink-0 items-center gap-1 px-2">
        <Link
          to="/servers/$guildId"
          params={{ guildId: server.id }}
          className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-ui px-2 text-secondary outline-none transition-colors duration-150 hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          <ArrowLeft aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 truncate text-base font-medium">{server.name}</span>
        </Link>
      </header>
      <nav aria-label={t('column.title')} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <p className="px-2 pb-1 text-lg font-semibold tracking-tight text-primary">
          {t('column.title')}
        </p>
        {dashboards.isPending ? (
          <div className="flex flex-col gap-1 pt-4">
            {Array.from({ length: 3 }, (_, i) => (
              <Skeleton key={i} className="h-10" />
            ))}
          </div>
        ) : (
          <>
            {section(
              t('column.shared'),
              shared,
              true,
              data?.canManageShared ?? false,
              MAX_SHARED_DASHBOARDS,
            )}
            <div className="h-2" />
            {section(t('column.yours'), mine, false, true, MAX_PERSONAL_DASHBOARDS)}
          </>
        )}
      </nav>

      {menu ? (
        <MenuAtPoint
          x={menu.x}
          y={menu.y}
          label={t('menu.options', { name: menu.panel.name })}
          onClose={() => {
            setMenu(null);
          }}
        >
          {options(menu.panel)}
        </MenuAtPoint>
      ) : null}

      {dialog?.kind === 'create' ? (
        <CreateDashboardDialog
          server={server}
          isShared={dialog.shared}
          canShare={data?.canManageShared ?? false}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        />
      ) : null}
      {dialog?.kind === 'rename' ? (
        <RenameDialog
          server={server}
          panel={dialog.panel}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
        title={t('delete.title', {
          name: dialog?.kind === 'delete' ? dialog.panel.name : '',
        })}
        action={t('delete.button')}
        dangerous
        pending={remove.isPending}
        error={remove.isError ? errorMessage(remove.error, t('delete.error')) : null}
        onConfirm={() => {
          if (dialog?.kind !== 'delete') return;
          const id = dialog.panel.id;
          remove.mutate(id, {
            onSuccess: () => {
              setDialog(null);
              if (id === current)
                void navigate({
                  to: '/servers/$guildId/stats',
                  params: { guildId: server.id },
                  search: {},
                });
            },
          });
        }}
      >
        <p>
          {dialog?.kind === 'delete' && dialog.panel.ownerId === null
            ? t('delete.sharedText')
            : t('delete.text')}
        </p>
      </ConfirmDialog>
    </div>
  );
}
