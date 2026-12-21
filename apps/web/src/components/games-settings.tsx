/**
 * Settings › Games (docs/00, game activity): the one you have open now and the ones you've
 * added to your account, so the ones the catalogue doesn't have get recognised, or with the
 * name you give them.
 *
 * Only the desktop app can see what you're playing: in the browser it's said in one line and
 * the app is offered. Whether others see it or not is decided in Privacy.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import { USER_GAME_NAME_MAX_LENGTH, type OpenProgram, type UserGame } from '@klang/shared';
import { Button, Dialog, DialogContent, IconButton, Input, TextField, cn } from '@klang/ui';
import { Pencil, Plus } from '@klang/ui/icons';
import { RefreshCw, Search, Trash2 } from 'lucide-react';
import { useEffect, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import { downloadsUrl } from '../lib/download-app.js';
import {
  openPrograms,
  canDetectGames,
  useNow,
  usePlayingSince,
  useAddGame,
  useLocalGame,
  useMyGame,
  useMyGames,
  useRemoveGame,
  useRenameGame,
} from '../lib/games.js';
import { openSettings } from '../lib/subscription.js';

import { GameTile } from './activity.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { SettingsRow } from './privacy-settings.js';

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.message : fallback;
}

/** A game's tile in Settings: its cover or the gamepad, over the settings background. */
function SettingsGameTile({ cover }: { readonly cover: string | null | undefined }) {
  return <GameTile cover={cover} size="md" className="bg-surface-raised" />;
}

/**
 * Naming a game: when adding it, when renaming one of yours or when renaming the one that's
 * been recognised (which becomes yours with that name).
 */
function GameNameDialog({
  title,
  action,
  initial,
  executable,
  pending,
  error,
  onSave,
  onClose,
}: {
  readonly title: string;
  readonly action: string;
  readonly initial: string;
  readonly executable: string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onSave: (name: string) => void;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['games', 'common']);
  const [name, setName] = useState(initial.slice(0, USER_GAME_NAME_MAX_LENGTH));
  const ready = name.trim() !== '' && name.trim().length <= USER_GAME_NAME_MAX_LENGTH;
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (ready) onSave(name.trim());
  };

  return (
    <Dialog
      open
      onOpenChange={(open: boolean) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        title={title}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" form="game-name" disabled={!ready || pending}>
              {pending ? t('settings.saving') : action}
            </Button>
          </>
        }
      >
        <form id="game-name" onSubmit={submit} className="flex flex-col gap-4">
          <TextField
            label={t('settings.name.nameLabel')}
            autoFocus
            maxLength={USER_GAME_NAME_MAX_LENGTH}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            hint={t('settings.name.hint', { executable })}
            error={error ?? undefined}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Choosing among what's open, like Discord's "Add": the programs with a window, with a search
 * box if there are many. On choosing one, it's given a name.
 */
function AddGameDialog({
  alreadyAdded,
  onClose,
}: {
  readonly alreadyAdded: ReadonlySet<string>;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['games', 'common']);
  const [programs, setPrograms] = useState<readonly OpenProgram[] | null>(null);
  const [round, setRound] = useState(0);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState<OpenProgram | null>(null);
  const add = useAddGame();

  useEffect(() => {
    let alive = true;
    setPrograms(null);
    // If the desktop app can't get the list, empty (with "Check again"), not loading
    // forever.
    openPrograms().then(
      (list) => {
        if (alive) setPrograms(list);
      },
      () => {
        if (alive) setPrograms([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [round]);

  if (chosen) {
    return (
      <GameNameDialog
        title={t('settings.add.title')}
        action={t('common:actions.add')}
        initial={chosen.name}
        executable={chosen.executable}
        pending={add.isPending}
        error={add.error ? messageOf(add.error, t('settings.add.error')) : null}
        onSave={(name) => {
          add.mutate({ name, executable: chosen.executable }, { onSuccess: onClose });
        }}
        onClose={onClose}
      />
    );
  }

  const term = query.trim().toLowerCase();
  const visible = (programs ?? []).filter(
    (p) => term === '' || p.name.toLowerCase().includes(term) || p.executable.includes(term),
  );

  return (
    <Dialog
      open
      onOpenChange={(open: boolean) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        title={t('settings.add.title')}
        description={t('settings.add.description')}
        size="md"
        footer={
          <>
            <Button
              variant="ghost"
              className="mr-auto"
              disabled={programs === null}
              onClick={() => {
                setRound((n) => n + 1);
              }}
            >
              <RefreshCw aria-hidden="true" />
              {t('settings.add.checkAgain')}
            </Button>
            <Button variant="ghost" onClick={onClose}>
              {t('common:actions.cancel')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {(programs?.length ?? 0) > 8 ? (
            <div className="relative">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted"
              />
              <Input
                aria-label={t('settings.add.searchLabel')}
                placeholder={t('settings.add.searchPlaceholder')}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
                className="h-9 pl-8"
              />
            </div>
          ) : null}

          {programs === null ? (
            <div className="flex flex-col gap-1" aria-hidden="true">
              {[0, 1, 2].map((row) => (
                <span key={row} className="h-12 animate-pulse rounded-ui bg-surface-raised" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted text-pretty">
              {programs.length === 0
                ? t('settings.add.nothingOpen')
                : t('settings.add.nothingMatches', { query: query.trim() })}
            </p>
          ) : (
            <ul
              aria-label={t('settings.add.openPrograms')}
              className="-mx-1 flex max-h-80 flex-col gap-0.5 overflow-y-auto px-1"
            >
              {visible.map((program) => {
                const added = alreadyAdded.has(program.executable);
                return (
                  <li key={program.executable}>
                    <button
                      type="button"
                      disabled={added}
                      onClick={() => {
                        setChosen(program);
                      }}
                      className="flex h-12 w-full items-center gap-3 rounded-ui px-2 text-left outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
                    >
                      <span className="min-w-0 flex-1 leading-tight">
                        <span className="block truncate text-base font-medium text-primary">
                          {program.name}
                        </span>
                        <span className="block truncate font-mono text-xs text-muted">
                          {program.executable}
                        </span>
                      </span>
                      {added ? (
                        <span className="shrink-0 text-xs text-muted">
                          {t('settings.add.alreadyAdded')}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What's shown now: the open game, or why there isn't one. */
function CurrentGameRow({ ownGames }: { readonly ownGames: readonly UserGame[] }) {
  const game = useLocalGame((state) => state.game);
  const cover = useMyGame()?.cover;
  const show = useGatewayStore((state) => state.settings?.showActivity ?? true);
  const now = useNow();
  const since = usePlayingSince();
  const { t, i18n } = useTranslation(['games', 'common']);
  const [renaming, setRenaming] = useState(false);
  const add = useAddGame();

  if (!canDetectGames) {
    return (
      <SettingsRow
        title={t('settings.now.title')}
        setting="current-game"
        action={
          <Button variant="secondary" asChild>
            <a
              href={downloadsUrl(i18n.resolvedLanguage ?? i18n.language)}
              target="_blank"
              rel="noreferrer"
            >
              {t('settings.now.download')}
            </a>
          </Button>
        }
      >
        {t('settings.now.browser')}
      </SettingsRow>
    );
  }

  if (!show) {
    return (
      <SettingsRow
        title={t('settings.now.title')}
        setting="current-game"
        action={
          <Button
            variant="secondary"
            onClick={() => {
              openSettings('privacy', 'show-game');
            }}
          >
            {t('settings.now.goToPrivacy')}
          </Button>
        }
      >
        {t('settings.now.off')}
      </SettingsRow>
    );
  }

  if (!game) {
    return (
      <div data-setting="current-game" className="flex flex-col gap-0.5 py-4">
        <p className="text-base text-primary">{t('settings.now.title')}</p>
        <p className="text-sm text-muted text-pretty">{t('settings.now.nothing')}</p>
      </div>
    );
  }

  const own = ownGames.find((ownGame) => ownGame.executable === game.executable);
  return (
    <div
      data-setting="current-game"
      className="flex items-center gap-4 py-4 max-sm:flex-col max-sm:items-start"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <SettingsGameTile cover={cover} />
        <div className="min-w-0 leading-tight">
          <p className="text-xs font-medium text-muted">{t('settings.now.title')}</p>
          <p className="truncate text-base font-semibold text-primary">{game.name}</p>
          <p className="pt-0.5 text-sm tabular-nums text-muted">
            {since(new Date(game.since).toISOString(), now)}
          </p>
        </div>
      </div>
      <Button
        variant="secondary"
        onClick={() => {
          setRenaming(true);
        }}
      >
        <Pencil aria-hidden="true" />
        {t('settings.rename')}
      </Button>
      {renaming ? (
        <GameNameDialog
          title={t('settings.rename')}
          action={t('common:actions.save')}
          initial={game.name}
          executable={game.executable}
          pending={add.isPending}
          error={add.error ? messageOf(add.error, t('settings.couldNotSave')) : null}
          onSave={(name) => {
            add.mutate(
              { name, executable: game.executable, gameId: own?.gameId ?? game.gameId },
              {
                onSuccess: () => {
                  setRenaming(false);
                },
              },
            );
          }}
          onClose={() => {
            add.reset();
            setRenaming(false);
          }}
        />
      ) : null}
    </div>
  );
}

function OwnGameRow({ game }: { readonly game: UserGame }) {
  const { t } = useTranslation(['games', 'common']);
  const [renaming, setRenaming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const rename = useRenameGame();
  const remove = useRemoveGame();

  return (
    <li className="reveal group/game flex h-14 items-center gap-3 rounded-ui px-2 transition-colors duration-150 ease-out hover:bg-surface-raised">
      <SettingsGameTile cover={game.cover} />
      <div className="min-w-0 flex-1 leading-tight">
        <p className="truncate text-base font-medium text-primary">{game.name}</p>
        <p className="truncate font-mono text-xs text-muted">{game.executable}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <IconButton
          label={t('settings.renameGame', { name: game.name })}
          size="sm"
          onClick={() => {
            setRenaming(true);
          }}
        >
          <Pencil aria-hidden="true" />
        </IconButton>
        <IconButton
          label={t('settings.remove.label', { name: game.name })}
          size="sm"
          className="hover:text-danger-text"
          onClick={() => {
            setRemoving(true);
          }}
        >
          <Trash2 aria-hidden="true" />
        </IconButton>
      </div>

      {renaming ? (
        <GameNameDialog
          title={t('settings.rename')}
          action={t('common:actions.save')}
          initial={game.name}
          executable={game.executable}
          pending={rename.isPending}
          error={rename.error ? messageOf(rename.error, t('settings.couldNotSave')) : null}
          onSave={(name) => {
            rename.mutate(
              { id: game.id, name },
              {
                onSuccess: () => {
                  setRenaming(false);
                },
              },
            );
          }}
          onClose={() => {
            rename.reset();
            setRenaming(false);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t('settings.remove.label', { name: game.name })}
        action={t('common:actions.remove')}
        pending={remove.isPending}
        error={remove.isError ? t('settings.remove.error') : null}
        onConfirm={() => {
          remove.mutate(game.id, {
            onSuccess: () => {
              setRemoving(false);
            },
          });
        }}
      >
        <p>{game.gameId === null ? t('settings.remove.own') : t('settings.remove.fromCatalog')}</p>
      </ConfirmDialog>
    </li>
  );
}

/** The whole section. */
export function GamesSettings() {
  const { t } = useTranslation(['games', 'common']);
  const { data: ownGames = [], isPending } = useMyGames();
  const [adding, setAdding] = useState(false);

  return (
    <div className="flex max-w-xl flex-col">
      <div className="flex flex-col divide-y divide-line">
        <CurrentGameRow ownGames={ownGames} />

        <section data-setting="custom-games" aria-labelledby="your-games" className="py-4">
          <div className="flex items-center justify-between gap-4 pb-2">
            <div className="min-w-0">
              <h4 id="your-games" className="text-base text-primary">
                {t('settings.yourGames.title')}
              </h4>
              <p className="text-sm text-muted text-pretty">
                {t('settings.yourGames.description')}
              </p>
            </div>
            {canDetectGames ? (
              <Button
                variant="secondary"
                className="shrink-0"
                onClick={() => {
                  setAdding(true);
                }}
              >
                <Plus aria-hidden="true" />
                {t('common:actions.add')}
              </Button>
            ) : null}
          </div>

          {isPending ? (
            <div className="flex flex-col gap-1 pt-1" aria-hidden="true">
              <span className="h-14 animate-pulse rounded-ui bg-surface-raised" />
            </div>
          ) : ownGames.length === 0 ? (
            <p className={cn('pt-1 text-sm text-muted text-pretty')}>
              {canDetectGames
                ? t('settings.yourGames.emptyDesktop')
                : t('settings.yourGames.emptyBrowser')}
            </p>
          ) : (
            <ul
              aria-label={t('settings.yourGames.title')}
              className="-mx-2 flex flex-col gap-0.5 pt-1"
            >
              {ownGames.map((game) => (
                <OwnGameRow key={game.id} game={game} />
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* IGDB's terms ask for it, in a fixed place; with no more noise than a note. */}
      <p data-igdb-attribution="" className="pt-2 text-xs text-muted">
        <SafeTrans
          t={t}
          i18nKey="settings.attribution"
          components={{
            anchor: (
              <a
                href="https://www.igdb.com"
                target="_blank"
                rel="noreferrer"
                className="rounded-sm text-secondary underline-offset-4 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
              />
            ),
          }}
        />
      </p>

      {adding ? (
        <AddGameDialog
          alreadyAdded={new Set(ownGames.map((game) => game.executable))}
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : null}
    </div>
  );
}
