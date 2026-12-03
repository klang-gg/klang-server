/**
 * Games (admins only): the catalogue the desktop detects, with its IGDB covers. At the top,
 * its figures and maintenance (the same as the weekly sweep, by hand); below, the list with
 * its search box and its filters. Each game has its page (game.tsx).
 *
 * The `q` and `filter` search parameters are part of the URL: they keep their names. The
 * task request body (`{ type }`) is the API's.
 */
import {
  type AdminGameDetail,
  type AdminGameRow,
  type CreateGame,
  type GameTasksState,
  type GameFilter,
  type GameOs,
  type GameTask,
  type GameTaskFailure,
} from '@klang/shared';
import { Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { ImageDown, ImagePlus, LoaderCircle, Plus, RefreshCw } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SearchBox,
  PageHeader,
  Loading,
  Stat,
  Tag,
  LoadError,
  LoadMore,
  Section,
  Empty,
} from '../components/common.js';
import {
  GameCoverImage,
  PLATFORMS,
  phaseName,
  taskName,
  platformName,
  byPlatform,
  gamesErrorText,
} from '../components/games.js';
import { translate } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { formatDuration, formatNumber, formatPercent, timeAgo } from '../lib/format.js';
import { routes, useGameStats, useGames, useGameTasks } from '../lib/queries.js';

export interface GamesSearch {
  readonly q?: string | undefined;
  readonly filter?: GameFilter | undefined;
}

/** The filters, `games:list.filters.<name>`. The values are the URL's `filter`: wire. */
const FILTERS = [
  { value: undefined, name: 'all' },
  { value: 'with-cover', name: 'withCover' },
  { value: 'without-cover', name: 'withoutCover' },
  { value: 'unreviewed', name: 'unchecked' },
  { value: 'discord', name: 'discord' },
  { value: 'staff', name: 'staff' },
  { value: 'hidden', name: 'hidden' },
] as const satisfies readonly { value: GameFilter | undefined; name: string }[];

export const FIELD_CLASS =
  'h-9 w-full rounded-ui bg-surface-ground px-3 text-sm text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover';
export const SELECT_CLASS =
  'h-9 rounded-ui bg-surface-ground px-2 text-sm text-primary outline-none ring-1 ring-inset ring-line focus:ring-2 focus:ring-accent-hover';

function percent(part: number, total: number): string {
  return formatPercent(total === 0 ? 0 : part / total);
}

// --- Maintenance ---

/** A group of figures of what a task did, with its heading. */
function FigureGroup({
  heading,
  figures,
}: {
  readonly heading: string;
  readonly figures: readonly (readonly [string, string])[];
}) {
  return (
    <div className="min-w-0">
      <h3 className="mb-1.5 text-xs font-medium text-secondary">{heading}</h3>
      <dl className="flex flex-wrap gap-x-6 gap-y-2">
        {figures.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-muted">{label}</dt>
            <dd data-tabular className="text-sm font-semibold text-primary">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function TaskResult({ task }: { readonly task: GameTask }) {
  const { t } = useTranslation('games');
  const { catalog: catalogue, covers: covers } = task;
  if (!catalogue && !covers) return null;
  return (
    <div className="mt-3 grid gap-4 rounded-ui bg-surface-ground p-3 lg:grid-cols-2">
      {catalogue ? (
        <FigureGroup
          heading={t('tasks.result.discordList')}
          figures={
            catalogue.status === 'unchanged'
              ? [[t('tasks.result.games'), t('tasks.result.unchanged')]]
              : [
                  [t('tasks.result.games'), formatNumber(catalogue.games)],
                  [t('tasks.result.added'), formatNumber(catalogue.added)],
                  [t('tasks.result.removed'), formatNumber(catalogue.removed)],
                ]
          }
        />
      ) : null}
      {covers ? (
        <FigureGroup
          heading={t('tasks.result.igdbCovers')}
          figures={[
            [t('tasks.result.checked'), formatNumber(covers.checked)],
            [t('tasks.result.found'), formatNumber(covers.found)],
            [t('tasks.result.renewed'), formatNumber(covers.renewed)],
            [t('tasks.result.notFound'), formatNumber(covers.notFound)],
            ...(covers.own > 0
              ? [[t('tasks.result.fromPeople'), formatNumber(covers.own)] as const]
              : []),
          ]}
        />
      ) : null}
    </div>
  );
}

/**
 * One reason a task failed, in the panel's language: "IGDB: couldn’t connect…". An unexpected
 * error is said with its technical message, as it came.
 */
function failureText(failure: GameTaskFailure): string {
  const text =
    failure.reason === 'failed'
      ? (failure.detail ?? translate('games:tasks.failures.failed'))
      : translate(`games:tasks.failures.${failure.reason}`);
  return failure.step === null
    ? text
    : translate('games:tasks.failures.inStep', {
        step: translate(`games:tasks.failures.steps.${failure.step}`),
        text,
      });
}

function TasksStatus({ state }: { readonly state: GameTasksState }) {
  const { t } = useTranslation('games');
  const { current: current, last: last } = state;
  if (current) {
    const done = current.done ?? 0;
    const total = current.total ?? 0;
    const withProgress = total > 0 && current.done !== null;
    return (
      <div role="status" aria-live="polite">
        <p className="flex items-center gap-2 text-sm font-semibold">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin text-accent-text" />
          {taskName(current.type)}
          <Tag tone="accent">{t('tasks.running')}</Tag>
        </p>
        <p className="mt-1 text-sm text-secondary">
          {withProgress
            ? t('tasks.progress', {
                phase:
                  current.phase === 'catalog'
                    ? t('tasks.savingList')
                    : current.phase
                      ? phaseName(current.phase)
                      : t('tasks.starting'),
                done: formatNumber(done),
                total: formatNumber(total),
              })
            : t('tasks.phaseOnly', {
                phase: current.phase ? phaseName(current.phase) : t('tasks.starting'),
              })}
          {current.startedBy
            ? ` ${t('tasks.startedByAgo', {
                name: current.startedBy.displayName,
                when: timeAgo(current.startedAt),
              })}`
            : ''}
        </p>
        <div
          className="mt-3 h-1.5 overflow-hidden rounded-full bg-surface-ground"
          role="progressbar"
          aria-label={t('tasks.progressLabel')}
          aria-valuemin={0}
          aria-valuemax={total}
          {...(withProgress ? { 'aria-valuenow': done } : {})}
        >
          <div
            className={cn(
              'h-full rounded-full bg-accent transition-[width] duration-300 ease-out',
              !withProgress && 'w-1/4 animate-pulse',
            )}
            style={
              withProgress
                ? {
                    width: `${String(Math.round((done / total) * 100))}%`,
                  }
                : undefined
            }
          />
        </div>
      </div>
    );
  }
  if (!last) {
    return <p className="text-sm text-secondary">{t('tasks.noneYet')}</p>;
  }
  const failed = last.status === 'failed';
  return (
    <div role="status">
      <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
        {t('tasks.last', { task: taskName(last.type) })}
        <Tag tone={failed ? 'bad' : 'good'}>{failed ? t('tasks.failed') : t('tasks.done')}</Tag>
      </p>
      <p className="mt-1 text-sm text-secondary">
        {last.finishedAt
          ? t('tasks.finished', {
              when: timeAgo(last.finishedAt),
              duration: formatDuration(last.startedAt, last.finishedAt),
            })
          : t('tasks.finishedNoDate')}
        {last.startedBy ? ` ${t('tasks.startedBy', { name: last.startedBy.displayName })}` : ''}
      </p>
      {last.failures?.length ? (
        <p role="alert" className="mt-2 rounded-ui bg-danger/10 px-3 py-2 text-sm text-danger-text">
          {last.failures.map(failureText).join(' ')}
        </p>
      ) : null}
      <TaskResult task={last} />
    </div>
  );
}

function TaskAction({
  heading,
  children,
  button,
}: {
  readonly heading: string;
  readonly children: ReactNode;
  readonly button: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-ui bg-surface-ground p-3">
      <div className="flex-1">
        <h3 className="text-sm font-semibold">{heading}</h3>
        <p className="mt-0.5 text-xs text-secondary">{children}</p>
      </div>
      {button}
    </div>
  );
}

function Maintenance() {
  const { t } = useTranslation(['games', 'common']);
  const tasks = useGameTasks();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const launch = useMutation({
    mutationFn: (kind: 'sync' | 'covers' | 'renew') =>
      api.post<GameTask>(`${routes.A}/games/tasks`, { type: kind }),
    onSuccess: (task) => {
      // The live connection will bring it too; this way it shows as running without
      // waiting. Unless the connection has already said it finished (a short task finishes
      // before this response arrives): setting it running again would leave it spinning
      // forever.
      queryClient.setQueryData<GameTasksState>(['games', 'tasks'], (previous) =>
        previous && previous.last?.id !== task.id ? { ...previous, current: task } : previous,
      );
      setConfirming(false);
    },
  });
  const state = tasks.data;
  const busy = state?.current != null || launch.isPending;
  const noIgdb = state?.igdb === false;
  const nothing = state !== undefined && !state.igdb && !state.catalog;

  return (
    <Section title={t('maintenance.title')} className="mb-6">
      {tasks.isPending ? (
        <Loading />
      ) : tasks.error ? (
        <LoadError error={tasks.error} />
      ) : state ? (
        <TasksStatus state={state} />
      ) : null}
      {launch.error ? (
        <p role="alert" className="mt-3 text-sm text-danger-text">
          {gamesErrorText(launch.error)}
        </p>
      ) : null}
      <div className="mt-4 grid gap-2 md:grid-cols-3">
        <TaskAction
          heading={t('maintenance.sync')}
          button={
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || nothing}
              onClick={() => {
                launch.mutate('sync');
              }}
            >
              <RefreshCw aria-hidden="true" />
              {t('maintenance.sync')}
            </Button>
          }
        >
          {t('maintenance.syncText')}
        </TaskAction>
        <TaskAction
          heading={t('maintenance.missingCovers')}
          button={
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || noIgdb}
              onClick={() => {
                launch.mutate('covers');
              }}
            >
              <ImagePlus aria-hidden="true" />
              {t('maintenance.missingCovers')}
            </Button>
          }
        >
          {noIgdb ? t('maintenance.noIgdb') : t('maintenance.missingCoversText')}
        </TaskAction>
        <TaskAction
          heading={t('maintenance.renewCovers')}
          button={
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || noIgdb}
              onClick={() => {
                setConfirming(true);
              }}
            >
              <ImageDown aria-hidden="true" />
              {t('maintenance.renewCovers')}
            </Button>
          }
        >
          {t('maintenance.renewCoversText')}
        </TaskAction>
      </div>

      <Dialog
        open={confirming}
        onOpenChange={(next) => {
          if (!next) setConfirming(false);
        }}
      >
        <DialogContent
          title={t('maintenance.renewCovers')}
          description={t('maintenance.renewConfirmText')}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirming(false);
                }}
              >
                {t('common:cancel')}
              </Button>
              <Button
                disabled={launch.isPending}
                onClick={() => {
                  launch.mutate('renew');
                }}
              >
                {t('maintenance.renewAll')}
              </Button>
            </>
          }
        >
          <p className="text-sm text-secondary">{t('maintenance.renewConfirmNote')}</p>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

// --- Adding a game ---

function NewGameDialog({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['games', 'common']);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [executable, setExecutable] = useState('');
  const [os, setOs] = useState<GameOs>('win32');
  const create = useMutation({
    mutationFn: (data: CreateGame) => api.post<AdminGameDetail>(`${routes.A}/games`, data),
    onSuccess: (game) => {
      queryClient.setQueryData(['game', game.id], game);
      void queryClient.invalidateQueries({ queryKey: ['games', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['games', 'stats'] });
      setName('');
      setExecutable('');
      onClose();
      void navigate({ to: '/games/$id', params: { id: game.id } });
    },
  });
  const ready = name.trim() !== '' && executable.trim() !== '';
  const submit = (): void => {
    if (ready) {
      create.mutate({
        name: name.trim(),
        executables: [{ name: executable.trim(), os }],
      });
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={t('newGame.title')}
        description={t('newGame.description')}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button disabled={!ready || create.isPending} onClick={submit}>
              {create.isPending ? t('newGame.adding') : t('newGame.add')}
            </Button>
          </>
        }
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-secondary">{t('newGame.name')}</span>
            <input
              className={FIELD_CLASS}
              maxLength={128}
              value={name}
              placeholder={t('newGame.namePlaceholder')}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </label>
          <div className="flex flex-col gap-1.5">
            <span id="new-executable" className="text-xs font-medium text-secondary">
              {t('newGame.executable')}
            </span>
            <div className="flex gap-2">
              <select
                aria-label={t('platform')}
                className={SELECT_CLASS}
                value={os}
                onChange={(e) => {
                  setOs(e.target.value as GameOs);
                }}
              >
                {PLATFORMS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.name}
                  </option>
                ))}
              </select>
              <input
                aria-labelledby="new-executable"
                className={cn(FIELD_CLASS, 'font-mono')}
                maxLength={260}
                value={executable}
                placeholder={t('newGame.executablePlaceholder')}
                onChange={(e) => {
                  setExecutable(e.target.value);
                }}
              />
            </div>
            <span className="text-xs text-muted">{t('newGame.executableHelp')}</span>
          </div>
          <button type="submit" hidden />
        </form>
        {create.error ? (
          <p role="alert" className="mt-3 text-sm text-danger-text">
            {gamesErrorText(create.error)}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// --- The list ---

function ExecutablesSummary({ game }: { readonly game: AdminGameRow }) {
  const { t } = useTranslation('games');
  const groups = byPlatform(game.executables);
  return (
    <span className="flex min-w-0 flex-wrap gap-x-3 text-xs text-muted">
      {groups.map((g) => (
        <span key={g.os} className="min-w-0 truncate">
          <span className="text-secondary">{platformName(g.os)}</span>{' '}
          <span className="font-mono">{g.names[0]}</span>
          {g.names.length > 1 ? ` ${t('list.andMore', { count: g.names.length - 1 })}` : ''}
        </span>
      ))}
    </span>
  );
}

function ExternalId({ label, value }: { readonly label: string; readonly value: number | null }) {
  return (
    <span className="hidden w-28 flex-col text-right leading-tight lg:flex">
      <span className="text-2xs text-muted">{label}</span>
      <span
        data-tabular
        className={cn('text-xs', value === null ? 'text-muted' : 'text-secondary')}
      >
        {value ?? '—'}
      </span>
    </span>
  );
}

function GameRow({ game }: { readonly game: AdminGameRow }) {
  const { t } = useTranslation('games');
  return (
    <li>
      <Link
        to="/games/$id"
        params={{ id: game.id }}
        className={cn(
          'flex items-center gap-3 px-4 py-2.5 transition-colors duration-150 hover:bg-surface-hover',
          game.hiddenAt && 'opacity-60',
        )}
      >
        <GameCoverImage cover={game.cover} />
        <div className="min-w-0 flex-1 leading-tight">
          {/* The name is truncated and, if they don't fit, the tags drop to their own line. */}
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold">
            <span className="min-w-0 max-w-full truncate">{game.name}</span>
            {game.discordId === null ? <Tag tone="accent">{t('list.byStaff')}</Tag> : null}
            {game.hiddenAt ? <Tag>{t('hidden')}</Tag> : null}
            {game.discordId !== null && game.editedByStaffAt ? <Tag>{t('list.edited')}</Tag> : null}
          </p>
          <ExecutablesSummary game={game} />
        </div>
        <ExternalId label="Steam" value={game.steamAppId} />
        <ExternalId label="IGDB" value={game.igdbId} />
        <span className="hidden w-32 flex-col text-right leading-tight sm:flex">
          <span className="text-2xs text-muted">
            {game.coverByStaffAt ? t('list.coverSetByStaff') : t('list.checkedInIgdb')}
          </span>
          <span className="text-xs text-secondary">
            {game.igdbCheckedAt ? timeAgo(game.igdbCheckedAt) : t('list.notChecked')}
          </span>
        </span>
      </Link>
    </li>
  );
}

export function Games() {
  const { t } = useTranslation('games');
  const { q = '', filter: filter } = useSearch({ from: '/panel/games' });
  const navigate = useNavigate();
  const games = useGames(q, filter);
  const stats = useGameStats();
  const [creating, setCreating] = useState(false);
  const rows = games.data?.pages.flatMap((p) => p.items) ?? [];
  const chosen = FILTERS.find((f) => f.value === filter) ?? FILTERS[0];
  const go = useCallback(
    (change: GamesSearch) => {
      const s = { q, filter: filter, ...change };
      void navigate({
        to: '/games',
        search: { ...(s.q ? { q: s.q } : {}), ...(s.filter ? { filter: s.filter } : {}) },
      });
    },
    [navigate, q, filter],
  );
  const search = useCallback(
    (value: string) => {
      go({ q: value });
    },
    [go],
  );
  const c = stats.data;

  return (
    <>
      <PageHeader
        title={t('list.title')}
        description={t('list.description')}
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setCreating(true);
            }}
          >
            <Plus aria-hidden="true" />
            {t('newGame.title')}
          </Button>
        }
      />

      <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label={t('stats.inCatalog')}
          value={c ? formatNumber(c.total) : '—'}
          detail={
            c
              ? t('stats.inCatalogDetail', {
                  byStaff: formatNumber(c.byStaff),
                  hidden: t('stats.hidden', { count: c.hidden }),
                })
              : ''
          }
        />
        <Stat
          label={t('list.filters.withCover.label')}
          value={c ? percent(c.withCover, c.total) : '—'}
          detail={c ? t('stats.games', { count: c.withCover }) : ''}
        />
        <Stat
          label={t('list.filters.withoutCover.label')}
          value={c ? formatNumber(c.withoutCover) : '—'}
          detail={t('stats.withoutCoverDetail')}
        />
        <Stat
          label={t('list.filters.unchecked.label')}
          value={c ? formatNumber(c.unchecked) : '—'}
          detail={t('stats.uncheckedDetail')}
        />
      </div>

      <Maintenance />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div role="tablist" aria-label={t('list.filtersLabel')} className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <button
              key={f.name}
              role="tab"
              type="button"
              aria-selected={filter === f.value}
              onClick={() => {
                go({ filter: f.value });
              }}
              className="h-8 rounded-full px-3 text-sm font-medium text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
            >
              {t(`list.filters.${f.name}.label`)}
            </button>
          ))}
        </div>
        <div className="ml-auto w-full max-w-sm">
          <SearchBox value={q} onChange={search} placeholder={t('list.search')} />
        </div>
      </div>

      {games.isPending ? (
        <Loading />
      ) : games.error ? (
        <LoadError error={games.error} />
      ) : rows.length === 0 ? (
        <Empty>{q === '' ? t(`list.filters.${chosen.name}.empty`) : t('list.noMatch')}</Empty>
      ) : (
        <ul
          aria-label={t('list.title')}
          className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
        >
          {rows.map((game) => (
            <GameRow key={game.id} game={game} />
          ))}
        </ul>
      )}
      <LoadMore
        hasMore={games.hasNextPage}
        loading={games.isFetchingNextPage}
        onLoad={() => {
          void games.fetchNextPage();
        }}
      />

      <NewGameDialog
        open={creating}
        onClose={() => {
          setCreating(false);
        }}
      />
    </>
  );
}
