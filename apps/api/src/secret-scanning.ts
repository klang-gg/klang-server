/**
 * Leaked bot tokens, with GitHub's secret scanning partner program (Klang 0.0.26, U10; docs/12,
 * 12.5 and B.12; docs/09, the GitHub leak notices; docs/10, registering with GitHub).
 *
 * GitHub scans public repositories, gists, issues, wikis, commits and npm packages for our
 * token's shape (`BOT_TOKEN_PATTERN`) and POSTs what it finds to
 * `/api/secret-scanning/github` (routes/secret-scanning.ts): a JSON array of
 * `{ token, type, url, source }`, signed with ECDSA P-256 / SHA-256 over the raw body. The
 * signature travels in `Github-Public-Key-Signature` (base64 of the DER) and the key's id in
 * `Github-Public-Key-Identifier`; the keys are published at `GITHUB_KEYS_URL`.
 *
 * - **The keys** are kept in memory (`createGithubKeys`), refreshed once a day, and fetched
 *   again when a notice names one we don't know (a rotation), at most once every five minutes
 *   per process: random key ids can't make us hammer GitHub's API (60 an hour without a token).
 * - **Each token** with our shape and a good CRC whose hash is a live token is revoked at once,
 *   without a new one (`revokeTokensByHash`), and its owner is told in the bell. Everything else
 *   is a false positive. GitHub treats whatever it reports as public, and so do we.
 * - **The answer** is GitHub's feedback: one `{ token_hash, token_type, label }` per token, in
 *   order, with the SHA-256 (never the token). A token we already revoked for a leak (the same
 *   report again, or a retry) is still a `true_positive`, without telling anyone twice.
 * - **Never a token in a log**: only the first 12 hex characters of its hash.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';

import type { NotificationData } from '@klang/shared';
import { hashBotToken, parseBotToken } from '@klang/shared/server-only';
import { z } from 'zod';

import { revokeTokensByHash } from './applications.js';
import { leakNotice } from './leaked-token-notice.js';
import { localeOf } from './locale.js';
import { logger } from './logger.js';
import { notify } from './notifications.js';
import { valkey } from './valkey.js';

/** Where GitHub publishes the keys that sign its notices. */
export const GITHUB_KEYS_URL = 'https://api.github.com/meta/public_keys/secret_scanning';

/** The biggest body taken (GitHub sends batches; a token's entry is a few hundred bytes). */
export const SECRET_SCANNING_BODY_LIMIT = 1024 * 1024;

/** The most tokens in one notice. */
export const MAX_LEAKS_PER_REQUEST = 1000;

/** How long a leak is remembered, to answer `true_positive` again without telling anyone. */
const LEAK_MEMORY_SECONDS = 30 * 24 * 60 * 60;

/** How long a URL of where it was found is kept and shown. */
const MAX_URL_LENGTH = 2048;

// --- GitHub's keys ---

/** A key as GitHub publishes it: its id and the PEM. */
export interface PublishedKey {
  readonly id: string;
  readonly pem: string;
}

/** Fetches the published keys. Injected in the tests: they never call GitHub. */
export type PublishedKeyLoader = () => Promise<readonly PublishedKey[]>;

/** No key could be loaded at all: the notice can't be checked (503, GitHub tries again). */
export class KeysUnavailableError extends Error {}

/** The keys that sign GitHub's notices, by id. */
export interface SecretScanningKeys {
  /** The key, `null` if GitHub doesn't publish one with that id. */
  keyFor(id: string): Promise<KeyObject | null>;
}

const publishedKeysSchema = z.object({
  public_keys: z
    .array(
      z.object({
        key_identifier: z.string().min(1).max(256),
        key: z.string().min(1).max(4096),
      }),
    )
    .max(100),
});

/** The keys from GitHub, with a 5 s deadline. */
export async function fetchGithubKeys(): Promise<readonly PublishedKey[]> {
  const response = await fetch(GITHUB_KEYS_URL, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'Klang-API' },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${String(response.status)}`);
  const body = publishedKeysSchema.parse(await response.json());
  return body.public_keys.map((key) => ({ id: key.key_identifier, pem: key.key }));
}

/** A P-256 public key from a PEM, or `null` if it's anything else. */
function p256Key(pem: string): KeyObject | null {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ec') return null;
    return key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
  } catch {
    return null;
  }
}

export interface GithubKeysOptions {
  /** How often the keys are refreshed anyway (a day). */
  readonly refreshAfterMs?: number;
  /** The least time between two fetches, also for an unknown id (five minutes). */
  readonly retryAfterMs?: number;
  readonly now?: () => number;
}

/** The keys in memory, refreshed as the module's comment says. */
export function createGithubKeys(
  load: PublishedKeyLoader = fetchGithubKeys,
  options: GithubKeysOptions = {},
): SecretScanningKeys {
  const refreshAfterMs = options.refreshAfterMs ?? 24 * 60 * 60 * 1000;
  const retryAfterMs = options.retryAfterMs ?? 5 * 60 * 1000;
  const now = options.now ?? Date.now;
  let keys = new Map<string, KeyObject>();
  let loadedAt = -Infinity;
  let triedAt = -Infinity;
  let loading: Promise<void> | null = null;

  function refresh(): Promise<void> {
    if (loading !== null) return loading;
    triedAt = now();
    loading = (async () => {
      try {
        const next = new Map<string, KeyObject>();
        for (const { id, pem } of await load()) {
          const key = p256Key(pem);
          if (key !== null) next.set(id, key);
        }
        keys = next;
        loadedAt = now();
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  return {
    async keyFor(id) {
      const wanted = !keys.has(id) || now() - loadedAt >= refreshAfterMs;
      if (loading !== null) {
        await loading.catch(() => undefined);
      } else if (wanted && now() - triedAt >= retryAfterMs) {
        try {
          await refresh();
        } catch (error) {
          // With the keys we had, it goes on; without any, the notice can't be checked.
          logger.warn({ err: error }, 'cannot load GitHub’s secret scanning keys');
        }
      }
      if (keys.size === 0) throw new KeysUnavailableError();
      return keys.get(id) ?? null;
    },
  };
}

/** The keys of the running API: GitHub's, fetched when first needed. */
export const githubKeys = createGithubKeys();

/**
 * Whether `signature` (base64 of a DER ECDSA signature) signs `raw` with `key`, over SHA-256.
 * Anything malformed is `false`, never an exception.
 */
export function verifyGithubSignature(raw: Buffer, signature: string, key: KeyObject): boolean {
  // A DER P-256 signature is at most 72 bytes: 96 characters in base64.
  if (signature.length === 0 || signature.length > 128) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
  try {
    return verify('sha256', raw, { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

// --- The notice ---

/** The body GitHub sends: what each match is. Unknown fields are dropped. */
export const leakListSchema = z
  .array(
    z.object({
      token: z.string().max(1000),
      type: z.string().max(200),
      /** Where it was found. GitHub says it "may be empty". */
      url: z.string().max(8192).nullish(),
      /** `content`, `commit`, `gist_content`, `npm`… */
      source: z.string().max(100).nullish(),
    }),
  )
  .max(MAX_LEAKS_PER_REQUEST);
export type Leak = z.infer<typeof leakListSchema>[number];

/** GitHub's feedback on each token: whether it was a real one of ours. */
export interface LeakFeedback {
  readonly token_hash: string;
  readonly token_type: string;
  readonly label: 'true_positive' | 'false_positive';
}

/** Remembers a token revoked for a leak (by its hash): `bot-token:leaked:{hex}`. */
function leakKey(hex: string): string {
  return `bot-token:leaked:${hex}`;
}

/** Where it was found, if it's an `https` URL of reasonable length; otherwise nothing. */
export function leakUrl(url: string | null | undefined): string | null {
  if (!url || url.length > MAX_URL_LENGTH) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Handles a verified notice: revokes the live tokens, tells their owners and answers GitHub's
 * feedback, one entry per token in the order received.
 */
export async function handleLeaks(leaks: readonly Leak[]): Promise<LeakFeedback[]> {
  const hexes = leaks.map((leak) => hashBotToken(leak.token).toString('hex'));
  // Only ours can be live: the shape and the CRC first, for free (a random string almost never
  // passes the CRC). Each one once, with the first `https` URL it came with.
  const candidates = new Map<string, { hash: Buffer; url: string | null; source: string | null }>();
  leaks.forEach((leak, i) => {
    const hex = hexes[i] ?? '';
    const known = candidates.get(hex);
    if (known !== undefined) {
      known.url ??= leakUrl(leak.url);
      return;
    }
    if (parseBotToken(leak.token) === null) return;
    candidates.set(hex, {
      hash: Buffer.from(hex, 'hex'),
      url: leakUrl(leak.url),
      source: leak.source ?? null,
    });
  });

  const revoked = await revokeTokensByHash([...candidates.values()].map((c) => c.hash));
  const truePositives = new Set<string>();
  for (const { application, hash } of revoked) {
    const hex = hash.toString('hex');
    const found = candidates.get(hex);
    const url = found?.url ?? null;
    truePositives.add(hex);
    await valkey.set(leakKey(hex), application.id.toString(), 'EX', LEAK_MEMORY_SECONDS);
    logger.warn(
      {
        applicationId: application.id.toString(),
        tokenHash: hex.slice(0, 12),
        source: found?.source ?? null,
        url,
      },
      'leaked bot token revoked (GitHub secret scanning)',
    );
    // The token is already revoked: a failed notice is logged and the rest goes on (a retry from
    // GitHub wouldn't tell them either, it finds the leak remembered).
    try {
      const language = await localeOf(application.ownerId, null);
      const data: NotificationData = {
        reason: leakNotice(language, application.name, url),
        leakedToken: {
          applicationId: application.id.toString(),
          application: application.name,
          url,
        },
      };
      await notify([{ userId: application.ownerId, type: 'warning', data }]);
    } catch (error) {
      logger.error(
        { err: error, applicationId: application.id.toString() },
        'cannot tell the owner of a leaked bot token',
      );
    }
  }

  // The rest of ours: revoked for a leak before (the same report again) is still a true one.
  const others = [...candidates.keys()].filter((hex) => !truePositives.has(hex));
  if (others.length > 0) {
    const remembered = await valkey.mget(...others.map(leakKey));
    others.forEach((hex, i) => {
      if (remembered[i] !== null && remembered[i] !== undefined) truePositives.add(hex);
    });
  }

  logger.info(
    { tokens: leaks.length, revoked: revoked.length, truePositives: truePositives.size },
    'GitHub secret scanning notice',
  );
  return leaks.map((leak, i) => {
    const hex = hexes[i] ?? '';
    return {
      token_hash: hex,
      token_type: leak.type,
      label: truePositives.has(hex) ? 'true_positive' : 'false_positive',
    };
  });
}
