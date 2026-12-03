/**
 * The games catalogue's pieces in the panel: the cover (like the app's card, docs/08: the
 * slot is always the same and, without a cover or if it doesn't load, the gamepad), the
 * platforms, the tasks with their names and the error text of this section.
 */
import {
  coverUrl,
  type GameExecutable,
  type GameOs,
  type CoverSize,
  type GameTask,
  type GameTaskType,
} from '@klang/shared';
import { cn } from '@klang/ui';
import { Gamepad2 } from 'lucide-react';
import { useState } from 'react';

import { translate } from '../i18n/index.js';
import { ApiRequestError } from '../lib/api.js';
import { detailText, genericFailure } from '../lib/errors.js';

const SHAPES = {
  /** A list row: IGDB's square crop, as in Settings › Games. */
  row: { box: 'size-10 rounded-card', icon: 'size-5', image: 'thumb' },
  /** The detail page's header: the whole box, vertical. */
  detail: { box: 'h-32 w-24 rounded-card', icon: 'size-8', image: 'cover_big' },
  /** An IGDB candidate: the box, as wide as its card. */
  candidate: { box: 'aspect-[3/4] w-full rounded-ui', icon: 'size-8', image: 'cover_big' },
} as const satisfies Record<string, { box: string; icon: string; image: CoverSize }>;

export function GameCoverImage({
  cover,
  shape = 'row',
  className,
}: {
  readonly cover: string | null;
  /** `row` (row), `detail` (detail page) or `candidate` (IGDB candidate). */
  readonly shape?: keyof typeof SHAPES;
  readonly className?: string;
}) {
  const sizes = SHAPES[shape];
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const visibleCover = cover !== null && cover !== failed ? cover : null;
  return (
    <span
      aria-hidden="true"
      data-cover={visibleCover ? 'image' : 'gamepad'}
      className={cn(
        'relative flex shrink-0 items-center justify-center overflow-hidden bg-surface-hover text-muted',
        sizes.box,
        className,
      )}
    >
      {visibleCover ? (
        <img
          src={coverUrl(visibleCover, sizes.image)}
          alt=""
          draggable={false}
          decoding="async"
          loading="lazy"
          referrerPolicy="no-referrer"
          onLoad={() => {
            setLoaded(visibleCover);
          }}
          onError={() => {
            setFailed(visibleCover);
          }}
          className={cn(
            'size-full object-cover opacity-0 transition-opacity duration-200 ease-out',
            loaded === visibleCover && 'opacity-100',
          )}
        />
      ) : (
        <Gamepad2 className={sizes.icon} />
      )}
      <span className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-line" />
    </span>
  );
}

export const PLATFORMS: readonly { value: GameOs; name: string }[] = [
  { value: 'win32', name: 'Windows' },
  { value: 'darwin', name: 'macOS' },
  { value: 'linux', name: 'Linux' },
];

export function platformName(os: GameOs): string {
  return PLATFORMS.find((s) => s.value === os)?.name ?? os;
}

/** A game's executables, by platform and in `PLATFORMS` order. */
export function byPlatform(
  executables: readonly GameExecutable[],
): { os: GameOs; names: string[] }[] {
  return PLATFORMS.flatMap(({ value: os }) => {
    const names = executables.filter((e) => e.os === os).map((e) => e.name);
    return names.length === 0 ? [] : [{ os, names }];
  });
}

/**
 * A task's name, `games:tasks.names.<key>`.
 */
const TASK_KEYS = {
  sync: 'sync',
  covers: 'missingCovers',
  renew: 'renewCovers',
  sweep: 'sweep',
} as const satisfies Record<GameTaskType, string>;

export function taskName(type: GameTaskType): string {
  return translate(`games:tasks.names.${TASK_KEYS[type]}`);
}

/** What a running task is doing, `games:tasks.phases.<key>`. */
const PHASE_KEYS = {
  catalog: 'catalog',
  covers: 'covers',
} as const satisfies Record<NonNullable<GameTask['phase']>, string>;

export function phaseName(phase: NonNullable<GameTask['phase']>): string {
  return translate(`games:tasks.phases.${PHASE_KEYS[phase]}`);
}

/**
 * The text of an error in this section. What the API explains in `details` (there's no
 * IGDB, a task is already running…) says more than the code, so it goes alone.
 */
export function gamesErrorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    const details = error.details as Record<string, unknown> | null | undefined;
    const field = Object.entries(details ?? {}).find(
      (pair): pair is [string, string] => typeof pair[1] === 'string',
    );
    if (field) {
      const text = detailText(field[0], field[1], error.status);
      if (text !== field[1]) return text;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : genericFailure();
}
