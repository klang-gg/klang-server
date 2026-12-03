/**
 * Matching one of our games with one from IGDB, without network (docs/02, game covers).
 *
 * The rule of all this: **better no cover than another game's**. That's why, from more to
 * less reliable, and stopping as soon as something is doubtful:
 *
 * 1. By another store's id (Discord's, if IGDB had it, which today it doesn't; Steam's).
 *    It's the reliable one: it's the same product.
 * 2. By the exact name, once normalized (lowercase, no accents, no ™ nor punctuation).
 *    First our name against theirs; then, with aliases (ours against their name, or ours
 *    against their alternative names). Only the ones released on computer (Windows,
 *    macOS, Linux): it's the only thing the desktop detects.
 *
 * In IGDB many names repeat (Hades from 2020 and one from 1995, the Minecraft port, the
 * Dooms). Among those of the same step the tie is broken like this, and if it can't be,
 * none (nor does it go down to the next one, which is less reliable):
 *
 * - out go the editions and ports of another one that's also there (`version_parent`,
 *   `parent_game`);
 * - the only one that isn't an edition; the only one that's a main game;
 * - the one people actually know: the one with at least 10 ratings and ten times more
 *   than the next (Hades from 2020, 1,782; the 1995 one, none). Two popular Dooms are left
 *   without a cover.
 *
 * Always out: DLCs, packs, mods, episodes, seasons and updates: they're named like the
 * game and have their own cover.
 */

/** An IGDB game, with what's needed to decide. */
export interface IgdbGame {
  readonly id: number;
  readonly name: string;
  /** The alternative names that came up in the search (not necessarily all of them). */
  readonly alternativeNames: readonly string[];
  /** IGDB's `game_type` (formerly `category`): 0 is a main game. */
  readonly gameType: number | null;
  /** Whether it's an edition of another one (`version_parent`). */
  readonly versionOf: number | null;
  /** Whether it's a port, an expansion or part of another one (`parent_game`). */
  readonly parentGame?: number | null;
  /** `platforms`: IGDB ids, or null if it doesn't say. */
  readonly platforms?: readonly number[] | null;
  /** `total_rating_count`: how many have rated it (critics and people). */
  readonly ratingCount?: number;
  /** Its cover's `image_id`. */
  readonly cover: string | null;
}

/** Also cached as JSON in Valkey (`igdb:name:v1:*`). */
export interface IgdbMatch {
  readonly igdbId: number;
  readonly cover: string | null;
}

/**
 * The `game_type`s that are never the game (IGDB's `game_types`, checked): 1 DLC, 3 game
 * bundle, 5 mod, 6 episode, 7 season, 13 pack or addon and 14 update. Valid: 0 main, 2
 * expansion, 4 standalone expansion, 8 remake, 9 remaster, 10 expanded game, 11 port and
 * 12 fork.
 */
const TYPES_THAT_ARE_NOT_THE_GAME = new Set([1, 3, 5, 6, 7, 13, 14]);

/** The computer platforms in IGDB: 6 Windows, 14 Mac and 3 Linux. */
const COMPUTER_PLATFORMS = new Set([3, 6, 14]);

/** To pick by popularity: a minimum, and ten times more than the next one. */
const MIN_RATINGS = 10;
const TIMES_MORE = 10;

/**
 * Words that, alone, don't say which game it is. Discord's list has some named like that,
 * and in IGDB there will always be another one with the same name.
 */
const TOO_GENERIC = new Set([
  'app',
  'beta',
  'client',
  'demo',
  'editor',
  'game',
  'games',
  'juego', // spanish-ok: a generic game name, in several languages
  'launcher',
  'online',
  'play',
  'server',
  'setup',
  'test',
  'tools',
  'unity',
  'update',
]);

/**
 * The name, for comparing: no accents nor marks (™ ® ©), lowercase, `&` as "and" and any
 * punctuation as a space. "Tom Clancy’s Rainbow Six® Siege" and "Tom Clancy's Rainbow Six
 * Siege" end up equal; "Half-Life 2" and "Half-Life" don't.
 */
export function normalizeName(name: string): string {
  return (
    name
      // Before decomposing: NFKD turns ™ into "TM".
      .replace(/[™®©℠]/g, '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
  );
}

/** A name that isn't enough to know which game it is: too short, only numbers or generic. */
export function isAmbiguous(normalized: string): boolean {
  const letters = normalized.replace(/ /g, '');
  // In Chinese, Japanese or Korean, two characters are already a name ("原神").
  const minimum = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
    letters,
  )
    ? 2
    : 3;
  if (letters.length < minimum) return true;
  if (/^[\d ]+$/.test(normalized)) return true;
  return TOO_GENERIC.has(normalized);
}

/** The names one of our games is searched by: its own and its aliases, without the doubtful ones. */
export function searchNames(name: string, aliases: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const candidate of [name, ...aliases]) {
    const key = normalizeName(candidate);
    if (key === '' || isAmbiguous(key) || seen.has(key)) continue;
    seen.add(key);
    names.push(candidate.trim());
  }
  return names;
}

/** Of several with the same name, the one it is (see above); if it can't be known, none. */
export function breakTie(candidates: readonly IgdbGame[]): IgdbGame | null {
  let left = [...new Map(candidates.map((c) => [c.id, c])).values()];
  if (left.length <= 1) return left[0] ?? null;

  // Editions and ports of another one that's also there: the game is the other one.
  const ids = new Set(left.map((c) => c.id));
  left = left.filter(
    (c) =>
      !(c.versionOf !== null && ids.has(c.versionOf)) &&
      !(c.parentGame != null && ids.has(c.parentGame)),
  );
  if (left.length === 1) return left[0] ?? null;

  for (const criterion of [
    (c: IgdbGame) => c.versionOf === null,
    (c: IgdbGame) => c.gameType === 0,
  ]) {
    const matching = left.filter(criterion);
    if (matching.length === 1) return matching[0] ?? null;
    if (matching.length > 1) left = matching;
  }

  const byRatings = [...left].sort((a, b) => (b.ratingCount ?? 0) - (a.ratingCount ?? 0));
  const [first, second] = byRatings;
  const firstRatings = first?.ratingCount ?? 0;
  if (
    first &&
    firstRatings >= MIN_RATINGS &&
    (second?.ratingCount ?? 0) * TIMES_MORE <= firstRatings
  ) {
    return first;
  }
  return null;
}

const hasValidType = (game: IgdbGame): boolean =>
  game.gameType === null || !TYPES_THAT_ARE_NOT_THE_GAME.has(game.gameType);

/** Whether it was released on computer. Without platforms in IGDB, it's taken as fine. */
const isOnComputer = (game: IgdbGame): boolean =>
  game.platforms == null ||
  game.platforms.length === 0 ||
  game.platforms.some((p) => COMPUTER_PLATFORMS.has(p));

/** By another store's id: the IGDB games it leads to, with the tie broken. */
export function pickBySource(candidates: readonly IgdbGame[]): IgdbMatch | null {
  const chosen = breakTie(candidates.filter(hasValidType));
  return chosen ? { igdbId: chosen.id, cover: chosen.cover } : null;
}

/**
 * By the name. `candidates`, the IGDB games that came up when searching its names (more
 * may come, from other games of the same batch: they're filtered here).
 */
export function pickByName(
  ours: { readonly name: string; readonly aliases?: readonly string[] },
  candidates: readonly IgdbGame[],
): IgdbMatch | null {
  const name = normalizeName(ours.name);
  const aliases = new Set(
    (ours.aliases ?? []).map(normalizeName).filter((a) => a !== '' && !isAmbiguous(a)),
  );
  aliases.delete(name);
  const nameIsValid = name !== '' && !isAmbiguous(name);
  if (!nameIsValid && aliases.size === 0) return null;

  const valid = candidates.filter((c) => hasValidType(c) && isOnComputer(c));
  const theirName = (c: IgdbGame): string => normalizeName(c.name);
  const theirAlternatives = (c: IgdbGame): Set<string> =>
    new Set(c.alternativeNames.map(normalizeName));

  const steps: ((c: IgdbGame) => boolean)[] = [
    // Our name, their name.
    (c) => nameIsValid && theirName(c) === name,
    // Our aliases against their name, or our name against their alternatives.
    (c) => aliases.has(theirName(c)) || (nameIsValid && theirAlternatives(c).has(name)),
  ];

  for (const fits of steps) {
    const ofThisStep = valid.filter(fits);
    if (ofThisStep.length === 0) continue;
    // If the tie can't be broken, it's doubtful: neither this one nor the ones below, which are more so.
    const chosen = breakTie(ofThisStep);
    return chosen ? { igdbId: chosen.id, cover: chosen.cover } : null;
  }
  return null;
}
