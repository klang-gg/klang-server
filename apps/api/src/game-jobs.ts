/**
 * The game catalog's tasks (docs/01, games): the automatic sweep and what the team
 * launches from the panel, which is the same by hand.
 *
 * - `sweep`: every six hours it checks whether it's due (one instance per round); once a
 *   week it downloads Discord's list with its ETag, and then the covers that are due.
 * - `sync` (panel): Discord's whole list, even if the ETag says it's the same, and
 *   the covers that are due.
 * - `covers` (panel): looks for the missing ones, even if they were checked recently.
 * - `renew` (panel): all of them again (the command's `--all`). It takes a minute.
 *
 * **One at a time across all APIs**, with a Valkey lock that lasts two minutes and renews
 * on a heartbeat every 30 s while running: if the API stops halfway, the lock expires by
 * itself and the task is considered cut off (`readTaskStatus`), instead of staying "running"
 * forever. What it has done so far and the last one that finished also live in Valkey: if
 * it's wiped, the panel doesn't know which was the last one, and nothing else happens.
 *
 * Why a task failed goes as values (`failures`), which the panel says in its language.
 */
import {
  generate,
  type AdminPerson,
  type CoversResult,
  type GameTask,
  type GameTaskFailure,
  type GameTaskType,
} from '@klang/shared';
import { Valkey } from 'iovalkey';

import { env } from './env.js';
import { importCatalog, refreshCovers, isRefreshDue } from './games.js';
import type { PassOptions, CoverSummary } from './igdb/covers.js';
import { igdb } from './igdb/index.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

/** Who's running a task now (its id). Both the sweep and the panel take it. */
export const TASK_LOCK = 'games:task:lock';
/** The task running now and the last one that finished, as JSON. */
export const CURRENT_TASK = 'games:task:current';
const LAST = 'games:task:last';
/** Pub/sub: something changed (progress, end). The panel hears it through `GET /games/tasks/events`. */
const TASKS_CHANNEL = 'games:tasks';
/**
 * One instance per sweep round: almost six hours, and it isn't released. A 0.0.21 API still
 * running while 0.0.22 deploys takes this one and the lock by these same names too (and their
 * 0.0.20 names, which nobody takes anymore), so a plain `SET NX` keeps them one at a time.
 */
const ROUND = 'games:catalog:lock';

const LOCK_TTL_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
/** How often progress is written, at most. */
const PROGRESS_MS = 1000;
/** How often the sweep checks whether it's due. */
const EVERY_MS = 6 * 60 * 60 * 1000;
/** The first check, shortly after starting: on a new database, the catalog is empty. */
const FIRST_MS = 30 * 1000;

const RENEW_IF_MINE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE_IF_MINE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
/** Takes a lock for `ttlMs` if nobody holds it. */
async function take(lock: string, id: string, ttlMs: number): Promise<boolean> {
  return (await valkey.set(lock, id, 'PX', ttlMs, 'NX')) === 'OK';
}

/** Tells whoever's listening (the panel, in any API) that the status changed. */
function notify(): void {
  void valkey.publish(TASKS_CHANNEL, '1').catch(() => undefined);
}

const listeners = new Set<() => void>();
let subscriber: Valkey | null = null;

/**
 * Calls `onChange` every time a task progresses or finishes, in any API. A single
 * subscribed connection per process, opened with the first listener. Returns how to stop
 * listening.
 */
export function subscribeToTasks(onChange: () => void): () => void {
  if (!subscriber) {
    subscriber = new Valkey(env.VALKEY_URL);
    subscriber.on('message', () => {
      for (const listener of listeners) listener();
    });
    // A notice twice only reads the state twice: no dedupe needed.
    subscriber.subscribe(TASKS_CHANNEL).catch((error: unknown) => {
      logger.warn({ err: error }, 'games: cannot listen to the tasks channel');
    });
  }
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function stored(task: GameTask): string {
  return JSON.stringify(task);
}

function parse(value: string | null): GameTask | null {
  if (value === null) return null;
  try {
    return JSON.parse(value) as GameTask;
  } catch {
    return null;
  }
}

/** The one running now and the last one that finished. A "running" one without a lock, cut off. */
export async function readTaskStatus(): Promise<{
  current: GameTask | null;
  last: GameTask | null;
}> {
  const [current, last, owner] = await Promise.all([
    valkey.get(CURRENT_TASK).then(parse),
    valkey.get(LAST).then(parse),
    valkey.get(TASK_LOCK),
  ]);
  if (current && owner !== current.id) {
    const cutOff: GameTask = {
      ...current,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      failures: [{ step: null, reason: 'cutOff', detail: null }],
    };
    await valkey.multi().set(LAST, stored(cutOff)).del(CURRENT_TASK).exec();
    notify();
    logger.warn({ task: current.id, kind: current.type }, 'games: a task was left halfway');
    return { current: null, last: cutOff };
  }
  return { current: current, last: last };
}

function coversResult(r: CoverSummary): CoversResult {
  return {
    checked: r.checked,
    found: r.byDiscord + r.bySteam + r.byName,
    renewed: r.refreshed,
    notFound: r.notFound,
    withCover: r.withCover,
    own: r.ownGames,
    ownWithCover: r.ownGamesWithCover,
    requests: r.requests,
  };
}

/** A `fetch` that doesn't get through says "fetch failed": it's said what it is. */
function unreachable(error: unknown): boolean {
  return (
    error instanceof Error && (error.message === 'fetch failed' || error.name === 'TimeoutError')
  );
}

/** A failure as a value, for the panel to say in its language. */
function failureOf(step: GameTaskFailure['step'], error: unknown): GameTaskFailure {
  if (unreachable(error)) return { step, reason: 'unreachable', detail: null };
  return {
    step,
    reason: 'failed',
    detail: error instanceof Error ? error.message : String(error),
  };
}

/** This process's one, if one is running: to mark it cut off when stopping. */
let inThisProcess: GameTask | null = null;

/** Which games the covers of this process's tasks are limited to (see `narrowTasks`). */
let narrowed: (() => NonNullable<PassOptions['onlyThese']>) | undefined;

/**
 * Only for the tests, like `setIgdbClient`: the tasks launched in this process look for
 * covers only of the games it says (`PassOptions.onlyThese`). The tests launch tasks
 * with a fake IGDB against the development database, and without this they recorded the
 * developer's real games as checked. `undefined` removes it.
 */
export function narrowTasks(
  onlyThese: (() => NonNullable<PassOptions['onlyThese']>) | undefined,
): void {
  narrowed = onlyThese;
}

/** A task's work, with the lock already taken. Never throws. */
async function run(initial: GameTask): Promise<GameTask> {
  let task = initial;
  inThisProcess = task;
  let writtenAt = 0;
  const record = async (change: Partial<GameTask>, now = false): Promise<void> => {
    task = { ...task, ...change };
    inThisProcess = task;
    if (!now && Date.now() - writtenAt < PROGRESS_MS) return;
    writtenAt = Date.now();
    await valkey.set(CURRENT_TASK, stored(task)).catch(() => undefined);
    notify();
  };
  const progress = (phase: 'catalog' | 'covers') => (done: number, total: number) => {
    void record({ phase: phase, done: done, total });
  };
  const heartbeat = setInterval(() => {
    void valkey
      .eval(RENEW_IF_MINE, 1, TASK_LOCK, task.id, String(LOCK_TTL_MS))
      .catch(() => undefined);
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const failures: GameTaskFailure[] = [];
  let didSomething = false;
  try {
    // 1. Discord's list: the sweep, if it's due; the panel, always.
    const withCatalog = task.type === 'sweep' || task.type === 'sync';
    if (withCatalog && env.GAMES_CATALOG_URL !== '') {
      if (task.type === 'sync' || (await isRefreshDue())) {
        await record({ phase: 'catalog', done: null, total: null }, true);
        try {
          const catalog = await importCatalog({
            force: task.type === 'sync',
            onProgress: progress('catalog'),
          });
          didSomething ||= catalog.status === 'updated';
          await record({ catalog: catalog }, true);
          logger.info(catalog, 'games: catalog refreshed');
        } catch (error) {
          // Without the list, covers are still looked for: they're of what's already there.
          failures.push(failureOf('catalog', error));
          logger.warn({ err: error }, 'games: could not refresh the catalog');
        }
      }
    }

    // 2. The covers.
    const client = igdb();
    if (client) {
      await record({ phase: 'covers', done: null, total: null }, true);
      try {
        const summary = await refreshCovers(client, {
          all: task.type === 'renew',
          missingOnly: task.type === 'covers',
          onProgress: progress('covers'),
          ...(narrowed ? { onlyThese: narrowed() } : {}),
        });
        didSomething ||= summary.checked + summary.ownGames > 0;
        await record({ covers: coversResult(summary) }, true);
        if (summary.checked + summary.ownGames > 0) logger.info(summary, 'games: covers refreshed');
      } catch (error) {
        failures.push(failureOf('covers', error));
        logger.warn({ err: error }, 'games: could not refresh the covers');
      }
    } else if (task.type === 'covers' || task.type === 'renew') {
      failures.push({ step: 'covers', reason: 'noIgdbKeys', detail: null });
    }
  } catch (error) {
    failures.push(failureOf(null, error));
  } finally {
    clearInterval(heartbeat);
  }

  const final: GameTask = {
    ...task,
    status: failures.length === 0 ? 'done' : 'failed',
    phase: null,
    done: null,
    total: null,
    finishedAt: new Date().toISOString(),
    ...(failures.length === 0 ? {} : { failures }),
  };
  inThisProcess = null;
  try {
    // A sweep with nothing to do (almost all its rounds) doesn't hide the real last one.
    const remember = final.type !== 'sweep' || didSomething || failures.length > 0;
    const multi = valkey.multi().del(CURRENT_TASK);
    if (remember) multi.set(LAST, stored(final));
    await multi.exec();
    await valkey.eval(RELEASE_IF_MINE, 1, TASK_LOCK, final.id);
    notify();
  } catch (error) {
    // If Valkey doesn't answer, the lock expires by itself and the read marks it cut off.
    logger.warn({ err: error }, 'games: could not record how a task ended');
  }
  return final;
}

/**
 * Starts a task if there's no other one running in any API. Returns the freshly started
 * task and the promise of how it ends, or null if the lock is already taken.
 */
export async function startTask(
  type: GameTaskType,
  startedBy: AdminPerson | null,
): Promise<{ task: GameTask; finished: Promise<GameTask> } | null> {
  const id = generate().toString();
  if (!(await take(TASK_LOCK, id, LOCK_TTL_MS))) return null;
  const task: GameTask = {
    id,
    type: type,
    status: 'running',
    phase: null,
    done: null,
    total: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy: startedBy,
    catalog: null,
    covers: null,
  };
  await valkey.set(CURRENT_TASK, stored(task));
  notify();
  return { task, finished: run(task) };
}

/**
 * When the API stops: the task running here is marked cut off right away, without waiting
 * for its lock to expire.
 */
export async function cutOffThisProcessTask(): Promise<void> {
  const task = inThisProcess;
  if (!task) return;
  inThisProcess = null;
  const cutOff: GameTask = {
    ...task,
    status: 'failed',
    finishedAt: new Date().toISOString(),
    failures: [{ step: null, reason: 'cutOff', detail: null }],
  };
  try {
    await valkey.multi().set(LAST, stored(cutOff)).del(CURRENT_TASK).exec();
    await valkey.eval(RELEASE_IF_MINE, 1, TASK_LOCK, task.id);
    notify();
  } catch {
    // If it can't, the read will mark it cut off when the lock expires.
  }
}

/**
 * The sweep: every six hours it checks whether it's due (one instance per round), with the
 * same lock as the panel's, so if a panel task is running the round is skipped (that task
 * already does the same). If Discord or IGDB fail, what was there stays and it's tried on
 * the next one.
 */
export function scheduleGameCatalog(): () => void {
  if (env.GAMES_CATALOG_URL === '' && igdb() === null) return () => undefined;

  const pass = async (): Promise<void> => {
    if (!(await take(ROUND, generate().toString(), EVERY_MS - 60_000))) return;
    const started = await startTask('sweep', null);
    if (started) await started.finished;
  };
  const launch = (): void => {
    pass().catch((error: unknown) => {
      logger.warn({ err: error }, 'games: the sweep could not start; it will be retried');
    });
  };

  const first = setTimeout(launch, FIRST_MS);
  const every = setInterval(launch, EVERY_MS);
  first.unref();
  every.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
