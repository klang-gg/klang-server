/**
 * Granting (or removing) a platform staff role from the command line.
 *
 * It's how the first admin gets in: nobody else can grant it. Afterwards, admins grant the
 * roles from the admin panel.
 *
 *   pnpm --filter @klang/api staff <username or email> admin|moderator|remove
 */
import { eq, or, schema } from '@klang/db';

import { db } from '../db.js';

const [who, role] = process.argv.slice(2);

if (!who || (role !== 'admin' && role !== 'moderator' && role !== 'remove')) {
  console.error('Usage: pnpm --filter @klang/api staff <username or email> admin|moderator|remove');
  process.exit(1);
}

const [user] = await db
  .select({ id: schema.users.id, username: schema.users.username })
  .from(schema.users)
  .where(or(eq(schema.users.username, who), eq(schema.users.email, who)))
  .limit(1);

if (!user) {
  console.error(`There's nobody with the username or email «${who}».`);
  process.exit(1);
}

if (role === 'remove') {
  await db.delete(schema.staffMembers).where(eq(schema.staffMembers.userId, user.id));
  console.log(`${user.username} is no longer staff.`);
} else {
  await db
    .insert(schema.staffMembers)
    .values({ userId: user.id, role })
    .onConflictDoUpdate({ target: schema.staffMembers.userId, set: { role } });
  console.log(
    `${user.username} is now staff (${role === 'admin' ? 'admin' : 'moderator'}). They'll need to turn on 2FA to enter the admin panel.`,
  );
}
process.exit(0);
