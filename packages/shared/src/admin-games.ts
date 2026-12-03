/**
 * The game catalogue in the admin panel (docs/02, staff overrides): what's edited by
 * hand, the covers picked from IGDB and the maintenance tasks (the same as the weekly sweep,
 * run by hand). Admins only.
 */
import { z } from 'zod';

import { ACTIVITY_NAME_MAX_LENGTH, normalizeExecutable, type GameExecutable } from './games.js';
import type { AdminPerson, AdminLogRow } from './platform-moderation.js';

/** No control characters: a name is painted on one line. */
const NO_CONTROL = /^[^\p{Cc}]*$/u;

/** The list filters (besides "all", which is not filtering). */
export const GAME_FILTERS = [
  'with-cover',
  'without-cover',
  'unreviewed',
  'discord',
  'staff',
  'hidden',
] as const;
export type GameFilter = (typeof GAME_FILTERS)[number];

export const gameFilterSchema = z.enum(GAME_FILTERS);

/** The most a game carries: Discord's don't go past twenty or so. */
export const MAX_EXECUTABLES_PER_GAME = 50;
export const MAX_ALIASES_PER_GAME = 10;

export const gameNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(ACTIVITY_NAME_MAX_LENGTH)
  .regex(NO_CONTROL);

/**
 * An executable as the catalogue stores it: the process name or the end of its path,
 * normalised (lowercase and `/`), without what a system doesn't allow in a name.
 */
export const catalogExecutableSchema = z.object({
  name: z
    .string()
    .max(260)
    .transform(normalizeExecutable)
    .pipe(
      z
        .string()
        .min(1)
        .max(260)
        .regex(/^[^\\:*?"<>|\p{Cc}]+$/u),
    ),
  os: z.enum(['win32', 'darwin', 'linux']),
});

const gameFields = {
  name: gameNameSchema,
  aliases: z.array(gameNameSchema).max(MAX_ALIASES_PER_GAME),
  executables: z.array(catalogExecutableSchema).min(1).max(MAX_EXECUTABLES_PER_GAME),
};

export const createGameSchema = z.object({
  name: gameFields.name,
  aliases: gameFields.aliases.default([]),
  executables: gameFields.executables,
});
export type CreateGame = z.input<typeof createGameSchema>;

/**
 * Editing one. `hidden` hides it or shows it again; `deDiscord: true` removes the edited-by-hand
 * mark, and the next import restores Discord's data.
 */
export const updateGameSchema = z
  .object({
    name: gameFields.name.optional(),
    aliases: gameFields.aliases.optional(),
    executables: gameFields.executables.optional(),
    hidden: z.boolean().optional(),
    fromDiscord: z.literal(true).optional(),
  })
  .refine((e) => Object.values(e).some((v) => v !== undefined), { message: 'Nothing to change.' })
  .refine(
    (e) =>
      e.fromDiscord === undefined ||
      (e.name === undefined && e.aliases === undefined && e.executables === undefined),
    { message: 'Either edit it or give it back to Discord.' },
  );
export type UpdateGame = z.input<typeof updateGameSchema>;

/** An IGDB id: positive and 32-bit, like the column. */
export const igdbIdSchema = z.number().int().positive().max(2_147_483_647);

/**
 * The cover: an IGDB game's (picked from the candidates or with its id by hand), none
 * (`igdbId: null`), or going back to the one the sweep finds (`automatica`).
 */
export const gameCoverSchema = z.union([
  z.object({ igdbId: igdbIdSchema.nullable() }).strict(),
  z.object({ automatic: z.literal(true) }).strict(),
]);
export type GameCover = z.infer<typeof gameCoverSchema>;

export const igdbSearchSchema = z.object({
  q: z.string().trim().min(1).max(ACTIVITY_NAME_MAX_LENGTH).regex(NO_CONTROL),
});

export interface AdminGameRow {
  readonly id: string;
  readonly discordId: string | null;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly executables: readonly GameExecutable[];
  readonly steamAppId: number | null;
  readonly igdbId: number | null;
  /** The `image_id` of its cover in IGDB. */
  readonly cover: string | null;
  readonly igdbCheckedAt: string | null;
  readonly updatedAt: string;
  readonly editedByStaffAt: string | null;
  readonly coverByStaffAt: string | null;
  readonly hiddenAt: string | null;
}

export interface AdminGameDetail extends AdminGameRow {
  /** What the staff has done to it, latest first. */
  readonly log: readonly AdminLogRow[];
}

export interface AdminGameCounts {
  readonly total: number;
  readonly withCover: number;
  /** Checked in IGDB and without a cover. */
  readonly withoutCover: number;
  /** Not checked in IGDB yet. */
  readonly unchecked: number;
  readonly hidden: number;
  readonly byStaff: number;
}

/** An IGDB game that may be ours, to pick its cover. */
export interface IgdbCandidate {
  readonly igdbId: number;
  readonly name: string;
  readonly cover: string | null;
  /** The year of its first release. */
  readonly year: number | null;
  /** IGDB abbreviations: `PC`, `PS5`, `Mac`… */
  readonly platforms: readonly string[];
}

// --- The maintenance tasks ---

/** The ones launched from the panel. The automatic sweep is `sweep`. */
export const GAME_TASKS = ['sync', 'covers', 'renew'] as const;
export type GameTaskType = (typeof GAME_TASKS)[number] | 'sweep';

export const launchGameTaskSchema = z.object({ type: z.enum(GAME_TASKS) });

export interface CatalogResult {
  readonly status: 'unchanged' | 'updated';
  /** The ones in the Discord list with executables. */
  readonly games: number;
  readonly added: number;
  readonly removed: number;
}

export interface CoversResult {
  readonly checked: number;
  /** Matched now by Discord, Steam or the name. */
  readonly found: number;
  /** Already matched, renewed by their id. */
  readonly renewed: number;
  readonly notFound: number;
  /** The catalogue ones with a cover at the end. */
  readonly withCover: number;
  readonly own: number;
  readonly ownWithCover: number;
  readonly requests: number;
}

export interface GameTask {
  readonly id: string;
  readonly type: GameTaskType;
  readonly status: 'running' | 'done' | 'failed';
  /** Where it's at, while it runs. */
  readonly phase: 'catalog' | 'covers' | null;
  readonly done: number | null;
  readonly total: number | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  /** Who launched it; null in the automatic sweep. */
  readonly startedBy: AdminPerson | null;
  readonly catalog: CatalogResult | null;
  readonly covers: CoversResult | null;
  /**
   * Why it failed, piece by piece, as values the panel says in its language. Only on a failed
   * task. (Up to 0.0.21 a task also carried `error`, a sentence in Spanish for the 0.0.20 panel;
   * the 0.0.21 panel falls back to it only when there are no `failures`.)
   */
  readonly failures?: readonly GameTaskFailure[];
}

/**
 * One reason a games task failed: in which step (`null`, the task as a whole), what happened
 * and, for an unexpected error, its technical message as it came (`detail`).
 */
export interface GameTaskFailure {
  readonly step: 'catalog' | 'covers' | null;
  readonly reason: 'cutOff' | 'unreachable' | 'noIgdbKeys' | 'failed';
  readonly detail: string | null;
}

export interface GameTasksState {
  readonly current: GameTask | null;
  readonly last: GameTask | null;
  /** Whether there are IGDB keys: without them, covers can't be searched. */
  readonly igdb: boolean;
  /** Whether there's somewhere to download the catalogue from (GAMES_CATALOG_URL). */
  readonly catalog: boolean;
}
