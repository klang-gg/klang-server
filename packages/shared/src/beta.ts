/**
 * The closed beta (phase 9; docs/02, closed beta): creating an account requires a code
 * while the API has `BETA_CLOSED`. Shared by the web (asking for it), the panel
 * (generating it) and the API (checking and spending it).
 */
import { z } from 'zod';

import type { InstanceInfo } from './edition.js';

/**
 * Header the code travels in when creating the account (sign-up or anonymous sign-in).
 */
export const BETA_HEADER = 'x-klang-invite';

/** No 0/O, 1/I/L: it's dictated and copied by hand without doubts. */
export const BETA_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const BETA_CODE_LENGTH = 10;

/**
 * The error codes Better Auth returns when creating the account without a code, or with one
 * that isn't valid (doesn't exist, expired, revoked or used up: it doesn't say which).
 */
export const BETA_ERRORS = {
  missing: 'BETA_INVITE_REQUIRED',
  invalid: 'BETA_INVITE_INVALID',
} as const;

/** What someone types, as it's stored: upper case and without spaces or dashes. */
export function normalizeBetaCode(text: string): string {
  return text.toUpperCase().replace(/[\s-]/g, '');
}

/** Whether it has the shape of a code (not whether it exists). */
export function looksLikeBetaCode(text: string): boolean {
  const code = normalizeBetaCode(text);
  return code.length === BETA_CODE_LENGTH && /^[2-9A-HJKMNP-Z]+$/.test(code);
}

/** "7K9QXM2HPA" → "7K9QX-M2HPA", for showing it. */
export function formatBetaCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** What the web asks before showing the sign-in (public, without a session). */
export interface BetaStatus {
  /** Creating an account needs a code (in a self install: registration by invite only). */
  readonly closed: boolean;
  /**
   * What the screens before signing in need to know about the instance (0.0.30, docs/14): the
   * edition, the operator's terms. Missing from an older API: then it's Klang Cloud.
   */
  readonly instance?: InstanceInfo;
}

export const createBetaCodesSchema = z.object({
  count: z.int().min(1).max(100),
  maxUses: z.int().min(1).max(1000),
  /** null = doesn't expire. */
  validDays: z.int().min(1).max(365).nullable(),
  note: z.string().trim().max(200).optional(),
});
export type CreateBetaCodes = z.infer<typeof createBetaCodesSchema>;

/** A code, as the panel sees it. */
export interface AdminBetaCode {
  readonly id: string;
  readonly code: string;
  readonly note: string | null;
  readonly maxUses: number;
  readonly uses: number;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  /** Who created it; null if it came from the command line. */
  readonly createdBy: { readonly id: string; readonly username: string } | null;
  /** Whether it still works: not revoked, not expired, not used up. */
  readonly active: boolean;
}

/** A page of codes for the panel, with whether the beta is closed right now. */
export interface BetaCodePage {
  readonly closed: boolean;
  readonly items: readonly AdminBetaCode[];
  /** The cursor of the next page; null if there are no more. */
  readonly next: string | null;
}
