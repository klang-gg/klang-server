/**
 * The first admin of a self-hosted install's staff panel (0.0.30, docs/14; first-admin.ts).
 * Register the account in the web first, with a password; then:
 *
 *   docker compose exec api node dist/cli/create-admin.js <username or email>
 *   pnpm --filter @klang/api create-admin <username or email>
 */
import { db } from '../db.js';
import { env } from '../env.js';
import { createFirstAdmin } from '../first-admin.js';

const [who] = process.argv.slice(2);
if (!who) {
  console.error('Usage: create-admin <username or email>');
  process.exit(1);
}

const result = await createFirstAdmin(db, who);
if (!result.ok) {
  console.error(
    {
      'admin-exists': 'There is already an admin: grant roles from the staff panel (Staff).',
      'not-found': `There's no account with the username or email «${who}». Register it first.`,
      anonymous: 'That account is a guest one: register it with an email and a password first.',
      'no-password': 'That account has no password: set one in the web first.',
    }[result.reason],
  );
  process.exit(1);
}

console.log(`${result.username} is now the admin of this install.`);
console.log(
  result.twoFactorEnabled
    ? `Sign in to the staff panel: ${env.ADMIN_ORIGIN}`
    : `Sign in to the staff panel (${env.ADMIN_ORIGIN}): it asks you to set up two-factor authentication first.`,
);
process.exit(0);
