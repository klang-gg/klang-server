/**
 * Each server's AutoMod rules, already compiled, in this process's memory (docs/02,
 * AutoMod).
 *
 * It's what lets a message be checked without touching Postgres: with the entry warm,
 * `de()` returns the compiled rules right away (without a promise) and the check takes
 * microseconds. Without an entry, one query by `(guild_id, id)`, which the message path
 * launches at the same time as the Valkey limit. A server without rules is also stored
 * (empty): it's the usual case, and it can't cost one query per message.
 *
 * **Invalidation**, like the access cache and with the same notice (`access:invalidate`):
 * changing a rule drops that server's rules in this API right away and in the others
 * through Valkey; and every change to the server's structure (a deleted channel or role)
 * too, because `registerCache` subscribes it to access-cache.ts's notices. A load that
 * started before an invalidation isn't stored.
 *
 * **Safety net**: after `REFRESH_MS` what's there is still served and reloaded in the
 * background, in case some notice got lost; and if the subscription drops, everything is
 * emptied when it comes back (access-cache.ts does it with all the registered ones).
 */
import { asc, eq, schema } from '@klang/db';
import {
  EMPTY_AUTOMOD,
  AUTOMOD_MAX_RULES,
  compileAutomod,
  parseAutomodActions,
  parseAutomodConfig,
  type CompiledAutomod,
  type AutomodRuleToCompile,
} from '@klang/shared';

import { registerCache, type CacheScope, type Forgettable } from '../access-cache.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { logger } from '../logger.js';

/** After this, what's stored is still used but reloaded in the background. */
const REFRESH_MS = 5 * 60_000;
/** Servers at most; when going over, the least recently used ones go. */
const MAX_ENTRIES = 20_000;

interface Entry {
  readonly automod: CompiledAutomod;
  readonly loadedAt: number;
}

export class AutomodCache implements Forgettable {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<CompiledAutomod>>();
  private generation = 0;

  constructor(
    private readonly load: (guildId: bigint) => Promise<CompiledAutomod>,
    private readonly refreshMs = REFRESH_MS,
    private readonly maxEntries = MAX_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /**
   * A server's compiled rules: as they are if present (the path of almost every message,
   * without waiting for anything), or the promise of loading them.
   */
  get(guildId: bigint): CompiledAutomod | Promise<CompiledAutomod> {
    const key = guildId.toString();
    const entry = this.entries.get(key);
    if (entry) {
      // The most used, at the end: that way the first one is the least recently used.
      this.entries.delete(key);
      this.entries.set(key, entry);
      if (this.now() - entry.loadedAt > this.refreshMs && !this.inFlight.has(key)) {
        this.fetch(key, guildId).catch((error: unknown) => {
          logger.warn({ err: error, guildId: key }, 'automod: could not reload the rules');
        });
      }
      return entry.automod;
    }
    return this.inFlight.get(key) ?? this.fetch(key, guildId);
  }

  private fetch(key: string, guildId: bigint): Promise<CompiledAutomod> {
    const generation = this.generation;
    const promise = this.load(guildId)
      .then((automod) => {
        // Something was invalidated while loading: what was loaded may be from before the change.
        if (generation === this.generation) this.store(key, automod);
        return automod;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  private store(key: string, automod: CompiledAutomod): void {
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { automod, loadedAt: this.now() });
  }

  /** A server's entry or, without a server, everything. A user's scope doesn't concern it. */
  forget(scope: CacheScope | null): void {
    if (scope !== null && scope.guildId === undefined) return;
    this.generation++;
    if (scope?.guildId === undefined) {
      this.entries.clear();
      this.inFlight.clear();
      return;
    }
    this.entries.delete(scope.guildId);
    this.inFlight.delete(scope.guildId);
  }
}

/** A server's rules, read and validated: the invalid ones are left out. */
export async function rulesToCompile(guildId: bigint): Promise<AutomodRuleToCompile[]> {
  const r = schema.automodRules;
  const rows = await db
    .select()
    .from(r)
    .where(eq(r.guildId, guildId))
    .orderBy(asc(r.id))
    .limit(AUTOMOD_MAX_RULES * 2);
  const rules: AutomodRuleToCompile[] = [];
  for (const row of rows) {
    const config = parseAutomodConfig(row.type, row.config);
    const actions = parseAutomodActions(row.actions);
    if (config === null || actions === null) {
      logger.warn(
        { guildId: guildId.toString(), rule: row.id.toString() },
        'automod: unreadable rule',
      );
      continue;
    }
    rules.push({
      id: row.id.toString(),
      name: row.name,
      type: row.type,
      enabled: row.enabled,
      config,
      actions,
      exemptRoleIds: row.exemptRoleIds.map(String),
      exemptChannelIds: row.exemptChannelIds.map(String),
    });
  }
  return rules;
}

async function loadCompiled(guildId: bigint): Promise<CompiledAutomod> {
  const rules = await rulesToCompile(guildId);
  return rules.length === 0 ? EMPTY_AUTOMOD : compileAutomod(rules, [env.WEB_ORIGIN]);
}

/** This process's one, subscribed to the invalidation notices. */
export const automodCache = registerCache(new AutomodCache(loadCompiled));
