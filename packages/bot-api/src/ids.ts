/**
 * Ids on the bots' side (docs/12, 11.1): what goes out is always the compatible id, and what
 * comes in can be either. The offset and its three functions live in `@klang/shared`
 * (snowflake.ts); this is the part that touches text and payloads.
 */
import { COMPAT_ID_OFFSET, fromAnyId, toCompatId } from '@klang/shared';

/** A snowflake as text: 1 to 20 digits. */
const ID_TEXT = /^\d{1,20}$/;

/** An internal id (a `bigint` or its decimal string, as Klang's payloads carry it) → its compatible id, as a string. */
export function compatId(id: string | bigint): string {
  return toCompatId(typeof id === 'bigint' ? id : BigInt(id)).toString();
}

/** The same, letting `null` (and `undefined`) through as `null`. */
export function compatIdOrNull(id: string | bigint | null | undefined): string | null {
  return id === null || id === undefined ? null : compatId(id);
}

/**
 * An id that came in from a bot (a route, a query, a body, a gateway payload), compatible or
 * internal, as text or as a number → the internal one, or `null` if it isn't an id (the caller
 * answers 404 or 400). A number is only taken when it's a safe integer: a 19-digit id read by
 * `JSON.parse` has already lost its last digits (`parseJsonBody` keeps them).
 */
export function internalId(raw: string | number | bigint): bigint | null {
  if (typeof raw === 'bigint') return fromAnyId(raw);
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? fromAnyId(BigInt(raw)) : null;
  }
  return ID_TEXT.test(raw) ? fromAnyId(BigInt(raw)) : null;
}

/** `internalId` as the decimal string Klang's code uses, or `null`. */
export function internalIdString(raw: string | number | bigint): string | null {
  return internalId(raw)?.toString() ?? null;
}

// --- Ids inside text ---------------------------------------------------------------------

/**
 * The ids a text can carry, as Discord writes them: a person (`<@id>`, and `<@!id>`, the old
 * form with a nickname), a role (`<@&id>`), a channel (`<#id>`) and a custom emoji
 * (`<:name:id>`, `<a:name:id>`). Group 1 is everything before the id, group 2 the id.
 */
const TEXT_ID = /<(@!?|@&|#|a?:[A-Za-z0-9_]{2,32}:)(\d{1,20})>/g;

/**
 * What's inside code isn't a mention: it's what someone is showing (the same rule as
 * `parseMentions` and the emojis in `@klang/shared`). It's skipped in both directions, so
 * translating in and then out gives back the same text.
 */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

function mapTextIds(
  text: string,
  map: (id: bigint) => bigint | null,
  prefixOf: (prefix: string) => string,
): string {
  if (!text.includes('<')) return text;
  let out = '';
  let from = 0;
  const translate = (part: string): string =>
    part.replace(TEXT_ID, (whole, prefix: string, digits: string) => {
      const mapped = map(BigInt(digits));
      return mapped === null ? whole : `<${prefixOf(prefix)}${mapped.toString()}>`;
    });
  for (const code of text.matchAll(CODE)) {
    out += translate(text.slice(from, code.index)) + code[0];
    from = code.index + code[0].length;
  }
  return out + translate(text.slice(from));
}

/**
 * A bot's text as Klang stores it: every id in a mention, a channel or an emoji, compatible or
 * internal, to the internal one, and `<@!id>` as `<@id>` (the same mention; Klang only reads
 * the short one). What isn't an id of ours stays as written.
 */
export function textIdsToInternal(text: string): string {
  return mapTextIds(text, fromAnyId, (prefix) => (prefix === '@!' ? '@' : prefix));
}

/**
 * A stored text as a bot reads it: every internal id to the compatible one. An id that's
 * already compatible (someone typed it in the app) or past a `bigint` stays as it is, so this is
 * idempotent and the inverse of `textIdsToInternal`.
 */
export function textIdsToCompat(text: string): string {
  return mapTextIds(
    text,
    (id) => (id < COMPAT_ID_OFFSET ? toCompatId(id) : null),
    (prefix) => prefix,
  );
}

// --- The @everyone role -----------------------------------------------------------------

/**
 * What the role ids need: in Discord, `@everyone`'s id is the guild's own id (libraries look it
 * up that way), and in Klang it's a role with its own id. So `@everyone` goes out with the
 * guild's id and comes back in as its role.
 */
export interface GuildIdContext {
  readonly guildId: string;
  readonly everyoneRoleId: string;
}

/** A Klang role id as a bot sees it (`@everyone` → the guild's compatible id). */
export function roleIdToApi(context: GuildIdContext, roleId: string): string {
  return compatId(roleId === context.everyoneRoleId ? context.guildId : roleId);
}

/** A role id from a bot → the internal Klang one (the guild's id → `@everyone`), or `null`. */
export function roleIdFromApi(
  context: GuildIdContext,
  raw: string | number | bigint,
): string | null {
  const id = internalIdString(raw);
  if (id === null) return null;
  return id === context.guildId ? context.everyoneRoleId : id;
}

// --- JSON bodies ---------------------------------------------------------------------------

/**
 * `JSON.parse`, but integers that don't fit in a double come back as their exact text. Some
 * libraries (discord.py, for one) send snowflakes as JSON numbers, and a plain `JSON.parse`
 * rounds a 19-digit id. It uses the parse's source text (Node 22); where that isn't available,
 * it behaves as a plain `JSON.parse`. Throws `SyntaxError` like it (the route answers `50109`).
 */
export function parseJsonBody(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source !== undefined
      ? keepInteger(context.source, value)
      : value,
  );
}

function keepInteger(source: string, value: number): string | number {
  return /^-?\d+$/.test(source) ? source : value;
}
