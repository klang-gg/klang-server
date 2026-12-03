/**
 * The closed beta codes from the command line (phase 9; docs/02). The same as the admin
 * panel, for the staff that doesn't have a panel yet or for scripts.
 *
 *   pnpm --filter @klang/api beta create <how many> [--uses N] [--days N] [--note "…"]
 *   pnpm --filter @klang/api beta list
 *   pnpm --filter @klang/api beta revoke <code>
 */
import { formatBetaCode } from '@klang/shared';

import { createBetaCodes, listBetaCodes, revokeBetaCode } from '../beta.js';
import { leaseSnowflake } from '../snowflake.js';

const USAGE = [
  'Usage:',
  '  pnpm --filter @klang/api beta create <how many> [--uses N] [--days N] [--note "…"]',
  '  pnpm --filter @klang/api beta list',
  '  pnpm --filter @klang/api beta revoke <code>',
].join('\n');

const [command, ...rest] = process.argv.slice(2);

function option(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i === -1 ? undefined : rest[i + 1];
}

function integer(text: string | undefined, byDefault: number | null): number | null {
  if (text === undefined) return byDefault;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`«${text}» isn't a positive integer.\n\n${USAGE}`);
    process.exit(1);
  }
  return value;
}

if (command === 'create') {
  // It creates rows: with its own snowflake generator, different from any live API's.
  await leaseSnowflake('cli:beta');
  const amount = integer(rest[0], null);
  if (amount === null) {
    console.error(USAGE);
    process.exit(1);
  }
  const note = option('note');
  const created = await createBetaCodes(
    {
      count: Math.min(amount, 100),
      maxUses: integer(option('uses'), 1) ?? 1,
      validDays: integer(option('days'), null),
      ...(note === undefined ? {} : { note }),
    },
    null,
  );
  for (const row of created) console.log(formatBetaCode(row.code));
} else if (command === 'list') {
  for (const code of await listBetaCodes()) {
    console.log(
      [
        formatBetaCode(code.code),
        `${String(code.uses)}/${String(code.maxUses)}`,
        code.active ? 'valid' : 'not valid',
        code.expiresAt ? `expires ${code.expiresAt.slice(0, 10)}` : 'never expires',
        code.note ?? '',
      ].join('\t'),
    );
  }
} else if (command === 'revoke' && rest[0]) {
  const row = await revokeBetaCode({ code: rest[0] });
  console.log(row ? `Revoked: ${formatBetaCode(row.code)}.` : 'No live code like that.');
} else {
  console.error(USAGE);
  process.exit(1);
}
process.exit(0);
