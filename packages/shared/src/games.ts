/**
 * Games: what someone is playing (docs/02, games; docs/03, presence).
 *
 * Here goes what the API, the gateway, the web and the desktop main process share, and that
 * can be tested without starting anything: the schemas, how Discord's public list is reduced to
 * what's needed, how each system's process lists are read and how a process is matched with a
 * catalogue game.
 */
import { z } from 'zod';

import { snowflakeSchema } from './user.js';

/** The longest a game name can be in the presence (catalogue ones, whole). */
export const ACTIVITY_NAME_MAX_LENGTH = 128;
/** The name each person gives a game of their own. */
export const USER_GAME_NAME_MAX_LENGTH = 64;
/** How many games a person can add (docs/02). */
export const USER_GAMES_LIMIT = 100;

/** No control characters: a name is painted on one line, in other people's lists. */
const NO_CONTROL = /^[^\p{Cc}]*$/u;

// --- Covers (IGDB) ---

/**
 * The `image_id` of an IGDB image (`co1wyy`, `mnljdjtrh44x4snmierh`): lowercase letters and
 * digits. The URL is built with it; a whole URL never travels, so nobody can sneak another
 * domain in here.
 */
export const igdbImageIdSchema = z.string().regex(/^[a-z0-9]{1,64}$/);

/**
 * The IGDB CDN sizes in use (api-docs.igdb.com, "Images"): `thumb` is a 90 px square cropped
 * to the centre, `cover_small` 90×128 and `cover_big` 264×374, both uncropped. With `_2x`,
 * double, for density-2 screens.
 */
export type CoverSize = 'thumb' | 'thumb_2x' | 'cover_small' | 'cover_big';

/** The only place where a cover URL is built (docs/09: `img-src` images.igdb.com). */
export const COVER_ORIGIN = 'https://images.igdb.com';

export function coverUrl(imageId: string, size: CoverSize = 'thumb'): string {
  return `${COVER_ORIGIN}/igdb/image/upload/t_${size}/${imageId}.jpg`;
}

/**
 * What someone is playing, as others see it. It travels in `PRESENCE_UPDATE`, in `READY` and
 * in `GUILD_MEMBERS_CHUNK` (docs/03).
 */
export const activitySchema = z.object({
  name: z.string(),
  /** The catalogue game, if it is one (an own one has none). */
  gameId: snowflakeSchema.nullable(),
  /** When it started: "25 min ago" comes from here. ISO 8601. */
  startedAt: z.string(),
  /**
   * The cover in IGDB (its `image_id`), or null if it has none. Set by the gateway, never the
   * client. Optional: gateways from before covers don't send it.
   */
  cover: igdbImageIdSchema.nullable().optional(),
});
export type Activity = z.infer<typeof activitySchema>;

export const userActivitySchema = activitySchema.extend({ userId: snowflakeSchema });
export type UserActivity = z.infer<typeof userActivitySchema>;

// --- What they have played (docs/02, `user_recent_games`) ---

/** How long a session has to last to count: opening a game by mistake doesn't count. */
export const MIN_SESSION_MINUTES = 3;
/** How many the profile shows. */
export const RECENT_GAMES_SHOWN = 10;
/** How many rows are stored per person at most: the oldest are deleted. */
export const RECENT_GAMES_STORED = 20;
/** What's older than this many days is neither shown nor stored. */
export const RECENT_GAMES_DAYS = 90;

/**
 * Whether a session that started at `from` and ends at `to` (Unix milliseconds) counts for
 * "what they have played". `from` is clamped like in the presence: never after `to`.
 */
export function sessionCounts(from: number, to: number): boolean {
  return to - Math.min(from, to) >= MIN_SESSION_MINUTES * 60_000;
}

/**
 * Whether two activities are the same game, as the history identifies it: by their catalogue
 * id and, for own ones, by the name.
 */
export function isSameGame(
  a: { readonly gameId: string | null; readonly name: string },
  b: { readonly gameId: string | null; readonly name: string },
): boolean {
  return a.gameId === null ? b.gameId === null && a.name === b.name : a.gameId === b.gameId;
}

/** A game someone has played: what and when, never how long. */
export const recentGameSchema = z.object({
  gameId: snowflakeSchema.nullable(),
  name: z.string(),
  cover: igdbImageIdSchema.nullable(),
  /** When the last session that counted ended. ISO 8601. */
  lastPlayedAt: z.string(),
});
export type RecentGame = z.infer<typeof recentGameSchema>;

/** `GET /users/:id/recent-games`: most recent first, ten at most. */
export const recentGamesSchema = z.object({ games: z.array(recentGameSchema) });
export type RecentGames = z.infer<typeof recentGamesSchema>;

/** A game's name, when setting or renaming it. */
export const userGameNameSchema = z
  .string()
  .trim()
  .min(1, { message: 'Enter a name.' })
  .max(USER_GAME_NAME_MAX_LENGTH, {
    message: `The name can’t be longer than ${String(USER_GAME_NAME_MAX_LENGTH)} characters.`,
  })
  .regex(NO_CONTROL, { message: 'That name has characters that can’t be displayed.' });

/** A process name, without a path and in lowercase: `minecraft.exe`. */
export const executableNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(128)
  .regex(/^[^\\/:*?"<>|\p{Cc}]+$/u, { message: 'That isn’t a program name.' });

/** A game someone has added to their account (`user_games`). */
export const userGameSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  executable: z.string(),
  gameId: snowflakeSchema.nullable(),
  createdAt: z.string(),
  /** Its cover in IGDB: the catalogue's if it's one of it, or the one found by its name. */
  cover: igdbImageIdSchema.nullable().optional(),
});
export type UserGame = z.infer<typeof userGameSchema>;

export const createUserGameSchema = z.object({
  name: userGameNameSchema,
  executable: executableNameSchema,
  /** If it's a catalogue one given another name. */
  gameId: snowflakeSchema.nullable().optional(),
});
export type CreateUserGameInput = z.infer<typeof createUserGameSchema>;

export const renameUserGameSchema = z.object({ name: userGameNameSchema });
export type RenameUserGameInput = z.infer<typeof renameUserGameSchema>;

// --- The catalogue ---

/** The system an executable is for, as Discord says it (and `process.platform`). */
export type GameOs = 'win32' | 'darwin' | 'linux';

export interface GameExecutable {
  /** The process name or the end of its path, in lowercase and with `/`. */
  readonly name: string;
  readonly os: GameOs;
}

/** A catalogue game, in the compact form the desktop app downloads. */
export interface CatalogGame {
  readonly id: string;
  readonly name: string;
  readonly executables: readonly GameExecutable[];
  /** The cover in IGDB, if it has one: your card's bar shows it without waiting for anyone. */
  readonly cover?: string;
}

/** `GET /api/v1/games/detectable`: what the desktop app needs to detect. */
export interface CompactCatalog {
  readonly games: readonly CatalogGame[];
}

/** A game from Discord's list, reduced to what's stored in `games`. */
export interface ReducedGame {
  readonly discordId: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly executables: readonly GameExecutable[];
  /** The Steam id (`third_party_skus`), if it carries one: IGDB is searched with it. */
  readonly steamAppId: number | null;
}

const SYSTEMS = new Set<string>(['win32', 'darwin', 'linux']);

const discordExecutableSchema = z.object({
  name: z.string(),
  os: z.string(),
  is_launcher: z.boolean().optional(),
  arguments: z.string().optional(),
});

const discordApplicationSchema = z.object({
  id: z.string().regex(/^\d{1,20}$/),
  name: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  executables: z.array(z.unknown()).optional(),
  third_party_skus: z.array(z.unknown()).optional(),
});

const discordSkuSchema = z.object({ distributor: z.string(), id: z.string() });

/** The first Steam id of a Discord application that is a real number. */
function steamIdOf(skus: readonly unknown[] | undefined): number | null {
  for (const raw of skus ?? []) {
    const sku = discordSkuSchema.safeParse(raw);
    if (!sku.success || sku.data.distributor !== 'steam' || !/^\d{1,9}$/.test(sku.data.id)) {
      continue;
    }
    const id = Number(sku.data.id);
    if (id > 0) return id;
  }
  return null;
}

/** In lowercase, with `/` and without Discord's `>` "exact name" mark. */
export function normalizeExecutable(name: string): string {
  return name
    .trim()
    .replace(/^>/, '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
}

/**
 * A list of detectable applications in Discord's format (GAMES_CATALOG_URL), reduced to what's
 * needed: id, name, aliases and executables per system.
 *
 * Left out are the executables that are no good for detecting: launchers (`is_launcher`:
 * opening the launcher isn't playing) and the ones that only differ by their arguments
 * (`hl2.exe -game tf` is Team Fortress 2 and `hl2.exe -game garrysmod`, another one), because
 * reading each process's command line is exactly what we don't want to do. And so, out go the
 * applications that are left with none. Whatever doesn't have the expected shape is skipped
 * instead of bringing down the whole import.
 */
export function reduceDiscordCatalog(list: unknown): ReducedGame[] {
  if (!Array.isArray(list)) throw new Error('The games list is not a list.');

  const seen = new Set<string>();
  const games: ReducedGame[] = [];

  for (const item of list) {
    const application = discordApplicationSchema.safeParse(item);
    if (!application.success || seen.has(application.data.id)) continue;

    const executables = new Map<string, GameExecutable>();
    for (const raw of application.data.executables ?? []) {
      const executable = discordExecutableSchema.safeParse(raw);
      if (!executable.success) continue;
      const { name, os, is_launcher: launcher, arguments: args } = executable.data;
      if (launcher === true || (args !== undefined && args.trim() !== '')) continue;
      if (!SYSTEMS.has(os)) continue;
      const normalized = normalizeExecutable(name);
      if (normalized === '' || normalized.length > 260) continue;
      executables.set(`${os}:${normalized}`, {
        name: normalized,
        os: os as GameOs,
      });
    }
    if (executables.size === 0) continue;

    seen.add(application.data.id);
    const name = application.data.name.trim().slice(0, ACTIVITY_NAME_MAX_LENGTH);
    games.push({
      discordId: application.data.id,
      name,
      aliases: [...new Set(application.data.aliases ?? [])]
        .map((alias) => alias.trim())
        .filter((alias) => alias !== '' && alias !== name)
        .slice(0, 10),
      executables: [...executables.values()],
      steamAppId: steamIdOf(application.data.third_party_skus),
    });
  }

  return games;
}

// --- Reading the processes ---

/** A running process, as detection sees it. */
export interface RunningProcess {
  readonly pid: number;
  /** The executable name, without a path and in lowercase. */
  readonly name: string;
  /** The whole path, in lowercase and with `/`, or null if the system doesn't give it without asking more. */
  readonly path: string | null;
}

function toProcess(pid: number, path: string): RunningProcess | null {
  const clean = path.replace(/\\/g, '/').toLowerCase().trim();
  const name = clean.slice(clean.lastIndexOf('/') + 1);
  if (name === '' || !Number.isInteger(pid) || pid <= 0) return null;
  return { pid, name, path: clean.includes('/') ? clean : null };
}

/**
 * The output of `tasklist /fo csv /nh` (Windows): `"juego.exe","1234","Console",…`. It only
 * gives the name: the path, when needed, is asked for separately and only for the doubtful ones.
 */
export function parseTasklist(output: string): RunningProcess[] {
  const processes: RunningProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const fields = /^"([^"]+)","(\d+)"/.exec(line);
    if (!fields?.[1] || !fields[2]) continue;
    const name = fields[1].trim().toLowerCase();
    const pid = Number(fields[2]);
    if (name !== '' && pid > 0) processes.push({ pid, name, path: null });
  }
  return processes;
}

/** A CSV line with quotes, as `tasklist` writes it. */
function csvFields(line: string): string[] {
  const fields: string[] = [];
  const pattern = /"((?:[^"]|"")*)"(?:,|$)/g;
  for (const chunk of line.matchAll(pattern)) fields.push((chunk[1] ?? '').replaceAll('""', '"'));
  return fields;
}

/** Windows programs that have a window and are never a game: the desktop and the system. */
const SYSTEM_PROGRAMS = new Set([
  'explorer.exe',
  'applicationframehost.exe',
  'textinputhost.exe',
  'shellexperiencehost.exe',
  'startmenuexperiencehost.exe',
  'searchhost.exe',
  'searchapp.exe',
  'systemsettings.exe',
  'lockapp.exe',
  'taskmgr.exe',
  'conhost.exe',
  'csrss.exe',
  'dwm.exe',
  'winlogon.exe',
  'nvidia share.exe',
  'nvcontainer.exe',
]);

/**
 * Windows programs with a window, from PowerShell's output (`Name|Title`, one line per process
 * with a main window, in UTF-8). It's what "Add" in Settings › Games uses: `tasklist /v` takes
 * 20-30 s (it asks every process for its title) and was cut off at 10, with the list empty
 * forever. `Get-Process` takes around 1 s.
 *
 * `ProcessName` comes without `.exe`: it's added, in lowercase, like the rest of detection.
 * `exclude`, the app's own ones.
 */
export function windowedPrograms(
  output: string,
  exclude: readonly string[] = [],
): { executable: string; name: string }[] {
  const excluded = new Set([...SYSTEM_PROGRAMS, ...exclude.map((e) => e.toLowerCase())]);
  const programs = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const cut = line.indexOf('|');
    if (cut <= 0) continue;
    const name = line.slice(0, cut).trim().toLowerCase();
    const title = line.slice(cut + 1).trim();
    if (name === '' || title === '') continue;
    const executable = name.endsWith('.exe') ? name : `${name}.exe`;
    if (excluded.has(executable) || programs.has(executable)) continue;
    programs.set(executable, title);
  }
  return [...programs].map(([executable, name]) => ({ executable, name }));
}

/**
 * The output of `tasklist /v /fo csv /nh` (Windows), reduced to the programs with a window
 * that can be added as a game: `{ executable, name }` with their window title.
 *
 * What has no window carries a filler title that depends on the Windows language (`N/A`,
 * `N/D`…): instead of guessing it, the most repeated one is taken, which is always that one.
 * `exclude`, the app's own ones (Klang isn't going to be added as a game).
 */
export function tasklistPrograms(
  output: string,
  exclude: readonly string[] = [],
): { executable: string; name: string }[] {
  const rows = output
    .split(/\r?\n/)
    .map(csvFields)
    .filter((fields) => fields.length >= 9)
    .map((fields) => ({
      executable: (fields[0] ?? '').trim().toLowerCase(),
      title: (fields.at(-1) ?? '').trim(),
    }));

  const counts = new Map<string, number>();
  for (const { title } of rows) counts.set(title, (counts.get(title) ?? 0) + 1);
  const filler = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const excluded = new Set([...SYSTEM_PROGRAMS, ...exclude.map((e) => e.toLowerCase())]);

  const programs = new Map<string, string>();
  for (const { executable, title } of rows) {
    if (title === '' || title === filler || executable === '' || excluded.has(executable)) continue;
    if (!programs.has(executable)) programs.set(executable, title);
  }
  return [...programs].map(([executable, name]) => ({ executable, name }));
}

/**
 * From a process's command line, the executable. On Linux, normally the first chunk is the
 * path; with Wine or Proton (Windows games), what matters is the `.exe`, which may come later
 * and with spaces in the path (`C:\Program Files\…`).
 */
export function executableFromCommand(command: string): string {
  const text = command.replace(/\\/g, '/').trim();
  const end = /\.exe(?=$|[\s"'])/i.exec(text);
  if (end) {
    const upTo = text.slice(0, end.index + 4);
    // From the last place where a path starts: after a space, a `/` or a drive.
    const starts = [...upTo.matchAll(/(?:^|[\s"'])((?:[a-z]:)?\/)/gi)];
    const start = starts.at(-1);
    if (start?.index !== undefined) {
      const from = start.index + (start[0].length - (start[1]?.length ?? 0));
      return upTo.slice(from);
    }
    return upTo.slice(upTo.lastIndexOf(' ') + 1);
  }
  return text.split(/\s/, 1)[0] ?? '';
}

/**
 * The output of `ps`: `  123 /path/to/game`. On macOS, `ps -A -o pid=,comm=` gives the
 * executable's path and nothing else (with its spaces: `/Applications/Dead by Daylight.app/…`);
 * on Linux, `ps -A -ww -o pid=,args=` gives the whole command (`ordenes: true`), because
 * `comm` is cut at 15 characters.
 */
export function parsePs(
  output: string,
  options: { readonly fullCommands: boolean },
): RunningProcess[] {
  const processes: RunningProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const fields = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!fields?.[1] || !fields[2]) continue;
    const command = fields[2].trim();
    // Kernel threads on Linux: `[kworker/0:1]`.
    if (command.startsWith('[')) continue;
    const process = toProcess(
      Number(fields[1]),
      options.fullCommands ? executableFromCommand(command) : command,
    );
    if (process) processes.push(process);
  }
  return processes;
}

// --- The real path of a macOS process launched by a script ---

/**
 * Whether the path came relative: on macOS, `ps -o comm` gives the path the process was
 * launched with, and many FNA or Mono games (Terraria) start from a script that runs
 * `./Terraria.bin.osx`. Without the `.app` in the path, the catalogue's bundle can't be seen.
 */
export function hasRelativePath(process: RunningProcess): boolean {
  return process.path !== null && !process.path.startsWith('/');
}

/** lsof writes the bytes it can't print as `\xNN` (an accent in UTF-8 is two of them). */
function unescapeLsof(text: string): string {
  return text.replace(/(?:\\x[0-9a-f]{2})+/gi, (escaped) =>
    new TextDecoder().decode(
      Uint8Array.from(
        escaped
          .split('\\x')
          .slice(1)
          .map((hex) => Number.parseInt(hex, 16)),
      ),
    ),
  );
}

/**
 * The output of `lsof -a -d txt -Fn -p <pid,pid,…>` (macOS): a `p<pid>` line opens each process
 * and an `n<path>` line follows for each file it has mapped as code (lsof may add an `f` line
 * before each one). Besides the executable there are `/usr/lib/dyld`, the shared cache and the
 * libraries, some of them inside the same `.app`: the executable is the one whose name is the
 * process's. Returns the real path of those found, in lowercase like the rest.
 */
export function parseLsofExecutables(
  output: string,
  processes: readonly RunningProcess[],
): Map<number, string> {
  const names = new Map(processes.map((p) => [p.pid, p.name]));
  const found = new Map<number, string>();
  let pid: number | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      const read = Number(line.slice(1));
      pid = Number.isInteger(read) && read > 0 ? read : null;
      continue;
    }
    if (!line.startsWith('n') || pid === null || found.has(pid)) continue;
    const name = names.get(pid);
    const path = unescapeLsof(line.slice(1).trim()).toLowerCase();
    if (name !== undefined && path.startsWith('/') && path.endsWith(`/${name}`)) {
      found.set(pid, path);
    }
  }
  return found;
}

/** Runs lsof for these PIDs and gives its output, even if some of them are gone by then. */
export type LsofRunner = (pids: readonly number[]) => Promise<string>;

/**
 * For macOS: gives the processes with a relative path their real one, asked to the system in a
 * single call for all the new ones. Each process is asked once while it lives (by PID and name:
 * a PID gets reused), and only if there are any: most passes don't call anything. If lsof
 * fails (it isn't there, it took too long), they stay as `ps` gave them and aren't asked again.
 */
export function realPathResolver(
  runLsof: LsofRunner,
): (processes: readonly RunningProcess[]) => Promise<RunningProcess[]> {
  const known = new Map<number, { readonly name: string; readonly path: string | null }>();
  return async (processes) => {
    const alive = new Set(processes.map((p) => p.pid));
    for (const pid of known.keys()) if (!alive.has(pid)) known.delete(pid);

    const missing = processes.filter(
      (p) => hasRelativePath(p) && known.get(p.pid)?.name !== p.name,
    );
    if (missing.length > 0) {
      let found = new Map<number, string>();
      try {
        found = parseLsofExecutables(await runLsof(missing.map((p) => p.pid)), missing);
      } catch {
        // Today's behaviour: the relative path, and the name, which is still compared.
      }
      for (const p of missing) known.set(p.pid, { name: p.name, path: found.get(p.pid) ?? null });
    }

    return processes.map((p) => {
      if (!hasRelativePath(p)) return p;
      const real = known.get(p.pid);
      return real?.name === p.name && real.path !== null ? { ...p, path: real.path } : p;
    });
  };
}

// --- Matching ---

/** A game someone has added, as detection needs it. */
export interface OwnGameToDetect {
  readonly name: string;
  readonly executable: string;
  readonly gameId: string | null;
  /** Its cover (the catalogue's or the one found for it by name). */
  readonly cover?: string | null | undefined;
}

interface Candidate {
  readonly gameId: string | null;
  readonly name: string;
  readonly cover: string | null;
  /** The path chunk that has to match, if the catalogue gives it. */
  readonly suffix: string | null;
  readonly own: boolean;
  /** It's a macOS application (`game.app`): the suffix goes in the middle of the path. */
  readonly bundle: boolean;
}

export interface GameIndex {
  /** By executable name (or `.app` bundle name, on macOS). */
  readonly byName: ReadonlyMap<string, readonly Candidate[]>;
  /** Names that several catalogue games share: without the path there's no telling which. */
  readonly ambiguous: ReadonlySet<string>;
}

/**
 * The systems whose executables are looked for on each one. On Linux also the Windows ones:
 * with Proton or Wine, a Windows game runs with its `.exe`.
 */
const MATCHING_SYSTEMS: Record<GameOs, ReadonlySet<GameOs>> = {
  win32: new Set(['win32']),
  darwin: new Set(['darwin']),
  linux: new Set(['linux', 'win32']),
};

/**
 * The index searched with: by executable name, which is the only thing `tasklist` gives without
 * asking more. The person's own ones go first: if they gave another name to a catalogue one,
 * theirs wins.
 */
export function indexGames(
  catalog: readonly CatalogGame[],
  own: readonly OwnGameToDetect[],
  system: GameOs,
): GameIndex {
  const byName = new Map<string, Candidate[]>();
  const gamesByName = new Map<string, Set<string>>();
  const matching = MATCHING_SYSTEMS[system];
  // The catalogue ones' covers, for own ones that are one of it with another name.
  const covers = new Map<string, string>();
  for (const game of catalog) if (game.cover) covers.set(game.id, game.cover);

  for (const ownGame of own) {
    const key = normalizeExecutable(ownGame.executable);
    if (key === '') continue;
    const candidate: Candidate = {
      gameId: ownGame.gameId,
      name: ownGame.name,
      cover:
        ownGame.cover ?? (ownGame.gameId === null ? null : (covers.get(ownGame.gameId) ?? null)),
      suffix: null,
      own: true,
      bundle: false,
    };
    byName.set(key, [candidate, ...(byName.get(key) ?? [])]);
  }

  for (const game of catalog) {
    for (const executable of game.executables) {
      if (!matching.has(executable.os)) continue;
      const name = normalizeExecutable(executable.name);
      const parts = name.split('/');
      // On macOS, a `.app` bundle is a folder: the process is what it carries inside.
      const bundle = executable.os === 'darwin' && parts.some((p) => p.endsWith('.app'));
      const key = bundle ? (parts.find((p) => p.endsWith('.app')) ?? '') : (parts.at(-1) ?? '');
      if (key === '') continue;
      const candidate: Candidate = {
        gameId: game.id,
        name: game.name,
        cover: game.cover ?? null,
        suffix: parts.length > 1 || bundle ? name : null,
        own: false,
        bundle,
      };
      byName.set(key, [...(byName.get(key) ?? []), candidate]);
      gamesByName.set(key, (gamesByName.get(key) ?? new Set()).add(game.id));
    }
  }

  const ambiguous = new Set(
    [...gamesByName].filter(([, games]) => games.size > 1).map(([key]) => key),
  );
  return { byName, ambiguous };
}

/** The `.app` bundle of a macOS path: `/applications/game.app/contents/macos/game`. */
function bundleOf(path: string | null): string | null {
  if (path === null) return null;
  return /\/([^/]+\.app)\/contents\/macos\//.exec(path)?.[1] ?? null;
}

function pathMatches(path: string, candidate: Candidate): boolean {
  if (candidate.suffix === null) return true;
  if (candidate.bundle) return path.includes(`/${candidate.suffix}/`);
  return path === candidate.suffix || path.endsWith(`/${candidate.suffix}`);
}

/** What was found: the game and the process that gives it away. */
export interface GameMatch {
  readonly name: string;
  readonly gameId: string | null;
  /** Its cover in IGDB, or null. */
  readonly cover: string | null;
  /** The executable name (without a path): what's stored if it's renamed. */
  readonly executable: string;
  readonly pid: number;
}

export interface MatchResult {
  readonly game: GameMatch | null;
  /**
   * Processes whose path would be needed to decide: on Windows, the ones named like an
   * executable that several games share (`game.exe`). They're asked for separately, once per
   * process.
   */
  readonly missingPaths: readonly number[];
}

/** From most to least reliable: what the person said, what was checked with the path, the rest. */
type Reliability = 3 | 2 | 1;

function fit(
  index: GameIndex,
  process: RunningProcess,
): { candidate: Candidate; reliability: Reliability } | 'path-missing' | null {
  const keys = [process.name, bundleOf(process.path)].filter((c) => c !== null);
  let pathMissing = false;

  for (const key of keys) {
    const candidates = index.byName.get(key);
    if (!candidates) continue;

    const own = candidates.find((c) => c.own);
    if (own) return { candidate: own, reliability: 3 };

    const withPath = candidates.filter((c) => c.suffix !== null);
    const withoutPath = candidates.filter((c) => c.suffix === null);
    const ambiguous = index.ambiguous.has(key);

    if (process.path !== null) {
      const checked = withPath.find((c) => pathMatches(process.path ?? '', c));
      if (checked) return { candidate: checked, reliability: 2 };
    } else if (withPath.length > 0) {
      // Without a path: if the name belongs to a single game, that's enough
      // (`valorant-win64-shipping.exe` isn't called that anywhere else). If several share
      // it, it has to be checked.
      const single = withPath[0];
      if (!ambiguous && single) return { candidate: single, reliability: 1 };
      pathMissing = true;
      continue;
    }

    // The ones that don't ask for a path: they're valid if there's only one game with that
    // name without it.
    const gamesWithoutPath = new Set(withoutPath.map((c) => c.gameId));
    const only = withoutPath[0];
    if (gamesWithoutPath.size === 1 && only) return { candidate: only, reliability: 1 };
  }

  return pathMissing ? 'path-missing' : null;
}

/**
 * What's being played, among the running processes.
 *
 * If the previous one is still open, it stays: with two games open, the presence can't keep
 * jumping from one to the other on every round. Otherwise, the most reliable one, and on a tie
 * the one open the longest (the lowest PID, the closest thing without asking more).
 */
export function matchProcesses(
  index: GameIndex,
  processes: readonly RunningProcess[],
  previous: { readonly pid: number; readonly executable: string } | null = null,
): MatchResult {
  const missingPaths: number[] = [];
  let best: { match: GameMatch; reliability: Reliability } | null = null;

  for (const process of processes) {
    const result = fit(index, process);
    if (result === null) continue;
    if (result === 'path-missing') {
      missingPaths.push(process.pid);
      continue;
    }
    const match: GameMatch = {
      name: result.candidate.name,
      gameId: result.candidate.gameId,
      cover: result.candidate.cover,
      executable: process.name,
      pid: process.pid,
    };
    if (process.pid === previous?.pid && process.name === previous.executable) {
      return { game: match, missingPaths: [] };
    }
    if (
      !best ||
      result.reliability > best.reliability ||
      (result.reliability === best.reliability && process.pid < best.match.pid)
    ) {
      best = { match, reliability: result.reliability };
    }
  }

  return { game: best?.match ?? null, missingPaths };
}
