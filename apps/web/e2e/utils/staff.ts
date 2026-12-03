import { execFileSync, execSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type { APIRequestContext, Page } from '@playwright/test';

import { API } from './users.js';

/**
 * The admin panel, the database and the Valkey database of the stack under test: by default,
 * the usual one; with another stack alongside (another worktree), its own (`E2E_PANEL_URL`,
 * `E2E_DB`, `E2E_VALKEY_DB`), like `E2E_API_URL` and `E2E_WEB_URL` in users.ts.
 */
export const ADMIN_PANEL = process.env['E2E_PANEL_URL'] ?? 'http://localhost:5174';
const DATABASE = process.env['E2E_DB'] ?? 'klang';
const VALKEY_DB = process.env['E2E_VALKEY_DB'] ?? '0';
const ADMIN_ORIGIN = { origin: ADMIN_PANEL, 'content-type': 'application/json' };
const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

/** RFC 6238 with the usual values (SHA-1, 6 digits, 30 s): what an authenticator app does. */
export function totpCode(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/=+$/, '').toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hmac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The same as someone would do in their terminal: the role is only granted from the command line. */
export function grantRole(who: string, role: 'admin' | 'moderator'): void {
  execSync(`pnpm --filter @klang/api staff ${who} ${role}`, { cwd: ROOT, stdio: 'ignore' });
}

/** A Postgres query as the app's user (the owner of the tables). */
export function sql(query: string): string {
  return execSync(
    `docker exec -i klang-postgres psql -U klang -d ${DATABASE} -tA -v ON_ERROR_STOP=1`,
    {
      input: query,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ).trim();
}

/**
 * Clears the account limits that go by IP (docs/01): signing in with a password (5 every
 * 15 min), the two-factor verification code and the sensitive account actions (10 every
 * 15 min). All the tests come from the same IP and, with the whole suite, the staff ones
 * ran out of quota halfway through.
 */
export function clearSignInLimits(): void {
  for (const bucket of ['login', 'login-ip', 'signup', 'two-factor', 'account']) {
    const keys = execSync(
      `docker exec klang-valkey valkey-cli -n ${VALKEY_DB} --scan --pattern "rl:${bucket}:*"`,
      { encoding: 'utf8' },
    )
      .split(/\s+/)
      .filter(Boolean);
    if (keys.length > 0) {
      // Without a shell: since 0.0.26 the login keys carry the account (an email), and a shell
      // would read its characters.
      execFileSync('docker', [
        'exec',
        'klang-valkey',
        'valkey-cli',
        '-n',
        VALKEY_DB,
        'del',
        ...keys,
      ]);
    }
  }
}

export interface StaffMember {
  readonly email: string;
  readonly password: string;
  readonly secret: string | null;
}

/**
 * A staff member: an account with a password, the role through the CLI and, if asked, 2FA
 * already set up (through the API, same as the verification screen).
 */
export async function createStaffMember(
  ctx: APIRequestContext,
  role: 'admin' | 'moderator',
  with2fa: boolean,
): Promise<StaffMember> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `equipo${suffix}@ejemplo.com`;
  const password = 'una-contraseña-larga';
  clearSignInLimits();
  const signUp = await ctx.post(`${API}/api/auth/sign-up/email`, {
    headers: ADMIN_ORIGIN,
    data: { email, password, name: 'Mod', username: `mod${suffix}` },
  });
  if (!signUp.ok()) throw new Error(`Staff sign-up: HTTP ${String(signUp.status())}`);
  grantRole(email, role);
  if (!with2fa) return { email, password, secret: null };

  const enable = await ctx.post(`${API}/api/auth/two-factor/enable`, {
    headers: ADMIN_ORIGIN,
    data: { password },
  });
  const { totpURI } = (await enable.json()) as { totpURI: string };
  const secret = new URL(totpURI).searchParams.get('secret') ?? '';
  await ctx.post(`${API}/api/auth/two-factor/verify-totp`, {
    headers: ADMIN_ORIGIN,
    data: { code: totpCode(secret) },
  });
  return { email, password, secret };
}

/** Sign in to the admin panel the way a staff member does: username, password and the code. */
export async function signInToAdmin(page: Page, member: StaffMember): Promise<void> {
  clearSignInLimits();
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(member.email);
  await page.getByLabel('Contraseña').fill(member.password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  if (member.secret === null) return;
  await page.getByLabel('Código de verificación').fill(totpCode(member.secret));
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(`${ADMIN_PANEL}/`);
}

/**
 * Clears a person's message-sending limits in a channel (5 every 5 s, and the global one), to
 * fill a test conversation without waiting. Only that person's keys.
 */
export function clearMessageLimits(channelId: string, userId: string): void {
  execSync(
    `docker exec klang-valkey valkey-cli -n ${VALKEY_DB} del rl:message:${channelId}:${userId} rl:global:${userId}`,
    { stdio: 'ignore' },
  );
}
