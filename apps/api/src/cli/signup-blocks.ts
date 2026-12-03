/**
 * The IP signup blocks recorded before 0.0.26, against the shared-IP rule (docs/18, the signup
 * blocks of 0.0.26; docs/09, coming back with another account). Until 0.0.26 every IP of a sanctioned person was
 * blocked, also a mobile carrier's CGNAT one. This lists those in force that look shared now (at
 * least 3 other devices in 30 days, not counting the sanctioned person's): **read only** unless
 * `--apply`, which lifts them and marks them shared, each with its `signup_block_lift` in the
 * staff log under the staff member given with `--staff`. In production, `--apply` only after the
 * list has been reviewed.
 *
 *   pnpm --filter @klang/api signup-blocks shared
 *   pnpm --filter @klang/api signup-blocks shared --apply --staff <username>
 */
import { eq, schema } from '@klang/db';

import { db } from '../db.js';
import { findSharedIpBlocks, liftSharedIpBlocks } from '../signup-blocks.js';
import { leaseSnowflake } from '../snowflake.js';

const USAGE = [
  'Usage:',
  '  pnpm --filter @klang/api signup-blocks shared',
  '  pnpm --filter @klang/api signup-blocks shared --apply --staff <username>',
].join('\n');

const REASON = 'Shared IP (CGNAT): reviewed with the 0.0.26 rule';

const [command, ...rest] = process.argv.slice(2);
const apply = rest.includes('--apply');
const staffIndex = rest.indexOf('--staff');
const staffName = staffIndex === -1 ? undefined : rest[staffIndex + 1];

if (command !== 'shared' || (apply && staffName === undefined)) {
  console.error(USAGE);
  process.exit(1);
}

const blocks = await findSharedIpBlocks();
if (blocks.length === 0) {
  console.log('No IP block in force looks shared.');
  process.exit(0);
}
console.log(['block', 'ip', 'sanctioned user', 'sanction', 'until', 'other devices'].join('\t'));
for (const b of blocks) {
  console.log(
    [
      b.id.toString(),
      b.value,
      b.userId.toString(),
      b.sanctionId.toString(),
      b.expiresAt.toISOString().slice(0, 10),
      String(b.otherDevices),
    ].join('\t'),
  );
}

if (!apply) {
  console.log(
    `\n${String(blocks.length)} found. Nothing changed (read only): add --apply --staff <username> to lift them.`,
  );
  process.exit(0);
}

const [staff] = await db
  .select({ id: schema.users.id })
  .from(schema.users)
  .innerJoin(schema.staffMembers, eq(schema.staffMembers.userId, schema.users.id))
  .where(eq(schema.users.username, staffName ?? ''))
  .limit(1);
if (staff === undefined) {
  console.error(`«${staffName ?? ''}» isn't on the staff.`);
  process.exit(1);
}
// It writes to the staff log: with its own snowflake generator, different from any live API's.
await leaseSnowflake('cli:signup-blocks');
const lifted = await liftSharedIpBlocks(blocks, staff.id, REASON);
console.log(`\n${String(lifted)} lifted and marked shared.`);
process.exit(0);
