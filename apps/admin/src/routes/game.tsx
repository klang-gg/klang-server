/**
 * A catalogue game's page (admins only): its name and aliases, its executables per
 * platform, the cover (chosen among IGDB's candidates, by id by hand, removed or the one the
 * sweep finds), hiding it, its data and what the staff has done to it.
 *
 * What's changed here the server marks as set by the staff, and the weekly sweep no longer
 * overwrites it (docs/02, staff overrides).
 */
import {
  type AdminGameDetail,
  type IgdbCandidate,
  type UpdateGame,
  type GameExecutable,
  type GameCover,
  type GameOs,
} from '@klang/shared';
import { Button, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft, Check, Eye, EyeOff, Plus, Search, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { PageHeader, Loading, Field, Tag, LoadError, Section } from '../components/common.js';
import {
  GameCoverImage,
  PLATFORMS,
  platformName,
  byPlatform,
  gamesErrorText,
} from '../components/games.js';
import { translate } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { formatDate, formatList, timeAgo } from '../lib/format.js';
import { routes, useGame } from '../lib/queries.js';

import { FIELD_CLASS, SELECT_CLASS } from './games.js';

/** This game's audit log actions with a text, `games:page.log.<action>`. */
const ACTIONS = ['game_create', 'game_update'] as const;

/**
 * What a row of this game's audit log says, in words. The `details` keys (`portada`,
 * `deDiscord`…) are the API's: wire.
 */
function whatChanged(details: Record<string, unknown> | null): string {
  if (!details) return '';
  const parts: string[] = [];
  if ('name' in details) parts.push(translate('games:page.changed.name'));
  if ('aliases' in details) parts.push(translate('games:page.changed.aliases'));
  if ('executables' in details) parts.push(translate('games:page.changed.executables'));
  if ('cover' in details) parts.push(translate('games:page.changed.cover'));
  if (details['hidden'] === true) parts.push(translate('games:page.changed.hid'));
  if (details['hidden'] === false) parts.push(translate('games:page.changed.unhid'));
  if (details['fromDiscord'] === true) parts.push(translate('games:page.changed.backToDiscord'));
  return formatList(parts);
}

function SaveError({ error }: { readonly error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" className="mt-2 text-sm text-danger-text">
      {gamesErrorText(error)}
    </p>
  );
}

/** Saving a change: what the API returns is the new page, which replaces the previous one. */
function useSaveGame(id: string) {
  const queryClient = useQueryClient();
  return (game: AdminGameDetail): void => {
    queryClient.setQueryData(['game', id], game);
    void queryClient.invalidateQueries({ queryKey: ['games', 'list'] });
    void queryClient.invalidateQueries({ queryKey: ['games', 'stats'] });
  };
}

function useEditGame(id: string) {
  const save = useSaveGame(id);
  return useMutation({
    mutationFn: (change: UpdateGame) =>
      api.patch<AdminGameDetail>(`${routes.A}/games/${id}`, change),
    onSuccess: save,
  });
}

// --- Name and aliases ---

function NameAndAliases({ game }: { readonly game: AdminGameDetail }) {
  const { t } = useTranslation(['games', 'common']);
  const edit = useEditGame(game.id);
  // The form starts from what's saved; on saving, the new page puts it back.
  const [name, setName] = useState(game.name);
  const [aliases, setAliases] = useState<readonly string[]>(game.aliases);
  const [newAlias, setNewAlias] = useState('');
  const changed = name.trim() !== game.name || aliases.join('\n') !== game.aliases.join('\n');
  const add = (): void => {
    const clean = newAlias.trim();
    if (clean !== '' && !aliases.includes(clean) && aliases.length < 10) {
      setAliases([...aliases, clean]);
    }
    setNewAlias('');
  };

  return (
    <Section title={t('page.nameAndAliases')}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (changed && name.trim() !== '') {
            edit.mutate({ name: name.trim(), aliases: [...aliases] });
          }
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-secondary">{t('newGame.name')}</span>
          <input
            className={FIELD_CLASS}
            maxLength={128}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </label>
        <div className="flex flex-col gap-1.5">
          <span id="alias" className="text-xs font-medium text-secondary">
            {t('page.aliases')}
          </span>
          {aliases.length > 0 ? (
            <ul aria-labelledby="alias" className="flex flex-wrap gap-1.5">
              {aliases.map((a) => (
                <li
                  key={a}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-surface-ground pl-3 pr-1 text-sm ring-1 ring-inset ring-line"
                >
                  {a}
                  <button
                    type="button"
                    aria-label={t('page.removeAlias', { alias: a })}
                    onClick={() => {
                      setAliases(aliases.filter((x) => x !== a));
                    }}
                    className="flex size-5 items-center justify-center rounded-full text-muted hover:bg-surface-hover hover:text-primary"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex gap-2">
            <input
              aria-labelledby="alias"
              className={FIELD_CLASS}
              maxLength={128}
              value={newAlias}
              placeholder={t('page.aliasPlaceholder')}
              onChange={(e) => {
                setNewAlias(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  add();
                }
              }}
            />
            <Button
              type="button"
              variant="secondary"
              disabled={newAlias.trim() === '' || aliases.length >= 10}
              onClick={add}
            >
              {t('common:add')}
            </Button>
          </div>
          <span className="text-xs text-muted">{t('page.aliasesHelp')}</span>
        </div>
        <div className="flex items-center justify-end gap-2">
          {changed ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setName(game.name);
                setAliases(game.aliases);
              }}
            >
              {t('page.undo')}
            </Button>
          ) : null}
          <Button type="submit" disabled={!changed || name.trim() === '' || edit.isPending}>
            {edit.isPending ? t('page.saving') : t('page.save')}
          </Button>
        </div>
      </form>
      <SaveError error={edit.error} />
    </Section>
  );
}

// --- Executables ---

function Executables({ game }: { readonly game: AdminGameDetail }) {
  const { t } = useTranslation(['games', 'common']);
  const edit = useEditGame(game.id);
  const [os, setOs] = useState<GameOs>('win32');
  const [name, setName] = useState('');
  const save = (list: GameExecutable[]): void => {
    edit.mutate(
      { executables: list },
      {
        onSuccess: () => {
          setName('');
        },
      },
    );
  };
  const groups = byPlatform(game.executables);

  return (
    <Section title={t('page.executables', { n: game.executables.length })}>
      <div className="flex flex-col gap-3">
        {groups.map((g) => (
          <div key={g.os}>
            <h3 className="mb-1 text-xs font-medium text-secondary">{platformName(g.os)}</h3>
            <ul className="flex flex-col gap-0.5">
              {g.names.map((n) => (
                <li
                  key={n}
                  className="group flex h-8 items-center gap-2 rounded-ui px-2 hover:bg-surface-hover"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-sm">{n}</span>
                  <button
                    type="button"
                    aria-label={t('page.removeExecutable', { name: n })}
                    title={game.executables.length === 1 ? t('page.onlyExecutable') : undefined}
                    disabled={game.executables.length === 1 || edit.isPending}
                    onClick={() => {
                      save(game.executables.filter((e) => !(e.os === g.os && e.name === n)));
                    }}
                    className="flex size-6 items-center justify-center rounded-ui text-muted hover:bg-surface-selected hover:text-primary disabled:opacity-40"
                  >
                    <X aria-hidden="true" className="size-4" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() !== '') save([...game.executables, { name: name.trim(), os }]);
        }}
      >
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
          aria-label={t('page.newExecutable')}
          className={cn(FIELD_CLASS, 'font-mono')}
          maxLength={260}
          value={name}
          placeholder={t('page.newExecutablePlaceholder')}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
        <Button type="submit" variant="secondary" disabled={name.trim() === '' || edit.isPending}>
          <Plus aria-hidden="true" />
          {t('common:add')}
        </Button>
      </form>
      <p className="mt-1.5 text-xs text-muted">{t('page.executablesHelp')}</p>
      <SaveError error={edit.error} />
    </Section>
  );
}

// --- The cover ---

/** Where the cover comes from, in a sentence. Called while rendering components that translate. */
function coverOrigin(game: AdminGameDetail): string {
  if (game.coverByStaffAt) {
    const when = timeAgo(game.coverByStaffAt);
    return game.igdbId === null
      ? translate('games:cover.removedByStaff', { when })
      : translate('games:cover.chosenByStaff', { when });
  }
  if (game.igdbCheckedAt === null) return translate('games:cover.notChecked');
  const when = timeAgo(game.igdbCheckedAt);
  return game.cover
    ? translate('games:cover.foundBySweep', { when })
    : translate('games:cover.notFoundBySweep', { when });
}

function Candidate({
  candidate,
  chosen,
  busy,
  onChoose,
}: {
  readonly candidate: IgdbCandidate;
  readonly chosen: boolean;
  readonly busy: boolean;
  readonly onChoose: () => void;
}) {
  const { t } = useTranslation('games');
  return (
    <li
      className={cn(
        'flex flex-col gap-2 rounded-card bg-surface-ground p-2',
        chosen && 'ring-2 ring-inset ring-accent-hover',
      )}
    >
      <GameCoverImage cover={candidate.cover} shape="candidate" />
      <div className="min-w-0 flex-1 leading-tight">
        <p className="line-clamp-2 text-sm font-semibold">{candidate.name}</p>
        <p className="mt-0.5 text-xs text-muted">
          {[candidate.year === null ? null : String(candidate.year), ...candidate.platforms]
            .filter(Boolean)
            .join(', ') || t('cover.noYearOrPlatforms')}
        </p>
        <p data-tabular className="mt-0.5 text-2xs text-muted">
          IGDB {candidate.igdbId}
        </p>
      </div>
      {chosen ? (
        <span className="inline-flex h-8 items-center justify-center gap-1.5 text-sm font-medium text-accent-text">
          <Check aria-hidden="true" className="size-4" />
          {t('cover.current')}
        </span>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || candidate.cover === null}
          title={candidate.cover === null ? t('cover.noCoverInIgdb') : undefined}
          onClick={onChoose}
        >
          {t('cover.useThis')}
        </Button>
      )}
    </li>
  );
}

function CoverSection({ game }: { readonly game: AdminGameDetail }) {
  const { t } = useTranslation('games');
  const save = useSaveGame(game.id);
  const [q, setQ] = useState(game.name);
  const [searched, setSearched] = useState<string | null>(null);
  const [igdbId, setIgdbId] = useState('');
  const search = useMutation({
    mutationFn: (text: string) =>
      api.get<IgdbCandidate[]>(`${routes.A}/games/igdb?q=${encodeURIComponent(text)}`),
    onSuccess: (_candidates, text) => {
      setSearched(text);
    },
  });
  const change = useMutation({
    mutationFn: (cover: GameCover) =>
      api.put<AdminGameDetail>(`${routes.A}/games/${game.id}/cover`, cover),
    onSuccess: (page) => {
      save(page);
      setIgdbId('');
    },
  });
  const typedId = /^\d{1,10}$/.test(igdbId.trim()) ? Number(igdbId.trim()) : null;

  return (
    <Section title={t('cover.title')} className="lg:col-span-2">
      <div className="flex flex-wrap items-start gap-4">
        <GameCoverImage cover={game.cover} shape="detail" />
        <div className="min-w-0 flex-1">
          <p className="text-sm text-primary">{coverOrigin(game)}</p>
          {game.igdbId !== null ? (
            <p data-tabular className="mt-1 text-xs text-muted">
              IGDB {game.igdbId}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {game.cover !== null || game.igdbId !== null ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => {
                  change.mutate({ igdbId: null });
                }}
              >
                {t('cover.remove')}
              </Button>
            ) : null}
            {game.coverByStaffAt ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => {
                  change.mutate({ automatic: true });
                }}
              >
                {t('cover.automatic')}
              </Button>
            ) : null}
          </div>
          <form
            className="mt-3 flex max-w-xs gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (typedId !== null) change.mutate({ igdbId: typedId });
            }}
          >
            <input
              aria-label={t('igdbId')}
              className={cn(FIELD_CLASS, 'h-8')}
              inputMode="numeric"
              placeholder={t('igdbId')}
              value={igdbId}
              onChange={(e) => {
                setIgdbId(e.target.value);
              }}
            />
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={typedId === null || change.isPending}
            >
              {t('cover.set')}
            </Button>
          </form>
          <SaveError error={change.error} />
        </div>
      </div>

      <form
        className="mt-5 flex flex-wrap gap-2 border-t border-line pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (q.trim() !== '') search.mutate(q.trim());
        }}
      >
        <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-ui bg-surface-ground px-3 ring-1 ring-inset ring-line focus-within:ring-2 focus-within:ring-accent-hover">
          <Search aria-hidden="true" className="size-4 text-muted" />
          <input
            aria-label={t('cover.search')}
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-primary outline-none placeholder:text-muted"
            maxLength={128}
            value={q}
            placeholder={t('cover.searchPlaceholder')}
            onChange={(e) => {
              setQ(e.target.value);
            }}
          />
        </label>
        <Button type="submit" variant="secondary" disabled={q.trim() === '' || search.isPending}>
          {search.isPending ? t('cover.searching') : t('cover.search')}
        </Button>
      </form>
      <SaveError error={search.error} />
      {search.data ? (
        search.data.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">
            {t('cover.nothingFound', { name: searched ?? '' })}
          </p>
        ) : (
          <ul
            aria-label={t('cover.candidates')}
            className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2"
          >
            {search.data.map((c) => (
              <Candidate
                key={c.igdbId}
                candidate={c}
                chosen={c.igdbId === game.igdbId}
                busy={change.isPending}
                onChoose={() => {
                  change.mutate({ igdbId: c.igdbId });
                }}
              />
            ))}
          </ul>
        )
      ) : null}
    </Section>
  );
}

// --- The page ---

function Flag({ when, children }: { readonly when: string | null; readonly children: ReactNode }) {
  return when ? <>{children}</> : null;
}

export function Game() {
  const { t } = useTranslation(['games', 'common']);
  const { id } = useParams({ from: '/panel/games/$id' });
  const page = useGame(id);
  const edit = useEditGame(id);

  if (page.isPending) return <Loading />;
  if (page.error) return <LoadError error={page.error} />;
  const j = page.data;
  const fromDiscord = j.discordId !== null;

  return (
    <>
      <Link
        to="/games"
        className="-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('common:nav.games')}
      </Link>
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <GameCoverImage cover={j.cover} shape="row" className="size-12" />
        <div className="min-w-0 flex-1">
          <PageHeader
            title={j.name}
            description={
              <span className="inline-flex flex-wrap items-center gap-2">
                {fromDiscord ? t('page.fromDiscord') : t('page.addedByStaff')}
                <Flag when={j.hiddenAt}>
                  <Tag tone="warning">{t('hidden')}</Tag>
                </Flag>
                {fromDiscord ? (
                  <Flag when={j.editedByStaffAt}>
                    <Tag>{t('page.editedByHand')}</Tag>
                  </Flag>
                ) : null}
                <Flag when={j.coverByStaffAt}>
                  <Tag>{t('page.coverSet')}</Tag>
                </Flag>
              </span>
            }
            actions={
              <>
                {fromDiscord && j.editedByStaffAt ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={edit.isPending}
                    title={t('page.backToDiscordHint')}
                    onClick={() => {
                      edit.mutate({ fromDiscord: true });
                    }}
                  >
                    {t('page.backToDiscord')}
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={edit.isPending}
                  onClick={() => {
                    edit.mutate({ hidden: j.hiddenAt === null });
                  }}
                >
                  {j.hiddenAt === null ? (
                    <>
                      <EyeOff aria-hidden="true" />
                      {t('page.hide')}
                    </>
                  ) : (
                    <>
                      <Eye aria-hidden="true" />
                      {t('page.unhide')}
                    </>
                  )}
                </Button>
              </>
            }
          />
        </div>
      </div>
      {j.hiddenAt ? (
        <p className="-mt-2 mb-4 rounded-ui bg-warning/10 px-3 py-2 text-sm text-warning">
          {t('page.hiddenNote', { when: timeAgo(j.hiddenAt) })}
        </p>
      ) : null}
      <SaveError error={edit.error} />

      <div className="grid gap-4 lg:grid-cols-2">
        {/* With `key`, the form starts again from what's saved when the page changes. */}
        <NameAndAliases key={`${j.name}\n${j.aliases.join('\n')}`} game={j} />
        <Executables game={j} />
        <CoverSection game={j} />

        <Section title={t('page.data')}>
          <dl className="grid grid-cols-2 gap-3">
            <Field label={t('common:id')}>{j.id}</Field>
            <Field label={t('page.discordId')}>{j.discordId ?? '—'}</Field>
            <Field label={t('page.steamId')}>{j.steamAppId ?? '—'}</Field>
            <Field label={t('igdbId')}>{j.igdbId ?? '—'}</Field>
            <Field label={fromDiscord ? t('page.seenInList') : t('page.added')}>
              {formatDate(j.updatedAt)}
            </Field>
            <Field label={t('list.checkedInIgdb')}>{formatDate(j.igdbCheckedAt)}</Field>
          </dl>
        </Section>
        <Section title={t('page.staffLog')}>
          {j.log.length === 0 ? (
            <p className="text-sm text-muted">{t('page.staffLogEmpty')}</p>
          ) : (
            <ul className="flex flex-col gap-1.5 text-sm">
              {j.log.map((r) => {
                const action = ACTIONS.find((a) => a === r.action);
                return (
                  <li key={r.id} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="w-36 shrink-0 text-xs text-muted">
                      {formatDate(r.createdAt)}
                    </span>
                    <span className="font-medium">{r.staff?.displayName ?? t('page.someone')}</span>
                    <span className="text-secondary">
                      {action === 'game_update'
                        ? t('page.log.changedWhat', { what: whatChanged(r.details) })
                        : action
                          ? t(`page.log.${action}`)
                          : r.action}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
      </div>
    </>
  );
}
