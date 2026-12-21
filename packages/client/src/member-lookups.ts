/**
 * Who came online in a server without being loaded, waiting to be requested by `userIds`
 * (Klang 0.0.32, docs/03, `REQUEST_MEMBERS`).
 *
 * The answer to `online` covers who was online when the list was opened; whoever connects after
 * arrives as a `PRESENCE_UPDATE` for a member the client doesn't have, and without their row they
 * neither show in "Online" nor count. Requesting each one at once would be a request per
 * presence: here they're gathered per server and go out together, **at most one request per
 * server every `LOOKUP_INTERVAL_MS`** and up to `MEMBERS_CHUNK_LIMIT` ids. The ones that don't
 * fit are dropped, not queued: they arrive with their next change or with the pages.
 *
 * Pure: the time comes from outside. The gateway client (gateway.ts) owns the timer and the
 * sending.
 */
import { MEMBERS_CHUNK_LIMIT } from '@klang/protocol';

/** The least time between two requests by id for the same server. */
export const LOOKUP_INTERVAL_MS = 3_000;

/**
 * How long the first one noted waits for others: a burst (several people connecting at once,
 * or the presences that arrive while the answer to `online` is on its way) goes in one request,
 * and whoever arrived in that answer is no longer requested.
 */
export const LOOKUP_GATHER_MS = 1_000;

/** One request by id: a server and who to ask for. */
export interface MemberLookup {
  readonly guildId: string;
  readonly userIds: readonly string[];
}

interface Pending {
  readonly ids: Set<string>;
  /** When the first one of this round was noted. */
  readonly since: number;
}

export class MemberLookups {
  private readonly pending = new Map<string, Pending>();
  /** When each server's last request went out. */
  private readonly lastSent = new Map<string, number>();

  /** Notes someone to request in a server. Beyond the cap of a request, it's dropped. */
  add(guildId: string, userId: string, now: number): void {
    const current = this.pending.get(guildId);
    if (!current) {
      this.pending.set(guildId, { ids: new Set([userId]), since: now });
      return;
    }
    if (current.ids.size < MEMBERS_CHUNK_LIMIT) current.ids.add(userId);
  }

  /** When a server's noted ones may go out. */
  private dueAt(guildId: string, pending: Pending): number {
    const last = this.lastSent.get(guildId);
    return Math.max(
      pending.since + LOOKUP_GATHER_MS,
      last === undefined ? 0 : last + LOOKUP_INTERVAL_MS,
    );
  }

  /** The requests that may go out now. They count as sent: whoever takes them sends them. */
  take(now: number): MemberLookup[] {
    const ready: MemberLookup[] = [];
    for (const [guildId, pending] of this.pending) {
      if (this.dueAt(guildId, pending) > now) continue;
      this.pending.delete(guildId);
      this.lastSent.set(guildId, now);
      ready.push({ guildId, userIds: [...pending.ids] });
    }
    // What went out long ago no longer holds anyone back: the map doesn't grow without end.
    for (const [guildId, sent] of this.lastSent) {
      if (sent + LOOKUP_INTERVAL_MS <= now && !this.pending.has(guildId)) {
        this.lastSent.delete(guildId);
      }
    }
    return ready;
  }

  /** How long until the next request may go out, or null if nobody is waiting. */
  wait(now: number): number | null {
    let soonest: number | null = null;
    for (const [guildId, pending] of this.pending) {
      const at = this.dueAt(guildId, pending);
      soonest = soonest === null ? at : Math.min(soonest, at);
    }
    return soonest === null ? null : Math.max(0, soonest - now);
  }

  /** A server that's gone (left, deleted): nothing of it is requested. */
  forget(guildId: string): void {
    this.pending.delete(guildId);
    this.lastSent.delete(guildId);
  }

  /** A connection that closes: whatever was waiting belonged to it. */
  clear(): void {
    this.pending.clear();
    this.lastSent.clear();
  }
}
