/**
 * Deletes right now the accounts whose grace period is over (GDPR, phase 9; docs/02).
 *
 * The API does it by itself every hour; this is to run it by hand or from an external
 * cron.
 *
 *   pnpm --filter @klang/api purge-accounts
 */
import { purgeDueAccounts } from '../delete-account.js';
import { leaseSnowflake } from '../snowflake.js';

// Deleting an account leaves new rows (system messages, audit): with its own snowflake
// generator, different from any live API's.
await leaseSnowflake('cli:purge-accounts');

let total = 0;
for (;;) {
  const deleted = await purgeDueAccounts();
  total += deleted;
  if (deleted === 0) break;
}
console.log(total === 0 ? 'No accounts to delete.' : `Accounts deleted: ${String(total)}.`);
process.exit(0);
