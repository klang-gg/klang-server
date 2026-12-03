/**
 * The Tier 2 custom invite link (docs/06): `app.klang.gg/invite/dbd-es` instead of a random
 * code.
 *
 * It's the same URL as a regular invite (`INVITE_PATH`), so everything that works
 * with a code —the invite page, the crawler preview, opening it in the desktop app, joining,
 * sending it by DM— works the same with this one. The shape rules live here because both
 * sides need them: the web to say what's wrong while typing and the API so as not to trust
 * the web.
 */
import { z } from 'zod';

import { LANGUAGES } from './languages.js';
import { INVITE_ALPHABET, INVITE_LENGTH } from './server.js';

export const CUSTOM_INVITE_MIN_LENGTH = 3;
export const CUSTOM_INVITE_MAX_LENGTH = 32;

/** Lower case, digits and single hyphens: not at the start, not at the end, not two in a row. */
const SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * What nobody can take. The words of the app's and the landing page's routes (which in a
 * link would read as a page of ours), the ones that would pass a server off as official and
 * the language codes. The old Spanish routes too: they're still around
 * (apps/web/src/lib/old-routes.ts).
 */
const RESERVED: ReadonlySet<string> = new Set([
  // The app.
  'auth',
  'login',
  'register',
  'signup',
  'logout',
  'forgot-password',
  'reset-password',
  'messages',
  'servers',
  'server',
  'stats',
  'discover',
  'invite',
  'invites',
  'subscription',
  'subscriptions',
  'settings',
  'themes',
  'theme',
  'gift',
  'gifts',
  'legal',
  'privacy',
  'terms',
  'overture',
  // The landing page.
  'blog',
  'download',
  'downloads',
  'roadmap',
  'vs',
  'discord-alternative',
  'pricing',
  'features',
  'about',
  'contact',
  'help',
  'status',
  'docs',
  'press',
  'careers',
  'jobs',
  // The old routes, in Spanish.
  'entrar',
  'registro',
  'recuperar',
  'restablecer',
  'mensajes', // spanish-ok: reserved: the old routes and Spanish words
  'servidores', // spanish-ok: reserved: the old routes and Spanish words
  'invitacion', // spanish-ok: reserved: the old routes and Spanish words
  'ajustes', // spanish-ok: reserved: the old routes and Spanish words
  'perfil', // spanish-ok: reserved: the old routes and Spanish words
  'suscripcion', // spanish-ok: reserved: the old routes and Spanish words
  'privacidad',
  'terminos',
  // Passing as ours, or as another platform's.
  'discord',
  'admin',
  'administrator',
  'administrador',
  'support',
  'soporte',
  'official',
  'oficial',
  'staff',
  'team',
  'equipo', // spanish-ok: reserved: the old routes and Spanish words
  'moderator',
  'moderador',
  'mod',
  'mods',
  'security',
  'seguridad',
  'billing',
  'polar',
  'stripe',
  // The technical ones.
  'api',
  'app',
  'www',
  'cdn',
  'mail',
  'email',
  'webhook',
  'webhooks',
  'gateway',
  'root',
  'system',
  'null',
  'undefined',
  'everyone',
  'here',
  // The language codes (the two-letter ones no longer reach the minimum, but this way it's stated).
  ...LANGUAGES.map((lang) => lang.toLowerCase()),
]);

/** Why a link isn't valid: what the web says under the field. */
export type InvalidCustomInviteReason =
  /** Fewer than 3 or more than 32 characters. */
  | 'length'
  /** Something that isn't `a-z`, `0-9` or a hyphen. */
  | 'characters'
  /** A hyphen at the start, at the end or two in a row. */
  | 'hyphens'
  /** It's a reserved word, or contains "klang". */
  | 'reserved'
  /** It has the shape of a generated code: it could clash with a normal invite. */
  | 'looksGenerated';

/** It's stored and looked up in lower case, without surrounding spaces. */
export function normalizeCustomInvite(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Whether it's the shape of a `generateInviteCode` code: 8 characters of `INVITE_ALPHABET`.
 * Those can't be taken, so a generated code can never be anyone's link (nor the other way
 * round) without having to check both tables every time one is generated.
 */
const LIKE_GENERATED = new RegExp(`^[${INVITE_ALPHABET}]{${String(INVITE_LENGTH)}}$`);

function looksGenerated(code: string): boolean {
  return LIKE_GENERATED.test(code);
}

/**
 * What's wrong with the shape, or `null` if it's valid. It receives the already normalised
 * text: an upper-case letter is `caracteres`, which is what shows if it wasn't normalised.
 */
export function customInviteShapeIssue(
  code: string,
): Exclude<InvalidCustomInviteReason, 'reserved' | 'looksGenerated'> | null {
  if (code.length < CUSTOM_INVITE_MIN_LENGTH || code.length > CUSTOM_INVITE_MAX_LENGTH) {
    return 'length';
  }
  if (!/^[a-z0-9-]+$/.test(code)) return 'characters';
  if (!SHAPE.test(code)) return 'hyphens';
  return null;
}

/** Everything that can fail, in the order it's said: the shape first. */
export function invalidCustomInviteReason(code: string): InvalidCustomInviteReason | null {
  const shapeIssue = customInviteShapeIssue(code);
  if (shapeIssue !== null) return shapeIssue;
  // "klang" anywhere: `klang-oficial`, `soporte-klang`. Anything else, the exact word.
  if (RESERVED.has(code) || code.includes('klang')) return 'reserved';
  if (looksGenerated(code)) return 'looksGenerated';
  return null;
}

/**
 * Whether a bare code (a URL's) can be someone's custom invite: with its shape and without
 * a generated code's (those belong to `invites`). Reserved ones **yes**: nobody takes them
 * from the app (`setCustomInvite` rejects them), but the staff can give one to a
 * server, like `klang` to the official one (docs/06), and then it has to work.
 */
export function canBeCustomInvite(code: string): boolean {
  const normalized = normalizeCustomInvite(code);
  return customInviteShapeIssue(normalized) === null && !looksGenerated(normalized);
}

/**
 * Setting or changing it (`PUT /guilds/:id/custom-invite`). The shape is validated here (a
 * regular 400); reserved and taken ones are reported by the API with its own code, so the
 * web can tell it in the reader's language.
 */
export const setCustomInviteSchema = z
  .object({
    code: z
      .string()
      .max(64)
      .transform(normalizeCustomInvite)
      .refine((code) => customInviteShapeIssue(code) === null, {
        message: 'Use 3-32 lowercase letters, digits or single hyphens inside.',
      }),
  })
  .strict();

export type SetCustomInviteInput = z.infer<typeof setCustomInviteSchema>;

/**
 * A server's link, for whoever manages it (`GET /guilds/:id/custom-invite`). It's returned
 * even if the server has dropped a tier: it stays stored, and the web says it doesn't work
 * until it gets Tier 2 back.
 */
export const customInviteSchema = z.object({
  code: z.string().nullable(),
  /** Who has joined through it since it was set (changing it starts from zero). */
  uses: z.number().int(),
});

export type CustomInvite = z.infer<typeof customInviteSchema>;
