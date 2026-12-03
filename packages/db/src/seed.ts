/**
 * Development seed.
 *
 * It leaves two users who are friends with a 10,000-message conversation, which is exactly
 * the scenario of Phase 3's acceptance criterion (docs/07-roadmap.md): with that amount,
 * scrolling has to run at 60 fps and the initial load has to stay under 400 ms.
 *
 *   pnpm db:seed
 *
 * It's idempotent: if the test users already exist, it deletes and recreates them, so that
 * two runs in a row don't end up with twenty thousand messages.
 *
 * It also knows how to fill a conversation that already exists, which is how the performance
 * test uses it: it creates its users through the API, with a real password, and then asks for
 * the messages here because ten thousand HTTP requests aren't an option.
 *
 *   tsx src/seed.ts --channel <id> --guild <id> --authors <id>,<id> [--count 10000]
 */
import { EPOCH, fromTimestamp, generate } from '@klang/shared';

import { createDatabase } from './client.js';
import { ensureMessagePartitions, monthsBefore } from './partitions.js';

const url = process.env['DATABASE_URL'];
if (!url) {
  process.stderr.write('\nDATABASE_URL: missing and required to seed the database.\n\n');
  process.exit(1);
}

const MESSAGE_COUNT = 10_000;

/** How many messages are inserted per statement. One by one would take minutes. */
const BATCH_SIZE = 500;

const PHRASES = [
  'buenas',
  '¿lo has visto?',
  'te paso el enlace en un momento',
  'jajaja',
  'no me lo puedo creer',
  'venga, nos vemos luego',
  'yo creo que por ahí va la cosa',
  'espera que lo miro',
  'vale, entendido',
  'a mí me sigue fallando lo mismo',
  'mándame una captura cuando puedas',
  'eso ya lo arreglamos ayer, qué raro',
];

const { sql } = createDatabase(url, { max: 4 });

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/**
 * Snowflakes travel to Postgres as text.
 *
 * postgres.js only accepts a `bigint` as a parameter if its type is declared, and here the
 * client comes unparameterised; Postgres parses the literal just as well.
 */
function id(value: bigint): string {
  return value.toString();
}

async function createUser(username: string, displayName: string): Promise<bigint> {
  const userId = generate();

  await sql`
    INSERT INTO users (id, username, display_name, email, is_anonymous, email_verified)
    VALUES (${id(userId)}, ${username}, ${displayName}, ${`${username}@ejemplo.com`}, false, true)
  `;
  await sql`INSERT INTO user_settings (user_id) VALUES (${id(userId)})`;

  return userId;
}

/** Inserts `count` messages spread over the last weeks. */
async function seedMessages(
  channelId: string,
  guildId: string,
  authors: readonly string[],
  count: number,
): Promise<void> {
  /**
   * Each message carries a snowflake of its moment. It isn't decoration: the id **is** the
   * date and the partition key, so seeding them all with current ids would leave the
   * scenario unlike the real one and touching only one partition.
   */
  const now = Date.now();
  const from = Math.max(EPOCH + 1, now - count * 60_000);
  const step = Math.max(1, Math.floor((now - from) / count));

  // The partitions of every month those ids fall in: a week back is last month in the first
  // days of this one, and a database migrated this month doesn't have it.
  await ensureMessagePartitions(sql, { monthsBack: monthsBefore(new Date(from), new Date(now)) });

  for (let start = 0; start < count; start += BATCH_SIZE) {
    const batch = [];

    for (let i = start; i < Math.min(start + BATCH_SIZE, count); i++) {
      batch.push({
        id: id(fromTimestamp(from + i * step) + BigInt(i % 4096)),
        channel_id: channelId,
        guild_id: guildId,
        author_id: authors[i % authors.length] ?? authors[0] ?? '',
        content: `${PHRASES[i % PHRASES.length] ?? 'hola'} (${String(i + 1)})`,
      });
    }

    await sql`INSERT INTO messages ${sql(batch, 'id', 'channel_id', 'guild_id', 'author_id', 'content')}`;
  }
}

const existingChannel = argument('channel');

try {
  // "Fill this conversation" mode: it touches no users or relationships.
  if (existingChannel !== undefined) {
    const guild = argument('guild') ?? '';
    const authors = (argument('authors') ?? '').split(',').filter(Boolean);
    const count = Number.parseInt(argument('count') ?? String(MESSAGE_COUNT), 10);

    await seedMessages(existingChannel, guild, authors, count);
    console.log(`Seeded ${String(count)} messages in channel ${existingChannel}.`);
    await sql.end();
    process.exit(0);
  }

  // Raw SQL justified: it's a seed script that deletes by name pattern, not a domain query.
  await sql`DELETE FROM users WHERE username IN ('ana.prueba', 'luis.prueba')`;

  const ana = await createUser('ana.prueba', 'Ana');
  const luis = await createUser('luis.prueba', 'Luis');

  await sql`
    INSERT INTO relationships (user_id, target_id, type) VALUES
      (${id(ana)}, ${id(luis)}, 'friend'),
      (${id(luis)}, ${id(ana)}, 'friend')
  `;

  const guildId = generate();
  const channelId = generate();

  await sql`INSERT INTO guilds (id, type) VALUES (${id(guildId)}, 'dm')`;
  await sql`
    INSERT INTO guild_members (guild_id, user_id)
    VALUES (${id(guildId)}, ${id(ana)}), (${id(guildId)}, ${id(luis)})
  `;
  await sql`
    INSERT INTO channels (id, guild_id, type, name)
    VALUES (${id(channelId)}, ${id(guildId)}, 'text', 'dm')
  `;

  await seedMessages(id(channelId), id(guildId), [id(ana), id(luis)], MESSAGE_COUNT);

  const [total] = await sql<{ count: string }[]>`
    SELECT count(*) AS count FROM messages WHERE channel_id = ${id(channelId)}
  `;

  console.log(`Seed done.`);
  console.log(`  ana.prueba  ${id(ana)}`);
  console.log(`  luis.prueba ${id(luis)}`);
  console.log(`  canal       ${id(channelId)}`);
  console.log(`  mensajes    ${total?.count ?? '0'}`);
} finally {
  await sql.end();
}
