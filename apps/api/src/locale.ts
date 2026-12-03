/**
 * Which language to speak to someone in from the server, when what we tell them goes
 * outside the app: emails, Stripe's checkout and portal, GIF searches (docs/00, languages).
 *
 * The one they chose in Settings › Language; if it follows the device (`locale` null),
 * the one the request says (`Accept-Language`, which the browser and the desktop take from
 * the system). The app translates its own text on the client: this is only for what it
 * doesn't render.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { eq, schema } from '@klang/db';
import { accountLanguage, type Language } from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { db } from './db.js';

/**
 * The `Accept-Language` of the current request. Better Auth calls the emails without the
 * request when we invoke it from one of our routes (`auth.api.*`, like when signing up an
 * anonymous account), so it's stored as each request comes in and read from there.
 */
const currentRequest = new AsyncLocalStorage<{ readonly acceptLanguage: string | null }>();

export function registerRequestLocale(app: FastifyInstance): void {
  app.addHook('onRequest', (request, _reply, next) => {
    currentRequest.run({ acceptLanguage: acceptLanguageOf(request.headers) }, next);
  });
}

export function currentAcceptLanguage(): string | null {
  return currentRequest.getStore()?.acceptLanguage ?? null;
}

/** A request's `Accept-Language`, whether it comes from Fastify or from a `Headers`. */
export function acceptLanguageOf(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get('accept-language');
  const value = headers['accept-language'];
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
}

export async function localeOf(userId: bigint, acceptLanguage: string | null): Promise<Language> {
  const [row] = await db
    .select({ locale: schema.userSettings.locale })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);
  return accountLanguage(row?.locale, acceptLanguage);
}
