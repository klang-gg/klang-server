/**
 * API errors, in the reader's language (docs/00, languages).
 *
 * The API always says what happened with a `code` of ours; its `message`
 * is in English and is kept for the logs. Here the code is translated. Some bring in
 * `details` the specific field ("streams", "channels"): if there's a text for that field
 * (`errors:detail.<field>`), it says more than the code's and it wins.
 */
import {
  ErrorCode,
  DEFAULT_LANGUAGE,
  accountAgeDetailsSchema,
  joinPauseDetailsSchema,
  parseAutomodBlock,
  parseVerificationDetails,
} from '@klang/shared';

import { useInstance } from '../lib/instance.js';

import { formatter } from './format.js';

import { i18next, translate } from './index.js';

type CodeName = keyof typeof ErrorCode;

const CODE_NAMES = new Map<number, CodeName>(
  (Object.entries(ErrorCode) as [CodeName, number][]).map(([name, code]) => [code, name]),
);

/** The text for a `details` field, if there is one. */
function fromDetails(details: unknown): string | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const language = i18next.resolvedLanguage ?? i18next.language;
  for (const name of Object.keys(details)) {
    // The key comes from what arrives, so it can't be typed: the resource is read as is
    // (they're texts without variables), and if there's none, the fallback's.
    const text: unknown =
      i18next.getResource(language, 'errors', `detail.${name}`) ??
      i18next.getResource(DEFAULT_LANGUAGE, 'errors', `detail.${name}`);
    if (typeof text === 'string') return text;
  }
  return null;
}

/**
 * A refused sign-up (docs/09, ban evasion): neutral, with the way out of this instance, its contact
 * address (0.0.30): the one the refusal brings (`contact`), or the one the instance said
 * (`CONTACT_EMAIL`, lib/instance.ts). Without one, the sentence without an address.
 */
export function signUpBlockedText(contact?: string | null): string {
  const address = contact ?? useInstance.getState().instance.contactEmail ?? null;
  return address === null
    ? translate('signUpBlockedNoContact', { ns: 'errors' })
    : translate('code.SIGNUP_BLOCKED', { ns: 'errors', contact: address });
}

export function errorMessage(code: number, details?: unknown): string {
  if (code === ErrorCode.SIGNUP_BLOCKED) return signUpBlockedText();
  // AutoMod says which rule stopped the message (docs/02, AutoMod): it's told with its
  // name and what it asks for, by its type. Never the word, which the API doesn't send.
  const block = code === ErrorCode.AUTOMOD_BLOCKED ? parseAutomodBlock(details) : null;
  if (block) {
    return translate(`automod.${block.ruleType}`, {
      ns: 'errors',
      rule: block.ruleName,
      max: block.maxMentions ?? 0,
    });
  }
  const fromRaids = fromRaidProtection(code, details);
  if (fromRaids !== null) return fromRaids;
  const detail = fromDetails(details);
  if (detail) return detail;
  const name = CODE_NAMES.get(code) ?? 'UNKNOWN_ERROR';
  return translate(`code.${name}`, { ns: 'errors' });
}

export function offlineMessage(): string {
  return translate('offline', { ns: 'errors' });
}

/** The seconds left until a time (ISO), or 0 if it has passed or can't be parsed. */
function secondsUntil(iso: string): number {
  const ms = Date.parse(iso) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms / 1000) : 0;
}

/**
 * Raid protection (docs/02) says in `details` what's missing and until when: the
 * verification level (`4060`), the account age to join (`4061`) and the pause (`4062`). It's
 * told with that, "in 7 minutes", and not with a sentence that doesn't say when.
 * Without details that make sense, `null`: the code's text.
 */
function fromRaidProtection(code: number, details: unknown): string | null {
  const f = formatter();
  if (code === ErrorCode.VERIFICATION_REQUIRED) {
    const verification = parseVerificationDetails(details);
    if (!verification) return null;
    return translate(`raids.verification.${verification.requirement}`, {
      ns: 'errors',
      timeLeft: f.timeLeft(verification.until === null ? 0 : secondsUntil(verification.until)),
    });
  }
  if (code === ErrorCode.ACCOUNT_TOO_NEW) {
    const parsed = accountAgeDetailsSchema.safeParse(details);
    if (!parsed.success) return null;
    return translate('raids.accountAge', {
      ns: 'errors',
      accountAge: f.duration(parsed.data.minAccountAgeSeconds),
      timeLeft: f.timeLeft(secondsUntil(parsed.data.until)),
    });
  }
  if (code === ErrorCode.JOINS_PAUSED) {
    const parsed = joinPauseDetailsSchema.safeParse(details);
    if (!parsed.success) return null;
    return parsed.data.until === null
      ? translate('raids.pauseIndefinite', { ns: 'errors' })
      : translate('raids.pause', {
          ns: 'errors',
          timeLeft: f.timeLeft(secondsUntil(parsed.data.until)),
        });
  }
  return null;
}
