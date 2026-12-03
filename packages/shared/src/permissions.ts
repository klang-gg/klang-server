/**
 * Permissions. A 64-bit bitfield over `bigint` (docs/04-permisos.md).
 *
 * This module is **pure**: it doesn't talk to the database, nor to Valkey, nor to the
 * network. It receives what has already been read and returns a number. That purity is
 * what allows a test suite covering the whole algorithm without starting anything, and a
 * bug here isn't a misplaced button: it's a data leak.
 */

/** The bits, exactly as they are in docs/04. The gaps are on purpose. */
export const Permission = {
  VIEW_CHANNEL: 1n << 0n,
  SEND_MESSAGES: 1n << 1n,
  MANAGE_MESSAGES: 1n << 2n,
  ATTACH_FILES: 1n << 3n,
  ADD_REACTIONS: 1n << 4n,
  MENTION_EVERYONE: 1n << 5n,
  CONNECT: 1n << 6n,
  SPEAK: 1n << 7n,
  VIDEO: 1n << 8n,
  SCREEN_SHARE: 1n << 9n,
  MUTE_MEMBERS: 1n << 10n,
  DEAFEN_MEMBERS: 1n << 11n,
  MOVE_MEMBERS: 1n << 12n,
  PRIORITY_SPEAKER: 1n << 13n,
  /**
   * Pinning and unpinning messages (October 2026). Separate from `MANAGE_MESSAGES`, as
   * Discord does since 2025: pinning can be given to someone who shouldn't be able to delete
   * other people's things. It goes in the first free gap (14-19); migration 0016 gave it to
   * the roles and overwrites that already had `MANAGE_MESSAGES`, which was who pinned until then.
   */
  PIN_MESSAGES: 1n << 14n,
  /**
   * Opening public threads, from a message or standalone (Klang 0.0.24, docs/02, threads). In
   * the gap of the messages group; Discord has it in 35 (`CREATE_PUBLIC_THREADS`), translated
   * by `DISCORD_PERMISSION_MAP`. A channel one: it goes in overwrites. Migration 0069 gave it
   * to every `@everyone` that could already write.
   */
  CREATE_THREADS: 1n << 15n,
  /**
   * Writing in a channel's threads. `SEND_MESSAGES` isn't needed, as in Discord: a channel can
   * be closed and its threads left open. Discord's 38; given like `CREATE_THREADS`. In a thread
   * it's what decides writing (`threadPermissions`).
   */
  SEND_MESSAGES_IN_THREADS: 1n << 16n,
  /**
   * Using the bots' commands in a channel: the `/` ones of the composer and right click › Apps
   * (Klang 0.0.26, docs/12, 6.1). A permission of its own, like Discord's 31, so a channel can
   * let people write without letting them use commands, or the other way round (decision P2).
   * In the gap of the messages group (17). A channel one: it goes in overwrites. `@everyone`
   * has it by default; migration 0074 gave it to every `@everyone`, and to every role and
   * overwrite side that had `SEND_MESSAGES` (what bots read as this bit until then).
   */
  USE_APPLICATION_COMMANDS: 1n << 17n,
  /**
   * Seeing the server's stats and making your own dashboards (October 2026). The name and
   * the bit are Discord's (`VIEW_GUILD_INSIGHTS`, 19): a bot coming from there understands it
   * without a translation table. It's a server one, not a channel one (it doesn't go in
   * overwrites). Migration 0029 gave it to the roles that already had `MANAGE_GUILD`. The
   * shared dashboards also require `MANAGE_GUILD` (docs/04).
   */
  VIEW_GUILD_INSIGHTS: 1n << 19n,

  CREATE_INVITE: 1n << 20n,
  KICK_MEMBERS: 1n << 21n,
  BAN_MEMBERS: 1n << 22n,
  MANAGE_CHANNELS: 1n << 23n,
  MANAGE_ROLES: 1n << 24n,
  MANAGE_GUILD: 1n << 25n,
  MANAGE_NICKNAMES: 1n << 26n,
  CHANGE_NICKNAME: 1n << 27n,
  VIEW_AUDIT_LOG: 1n << 28n,
  /**
   * Uploading, renaming and deleting the server's emojis (October 2026). The name is
   * Discord's (`MANAGE_GUILD_EXPRESSIONS`): the day there are stickers, they'll go here too.
   * It goes after `VIEW_AUDIT_LOG`, in the management group; migration 0027 gave it to the
   * roles that already had `MANAGE_GUILD`. It's a server one, not a channel one: not in overwrites.
   */
  MANAGE_GUILD_EXPRESSIONS: 1n << 29n,
  /**
   * Timing someone out and removing the timeout (October 2026): Discord's *timeout*, with
   * its name. In the next free bit of the management group, not Discord's 40 (the
   * compatible layer translates bit by bit). It's a server one, not a channel one: not in
   * overwrites. What happens to someone timed out, in `computePermissions`.
   */
  MODERATE_MEMBERS: 1n << 30n,
  /**
   * Creating, editing, regenerating, deleting and seeing the URL of a channel's incoming
   * webhooks (Klang 0.0.23, docs/02, incoming webhooks). The next free bit of the management
   * group: Discord has it in 29, which here is `MANAGE_GUILD_EXPRESSIONS` (the compatible
   * layer translates it, `DISCORD_PERMISSION_MAP`). Unlike the three above, it's a channel one
   * too: it can be given or taken per channel with overwrites. No default role has it: the
   * owner and `ADMINISTRATOR` do.
   */
  MANAGE_WEBHOOKS: 1n << 31n,
  /**
   * Renaming, locking and deleting any thread, and writing in a locked one (Klang 0.0.24,
   * docs/02, threads). It opens the next management group (32); Discord's 34. A channel one:
   * it goes in overwrites. Migration 0069 gave it to every role with `MANAGE_MESSAGES`.
   */
  MANAGE_THREADS: 1n << 32n,

  /** Grants everything and skips the overwrites. */
  ADMINISTRATOR: 1n << 62n,
} as const;

export type PermissionName = keyof typeof Permission;

/**
 * Every permission that exists.
 *
 * It's computed by adding the declared bits and not with a mask of 64 ones: that way, when
 * a new permission is added, "all" includes it without anyone having to remember, and the
 * reserved gaps stay at zero.
 */
export const ALL_PERMISSIONS: bigint = Object.values(Permission).reduce(
  (all, bit) => all | bit,
  0n,
);

/** What the `@everyone` role of a new server comes with. */
export const DEFAULT_EVERYONE_PERMISSIONS: bigint =
  Permission.VIEW_CHANNEL |
  Permission.SEND_MESSAGES |
  Permission.ATTACH_FILES |
  Permission.ADD_REACTIONS |
  Permission.CREATE_THREADS |
  Permission.SEND_MESSAGES_IN_THREADS |
  Permission.USE_APPLICATION_COMMANDS |
  Permission.CONNECT |
  Permission.SPEAK |
  Permission.VIDEO |
  Permission.SCREEN_SHARE |
  Permission.CREATE_INVITE |
  Permission.CHANGE_NICKNAME;

export function has(permissions: bigint, permission: bigint): boolean {
  return (permissions & permission) === permission;
}

/** The names of the permissions a bitfield contains. For debugging and auditing. */
export function namesOf(permissions: bigint): PermissionName[] {
  return (Object.keys(Permission) as PermissionName[]).filter((name) =>
    has(permissions, Permission[name]),
  );
}

export interface Overwrite {
  readonly allow: bigint;
  readonly deny: bigint;
}

export interface Role {
  readonly id: string;
  readonly permissions: bigint;
  /** Higher is higher. `@everyone` is always 0. */
  readonly position: number;
}

export interface MemberContext {
  readonly userId: string;
  /** The member's roles, **without** `@everyone`. */
  readonly roles: readonly Role[];
  /**
   * Until when they're timed out (ms since 1970; `guild_members.communication_disabled_until`),
   * or nothing. In the past it's as if they weren't: it expires on its own (docs/04, timeouts).
   */
  readonly timedOutUntil?: number | null | undefined;
}

/** The only thing someone timed out keeps: seeing the channels and reading their history. */
/**
 * Overwrites a channel can have (docs/04, overwrites; 0.0.22): plenty for a role and a few
 * people each, and what lets every reader of a channel's overwrites take them all.
 */
export const MAX_OVERWRITES_PER_CHANNEL = 500;

export const TIMED_OUT_PERMISSIONS: bigint = Permission.VIEW_CHANNEL;

/**
 * What someone timed out keeps in **their own open ticket** (19 October 2026; docs/04,
 * timeouts): besides seeing, writing, attaching and reacting, so they
 * can appeal or explain themselves. It's what the ticket gives whoever opens it
 * (`TICKET_PERMISSIONS`); like the rest, it's intersected with what their overwrites
 * allow, so it never gives them anything the channel wouldn't give them without a timeout.
 */
export const TIMED_OUT_OWN_TICKET_PERMISSIONS: bigint =
  Permission.VIEW_CHANNEL |
  Permission.SEND_MESSAGES |
  Permission.ATTACH_FILES |
  Permission.ADD_REACTIONS;

/** Whether someone is timed out now (without checking whether they're the owner or an admin: the calculation does that). */
export function isTimedOut(member: Partial<MemberContext>, now: number = Date.now()): boolean {
  return member.timedOutUntil != null && member.timedOutUntil > now;
}

/**
 * Until when a permission calculation for this person is valid with nothing changing in the
 * database: the end of their timeout if timed out, or `null` (until something invalidates
 * it). It's what the API's and the gateway's caches use so as not to serve an expired timeout.
 */
export function permissionsValidUntil(
  member: Partial<MemberContext>,
  now: number = Date.now(),
): number | null {
  return isTimedOut(member, now) ? (member.timedOutUntil ?? null) : null;
}

export interface GuildContext {
  readonly type: 'dm' | 'group' | 'server';
  readonly ownerId: string | null;
  readonly everyoneRole: Role;
}

export interface ChannelContext {
  /** By role or member id, as they are in `channel_overwrites`. */
  readonly overwrites: ReadonlyMap<string, Overwrite>;
  /**
   * The overwrites of the category the channel is in, if it's in one (docs/04, category
   * inheritance). They're applied **before** the channel's, which win. A category has no
   * parent: when asking for a category's permissions it goes empty.
   */
  readonly parentOverwrites?: ReadonlyMap<string, Overwrite> | undefined;
  /**
   * If the channel is an **open** ticket, who opened it (`tickets.opened_by`); in any other
   * channel, or with the ticket closed, nothing. It only changes something for someone timed
   * out: in their own open ticket they keep `TIMED_OUT_OWN_TICKET_PERMISSIONS` (step 8).
   * Whoever doesn't pass it stays strict: someone timed out only sees.
   */
  readonly ticketOpenedBy?: string | null | undefined;
  /**
   * Only when the permissions asked for are a **thread's** (docs/02, threads): whether it's
   * locked. The rest of the context is then its parent channel's (`overwrites` its overwrites,
   * `parentOverwrites` its category's): a thread has no overwrites of its own and doesn't
   * inherit like a channel in a category. The result goes through `threadPermissions`.
   */
  readonly thread?: { readonly locked: boolean } | undefined;
}

/**
 * What someone can do in a DM.
 *
 * Everything except what makes no sense without roles: administering, kicking and banning.
 * Pinning messages, yes: in a private conversation nobody is above anybody.
 * Whoever is blocked loses `SEND_MESSAGES`, `CONNECT`, `PIN_MESSAGES` and `ADD_REACTIONS`:
 * no writing, no calling, no pinning (pinning leaves a notice in the conversation, which is
 * another way of writing), no reacting (a reaction reaches the other too, since 0.0.22),
 * which is what's needed for a block to mean something (docs/04).
 *
 * Using commands too (0.0.26): a bot's commands work in the DM with it (`contexts` 1,
 * `BOT_DM`), and a closed DM loses them like writing (using one is another way of writing).
 */
const DM_PERMISSIONS: bigint =
  Permission.VIEW_CHANNEL |
  Permission.SEND_MESSAGES |
  Permission.ATTACH_FILES |
  Permission.ADD_REACTIONS |
  Permission.PIN_MESSAGES |
  Permission.USE_APPLICATION_COMMANDS |
  Permission.CONNECT |
  Permission.SPEAK |
  Permission.VIDEO |
  Permission.SCREEN_SHARE;

/**
 * What whoever has a closed DM loses (block or privacy): no writing, no calling, no pinning,
 * no reacting and no commands.
 */
export const BLOCKED_LOSES: bigint =
  Permission.SEND_MESSAGES |
  Permission.CONNECT |
  Permission.PIN_MESSAGES |
  Permission.ADD_REACTIONS |
  Permission.USE_APPLICATION_COMMANDS;

/**
 * In a group, inviting too. Renaming and kicking are only the owner's. No commands: a bot is
 * never in a group, and Discord's `PRIVATE_CHANNEL` context (user-installed apps) is out of
 * 0.0.26 (docs/07).
 */
const GROUP_PERMISSIONS: bigint =
  (DM_PERMISSIONS & ~Permission.USE_APPLICATION_COMMANDS) | Permission.CREATE_INVITE;

const GROUP_OWNER_PERMISSIONS: bigint =
  GROUP_PERMISSIONS | Permission.MANAGE_GUILD | Permission.KICK_MEMBERS;

export interface ComputeOptions {
  readonly member: MemberContext;
  readonly guild: GuildContext;
  readonly channel?: ChannelContext | undefined;
  /**
   * DMs only: whether the DM is closed for the viewer, because of a block or because of what
   * the other person chose in "Who can send you direct messages" (docs/02). In a
   * server it means nothing and is ignored.
   */
  readonly blocked?: boolean | undefined;
  /**
   * The time used to check whether someone is timed out (ms). By default, now; the tests
   * set it.
   */
  readonly now?: number | undefined;
}

/**
 * Someone's effective permissions, in a guild or in one of its channels.
 *
 * The order of the steps is docs/04's and **isn't reordered**. The role overwrites step
 * first accumulates the `deny`s and the `allow`s separately and applies them in one block:
 * doing it one by one leaves the result at the mercy of iteration order, which is how this
 * becomes non-deterministic and starts failing only on Tuesdays.
 */
export function computePermissions(options: ComputeOptions): bigint {
  const { member, guild, channel } = options;

  // DMs and groups have neither roles nor overwrites: it's a fixed table, and it goes in
  // here and not in a separate system so that whoever asks "can they?" has a single door
  // to knock on.
  if (guild.type !== 'server') {
    if (guild.type === 'dm') {
      return options.blocked === true ? DM_PERMISSIONS & ~BLOCKED_LOSES : DM_PERMISSIONS;
    }
    return guild.ownerId === member.userId ? GROUP_OWNER_PERMISSIONS : GROUP_PERMISSIONS;
  }

  // 1. The owner can do everything.
  if (guild.ownerId === member.userId) return ALL_PERMISSIONS;

  // 2. Base: @everyone's permissions.
  let perms = guild.everyoneRole.permissions;

  // 3. OR of all the member's roles.
  for (const role of member.roles) perms |= role.permissions;

  // 4. ADMINISTRATOR grants everything and ends here, without looking at overwrites. Nor
  // the timeout: it doesn't affect the owner or the administrator (docs/04, timeouts).
  if (has(perms, Permission.ADMINISTRATOR)) return ALL_PERMISSIONS;

  const timedOut = isTimedOut(member, options.now);

  if (!channel) return timedOut ? perms & TIMED_OUT_PERMISSIONS : perms;

  // 5-7. First the category layer and then the channel's, each with its three steps
  // (@everyone, roles in a block, the member). The channel's goes after and that's why it
  // wins: a channel without its own overwrites inside a closed category stays closed, and
  // it's opened with an overwrite on the channel itself.
  if (channel.parentOverwrites !== undefined) {
    perms = applyLayer(perms, channel.parentOverwrites, member, guild);
  }
  perms = applyLayer(perms, channel.overwrites, member, guild);

  // Without VIEW_CHANNEL, the rest of the permissions on that channel don't exist: someone
  // "being able to write" in a channel they don't see is a contradiction, and letting it
  // through is exactly the slip that leaks an event to whoever shouldn't see it.
  if (!has(perms, Permission.VIEW_CHANNEL)) return 0n;

  // 8. Timed out: seeing and reading, nothing else. After the overwrites, so none of them
  // gives back what the timeout takes away. The only exception, their own open ticket: there
  // they can also write, attach and react (to appeal), and no management.
  if (timedOut) {
    const inOwnTicket = channel.ticketOpenedBy != null && channel.ticketOpenedBy === member.userId;
    perms &= inOwnTicket ? TIMED_OUT_OWN_TICKET_PERMISSIONS : TIMED_OUT_PERMISSIONS;
  }

  return channel.thread === undefined ? perms : threadPermissions(perms, channel.thread);
}

/**
 * A thread's permissions from its parent channel's (docs/02 and docs/04, threads): the same,
 * except writing. Inside a thread `SEND_MESSAGES` stands for "can write **here**", so the whole
 * message pipeline (sending, editing, the composer) asks the same bit in a channel and in a
 * thread:
 *
 * - it comes from `SEND_MESSAGES_IN_THREADS` and not from the channel's `SEND_MESSAGES` (a
 *   channel can be closed and its threads open, as in Discord);
 * - in a locked thread, only with `MANAGE_THREADS` too.
 *
 * Everything else (seeing, attaching, reacting, pinning, managing messages, mentioning
 * everyone) is the parent's as it is. Pure, and applied after the timeout, so someone timed
 * out (who only keeps `VIEW_CHANNEL`) can't write in a thread either.
 */
export function threadPermissions(parent: bigint, thread: { readonly locked: boolean }): bigint {
  const canWrite =
    has(parent, Permission.SEND_MESSAGES_IN_THREADS) &&
    (!thread.locked || has(parent, Permission.MANAGE_THREADS));
  return canWrite ? parent | Permission.SEND_MESSAGES : parent & ~Permission.SEND_MESSAGES;
}

/**
 * Whether someone can rename a thread (docs/04): `MANAGE_THREADS`, or whoever opened it while
 * they can write in it. `permissions` are the thread's (`threadPermissions`): its owner, timed
 * out or with the thread locked, can't rename it either.
 */
export function canRenameThread(
  permissions: bigint,
  thread: { readonly ownerId: string | null },
  userId: string,
): boolean {
  if (has(permissions, Permission.MANAGE_THREADS)) return true;
  return (
    thread.ownerId !== null &&
    thread.ownerId === userId &&
    has(permissions, Permission.SEND_MESSAGES)
  );
}

/**
 * A layer of overwrites (the category's or the channel's), in docs/04's order:
 *
 * 5. @everyone's: first deny, then allow;
 * 6. the member's roles', accumulated and applied in one block;
 * 7. the member's own, which has the last word **within the layer**.
 */
function applyLayer(
  inputPerms: bigint,
  overwrites: ReadonlyMap<string, Overwrite>,
  member: MemberContext,
  guild: GuildContext,
): bigint {
  let perms = inputPerms;

  const everyoneOw = overwrites.get(guild.everyoneRole.id);
  if (everyoneOw) {
    perms &= ~everyoneOw.deny;
    perms |= everyoneOw.allow;
  }

  let roleDeny = 0n;
  let roleAllow = 0n;
  for (const role of member.roles) {
    const ow = overwrites.get(role.id);
    if (ow) {
      roleDeny |= ow.deny;
      roleAllow |= ow.allow;
    }
  }
  perms &= ~roleDeny;
  perms |= roleAllow;

  const memberOw = overwrites.get(member.userId);
  if (memberOw) {
    perms &= ~memberOw.deny;
    perms |= memberOw.allow;
  }

  return perms;
}

/**
 * The overwrites a channel keeps when its category disappears (docs/04, category
 * inheritance): the channel's plus the inherited ones, in a single layer.
 *
 * Two layers don't always fit in one. If the channel has no overwrites of its own, they do:
 * the category is copied and the result is identical. If it has some, they're merged target
 * by target (denies add up; the channel's allows stay; an inherited allow is lost if the
 * channel denies that bit on any target) and the result never gives **more** than before to
 * anyone: at most it gives a bit less. Deleting a closed category can't expose what was
 * inside; if something falls short, it's opened by hand.
 */
export function flattenInheritance(
  category: ReadonlyMap<string, Overwrite>,
  channel: ReadonlyMap<string, Overwrite>,
): Map<string, Overwrite> {
  let channelDenies = 0n;
  for (const ow of channel.values()) channelDenies |= ow.deny;

  const result = new Map<string, Overwrite>();
  for (const target of new Set([...category.keys(), ...channel.keys()])) {
    const inherited = category.get(target);
    const own = channel.get(target);
    const deny = (inherited?.deny ?? 0n) | (own?.deny ?? 0n);
    const allow = (own?.allow ?? 0n) | ((inherited?.allow ?? 0n) & ~channelDenies);
    if (allow !== 0n || deny !== 0n) result.set(target, { allow, deny });
  }

  return result;
}

/**
 * The position of someone's highest role. The owner is above everything.
 *
 * It's what decides whether A can touch B: the hierarchy, not the permissions. Someone with
 * `BAN_MEMBERS` can't ban whoever is above them, nor themselves.
 */
export function highestPosition(member: MemberContext, guild: GuildContext): number {
  if (guild.ownerId === member.userId) return Number.POSITIVE_INFINITY;

  return member.roles.reduce((highest, role) => Math.max(highest, role.position), 0);
}

/**
 * Whether `actor` can act on `target` (kick, ban, change their roles).
 *
 * All three are needed: the permission, being above, and the other not being the owner. A
 * tie in position is **not** enough, or two people with the same role could kick each other.
 */
export function canActOn(
  actor: MemberContext,
  target: MemberContext,
  guild: GuildContext,
  permission: bigint,
): boolean {
  if (!isAbove(actor, target, guild)) return false;
  if (guild.ownerId === actor.userId) return true;

  const actorPerms = computePermissions({ member: actor, guild });
  return has(actorPerms, permission);
}

/**
 * The hierarchy alone, without looking at permissions: whether `actor` is above `target`.
 * Never over oneself nor over the owner; the owner, over everyone else. A tie isn't enough.
 *
 * Separate from `canActOn` because voice moderation looks at the permission **in the
 * channel** where the person is (a role can mute in one channel and not in another), not in the server.
 */
export function isAbove(actor: MemberContext, target: MemberContext, guild: GuildContext): boolean {
  if (actor.userId === target.userId) return false;
  if (guild.ownerId === target.userId) return false;
  if (guild.ownerId === actor.userId) return true;
  return highestPosition(actor, guild) > highestPosition(target, guild);
}

/**
 * Whether `actor` can touch a role.
 *
 * With `MANAGE_ROLES` you manage the roles **below** your own, never your own nor the ones
 * above: otherwise anyone with the permission would promote themselves to owner in two
 * clicks. `@everyone` is a role like any other for these purposes.
 */
export function canManageRole(actor: MemberContext, guild: GuildContext, role: Role): boolean {
  if (guild.ownerId === actor.userId) return true;

  const actorPerms = computePermissions({ member: actor, guild });
  if (!has(actorPerms, Permission.MANAGE_ROLES)) return false;

  return highestPosition(actor, guild) > role.position;
}

/**
 * Whether `actor` can time `target` out or remove their timeout (docs/04, timeouts).
 *
 * `MODERATE_MEMBERS` and being above in the hierarchy (`canActOn`: never oneself nor the
 * owner, and a tie isn't enough). Also, never whoever has `ADMINISTRATOR`: the timeout
 * wouldn't take anything from them and the interface would say yes. A timed-out actor
 * can't: their timeout takes away `MODERATE_MEMBERS` like everything else.
 */
export function canTimeOut(
  actor: MemberContext,
  target: MemberContext,
  guild: GuildContext,
  now: number = Date.now(),
): boolean {
  if (guild.type !== 'server') return false;
  if (!isAbove(actor, target, guild)) return false;

  const targetPerms = computePermissions({ member: target, guild, now });
  if (has(targetPerms, Permission.ADMINISTRATOR)) return false;
  if (guild.ownerId === actor.userId) return true;

  return has(computePermissions({ member: actor, guild, now }), Permission.MODERATE_MEMBERS);
}
