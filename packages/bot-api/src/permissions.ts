/**
 * Permissions on the bots' side (docs/04, "Bots: traducir los permisos", and docs/12, 9.3).
 *
 * Bots speak Discord's bits: in the install link, in `/api/v10` and in the bot gateway. Klang
 * doesn't renumber its own: it translates at the edge, with the table of `@klang/shared`
 * (`DISCORD_PERMISSION_MAP`, the one the template importer uses) read in both directions, and
 * keeps the Discord bits it has no pair for in the `compat_*` columns, which **never grant
 * anything**: Klang's resolver doesn't read them.
 */
import {
  DISCORD_PERMISSION_MAP,
  DiscordPermission,
  type DiscordPermissionName,
  flattenInheritance,
  fromDiscordPermissions,
  type Overwrite,
  Permission,
} from '@klang/shared';

import { compatId, roleIdToApi, type GuildIdContext } from './ids.js';

const DISCORD_NAMES = Object.keys(DiscordPermission) as DiscordPermissionName[];

/** Every bit Discord defines (0 to 52, without 47). */
export const ALL_DISCORD_BITS: bigint = DISCORD_NAMES.reduce(
  (all, name) => all | DiscordPermission[name],
  0n,
);

/** The Discord bits with a Klang pair (32 of them since 0.0.26: `USE_APPLICATION_COMMANDS`). */
export const TRANSLATED_DISCORD_BITS: bigint = DISCORD_NAMES.filter(
  (name) => DISCORD_PERMISSION_MAP[name].length > 0,
).reduce((all, name) => all | DiscordPermission[name], 0n);

/** The Discord bits without a Klang pair (20 of them): they go to `compat_*` as they are. */
export const UNTRANSLATED_DISCORD_BITS: bigint = ALL_DISCORD_BITS & ~TRANSLATED_DISCORD_BITS;

/**
 * Each Klang bit with the Discord bit it goes out as: the shared table read backwards.
 * `VIDEO` and `SCREEN_SHARE` both go out as `STREAM`.
 */
const KLANG_TO_DISCORD: readonly (readonly [bigint, bigint])[] = DISCORD_NAMES.flatMap((name) =>
  DISCORD_PERMISSION_MAP[name].map(
    (klang) => [Permission[klang], DiscordPermission[name]] as const,
  ),
);

/**
 * The Discord bits without a pair that are **synthesized** on the way out when nobody wrote
 * them (`compat` is `NULL`): docs/04's table. `always` is `USE_EXTERNAL_EMOJIS`: in Klang anyone
 * uses the emojis of a server they're in, so every non-empty bitfield carries it (and an
 * overwrite never does: it neither grants nor takes it away).
 */
export const SYNTHESIZED_BITS: readonly {
  readonly name: DiscordPermissionName;
  readonly bit: bigint;
  /** The Klang bits that give it: any of them. Empty with `always`. */
  readonly from: bigint;
  readonly always: boolean;
}[] = [
  synthesized('EMBED_LINKS', Permission.SEND_MESSAGES),
  synthesized('SEND_POLLS', Permission.SEND_MESSAGES),
  synthesized('READ_MESSAGE_HISTORY', Permission.VIEW_CHANNEL),
  synthesized('USE_VAD', Permission.SPEAK),
  synthesized('CREATE_GUILD_EXPRESSIONS', Permission.MANAGE_GUILD_EXPRESSIONS),
  // `bypassesSlowmode` (@klang/shared): who manages messages or channels doesn't wait.
  synthesized('BYPASS_SLOWMODE', Permission.MANAGE_MESSAGES | Permission.MANAGE_CHANNELS),
  {
    name: 'USE_EXTERNAL_EMOJIS',
    bit: DiscordPermission.USE_EXTERNAL_EMOJIS,
    from: 0n,
    always: true,
  },
];

function synthesized(name: DiscordPermissionName, from: bigint) {
  return { name, bit: DiscordPermission[name], from, always: false };
}

/** The 7 synthesized bits, together. */
export const SYNTHESIZED_DISCORD_BITS: bigint = SYNTHESIZED_BITS.reduce(
  (all, entry) => all | entry.bit,
  0n,
);

/**
 * Whether the bitfield is someone's or a role's permissions, or one side (`allow` or `deny`)
 * of an overwrite. Only `USE_EXTERNAL_EMOJIS` cares: it's in every permission set and in no
 * overwrite.
 */
export type BitsKind = 'permissions' | 'overwrite';

/**
 * Klang permissions → Discord bits: **what goes out** (docs/12, 9.3).
 *
 * - each Klang bit, to its Discord bit; `STREAM` with `VIDEO` **or** `SCREEN_SHARE`;
 * - the 20 Discord bits without a pair come from `compat` if it isn't `null` (a bot already wrote
 *   them, and reads back the same number); if it's `null`, the 7 synthesized ones are deduced from
 *   Klang's and the other 13 are zero.
 */
export function toDiscordBits(
  klang: bigint,
  compat: bigint | null,
  kind: BitsKind = 'permissions',
): bigint {
  let out = 0n;
  for (const [klangBit, discordBit] of KLANG_TO_DISCORD) {
    if ((klang & klangBit) !== 0n) out |= discordBit;
  }
  if (compat !== null) return out | (compat & UNTRANSLATED_DISCORD_BITS);
  for (const entry of SYNTHESIZED_BITS) {
    const given = entry.always
      ? kind === 'permissions' && klang !== 0n
      : (klang & entry.from) !== 0n;
    if (given) out |= entry.bit;
  }
  return out;
}

/**
 * Discord bits → Klang permissions and what to keep in `compat_*`: **what comes in**.
 *
 * `klang` is `fromDiscordPermissions` (`STREAM` → `VIDEO | SCREEN_SHARE`); `compat` is the
 * Discord bits without a pair, as they came. Bits Discord doesn't define are dropped.
 * `toDiscordBits(klang, compat)` gives back the same number.
 */
export function fromDiscordBits(discord: bigint): { klang: bigint; compat: bigint } {
  const known = discord & ALL_DISCORD_BITS;
  return { klang: fromDiscordPermissions(known), compat: known & UNTRANSLATED_DISCORD_BITS };
}

/**
 * Permissions Klang's resolver computed (a member's, in a channel or in the server; the
 * `app_permissions` of 0.0.26) as a bot reads them: Klang's bits and the synthesized ones,
 * never `compat` (it grants nothing). Exact, unlike the flattened overwrites.
 */
export function resolvedDiscordBits(klang: bigint): bigint {
  return toDiscordBits(klang, null);
}

/** A bitfield as Discord's JSON carries it: a decimal string. */
export function permissionString(bits: bigint): string {
  return bits.toString();
}

/**
 * A Discord bitfield as it comes in a body or a link (`permissions=`): a decimal string or a
 * safe integer, from 0 up. `null` if it isn't one.
 */
export function parsePermissionBits(raw: unknown): bigint | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  if (typeof raw !== 'string' || !/^\d{1,20}$/.test(raw)) return null;
  const bits = BigInt(raw);
  return bits < 1n << 64n ? bits : null;
}

// --- Overwrites ----------------------------------------------------------------------------

/**
 * A channel overwrite as Klang stores it (`channel_overwrites`), with its compat columns.
 * `id` is the role's or the member's internal id.
 */
export interface OverwriteSource {
  readonly id: string;
  readonly type: 'role' | 'member';
  readonly allow: bigint;
  readonly deny: bigint;
  readonly compatAllow?: bigint | null | undefined;
  readonly compatDeny?: bigint | null | undefined;
}

/**
 * The overwrites a bot sees on a channel (docs/12, 9.2): a bot that computes permissions from
 * `permission_overwrites` only reads the channel's, so the category's and the channel's go
 * **flattened** into one layer with `flattenInheritance` (@klang/shared): never more than Klang
 * gives, at most a bit less. The `compat_*` bits are flattened with the same rule. Without a
 * category, the channel's as they are.
 */
export function flattenOverwrites(
  category: readonly OverwriteSource[] | null | undefined,
  channel: readonly OverwriteSource[],
): OverwriteSource[] {
  if (category === null || category === undefined || category.length === 0) return [...channel];

  const inherited = new Map(category.map((ow) => [ow.id, ow]));
  const own = new Map(channel.map((ow) => [ow.id, ow]));
  const klang = flattenInheritance(klangLayer(category), klangLayer(channel));
  // Every target, with its type (the channel's wins, though a target keeps its type anyway).
  const targets = new Map<string, OverwriteSource['type']>();
  for (const ow of [...category, ...channel]) targets.set(ow.id, ow.type);

  let ownCompatDenies = 0n;
  for (const ow of channel) ownCompatDenies |= ow.compatDeny ?? 0n;

  const result: OverwriteSource[] = [];
  for (const [id, type] of targets) {
    const parent = inherited.get(id);
    const mine = own.get(id);
    const flat = klang.get(id);
    const anyCompat =
      parent?.compatAllow != null ||
      parent?.compatDeny != null ||
      mine?.compatAllow != null ||
      mine?.compatDeny != null;
    const compatDeny = (parent?.compatDeny ?? 0n) | (mine?.compatDeny ?? 0n);
    const compatAllow =
      (mine?.compatAllow ?? 0n) | ((parent?.compatAllow ?? 0n) & ~ownCompatDenies);
    if (flat === undefined && compatAllow === 0n && compatDeny === 0n) continue;
    result.push({
      id,
      type,
      allow: flat?.allow ?? 0n,
      deny: flat?.deny ?? 0n,
      compatAllow: anyCompat ? compatAllow : null,
      compatDeny: anyCompat ? compatDeny : null,
    });
  }
  return result;
}

function klangLayer(overwrites: readonly OverwriteSource[]): Map<string, Overwrite> {
  return new Map(overwrites.map((ow) => [ow.id, { allow: ow.allow, deny: ow.deny }]));
}

/** An overwrite in Discord's shape (`type` 0 role, 1 member; bits as strings). */
export interface ApiOverwrite {
  id: string;
  type: 0 | 1;
  allow: string;
  deny: string;
}

/**
 * An overwrite as a bot reads it: `@everyone`'s with the guild's id, the bits translated
 * (`toDiscordBits` in overwrite mode) and the compat ones from its columns.
 */
export function toApiOverwrite(context: GuildIdContext, overwrite: OverwriteSource): ApiOverwrite {
  const isRole = overwrite.type === 'role';
  return {
    id: isRole ? roleIdToApi(context, overwrite.id) : compatId(overwrite.id),
    type: isRole ? 0 : 1,
    allow: permissionString(
      toDiscordBits(overwrite.allow, overwrite.compatAllow ?? null, 'overwrite'),
    ),
    deny: permissionString(
      toDiscordBits(overwrite.deny, overwrite.compatDeny ?? null, 'overwrite'),
    ),
  };
}

/**
 * An overwrite a bot writes (`allow`, `deny` in Discord's bits) as Klang stores it: Klang's
 * bits and the compat columns. For the management routes after 0.0.25; written on the channel,
 * or on the category if it's a category (docs/12, 9.2).
 */
export function fromApiOverwriteBits(
  allow: bigint,
  deny: bigint,
): { allow: bigint; deny: bigint; compatAllow: bigint; compatDeny: bigint } {
  const allowed = fromDiscordBits(allow);
  const denied = fromDiscordBits(deny);
  return {
    allow: allowed.klang,
    deny: denied.klang,
    compatAllow: allowed.compat,
    compatDeny: denied.compat,
  };
}
